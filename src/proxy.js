// Proxy engine: one upstream request, strict manual redirects, one cache decision.
// Everything here is I/O; all decisions live in target.js / cache.js / git.js.

import { parseTarget, acceptsCredentials, REASON_MESSAGES, applyPrefix, hostKind } from './target.js';
import {
  cachePolicy,
  upstreamHeaders,
  downstreamHeaders,
  isCacheable,
  cacheKey,
} from './cache.js';
import {
  classifyGit,
  classifyLfs,
  isGitRoute,
  redirectRule,
  REDIRECT,
  GIT_ROUTE,
  LFS_ROUTE,
} from './git.js';
import { errorResponse } from './respond.js';

const MAX_REDIRECTS = 3;
const UPSTREAM_TIMEOUT_MS = 25000;
const MAX_GIT_BODY_BYTES = 16 * 1024 * 1024;
const MAX_LFS_BATCH_BYTES = 2 * 1024 * 1024;
const RETRY_STATUS = new Set([502, 503, 504]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

// Tracks 400 responses produced by local target-path parsing so worker.js can
// distinguish navigation mistakes from genuine upstream/auth 400s without
// leaking any internal HTTP header.
const invalidTargetResponses = new WeakSet();

export function isInvalidTargetResponse(response) {
  return invalidTargetResponses.has(response);
}

function getEdgeCache() {
  return (typeof caches !== 'undefined' && caches && caches.default) || null;
}

class PayloadTooLargeError extends Error {
  constructor(limit) {
    super(`request body exceeds ${limit} bytes`);
  }
}

// Per-isolate request counter for /stats. Resets with the isolate; it answers
// "is this Worker alive and doing work", not analytics.
let served = 0;

export function statsSnapshot() {
  return { served, uptimeHints: 'per-isolate counter, resets on cold start' };
}

/**
 * @param {Request} request
 * @param {{RATE_LIMITER?: {limit: (opts: {key: string}) => Promise<{success: boolean}>}}} env
 * @param {{waitUntil: (p: Promise<unknown>) => void}} ctx
 * @param {{url?: URL, settings?: {allowHostSet?: Set<string>}}} [runtime]
 */
export async function handleProxy(request, env, ctx, runtime = {}) {
  const started = Date.now();
  const url = runtime.url || new URL(request.url);
  const extraHosts = runtime.settings?.allowHostSet || null;
  served++;

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,HEAD,OPTIONS,POST',
        'access-control-allow-headers': '*',
        'access-control-max-age': '86400',
      },
    });
  }

  const routed = applyPrefix(url.pathname);
  const target = parseTarget(routed.path, { host: routed.host, extraHosts });
  if (!target.ok) {
    const res = errorResponse(
      400,
      REASON_MESSAGES[target.reason] || '无法识别的地址。',
      target.reason === 'unsupported-host'
        ? 'This host is not proxied.'
        : 'The address could not be processed.',
      request,
      {},
      url,
    );
    invalidTargetResponses.add(res);
    return res;
  }

  const gitRoute = classifyGit(request.method, target, url.searchParams, request.headers);
  const lfsRoute = gitRoute === GIT_ROUTE.FORBIDDEN || gitRoute !== GIT_ROUTE.ORDINARY
    ? ''
    : classifyLfs(request.method, target, request.headers);

  if (gitRoute === GIT_ROUTE.FORBIDDEN) {
    return errorResponse(
      405,
      '这个地址只允许读取。推送请求不会被转发。',
      'Only read-only git requests are allowed; pushes are not proxied.',
      request,
      { allow: 'GET, HEAD, OPTIONS, POST' },
      url,
    );
  }
  if (lfsRoute === LFS_ROUTE.FORBIDDEN) {
    return errorResponse(
      405,
      'LFS 只转发下载。上传请在 GitHub 上直接操作。',
      'Git LFS transfers are download-only here; uploads are refused.',
      request,
      { allow: 'GET, HEAD, OPTIONS, POST' },
      url,
    );
  }

  const git = isGitRoute(gitRoute);
  const lfsBatch = lfsRoute === LFS_ROUTE.BATCH;
  const lfsTransfer = lfsRoute === LFS_ROUTE.TRANSFER;
  const lfs = lfsBatch || lfsTransfer;

  if (!git && !lfsBatch && request.method !== 'GET' && request.method !== 'HEAD') {
    return errorResponse(
      405,
      '只支持下载。发布、推送或修改请在 GitHub 上直接操作。',
      'Only downloads are proxied. Publish on GitHub itself.',
      request,
      { allow: 'GET, HEAD, OPTIONS, POST' },
      url,
    );
  }

  const authHeader = request.headers.get('authorization');
  if (authHeader && !git && !lfsBatch && !acceptsCredentials(target.host)) {
    return errorResponse(
      403,
      '凭据只会发往 github.com 和 api.github.com。',
      'Credentials are only forwarded to github.com, api.github.com and LFS batch requests.',
      request,
      {},
      url,
    );
  }
  if (authHeader && git && !/^Basic [A-Za-z0-9+/]+={0,2}$/i.test(authHeader)) {
    return errorResponse(
      400,
      '私有仓库克隆需要 HTTP Basic 凭据。',
      'Private clones require HTTP Basic credentials.',
      request,
      {},
      url,
    );
  }
  const authenticated = Boolean(authHeader) && (acceptsCredentials(target.host) || lfsBatch);

  const limited = await applyRateLimit(request, env, git || lfs, url);
  if (limited) return limited;

  // The proxy path carries the target's own query for API/tag pages; git and
  // LFS use the proxy query (`service=git-upload-pack`).
  const upstream = new URL(target.url.href);
  if (git) {
    upstream.search = url.search;
  } else if (!target.search) {
    upstream.search = url.search;
  }

  const isRange = request.headers.has('range');
  const policy = cachePolicy(target.host, target.pathname, {
    authenticated,
    git,
    method: request.method,
    range: isRange,
  });

  // HEAD can also read an already-cached GET entry to avoid an upstream RTT,
  // while still never writing HEAD responses into the cache.
  const lookupPolicy = request.method === 'HEAD'
    ? cachePolicy(target.host, target.pathname, { authenticated, git, method: 'GET', range: false })
    : policy;

  const canLookupCache = lookupPolicy.edge > 0 && !git && !lfs && !authenticated && !isRange;
  const edgeCache = canLookupCache ? getEdgeCache() : null;
  const key = canLookupCache
    ? new Request(cacheKey(`${url.origin}/${upstream.href}`), { method: 'GET' })
    : null;

  if (key && edgeCache) {
    const hit = await edgeCache.match(key);
    if (hit) {
      if (matchesConditionals(request, hit)) {
        await hit.body?.cancel().catch(() => {});
        return notModifiedResponse(hit, started);
      }
      const headers = new Headers(hit.headers);
      headers.set('x-proxy-cache', 'HIT');
      headers.set('server-timing', `edge;dur=${Date.now() - started}`);
      if (request.method === 'HEAD') {
        await hit.body?.cancel().catch(() => {});
        return new Response(null, { status: hit.status, headers });
      }
      return new Response(hit.body, { status: hit.status, headers });
    }
  }

  const headers = upstreamHeaders(request.headers, { authenticated, git, lfsBatch });
  const hasBody = request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH';

  let bodyBuffer;
  if (hasBody) {
    try {
      const limit = git ? MAX_GIT_BODY_BYTES : MAX_LFS_BATCH_BYTES;
      bodyBuffer = await readBoundedBody(request, limit);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        return errorResponse(
          413,
          '请求体过大，已被拒绝。',
          error.message,
          request,
          {},
          url,
        );
      }
      return errorResponse(
        400,
        '无法读取请求体。',
        'Failed to read request body.',
        request,
        {},
        url,
      );
    }
  }

  try {
    const upstreamResponse = git
      ? await fetchGit(upstream, request.method, headers, bodyBuffer)
      : await fetchWithRetry(
        upstream,
        {
          method: request.method,
          headers,
          body: hasBody ? bodyBuffer : undefined,
        },
        { retryable: !hasBody },
      );

    if (!git && RETRY_STATUS.has(upstreamResponse.status)) {
      await upstreamResponse.body?.cancel().catch(() => {});
      return errorResponse(
        upstreamResponse.status,
        '上游返回临时错误。稍后重试，或换一个镜像。',
        `Upstream returned temporary status ${upstreamResponse.status}.`,
        request,
        { 'retry-after': '10' },
        url,
      );
    }

    return await finalize(upstreamResponse, {
      request,
      url,
      policy,
      authenticated,
      git,
      lfs,
      isRange,
      key,
      edgeCache,
      extraHosts,
      started,
      ctx,
      upstreamUrl: upstream.href,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return errorResponse(
      502,
      '上游没有响应。稍后重试，或换一个镜像。',
      `Upstream request failed: ${detail}`,
      request,
      { 'retry-after': '10' },
      url,
    );
  }
}

async function readBoundedBody(request, maxBytes) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PayloadTooLargeError(maxBytes);
  }
  if (!request.body) return new ArrayBuffer(0);

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return out.buffer;
}

