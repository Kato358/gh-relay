// Cache policy. The rule is content-addressed, never date-addressed: a path is
// either immutable (SHA, fixed semver tag, release asset) or mutable (branch
// ref, rolling tag), and the decision is made from the path itself.

const IMMUTABLE = 'immutable';
const REFRESH = 'refresh';
const STANDARD = 'standard';
const API = 'api';
const BYPASS = 'bypass';

export const POLICIES = Object.freeze({
  immutable: Object.freeze({ edge: 31536000, browser: 31536000, swr: 0, label: IMMUTABLE }),
  refresh: Object.freeze({ edge: 60, browser: 0, swr: 600, label: REFRESH }),
  standard: Object.freeze({ edge: 3600, browser: 600, swr: 21600, label: STANDARD }),
  api: Object.freeze({ edge: 120, browser: 0, swr: 60, label: API }),
  bypass: Object.freeze({ edge: 0, browser: 0, swr: 0, label: BYPASS }),
});

const SHA = /^[0-9a-f]{40}$/i;
const SHORT_SHA = /^[0-9a-f]{7,39}$/i;
// Require at least major.minor (e.g. v1.0, 2.3.4) so rolling major tags like
// `v1` or year branches like `2026` are not locked in cache for a year.
const TAG = /^v?\d+\.\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/;
const ROLLING_SUFFIX = /(?:^|[-+_.])(?:latest|nightly|snapshot|edge|canary|dev)(?:[-+_.\d]*$)/i;
const MUTABLE_REF = /^(?:master|main|develop|dev|trunk|head|latest|nightly|snapshot|edge|canary)$/i;

const CODELOAD_RE = /^\/[^/]+\/[^/]+\/(?:tar\.gz|zip|legacy\.(?:tar\.gz|zip))\/(.+)$/;
const CODELOAD_SHA_RE = /^(?:sha|commit)\//i;
const RELEASE_RE = /^\/[^/]+\/[^/]+\/releases\/download\/([^/]+)\//;
const ARCHIVE_REFS_RE = /^\/[^/]+\/[^/]+\/archive\/refs\/(tags|heads|pull)\/(.+)$/;
const ARCHIVE_PLAIN_RE = /^\/[^/]+\/[^/]+\/archive\/(.+)$/;
const ARCHIVE_EXT_RE = /\.(?:zip|tar\.gz|tgz)$/i;

/**
 * @param {string} ref
 */
function isImmutableRef(ref) {
  if (SHA.test(ref)) return true;
  if (!TAG.test(ref)) return false;
  return !ROLLING_SUFFIX.test(ref);
}

/**
 * Classify a ref slice from raw/media paths, supporting both legacy
 * `/<ref>/...` and canonical `/refs/(heads|tags)/<name>/...`.
 *
 * @param {string[]} parts
 * @param {number} refIndex
 */
function classifyRefParts(parts, refIndex) {
  const ref = parts[refIndex] || '';
  if (ref === 'refs') {
    const kind = parts[refIndex + 1] || '';
    const name = parts[refIndex + 2] || '';
    if (kind === 'heads' || kind === 'pull') return POLICIES.refresh;
    if (kind === 'tags') return isImmutableRef(name) ? POLICIES.immutable : POLICIES.refresh;
    return POLICIES.refresh;
  }
  if (isImmutableRef(ref)) return POLICIES.immutable;
  if (MUTABLE_REF.test(ref) || SHORT_SHA.test(ref)) return POLICIES.refresh;
  return POLICIES.standard;
}

/**
 * Classify a target path into a cache policy.
 *
 * @param {string} hostname
 * @param {string} pathname
 * @param {{authenticated?: boolean, git?: boolean, method?: string, range?: boolean}} [ctx]
 * @returns {{edge: number, browser: number, swr: number, label: string}}
 */
