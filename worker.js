// Entry point. Routing is a hand-rolled table on purpose: a framework would
// cost ~8 KB gzipped and 2.6x the dispatch time to save these branches.

import { parsePastedUrl, HOSTS } from './src/target.js';
import { handleProxy, statsSnapshot, isInvalidTargetResponse } from './src/proxy.js';
import { renderHomepage } from './src/home.js';
import {
  HEADLINE, HOST_TABLE, PREFIX_TABLE, VARIABLES, LEAD, WORDMARK, ERRORS,
} from './src/home-copy.js';
import { readSettings, parseInlineConfig, isBlockedUa, NGINX_PAGE } from './src/config.js';
import faviconIcoBase64 from './assets/favicon.ico';

// Paste-time configuration. A one-file deployment has no bindings, so settings
// live in this string:
//
//   const INLINE_CONFIG = `MASK=nginx`;   // or `BLOCK_UA=netcraft,curl`
//
// Wrangler deployments should use [vars] instead; env wins over this string.
const INLINE_CONFIG = '';
const PARSED_INLINE = parseInlineConfig(INLINE_CONFIG);

const MASK_TIMEOUT_MS = 10000;
const MASK_STRIP_HEADERS = Object.freeze([
  'set-cookie',
  'clear-site-data',
  'connection',
  'keep-alive',
  'proxy-connection',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
<rect width="32" height="32" fill="#14161b"/>
<rect x="6" y="13" width="12" height="6" fill="#ffd43b"/>
<rect x="20" y="13" width="6" height="6" fill="#ecedea"/>
</svg>`;

const BUILTIN_HOSTS = Object.keys(HOSTS);

function decodeBase64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// Fast non-cryptographic FNV-1a 32-bit hash for static asset / homepage ETags.
function weakEtag(input) {
  let hash = 0x811c9dc5;
  if (typeof input === 'string') {
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  } else {
    for (let i = 0; i < input.length; i++) {
      hash ^= input[i];
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return `W/"${(hash >>> 0).toString(16)}"`;
}

function etagMatches(request, etag) {
  const inm = request.headers.get('if-none-match');
  if (!inm) return false;
  const target = etag.replace(/^W\//i, '');
  for (const part of inm.split(',')) {
    const token = part.trim();
    if (token === '*' || token.replace(/^W\//i, '') === target) return true;
  }
  return false;
}

const FAVICON_ICO_BYTES = decodeBase64(faviconIcoBase64);
const FAVICON_ICO_ETAG = weakEtag(FAVICON_ICO_BYTES);
const FAVICON_SVG_ETAG = weakEtag(FAVICON_SVG);

const settingsCache = new WeakMap();
const defaultSettings = readSettings({}, PARSED_INLINE);
const homepageCache = new Map();

function settingsFor(env) {
  if (!env || typeof env !== 'object') return defaultSettings;
  const cached = settingsCache.get(env);
  if (cached) return cached;
  const fresh = readSettings(env, PARSED_INLINE);
  settingsCache.set(env, fresh);
  return fresh;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const settings = settingsFor(env);
    const isRead = request.method === 'GET' || request.method === 'HEAD';

    // Crawlers we were told to keep out get the mask page, never a proxy.
    if (isBlockedUa(request, settings)) {
      return maskPage(settings, request);
    }

    if (isRead) {
      if (url.pathname === '/health') return health(request, settings);

      const isRoot = url.pathname === '/' || url.pathname === '/index.html';

      // Homepage form target: `/?q=<github url>` -> 301 to the proxied path.
      // Scoped strictly to `/` / `/index.html` in relay mode so proxy paths
      // with `?q=` (e.g. GitHub Search API) pass straight through.
      if (isRoot) {
        if (settings.mode !== 'relay') return maskPage(settings, request);
        const pasted = url.searchParams.get('q') ?? url.searchParams.get('url');
        if (pasted !== null) {
          const parsed = parsePastedUrl(pasted, { extraHosts: settings.allowHostSet });
          if (!parsed.ok) {
            const [zh, en] = ERRORS[parsed.reason] || ERRORS['bad-url'];
            return new Response(request.method === 'HEAD' ? null : `${zh}\n${en}\n`, {
              status: 400,
              headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
            });
          }
          return Response.redirect(`${url.origin}/${parsed.target}`, 301);
        }
        return homepage(request, settings);
      }

      if (url.pathname === '/stats') {
        if (settings.mode !== 'relay') return maskPage(settings, request);
        return stats(request, settings);
      }

      if (url.pathname === '/favicon.ico') {
        if (settings.mode !== 'relay') return maskPage(settings, request);
        return staticIcon(request, FAVICON_ICO_BYTES, 'image/x-icon', FAVICON_ICO_ETAG);
      }

      if (url.pathname === '/favicon.svg') {
        if (settings.mode !== 'relay') return maskPage(settings, request);
        return staticIcon(request, FAVICON_SVG, 'image/svg+xml; charset=utf-8', FAVICON_SVG_ETAG);
      }

      if (url.pathname === '/robots.txt') {
        if (settings.mode !== 'relay') return maskPage(settings, request);
        return new Response(request.method === 'HEAD' ? null : 'User-agent: *\nDisallow: /\n', {
          headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=86400' },
        });
      }
    }

    const response = await handleProxy(request, env, ctx, { url, settings });
    if (isRead && isInvalidTargetResponse(response)) {
      // A GET/HEAD 400 caused by target parsing is a navigation mistake;
      // genuine upstream 400s and auth 400s reach the client verbatim.
      if (settings.mode !== 'relay') return maskPage(settings, request);
      return guidance(request, url.origin, settings.allowHosts);
    }
    return response;
  },
};

function staticIcon(request, payload, contentType, etag) {
  const headers = {
    'content-type': contentType,
    'cache-control': 'public, max-age=604800, immutable',
    etag,
    'x-content-type-options': 'nosniff',
  };
  if (etagMatches(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === 'HEAD' ? null : payload, { headers });
}

function health(request, settings) {
  const headers = {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (settings.mode === 'relay') {
    headers['x-proxy-health'] = 'ok';
  }
  return new Response(request.method === 'HEAD' ? null : 'ok\n', { headers });
}

function stats(request, settings) {
  const body = request.method === 'HEAD'
    ? null
    : JSON.stringify(
      {
        ...statsSnapshot(),
        mode: settings.mode,
        rateLimit: settings.rateLimit,
        blockUa: settings.blockUa.length,
      },
      null,
      2,
    );
  return new Response(body, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

async function maskPage(settings, request) {
  if (settings.mode === 'redirect' && settings.redirectTo) {
    return Response.redirect(settings.redirectTo, 302);
  }
  if (settings.maskNginx) {
    return new Response(request.method === 'HEAD' ? null : NGINX_PAGE, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=3600',
      },
    });
  }
  if (settings.mode === 'mask' && settings.maskUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MASK_TIMEOUT_MS);
    try {
      const res = await fetch(settings.maskUrl, {
        method: request.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: { 'user-agent': request.headers.get('user-agent') || '' },
        signal: controller.signal,
      });
      const headers = new Headers(res.headers);
      for (let i = 0; i < MASK_STRIP_HEADERS.length; i++) headers.delete(MASK_STRIP_HEADERS[i]);
      if (request.method === 'HEAD') {
        await res.body?.cancel().catch(() => {});
        return new Response(null, { status: res.status, headers });
      }
      return new Response(res.body, { status: res.status, headers });
    } catch {
      return new Response(request.method === 'HEAD' ? null : 'upstream unavailable\n', { status: 502 });
    } finally {
      clearTimeout(timer);
    }
  }
  return new Response(request.method === 'HEAD' ? null : 'not found\n', { status: 404 });
}

function cachedHomepage(settings) {
  const key = `${settings.rateLimit ? '1' : '0'}:${settings.allowHostsKey}`;
  let entry = homepageCache.get(key);
  if (!entry) {
    const hosts = settings.allowHosts.length
      ? [...BUILTIN_HOSTS, ...settings.allowHosts]
      : BUILTIN_HOSTS;
    const html = renderHomepage({
      headline: HEADLINE,
      lead: LEAD,
      wordmark: WORDMARK,
      hostTable: HOST_TABLE,
      prefixTable: PREFIX_TABLE,
      variables: VARIABLES,
      hosts,
      rateLimit: settings.rateLimit,
    });
    entry = { html, etag: weakEtag(html) };
    // Bound cache size against synthetic test envs with arbitrary ALLOW_HOSTS.
    if (homepageCache.size >= 16) homepageCache.clear();
    homepageCache.set(key, entry);
  }
  return entry;
}

function homepage(request, settings) {
  const { html, etag } = cachedHomepage(settings);
  const headers = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'public, max-age=1800, s-maxage=3600',
    etag,
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; font-src data:; base-uri 'none'; form-action 'self'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  };
  if (etagMatches(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === 'HEAD' ? null : html, { headers });
}

function guidance(request, origin, allowHosts = []) {
  const allHosts = allowHosts.length ? [...BUILTIN_HOSTS, ...allowHosts] : BUILTIN_HOSTS;
  const hosts = allHosts
    .map((host) => `  ${origin}/https://${host}/...`)
    .join('\n');
  const prefixes = ['gh', 'raw', 'api', 'lfs'].map((p) => `  ${origin}/${p}/...`).join('\n');
  const body = request.method === 'HEAD'
    ? null
    : `这个路径不是代理地址。\n\n完整写法：\n${hosts}\n\n短写法：\n${prefixes}\n\nThis path is not a proxy target. Append a full GitHub URL.\n`;
  return new Response(body, {
    status: 400,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}