function matchesConditionals(request, cached) {
  const inm = request.headers.get('if-none-match');
  const etag = cached.headers.get('etag');
  if (inm) {
    if (!etag) return false;
    const normEtag = etag.replace(/^W\//i, '').trim();
    for (const part of inm.split(',')) {
      const token = part.trim();
      if (token === '*' || token.replace(/^W\//i, '').trim() === normEtag) {
        return true;
      }
    }
    return false;
  }

  const ims = request.headers.get('if-modified-since');
  const lm = cached.headers.get('last-modified');
  if (ims && lm) {
    const imsTime = Date.parse(ims);
    const lmTime = Date.parse(lm);
    if (!Number.isNaN(imsTime) && !Number.isNaN(lmTime) && lmTime <= imsTime) {
      return true;
    }
  }
  return false;
}

function notModifiedResponse(cached, started) {
  const headers = new Headers();
  for (const name of [
    'etag',
    'last-modified',
    'cache-control',
    'vary',
    'x-proxy-rule',
    'access-control-allow-origin',
    'access-control-expose-headers',
    'x-content-type-options',
    'referrer-policy',
  ]) {
    const v = cached.headers.get(name);
    if (v) headers.set(name, v);
  }
  headers.set('x-proxy-cache', 'HIT');
  headers.set('server-timing', `edge;dur=${Date.now() - started}`);
  return new Response(null, { status: 304, headers });
}

async function applyRateLimit(request, env, exempt, url) {
  // Missing binding must not take the deployment down: a one-click install has
  // no rate-limit namespace, and git/LFS traffic legitimately bursts.
  if (exempt) return null;
  const limiter = env && env.RATE_LIMITER;
  if (!limiter || typeof limiter.limit !== 'function') return null;
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  try {
    const { success } = await limiter.limit({ key: `relay:${ip}` });
    if (success) return null;
    return errorResponse(
      429,
      '请求过于频繁。等一分钟再试。',
      'Too many requests. Try again in a minute.',
      request,
      { 'retry-after': '60', 'x-proxy-ratelimit': 'limited' },
      url,
    );
  } catch {
    return null;
  }
}

async function fetchWithRetry(url, init, { retryable = true } = {}) {
  const attempts = retryable ? 3 : 1;
  let last;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      // Always use manual redirects so redirectRule() enforces the host
      // allowlist and HTTPS-only policy (never blindly following off-origin).
      const res = await fetch(url.href, { ...init, redirect: 'manual', signal: controller.signal });
      clearTimeout(timer);
      if (!RETRY_STATUS.has(res.status) || attempt === attempts - 1) return res;
      // Release the upstream socket slot before retrying.
      await res.body?.cancel().catch(() => {});
      last = res;
    } catch (error) {
      clearTimeout(timer);
      last = error;
      if (attempt === attempts - 1) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
  }
  if (last instanceof Response) return last;
  throw last instanceof Error ? last : new Error('upstream unavailable');
}

/**
 * git needs manual redirects, timeout protection, and a replayed body; a plain
 * `redirect: 'follow'` would silently drop the POST payload on a 307.
 */
async function fetchGit(url, method, headers, body) {
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    let res;
    try {
      // No `cf` options here: miniflare rejects them, and git responses must
      // never touch the edge cache anyway.
      res = await fetch(current.href, {
        method,
        headers,
        body: method === 'POST' ? body : null,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!REDIRECT_STATUS.has(res.status)) return res;

    const location = res.headers.get('location');
    if (!location) return res;
    const next = new URL(location, current);
    if (next.protocol !== 'https:' || next.hostname !== current.hostname) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`git upstream redirected off-origin to ${next.hostname}`);
    }
    // 303 and 301/302 after a POST would drop the request body; git never
    // legitimately needs that, so treat it as an error rather than a silent 200.
    if (method === 'POST' && res.status !== 307 && res.status !== 308) {
      await res.body?.cancel().catch(() => {});
      throw new Error('git upstream redirected a POST that cannot be replayed');
    }
    await res.body?.cancel().catch(() => {});
    current = next;
  }
  throw new Error('git upstream exceeded the redirect limit');
}