export function cachePolicy(hostname, pathname, ctx = {}) {
  if (ctx.git || ctx.method === 'HEAD' || ctx.authenticated || ctx.range) {
    return POLICIES.bypass;
  }
  const p = String(pathname || '/');

  // Codeload archives: /owner/repo/(tar.gz|zip)/refs/tags/<tag> is immutable
  // when the tag is pinned; /refs/heads/<branch> is ALWAYS mutable even if
  // named `v1.0.0`.
  if (hostname === 'codeload.github.com') {
    const m = CODELOAD_RE.exec(p);
    if (m) {
      const spec = m[1];
      if (spec.startsWith('refs/heads/') || spec.startsWith('refs/pull/')) {
        return POLICIES.refresh;
      }
      if (spec.startsWith('refs/tags/')) {
        const tag = spec.slice('refs/tags/'.length);
        return isImmutableRef(tag) ? POLICIES.immutable : POLICIES.refresh;
      }
      if (CODELOAD_SHA_RE.test(spec)) return POLICIES.immutable;
      const tail = spec.split('/').pop() || '';
      return isImmutableRef(tail) ? POLICIES.immutable : POLICIES.refresh;
    }
    return POLICIES.standard;
  }

  // Raw files: /owner/repo/<ref>/path or /owner/repo/refs/heads/<branch>/path.
  if (hostname === 'raw.githubusercontent.com') {
    const parts = p.split('/').filter(Boolean);
    return classifyRefParts(parts, 2);
  }

  // Media files: /media/owner/repo/<ref>/path (leading `media` segment).
  if (hostname === 'media.githubusercontent.com') {
    const parts = p.split('/').filter(Boolean);
    const refIndex = parts[0] === 'media' ? 3 : 2;
    return classifyRefParts(parts, refIndex);
  }

  // Release assets: /owner/repo/releases/download/<tag>/<file>.
  const release = RELEASE_RE.exec(p);
  if (release) {
    return isImmutableRef(release[1]) ? POLICIES.immutable : POLICIES.refresh;
  }

  // Source archives: /owner/repo/archive/refs/(tags|heads|pull)/<ref>.zip|.tar.gz
  const archiveRefs = ARCHIVE_REFS_RE.exec(p);
  if (archiveRefs) {
    const kind = archiveRefs[1];
    if (kind === 'heads' || kind === 'pull') return POLICIES.refresh;
    const tail = (archiveRefs[2] || '').replace(ARCHIVE_EXT_RE, '');
    return isImmutableRef(tail) ? POLICIES.immutable : POLICIES.refresh;
  }
  const archivePlain = ARCHIVE_PLAIN_RE.exec(p);
  if (archivePlain) {
    const tail = (archivePlain[1] || '').replace(ARCHIVE_EXT_RE, '');
    return isImmutableRef(tail) ? POLICIES.immutable : POLICIES.refresh;
  }

  // Anonymous API responses are cached 120s at the edge (browser revalidates)
  // to absorb GitHub's 60 req/hr unauthenticated rate limit. Authenticated API
  // requests return POLICIES.bypass above.
  if (hostname === 'api.github.com') {
    return POLICIES.api;
  }

  if (p.includes('/tags') || p.includes('/releases/latest')) return POLICIES.refresh;

  return POLICIES.standard;
}

const STRIP_RESPONSE = Object.freeze([
  'set-cookie',
  'clear-site-data',
  'content-security-policy',
  'content-security-policy-report-only',
  'cdn-cache-control',
  'cloudflare-cdn-cache-control',
  'expires',
  'pragma',
  'age',
  'connection',
  'keep-alive',
  'proxy-connection',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-github-request-id',
]);

const PASS_REQUEST = Object.freeze([
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'user-agent',
  'accept',
  'accept-language',
]);

/**
 * Build upstream request headers. Only a fixed allowlist survives; everything
 * else (cookies, client IP, hop-by-hop) is dropped so nothing leaks upstream
 * and nothing poisons the shared cache.
 *
 * @param {Headers} incoming
 * @param {{authenticated?: boolean, git?: boolean, lfsBatch?: boolean}} [opts]
 * @returns {Headers}
 */
