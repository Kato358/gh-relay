// Integration tests: run the real Worker with a stubbed upstream and an
// in-memory edge cache (`caches.default`) so every production branch is tested.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./asset-loader.mjs', import.meta.url);

// In-memory Cache API mock mimicking Cloudflare Workers `caches.default`
// (persisting serialized bytes rather than live tee'd ReadableStreams).
const cacheStore = new Map();
globalThis.caches = {
  default: {
    async match(req) {
      const key = typeof req === 'string' ? req : req.url;
      const entry = cacheStore.get(key);
      if (!entry) return undefined;
      return new Response(entry.body.slice(0), {
        status: entry.status,
        headers: new Headers(entry.headers),
      });
    },
    async put(req, res) {
      const key = typeof req === 'string' ? req : req.url;
      const body = await res.arrayBuffer();
      cacheStore.set(key, {
        status: res.status,
        headers: [...res.headers.entries()],
        body,
      });
    },
  },
};

const realFetch = globalThis.fetch;
let calls = [];
let upstreamHandler = () => new Response('default', { status: 200 });

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.startsWith('data:')) return realFetch(input, init);
  calls.push({ url, init });
  return upstreamHandler(url, init);
};

const worker = (await import('../worker.js')).default;

const ENV = {};
const pending = [];
const CTX = {
  waitUntil(promise) {
    pending.push(Promise.resolve(promise).catch(() => {}));
  },
};

async function flushWaitUntil() {
  await Promise.all(pending.splice(0));
}

async function call(path, init = {}, env = ENV) {
  calls = [];
  const res = await worker.fetch(new Request(`https://relay.example${path}`, init), env, CTX);
  await flushWaitUntil();
  return res;
}