async function finalize(response, state) {
  const { request, git, extraHosts, started, upstreamUrl } = state;
  const location = REDIRECT_STATUS.has(response.status) ? response.headers.get('location') : null;

  if (location && !git) {
    const resolveKind = (h) => hostKind(h, extraHosts);
    const decision = redirectRule(location, { hostKind: resolveKind, baseUrl: upstreamUrl });
    if (decision.action === REDIRECT.REWRITE) {
      await response.body?.cancel().catch(() => {});
      // Relative path form keeps the client on the relay for the next hop.
      const targetPath = decision.url ? `/${decision.url.href}` : '/';
      return new Response(null, {
        status: response.status === 301 || response.status === 307 || response.status === 308
          ? response.status
          : 302,
        headers: {
          location: targetPath,
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
          'x-proxy-rule': 'redirect',
          'x-proxy-cache': 'BYPASS',
          'server-timing': `edge;dur=${Date.now() - started}`,
        },
      });
    }
    if (decision.action === REDIRECT.PASS) {
      return passRedirect(response, started);
    }
    // FOLLOW: the signed asset is fetched here and streamed to the client, so
    // the signature never reaches the address bar and the client spends one
    // round trip instead of two.
    const signed = await followSigned(response, request, upstreamUrl, resolveKind);
    if (REDIRECT_STATUS.has(signed.status)) {
      return passRedirect(signed, started);
    }
    return finish(signed, state);
  }

  return finish(response, state);
}

