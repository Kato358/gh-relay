// Response helpers: errors in one shape, one voice, both languages.
// Copy rule: say what happened, then what to do. No apology, no "oops".

const JSON_CT = 'application/json; charset=utf-8';
const TEXT_CT = 'text/plain; charset=utf-8';

function isApiPath(pathname) {
  return pathname.startsWith('/api/') ||
    pathname.startsWith('/api.github.com/') ||
    pathname.startsWith('/https://api.github.com/') ||
    pathname.startsWith('/https:/api.github.com/');
}

/**
 * Human-readable error. Plain text for the address bar, JSON for API clients.
 *
 * @param {number} status
 * @param {string} zh
 * @param {string} en
 * @param {Request} request
 * @param {Record<string, string>} [extra]
 * @param {URL|null} [parsedUrl]
 */
export function errorResponse(status, zh, en, request, extra = {}, parsedUrl = null) {
  const pathname = parsedUrl ? parsedUrl.pathname : new URL(request.url).pathname;
  const wantsJson = (request.headers.get('accept') || '').includes('application/json') ||
    isApiPath(pathname);
  const body = wantsJson ? JSON.stringify({ error: en, message: zh, status }) : `${zh}\n${en}\n`;
  return new Response(body, {
    status,
    headers: {
      'content-type': wantsJson ? JSON_CT : TEXT_CT,
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
      ...extra,
    },
  });
}
