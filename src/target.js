// Target parsing: turn a request path into a validated upstream URL.
// Pure functions only — no fetch, no per-request global mutations.

import { normalizeAllowedHost } from './config.js';

/** Hosts a user may paste. Entry hosts return GitHub pages, asset hosts serve files. */
export const HOSTS = Object.freeze({
  'github.com': 'entry',
  'api.github.com': 'api',
  'raw.githubusercontent.com': 'asset',
  'gist.githubusercontent.com': 'asset',
  'gist.github.com': 'entry',
  'codeload.github.com': 'asset',
  'media.githubusercontent.com': 'asset',
  'release-assets.githubusercontent.com': 'asset',
  'objects.githubusercontent.com': 'asset',
  'github-releases.githubusercontent.com': 'asset',
  'github.githubassets.com': 'asset',
});

/** O(1), prototype-safe lookup map for built-in hosts. */
const HOST_MAP = new Map(Object.entries(HOSTS));

/** Hosts that may receive the caller's Authorization header. */
const CREDENTIAL_HOSTS = new Set(['github.com', 'api.github.com']);

/**
 * Route prefixes that pin a host, so `/raw/owner/repo/main/a.js` and
 * `/gh/github.com/...` work next to the canonical `/<full-url>` form.
 */
export const PREFIX_HOSTS = Object.freeze({
  gh: 'github.com',
  raw: 'raw.githubusercontent.com',
  api: 'api.github.com',
  lfs: 'media.githubusercontent.com',
});

export const MAX_PATH_LENGTH = 4096;

const PREFIX_RE = /^\/(gh|raw|api|lfs)\/(?=\S)/i;
const LEADING_SLASHES_RE = /^\/+/;
const SCHEME_ANY_RE = /^https?:/i;
const SCHEME_COLLAPSE_RE = /^(https?):\/*/i;
const SCHEME_UPGRADE_RE = /^(?:https?):\/+/i;
const SCHEME_FULL_RE = /^https?:\/\//i;
const HTTP_ONLY_RE = /^http:/i;
const HTTPS_FULL_RE = /^https:\/\//i;

// Legacy fallback set for callers/tests invoking `registerHosts()` directly.
// The Worker itself passes request-scoped `settings.allowHostSet` to avoid
// cross-environment state leaks within an isolate.
const registeredExtraHosts = new Set();

/**
 * Strip a known route prefix and resolve the host it pins.
 *
 * @param {string} path request pathname
 * @returns {{path: string, host: string|null}}
 */
export function applyPrefix(path) {
  const value = String(path || '');
  const match = PREFIX_RE.exec(value);
  if (!match) return { path: value, host: null };
  const rest = value.slice(match[0].length);
  return { path: '/' + rest, host: PREFIX_HOSTS[match[1].toLowerCase()] };
}

/**
 * @param {string} hostname
 * @param {Set<string>|string[]|null} [extraHosts] per-request ALLOW_HOSTS set
 * @returns {'entry'|'api'|'asset'|null}
 */
export function hostKind(hostname, extraHosts = null) {
  const h = String(hostname || '').toLowerCase();
  if (!h) return null;
  const builtIn = HOST_MAP.get(h);
  if (builtIn) return builtIn;
  // ALLOW_HOSTS entries are treated as asset hosts: they serve bytes, never
  // GitHub pages, and never receive credentials.
  if (extraHosts) {
    if (extraHosts instanceof Set ? extraHosts.has(h) : extraHosts.includes(h)) {
      return 'asset';
    }
    return null;
  }
  if (registeredExtraHosts.has(h)) return 'asset';
  return null;
}

/**
 * Legacy helper for standalone callers/tests that do not pass per-request extraHosts.
 * @param {string[]} hosts lowercase hostnames
 */
export function registerHosts(hosts) {
  for (const host of hosts || []) {
    const h = normalizeAllowedHost(host);
    if (h) registeredExtraHosts.add(h);
  }
  return registeredExtraHosts.size;
}

/** Clear any hosts added via `registerHosts` (useful in tests). */
export function clearRegisteredHosts() {
  registeredExtraHosts.clear();
}

/**
 * @param {string} hostname
 * @returns {boolean}
 */
export function acceptsCredentials(hostname) {
  return CREDENTIAL_HOSTS.has(String(hostname || '').toLowerCase());
}

/** True when the caller already wrote `host/path` or `http(s)://host/path`. */
function authoredHost(rest, extraHosts) {
  if (SCHEME_FULL_RE.test(rest)) return true;
  const slash = rest.indexOf('/');
  if (slash <= 0) return false;
  return Boolean(hostKind(rest.slice(0, slash), extraHosts));
}

/**
 * Cloudflare collapses `//` inside paths and the platform may strip a scheme
 * separator, so `/https://github.com/x` can arrive as `/https:/github.com/x`.
 * @param {string} path
 */
export function normalizePath(path) {
  const rest = String(path || '').replace(LEADING_SLASHES_RE, '');
  if (!SCHEME_ANY_RE.test(rest)) return rest;
  // Keep the scheme the caller wrote so `http:` is rejected, not silently
  // upgraded, and collapse Cloudflare's `//` trimming to exactly `//`.
  return rest.replace(SCHEME_COLLAPSE_RE, (_, scheme) => `${scheme.toLowerCase()}://`);
}