function json(body, headers = {}, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

beforeEach(() => {
  cacheStore.clear();
  calls = [];
  upstreamHandler = () => new Response('default', { status: 200 });
});

describe('routing & static assets', () => {
  it('serves the homepage with inlined display font, favicon links, and ETag 304', async () => {
    const res = await call('/');
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.match(html, /粘贴一个 GitHub 地址/);
    assert.match(html, /@font-face/);
    assert.match(html, /data:font\/woff2;base64,/);
    assert.match(html, /<link rel="icon" href="\/favicon\.ico"/);
    assert.match(html, /<link rel="icon" href="\/favicon\.svg"/);
    assert.match(html, /API 120 秒/);
    assert.match(html, /gist\.github\.com/);
    assert.doesNotMatch(html, /fonts\.googleapis|fonts\.gstatic|cdn\.jsdelivr/);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(res.headers.get('content-security-policy'), /img-src 'self' data:/);
    assert.equal(calls.length, 0);

    const etag = res.headers.get('etag');
    assert.ok(etag);
    const cached = await call('/', { headers: { 'if-none-match': etag } });
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), '');
  });

  it('answers HEAD on the homepage with matching security/cache headers and no body', async () => {
    const res = await call('/', { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.ok(res.headers.get('cache-control'));
    assert.ok(res.headers.get('etag'));
  });

  it('serves a real binary ICO on /favicon.ico and SVG on /favicon.svg', async () => {
    const ico = await call('/favicon.ico');
    assert.equal(ico.status, 200);
    assert.equal(ico.headers.get('content-type'), 'image/x-icon');
    const bytes = new Uint8Array(await ico.arrayBuffer());
    assert.equal(bytes[0], 0);
    assert.equal(bytes[1], 0);
    assert.equal(bytes[2], 1);
    assert.equal(bytes[3], 0);
    assert.equal(bytes[4], 2); // 16x16 + 32x32

    const ico304 = await call('/favicon.ico', {
      headers: { 'if-none-match': ico.headers.get('etag') },
    });
    assert.equal(ico304.status, 304);

    const svg = await call('/favicon.svg');
    assert.equal(svg.status, 200);
    assert.match(svg.headers.get('content-type'), /image\/svg\+xml/);
    assert.match(await svg.text(), /<svg/);
  });

  it('redirects /?q= to the proxied path and rejects bare host without path', async () => {
    const res = await call('/?q=https://github.com/o/r/releases/download/v1.0.0/app.zip');
    assert.equal(res.status, 301);
    assert.equal(
      res.headers.get('location'),
      'https://relay.example/https://github.com/o/r/releases/download/v1.0.0/app.zip',
    );

    const bad = await call('/?q=https://github.com');
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /完整的文件或仓库路径/);
  });

  it('does NOT hijack ?q= on proxy paths such as GitHub Search API', async () => {
    upstreamHandler = () => json({ total_count: 1, items: [] });
    const res = await call('/api/search/repositories?q=cloudflare');
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.github.com/search/repositories?q=cloudflare');
    assert.equal(JSON.parse(await res.text()).total_count, 1);
  });

  it('explains an unsupported host instead of a blank 400', async () => {
    const res = await call('/not-a-proxy-path');
    const text = await res.text();
    assert.equal(res.status, 400);
    assert.match(text, /这个路径不是代理地址/);
    assert.equal(calls.length, 0);
  });

  it('preserves genuine upstream GET 400 responses verbatim', async () => {
    upstreamHandler = () => json({ message: 'Validation Failed' }, {}, 400);
    const res = await call('/api/repos/o/r?bad=1');
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(await res.text()).message, 'Validation Failed');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  it('returns JSON errors for /api/ routes even without Accept: application/json', async () => {
    const res = await call('/api/repos/o/r', { method: 'POST', body: '{}' });
    assert.equal(res.status, 405);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.equal(JSON.parse(await res.text()).status, 405);
  });
});

describe('proxy & redirect security', () => {
  it('always calls upstream fetch with redirect: manual', async () => {
    upstreamHandler = () => new Response('ok', { status: 200 });
    await call('/https://raw.githubusercontent.com/o/r/main/a.js');
    assert.equal(calls[0].init.redirect, 'manual');
  });

  it('streams an immutable release asset and marks it immutable', async () => {
    upstreamHandler = () =>
      new Response('binary', {
        status: 200,
        headers: { 'content-type': 'application/zip', 'content-length': '6' },
      });
    const res = await call('/https://github.com/o/r/releases/download/v1.2.0/app.zip');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'binary');
    assert.match(res.headers.get('cache-control'), /immutable/);
    assert.equal(res.headers.get('x-proxy-rule'), 'immutable');
    assert.equal(calls[0].url, 'https://github.com/o/r/releases/download/v1.2.0/app.zip');
  });

  it('never caches or marks 404/502 error responses immutable', async () => {
    upstreamHandler = () => new Response('not found', { status: 404 });
    const r404 = await call('/https://github.com/o/r/releases/download/v1.2.0/missing.zip');
    assert.equal(r404.status, 404);
    assert.equal(r404.headers.get('cache-control'), 'no-store');
    assert.equal(r404.headers.get('x-proxy-cache'), 'BYPASS');
    assert.equal(cacheStore.size, 0);
  });

  it('never forwards cookies or client IP upstream and strips set-cookie downstream', async () => {
    upstreamHandler = () =>
      new Response('ok', { headers: { 'set-cookie': 'gh_sess=secret; HttpOnly' } });
    const res = await call('/https://raw.githubusercontent.com/o/r/main/a.js', {
      headers: {
        cookie: 'session=secret',
        'cf-connecting-ip': '203.0.113.9',
        'accept-encoding': 'br',
      },
    });
    const sent = new Headers(calls[0].init.headers);
    assert.equal(sent.has('cookie'), false);
    assert.equal(sent.has('cf-connecting-ip'), false);
    assert.equal(sent.get('accept-encoding'), 'identity');
    assert.equal(res.headers.has('set-cookie'), false);
    assert.equal(cacheStore.size, 0);
  });

  it('rewrites entry redirects (including relative Location) back into the relay', async () => {
    upstreamHandler = () =>
      new Response(null, { status: 302, headers: { location: '/o/r/raw/main/a.js' } });
    const res = await call('/https://github.com/o/r/blob/main/a.js');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/https://github.com/o/r/raw/main/a.js');
  });

  it('passes foreign redirects through without fetching the foreign host', async () => {
    upstreamHandler = () =>
      new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
    const res = await call('/https://github.com/o/r/releases/download/v1.0.0/x.zip');
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'https://evil.example/steal');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(calls.length, 1);
  });

  it('follows signed asset redirects internally (preserving HEAD) and catches follow errors', async () => {
    upstreamHandler = (url) => {
      if (url.includes('github.com')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://release-assets.githubusercontent.com/asset?sig=abc' },
        });
      }
      return new Response('signed-payload', { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    };
    const res = await call('/https://github.com/o/r/releases/download/v1.2.0/a.bin');
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'signed-payload');
    assert.equal(res.headers.has('location'), false);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].init.method, 'GET');

    // HEAD should issue HEAD to the signed asset host too.
    cacheStore.clear();
    const headRes = await call('/https://github.com/o/r/releases/download/v1.2.0/a.bin', { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(calls[1].init.method, 'HEAD');

    // Failure during followSigned must return 502 instead of throwing uncaught.
    cacheStore.clear();
    upstreamHandler = (url) => {
      if (url.includes('github.com')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://release-assets.githubusercontent.com/broken' },
        });
      }
      throw new Error('network down');
    };
    const errRes = await call('/https://github.com/o/r/releases/download/v1.2.0/a.bin');
    assert.equal(errRes.status, 502);
    assert.equal(errRes.headers.get('cache-control'), 'no-store');
  });

  it('refuses to forward credentials to an asset host', async () => {
    const res = await call('/https://raw.githubusercontent.com/o/r/main/a.js', {
      headers: { authorization: 'Bearer token' },
    });
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0);
  });

  it('allows a token on api.github.com (no-store) and caches anonymous api.github.com 120s', async () => {
    upstreamHandler = () => json({ ok: true });
    const authed = await call('/https://api.github.com/repos/o/r', {
      headers: { authorization: 'Bearer token' },
    });
    assert.equal(authed.status, 200);
    assert.equal(new Headers(calls[0].init.headers).get('authorization'), 'Bearer token');
    assert.equal(authed.headers.get('cache-control'), 'no-store');
    assert.equal(cacheStore.size, 0);

    const anon = await call('/api/repos/o/r');
    assert.equal(anon.status, 200);
    assert.match(anon.headers.get('cache-control'), /s-maxage=120/);
    assert.equal(anon.headers.get('x-proxy-rule'), 'api');
    assert.equal(anon.headers.get('x-proxy-cache'), 'MISS');

    const anonHit = await call('/https://api.github.com/repos/o/r');
    assert.equal(anonHit.headers.get('x-proxy-cache'), 'HIT');
    assert.equal(calls.length, 0);
  });

  it('upgrades a repeated 502 into a bilingual error with no-store, not a stack trace', async () => {
    upstreamHandler = () => new Response('boom', { status: 502 });
    const res = await call('/https://github.com/o/r/archive/main.zip');
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const text = await res.text();
    assert.match(text, /上游返回临时错误/);
    assert.doesNotMatch(text, /Error:/);
    assert.equal(calls.length, 3);
  });
});

