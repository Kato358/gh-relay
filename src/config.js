// Runtime settings. Everything is optional: with no variables and no bindings
// the Worker still serves files, and the homepage says so instead of failing.

/**
 * @typedef {Object} Settings
 * @property {'relay'|'mask'|'redirect'} mode
 * @property {string} maskUrl              page served for non-proxy paths in mask mode
 * @property {boolean} maskNginx           true when MASK=nginx
 * @property {string} redirectTo           target for `MASK302`
 * @property {string[]} blockUa            substrings (lowercase) that get the mask page
 * @property {boolean} rateLimit           RATE_LIMITER binding present
 * @property {string[]} allowHosts         validated extra hosts (sorted, deduplicated)
 * @property {Set<string>} allowHostSet    O(1) lookup set for extra hosts
 * @property {string} allowHostsKey        stable cache key for allowHosts
 */

const UA_LIMIT = 64;
const IPV4_RE = /^\d+(?:\.\d+){3}$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Validate an admin-supplied hostname for `ALLOW_HOSTS`.
 * Rejects IPv4 literals, bare labels (e.g. `localhost`), prototype keys, and
 * malformed DNS labels.
 *
 * @param {string} value
 * @returns {string|null} normalized lowercase hostname or null
 */
export function normalizeAllowedHost(value) {
  const h = String(value || '').toLowerCase().trim();
  if (!h || h.length > 253) return null;
  if (IPV4_RE.test(h) || !HOSTNAME_RE.test(h)) return null;
  return h;
}

function isValidHttpUrl(value) {
  if (!value || !/^https?:\/\//i.test(value)) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Parse `NAME=value` pairs pasted into the Worker editor. A one-file deployment
 * cannot mount a KV binding, so this is the only way to configure it there.
 *
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function parseInlineConfig(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().toUpperCase();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key) out[key] = value;
  }
  return out;
}

/**
 * @param {{[key: string]: unknown}} env
 * @param {Record<string, string>} [inline] values from INLINE_CONFIG
 * @returns {Settings}
 */
export function readSettings(env, inline = {}) {
  const e = env || {};
  const get = (name) => {
    const raw = e[name] ?? inline[name];
    return raw === undefined || raw === null ? '' : String(raw).trim();
  };

  const mask = get('MASK');
  const redirectTo = get('MASK302') || get('URL302');

  let mode = 'relay';
  let maskNginx = false;
  let maskUrl = '';
  let resolvedRedirect = '';

  if (isValidHttpUrl(redirectTo)) {
    mode = 'redirect';
    resolvedRedirect = redirectTo;
  } else if (mask.toLowerCase() === 'nginx') {
    mode = 'mask';
    maskNginx = true;
  } else if (isValidHttpUrl(mask)) {
    mode = 'mask';
    maskUrl = mask;
  }

  // Commas and/or whitespace separate entries; values may contain `/` and `-`
  // (e.g. `AhrefsBot`, `git/`), so only those two characters split.
  const blockUa = get('BLOCK_UA')
    .split(/[,\s]+/)
    .map((v) => v.toLowerCase())
    .filter(Boolean)
    .slice(0, UA_LIMIT);

  const allowHostSet = new Set();
  for (const raw of get('ALLOW_HOSTS').split(/[,\s]+/)) {
    const host = normalizeAllowedHost(raw);
    if (host) allowHostSet.add(host);
  }
  const allowHosts = [...allowHostSet].sort();

  return {
    mode,
    maskUrl,
    maskNginx,
    redirectTo: resolvedRedirect,
    blockUa,
    rateLimit: Boolean(e.RATE_LIMITER),
    allowHosts,
    allowHostSet,
    allowHostsKey: allowHosts.join(','),
  };
}

/** True when the request looks like a crawler we were told to keep out. */
export function isBlockedUa(request, settings) {
  if (!settings.blockUa.length) return false;
  const ua = (request.headers.get('user-agent') || '').toLowerCase();
  if (!ua) return false;
  for (let i = 0; i < settings.blockUa.length; i++) {
    if (ua.includes(settings.blockUa[i])) return true;
  }
  return false;
}

export const NGINX_PAGE = `<!DOCTYPE html>
<html>
<head>
<title>Welcome to nginx!</title>
<style>
html { color-scheme: light dark; }
body { width: 35em; margin: 0 auto;
font-family: Tahoma, Verdana, Arial, sans-serif; }
</style>
</head>
<body>
<h1>Welcome to nginx!</h1>
<p>If you see this page, the nginx web server is successfully installed and
working. Further configuration is required.</p>

<p>For online documentation and support please refer to
<a href="https://nginx.org/">nginx.org</a>.<br/>
Commercial support is available at
<a href="https://nginx.com/">nginx.com</a>.</p>

<p><em>Thank you for using nginx.</em></p>
</body>
</html>
`;