/**
 * Parse a proxied path into an upstream target.
 * Accepts two forms: `/https://host/...` and `/host/...`.
 *
 * @param {string} path request pathname (no query)
 * @param {{host?: string|null, extraHosts?: Set<string>|string[]|null}} [options]
 * @returns {{ok: true, url: URL, host: string, kind: 'entry'|'api'|'asset', pathname: string, search: string}
 *          | {ok: false, reason: 'empty'|'too-long'|'bad-url'|'unsupported-host'|'userinfo'|'insecure'|'bad-port'}}
 */
export function parseTarget(path, options = {}) {
  if (typeof path !== 'string' || path.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (path.length > MAX_PATH_LENGTH) {
    return { ok: false, reason: 'too-long' };
  }

  const extraHosts = options.extraHosts ?? null;
  let rest = normalizePath(path);
  if (!rest) return { ok: false, reason: 'empty' };
  if (options.host) {
    // `/raw/owner/repo/main/a.js` -> `raw.githubusercontent.com/owner/repo/main/a.js`.
    // A pinned prefix never rewrites a host the caller already wrote in full.
    if (!authoredHost(rest, extraHosts)) rest = `${options.host}/${rest}`;
  }
  // Check the scheme before any repair: prepending `https://` to `http://host`
  // would otherwise produce `https://http://host` and report the wrong reason.
  if (HTTP_ONLY_RE.test(rest)) return { ok: false, reason: 'insecure' };
  if (!HTTPS_FULL_RE.test(rest)) rest = 'https://' + rest;

  let url;
  try {
    url = new URL(rest);
  } catch {
    return { ok: false, reason: 'bad-url' };
  }

  // Order matters: `http://user:pass@host` must report `insecure`, not a
  // credential error the caller cannot act on.
  if (url.protocol !== 'https:') return { ok: false, reason: 'insecure' };
  if (url.port) return { ok: false, reason: 'bad-port' };
  // Reject credentials outright: a proxy that accepts `user:pass@` leaks them
  // into logs and into the upstream request line.
  if (url.username || url.password) return { ok: false, reason: 'userinfo' };

  const kind = hostKind(url.hostname, extraHosts);
  if (!kind) return { ok: false, reason: 'unsupported-host' };
  if (!url.pathname || url.pathname === '/') {
    return { ok: false, reason: 'unsupported-host' };
  }
  if (url.hash) url.hash = '';

  return {
    ok: true,
    url,
    host: url.hostname.toLowerCase(),
    kind,
    pathname: url.pathname,
    search: url.search,
  };
}

/**
 * Parse a value pasted into the homepage box (query `?q=` or `?url=`).
 * Bare `owner/repo` is deliberately not accepted: it collides with `/` routes
 * such as `/favicon.ico` and `/robots.txt` and silently proxies 404s upstream.
 *
 * @param {string} value
 * @param {{extraHosts?: Set<string>|string[]|null}} [options]
 * @returns {{ok: true, target: string}|{ok: false, reason: string}}
 */
export function parsePastedUrl(value, options = {}) {
  const raw = String(value || '').trim();
  if (!raw) return { ok: false, reason: 'empty' };
  if (raw.length > MAX_PATH_LENGTH) return { ok: false, reason: 'too-long' };

  const extraHosts = options.extraHosts ?? null;

  // Support short prefixes like `/raw/owner/repo/main/a.js` when pasted.
  const prefixed = raw.startsWith('/') ? applyPrefix(raw) : { path: raw, host: null };
  let rest = prefixed.host
    ? `${prefixed.host}${prefixed.path}`
    : raw.replace(SCHEME_UPGRADE_RE, 'https://');

  if (!HTTPS_FULL_RE.test(rest)) rest = 'https://' + rest.replace(LEADING_SLASHES_RE, '');

  let url;
  try {
    url = new URL(rest);
  } catch {
    return { ok: false, reason: 'bad-url' };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'insecure' };
  if (url.port) return { ok: false, reason: 'bad-port' };
  if (url.username || url.password) return { ok: false, reason: 'userinfo' };
  if (!hostKind(url.hostname, extraHosts)) return { ok: false, reason: 'unsupported-host' };
  if (!url.pathname || url.pathname === '/') return { ok: false, reason: 'missing-path' };

  url.hash = '';
  return { ok: true, target: url.href };
}

export const REASON_MESSAGES = Object.freeze({
  empty: '没有地址可以处理。粘贴一个 GitHub 链接。',
  'too-long': '地址太长了，超过 4096 个字符。',
  'bad-url': '这个地址无法解析。检查是否少了协议或域名拼写有误。',
  'missing-path': '请粘贴完整的文件或仓库路径，而不仅是域名。',
  'unsupported-host': '这个主机不在支持范围内。',
  userinfo: '地址里不能包含用户名或密码。',
  insecure: '只支持 https 地址。',
  'bad-port': '地址里不能指定端口。',
});