export function upstreamHeaders(incoming, opts = {}) {
  const out = new Headers();
  for (let i = 0; i < PASS_REQUEST.length; i++) {
    const name = PASS_REQUEST[i];
    const value = incoming.get(name);
    if (value) out.set(name, value);
  }
  if (!out.has('accept')) out.set('accept', '*/*');
  // Ask for identity so the edge cache holds one representation per URL. The
  // browser negotiates compression with Cloudflare, not with GitHub.
  out.set('accept-encoding', 'identity');

  if (opts.git) {
    // git compresses large upload-pack request bodies (`Content-Encoding: gzip`).
    // The body is replayed byte-for-byte, so the encoding header must survive;
    // dropping it makes GitHub's packfile parser fail with a 400.
    for (const name of ['git-protocol', 'content-type', 'accept', 'content-encoding']) {
      const value = incoming.get(name);
      if (value) out.set(name, value);
    }
  } else if (opts.lfsBatch) {
    // LFS batch POST requires `Content-Type: application/vnd.git-lfs+json`.
    for (const name of ['content-type', 'content-encoding']) {
      const value = incoming.get(name);
      if (value) out.set(name, value);
    }
  }
  if (opts.authenticated) {
    const auth = incoming.get('authorization');
    if (auth) out.set('authorization', auth);
  }
  return out;
}

/**
 * Build client-facing response headers.
 *
 * @param {Headers} upstream
 * @param {{policy: {edge: number, browser: number, swr: number, label: string}, immutable: boolean, status?: number}} opts
 * @returns {Headers}
 */
export function downstreamHeaders(upstream, opts) {
  const out = new Headers(upstream);
  for (let i = 0; i < STRIP_RESPONSE.length; i++) out.delete(STRIP_RESPONSE[i]);

  const { policy } = opts;
  const status = opts.status ?? 200;
  let cacheControl;
  // Never emit long-lived or immutable cache headers on error or partial
  // responses (e.g. upstream 404/502/206/302).
  if (status !== 200 || policy.label === BYPASS) {
    cacheControl = 'no-store';
  } else if (policy.edge === 0) {
    cacheControl = 'no-cache';
  } else {
    const parts = ['public', `max-age=${policy.browser}`, `s-maxage=${policy.edge}`];
    if (opts.immutable) parts.push('immutable');
    if (policy.swr) parts.push(`stale-while-revalidate=${policy.swr}`);
    cacheControl = parts.join(', ');
  }
  out.set('cache-control', cacheControl);

  const vary = new Set(['accept-encoding']);
  const upstreamVary = upstream.get('vary');
  if (upstreamVary) {
    for (const v of upstreamVary.split(',')) {
      const name = v.trim().toLowerCase();
      if (name && name !== '*') vary.add(name);
    }
  }
  out.set('vary', [...vary].join(', '));

  out.set('access-control-allow-origin', '*');
  out.set('access-control-expose-headers', '*');
  out.set('x-content-type-options', 'nosniff');
  out.set('referrer-policy', 'no-referrer');
  out.set('x-proxy-rule', policy.label);
  return out;
}

/**
 * Whether a request/response pair may be written to the edge cache.
 *
 * @param {{method: string, authenticated: boolean, git: boolean, range: boolean}} req
 * @param {Response} res
 * @param {{edge: number}} policy
 */
export function isCacheable(req, res, policy) {
  if (req.method !== 'GET') return false;
  if (req.git || req.authenticated || req.range) return false;
  if (policy.edge <= 0) return false;
  if (res.status !== 200) return false;
  if (res.headers.has('set-cookie')) return false;
  if (res.headers.get('cache-control')?.includes('no-store')) return false;
  return true;
}

/**
 * Cache key: the canonical proxy URL plus the encoding we negotiated
 * (`identity`), never a date. Two requests for the same bytes on different
 * days or via different prefixes (`/raw/...` vs `/https://raw...`) share an entry.
 *
 * @param {string} url
 */
export function cacheKey(url) {
  const u = new URL(url);
  u.searchParams.set('__enc', 'identity');
  return u.toString();
}