function passRedirect(response, started) {
  const headers = new Headers(response.headers);
  headers.delete('set-cookie');
  headers.set('cache-control', 'no-store');
  headers.set('x-proxy-rule', 'redirect');
  headers.set('x-proxy-cache', 'BYPASS');
  headers.set('server-timing', `edge;dur=${Date.now() - started}`);
  return new Response(response.body, { status: response.status, headers });
}

/** A Location on an asset host is fetched inside the Worker without leaking credentials. */
async function followSigned(response, request, initialUrl, resolveKind) {
  let current = response;
  let currentUrl = initialUrl;
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
  const assetHeaders = upstreamHeaders(request.headers, {});

  for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
    if (!REDIRECT_STATUS.has(current.status)) return current;
    const location = current.headers.get('location');
    if (!location) return current;
    const decision = redirectRule(location, { hostKind: resolveKind, baseUrl: currentUrl });
    if (decision.action !== REDIRECT.FOLLOW || !decision.url) return current;

    await current.body?.cancel().catch(() => {});
    currentUrl = decision.url.href;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      current = await fetch(currentUrl, {
        method,
        headers: assetHeaders,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return current;
}

async function finish(response, state) {
  const { request, policy, authenticated, git, lfs, isRange, key, edgeCache, started, ctx } = state;
  const headers = downstreamHeaders(response.headers, {
    policy,
    immutable: policy.label === 'immutable',
    status: response.status,
  });

  const cacheable = !git && !lfs &&
    isCacheable(
      {
        method: request.method,
        authenticated,
        git,
        range: isRange,
      },
      response,
      policy,
    );

  headers.set('x-proxy-cache', cacheable ? 'MISS' : 'BYPASS');
  headers.set('server-timing', `edge;dur=${Date.now() - started}`);

  if (git || lfs) {
    headers.set('cache-control', 'no-store');
    headers.set('x-proxy-rule', git ? 'git' : 'lfs');
    headers.delete('set-cookie');
    headers.set('access-control-expose-headers', 'X-Proxy-Cache,X-Proxy-Rule');
  }

  const out = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });

  if (cacheable && key && edgeCache && ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(edgeCache.put(key, out.clone()).catch(() => {}));
  }
  return out;
}