describe('edge cache optimizations', () => {
  it('shares cache entries across prefix and full-URL spellings', async () => {
    upstreamHandler = () => new Response('hello', { headers: { etag: '"v1"' } });
    const first = await call('/raw/o/r/main/a.js');
    assert.equal(first.headers.get('x-proxy-cache'), 'MISS');
    assert.equal(calls.length, 1);

    const second = await call('/https://raw.githubusercontent.com/o/r/main/a.js');
    assert.equal(second.headers.get('x-proxy-cache'), 'HIT');
    assert.equal(await second.text(), 'hello');
    assert.equal(calls.length, 0);
  });

  it('answers If-None-Match with 304 and HEAD from edge cache without hitting upstream', async () => {
    upstreamHandler = () => new Response('hello', { headers: { etag: '"abc"' } });
    await call('/raw/o/r/main/a.js');

    const r304 = await call('/raw/o/r/main/a.js', { headers: { 'if-none-match': '"abc"' } });
    assert.equal(r304.status, 304);
    assert.equal(r304.headers.get('x-proxy-cache'), 'HIT');
    assert.equal(calls.length, 0);

    const head = await call('/raw/o/r/main/a.js', { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('x-proxy-cache'), 'HIT');
    assert.equal(await head.text(), '');
    assert.equal(calls.length, 0);
  });

  it('bypasses cached 200 for Range requests and streams upstream 206', async () => {
    upstreamHandler = () => new Response('0123456789', { status: 200 });
    await call('/https://github.com/o/r/releases/download/v1.0.0/app.bin');

    upstreamHandler = () =>
      new Response('0123', {
        status: 206,
        headers: { 'content-range': 'bytes 0-3/10' },
      });
    const partial = await call('/https://github.com/o/r/releases/download/v1.0.0/app.bin', {
      headers: { range: 'bytes=0-3' },
    });
    assert.equal(partial.status, 206);
    assert.equal(await partial.text(), '0123');
    assert.equal(partial.headers.get('x-proxy-cache'), 'BYPASS');
    assert.equal(calls.length, 1);
  });
});

describe('rate limiting', () => {
  it('enforces RATE_LIMITER on ordinary requests and exempts git/LFS', async () => {
    const blockedEnv = { RATE_LIMITER: { async limit() { return { success: false }; } } };
    const limited = await call('/raw/o/r/main/a.js', {}, blockedEnv);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('x-proxy-ratelimit'), 'limited');
    assert.equal(calls.length, 0);

    upstreamHandler = () => new Response('refs');
    const gitOk = await call('/gh/o/r.git/info/refs?service=git-upload-pack', {}, blockedEnv);
    assert.equal(gitOk.status, 200);
    assert.equal(calls.length, 1);
  });
});

describe('git smart http', () => {
  it('passes upload-pack discovery through uncached', async () => {
    upstreamHandler = () =>
      new Response('001e# service=git-upload-pack\n', {
        status: 200,
        headers: { 'content-type': 'application/x-git-upload-pack-advertisement' },
      });
    const res = await call('/https://github.com/o/r.git/info/refs?service=git-upload-pack');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-proxy-rule'), 'git');
    assert.match(res.headers.get('cache-control'), /no-store/);
    assert.equal(calls.length, 1);
  });

  it('replays the POST body through a 307 and preserves non-Basic auth 400', async () => {
    let first = true;
    upstreamHandler = () => {
      if (first) {
        first = false;
        return new Response(null, { status: 307, headers: { location: 'https://github.com/o/r.git/git-upload-pack' } });
      }
      return new Response('pack', { status: 200 });
    };
    const res = await call('/https://github.com/o/r.git/git-upload-pack', {
      method: 'POST',
      headers: { 'content-type': 'application/x-git-upload-pack-request' },
      body: 'want abc',
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'pack');
    const replayed = calls[calls.length - 1].init.body;
    assert.equal(
      replayed instanceof ArrayBuffer ? new TextDecoder().decode(replayed) : replayed,
      'want abc',
    );

    const badAuth = await call('/https://github.com/o/r.git/info/refs?service=git-upload-pack', {
      headers: { authorization: 'Bearer not-basic' },
    });
    assert.equal(badAuth.status, 400);
    assert.match(await badAuth.text(), /HTTP Basic/);
  });

  it('rejects receive-pack', async () => {
    const res = await call('/https://github.com/o/r.git/git-receive-pack', { method: 'POST', body: 'x' });
    assert.equal(res.status, 405);
  });
});

describe('route prefixes & lfs', () => {
  it('pins /raw/, /gh/, /api/ and avoids doubling hosts', async () => {
    upstreamHandler = () => new Response('raw-body');
    const res = await call('/raw/o/r/main/a.js');
    assert.equal(res.status, 200);
    assert.equal(calls[0].url, 'https://raw.githubusercontent.com/o/r/main/a.js');
    assert.equal(res.headers.get('x-proxy-rule'), 'refresh');

    await call('/gh/o/r/releases/download/v2.0.0/a.zip');
    assert.equal(calls[0].url, 'https://github.com/o/r/releases/download/v2.0.0/a.zip');

    await call('/gh/github.com/o/r');
    assert.equal(calls[0].url, 'https://github.com/o/r');
  });

  it('forwards LFS batch POST with Content-Type, body and auth without retrying POST', async () => {
    upstreamHandler = () => json({ objects: [] });
    const payload = JSON.stringify({ operation: 'download', objects: [] });
    const res = await call('/gh/o/r.git/info/lfs/objects/batch', {
      method: 'POST',
      headers: {
        'content-type': 'application/vnd.git-lfs+json',
        authorization: 'Basic dXNlcjp0b2tlbg==',
      },
      body: payload,
    });
    assert.equal(res.status, 200);
    assert.equal(calls[0].url, 'https://github.com/o/r.git/info/lfs/objects/batch');
    const sent = new Headers(calls[0].init.headers);
    assert.equal(sent.get('content-type'), 'application/vnd.git-lfs+json');
    assert.equal(sent.get('authorization'), 'Basic dXNlcjp0b2tlbg==');
    assert.equal(new TextDecoder().decode(calls[0].init.body), payload);
    assert.equal(res.headers.get('x-proxy-rule'), 'lfs');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  it('refuses LFS uploads and streams LFS downloads', async () => {
    const put = await call('/lfs/o/r.git/info/lfs/objects/abc', {
      method: 'PUT',
      headers: { 'content-type': 'application/vnd.git-lfs+json' },
      body: 'bytes',
    });
    assert.equal(put.status, 405);
    assert.equal(calls.length, 0);

    upstreamHandler = () => new Response('lfs-bytes');
    const dl = await call('/https://media.githubusercontent.com/media/o/r/main/big.bin');
    assert.equal(dl.status, 200);
    assert.equal(await dl.text(), 'lfs-bytes');
    assert.equal(dl.headers.get('x-proxy-rule'), 'lfs');
  });
});

describe('deployment switches & mask mode', () => {
  const MASK_ENV = { MASK: 'nginx', BLOCK_UA: 'netcraft, AhrefsBot' };

  it('answers /health and /stats in relay mode', async () => {
    const h = await call('/health');
    assert.equal(h.status, 200);
    assert.equal(h.headers.get('x-proxy-health'), 'ok');

    const s = await call('/stats');
    const body = JSON.parse(await s.text());
    assert.equal(typeof body.served, 'number');
    assert.equal(body.mode, 'relay');
    assert.equal(body.rateLimit, false);
  });

  it('hides homepage, /stats, /favicon.ico, /robots.txt in MASK=nginx mode while keeping /health clean', async () => {
    for (const p of ['/', '/index.html', '/stats', '/favicon.ico', '/robots.txt', '/unknown/path']) {
      const res = await call(p, {}, MASK_ENV);
      assert.equal(res.status, 200, `expected 200 nginx mask on ${p}`);
      assert.match(await res.text(), /Welcome to nginx!/);
    }
    const health = await call('/health', {}, MASK_ENV);
    assert.equal(health.status, 200);
    assert.equal(health.headers.has('x-proxy-health'), false);
  });

  it('serves the nginx page for a blocked crawler and proxies normal browsers', async () => {
    upstreamHandler = () => new Response('file');
    const blocked = await call(
      '/https://github.com/o/r/archive/main.zip',
      { headers: { 'user-agent': 'Mozilla/5.0 (compatible; NetcraftSurveyAgent/1.0)' } },
      MASK_ENV,
    );
    assert.equal(blocked.status, 200);
    assert.match(await blocked.text(), /Welcome to nginx!/);
    assert.equal(calls.length, 0);

    const ok = await call(
      '/https://raw.githubusercontent.com/o/r/main/a.js',
      { headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) Firefox/131.0' } },
      MASK_ENV,
    );
    assert.equal(await ok.text(), 'file');
  });

  it('redirects homepage and non-proxy paths when MASK302 is set', async () => {
    const env302 = { MASK302: 'https://example.com/' };
    for (const p of ['/', '/stats', '/some/page']) {
      const res = await call(p, { headers: { 'user-agent': 'curl/8' } }, env302);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), 'https://example.com/');
    }
  });
});

describe('ALLOW_HOSTS isolation (integration)', () => {
  it('scopes ALLOW_HOSTS per env without leaking across environments', async () => {
    upstreamHandler = () => new Response('custom-bytes');
    const envWithHost = { ALLOW_HOSTS: 'files.example.com' };
    const ok = await call('/https://files.example.com/a/b.bin', {}, envWithHost);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'custom-bytes');

    // A different env without ALLOW_HOSTS must NOT inherit files.example.com!
    const rejected = await call('/https://files.example.com/a/b.bin', {}, {});
    assert.equal(rejected.status, 400);
  });
});
