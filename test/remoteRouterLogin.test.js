'use strict';
// Router login loop regression: form POST body must reach the router
// byte-exact, the router session cookie keeps its exact name with Path
// scoped to the proxy prefix (router JS reads document.cookie), the
// post-login 302 stays under the prefix, and /dashboard then returns
// 200 authenticated. Also: JSON/AJAX redirect + stok URLs rewritten,
// raw-body mount order in server.js, dynamic helpline in preview.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const svc = require('../services/remoteTunnelService');
const remoteRoutes = require('../routes/remoteRouterRoutes');

test('router login POST -> 302 + sysauth cookie -> /dashboard 200', async () => {
  const session = { id: 7, tenant_id: 2, status: 'active', gateway_ip: '192.168.0.1',
    expires_at: new Date(Date.now() + 60000) };
  const seen = [];
  const tunnelRequest = async (sess, req) => {
    seen.push(req);
    const reply = (status, headers, body) => ({ status, headers, body: Buffer.from(body).toString('base64') });
    if (req.method === 'POST' && req.path === '/login') {
      // The mock router only accepts the exact form bytes.
      if (req.body.toString() !== 'username=admin&password=secret%40x&login=1') {
        return reply(200, { 'content-type': 'text/html' }, '<html>login failed</html>');
      }
      return reply(302, {
        location: '/dashboard',
        'set-cookie': ['sysauth=secret123; Path=/; Domain=192.168.0.1; Secure'],
      }, '');
    }
    if (req.path === '/dashboard') {
      return /(?:^|;\s*)sysauth=secret123(?:;|$)/.test(req.headers.cookie || '')
        ? reply(200, { 'content-type': 'text/html' }, '<html>dashboard ok</html>')
        : reply(302, { location: '/login' }, '');
    }
    return reply(404, { 'content-type': 'text/plain' }, 'router 404');
  };

  const app = express();
  // Same order as server.js: raw body for the proxy BEFORE json parsers.
  app.use('/remote-router', express.raw({ type: () => true, limit: '10mb' }));
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { req.tenantId = 2; req.session = { role: 'tenant_admin', tenantId: 2 }; next(); });
  app.post('/remote-router/session/:sessionId/login', (req, res) =>
    remoteRoutes.proxyThroughTunnel(req, res,
      { sessionId: 7, prefix: '/remote-router/session/7', path: '/login' },
      { session, tunnelRequest }));
  app.use(remoteRoutes.createRemoteRefererFallback({
    adminOnly: (req, res, next) => next(), session, tunnelRequest,
  }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (pathName, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathName, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  try {
    const form = 'username=admin&password=secret%40x&login=1';
    const login = await call('/remote-router/session/7/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': Buffer.byteLength(form),
        cookie: 'connect.sid=panel-secret; cf_clearance=cf-secret',
        referer: `http://127.0.0.1:${port}/remote-router/session/7/login`,
      },
      body: form,
    });
    assert.equal(login.status, 302);
    assert.equal(login.headers.location, '/remote-router/session/7/dashboard',
      'post-login redirect stays under the proxy prefix');
    const setCookie = [].concat(login.headers['set-cookie'] || []);
    assert.equal(setCookie.length, 1);
    assert.match(setCookie[0], /^sysauth=secret123; Path=\/remote-router\/session\/7\/$/,
      'exact cookie name preserved, Path scoped, Domain/Secure stripped');
    // Body + content-type reached the router byte-exact; panel cookies did not.
    assert.equal(seen[0].body.toString(), form);
    assert.equal(seen[0].headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(seen[0].headers['content-length'], String(Buffer.byteLength(form)));
    assert.equal(seen[0].headers.cookie, undefined);

    // Browser follows to /dashboard (root-relative, proxied referer)
    // sending the Path-scoped sysauth cookie plus panel cookies.
    const dash = await call('/dashboard', {
      headers: {
        referer: `http://127.0.0.1:${port}/remote-router/session/7/dashboard`,
        cookie: 'connect.sid=panel-secret; sysauth=secret123',
      },
    });
    assert.equal(dash.status, 200);
    assert.match(dash.body.toString(), /dashboard ok/);
    assert.equal(seen[1].headers.cookie, 'sysauth=secret123');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('JSON/AJAX login redirect and stok URLs rewritten under prefix', () => {
  const out = svc.rewriteBody(Buffer.from(JSON.stringify({
    redirect: '/dashboard',
    url: '/cgi-bin/luci/;stok=abc123/admin/status',
    subnet: '/24',
    external: 'https://example.com/x',
  })), 'application/json', '/remote-router/session/7', '192.168.0.1').toString();
  const parsed = JSON.parse(out);
  assert.equal(parsed.redirect, '/remote-router/session/7/dashboard');
  assert.equal(parsed.url, '/remote-router/session/7/cgi-bin/luci/;stok=abc123/admin/status');
  assert.equal(parsed.subnet, '/24', 'non-URL strings untouched');
  assert.equal(parsed.external, 'https://example.com/x');
  // Location header forms: relative, absolute gateway, stok path.
  assert.equal(svc.rewriteLocation('/dashboard', '/remote-router/session/7', '192.168.0.1'),
    '/remote-router/session/7/dashboard');
  assert.equal(svc.rewriteLocation('http://192.168.0.1/cgi-bin/luci/;stok=abc/admin',
    '/remote-router/session/7', '192.168.0.1'),
    '/remote-router/session/7/cgi-bin/luci/;stok=abc/admin');
});

test('wiring: raw body mount before global parsers in server.js', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const raw = server.indexOf('app.use("/remote-router",express.raw');
  const json = server.indexOf('app.use(express.json');
  const urlencoded = server.indexOf('app.use(express.urlencoded');
  assert.ok(raw > -1 && raw < json && raw < urlencoded,
    '/remote-router raw mount must precede json/urlencoded parsers');
});

test('preview exposes dynamic tenant helpline, never root number for tenant', async () => {
  const rows = [{ id: 9, tenant_id: 2, code_6digit: '123456', status: 'pending',
    pair_expires_at: new Date(Date.now() + 60000), tenant_name: 'Riding ISP' }];
  const query = async (sql, p = []) => {
    if (/tenant_name/.test(sql)) return { rows: rows.filter((r) => r.code_6digit === p[0]) };
    return { rows: [] };
  };
  const brandLoader = async () => ({ company_name: 'Riding ISP', logo_url: '', support_phone: '01712345678' });
  const out = await svc.preview({ code: '123456', gatewayIp: '192.168.0.1', query, brandLoader });
  assert.equal(out.helpline, '01712345678');
  assert.equal(out.support_phone, '01712345678');
  // Tenant with a stale root brand copy gets no root helpline.
  const staleLoader = async () => ({ company_name: 'FAZ NETWORK', logo_url: 'x', support_phone: '01339932887' });
  const out2 = await svc.preview({ code: '123456', gatewayIp: '192.168.0.1', query, brandLoader: staleLoader });
  assert.equal(out2.helpline, '');
  assert.equal(out2.brandName, 'Riding ISP');
});

test('auth relay: Authorization + X-Requested-With reach router, WWW-Authenticate returns', async () => {
  const session = { id: 7, tenant_id: 2, status: 'active', gateway_ip: '192.168.0.1',
    expires_at: new Date(Date.now() + 60000) };
  const seen = [];
  const tunnelRequest = async (sess, req) => {
    seen.push(req);
    const reply = (status, headers, body) => ({ status, headers, body: Buffer.from(body).toString('base64') });
    if (!req.headers.authorization) {
      return reply(401, { 'www-authenticate': 'Basic realm="Router"', 'content-type': 'text/html' }, 'sign in');
    }
    return reply(200, { 'content-type': 'text/html' }, '<html>admin ok</html>');
  };
  const app = express();
  app.use('/remote-router', express.raw({ type: () => true, limit: '10mb' }));
  app.use((req, res, next) => { req.tenantId = 2; req.session = { role: 'tenant_admin', tenantId: 2 }; next(); });
  app.get('/remote-router/session/:sessionId/', (req, res) =>
    remoteRoutes.proxyThroughTunnel(req, res,
      { sessionId: 7, prefix: '/remote-router/session/7', path: '/' },
      { session, tunnelRequest }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (headers) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/remote-router/session/7/', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.end();
  });
  try {
    const challenge = await call({});
    assert.equal(challenge.status, 401);
    assert.equal(challenge.headers['www-authenticate'], 'Basic realm="Router"',
      'WWW-Authenticate forwarded back to the browser');
    const basic = 'Basic ' + Buffer.from('admin:secret').toString('base64');
    const ok = await call({
      authorization: basic,
      'x-requested-with': 'XMLHttpRequest',
      'if-none-match': '"etag-1"',
      'if-modified-since': 'Wed, 01 Jan 2025 00:00:00 GMT',
      'cf-ray': 'should-not-pass',
    });
    assert.equal(ok.status, 200);
    assert.match(ok.body.toString(), /admin ok/);
    assert.equal(seen[1].headers.authorization, basic);
    assert.equal(seen[1].headers['x-requested-with'], 'XMLHttpRequest');
    assert.equal(seen[1].headers['if-none-match'], '"etag-1"');
    assert.equal(seen[1].headers['if-modified-since'], 'Wed, 01 Jan 2025 00:00:00 GMT');
    assert.equal(seen[1].headers['cf-ray'], undefined, 'Cloudflare headers still stripped');
  } finally {
    await new Promise((r) => server.close(r));
  }
  // Digest uri rewritten to the actual router path; Basic untouched.
  assert.match(
    svc.rewriteDigestUri('Digest username="admin", uri="/remote-router/session/7/dashboard", response="x"', '/dashboard'),
    /uri="\/dashboard"/);
  assert.equal(svc.rewriteDigestUri('Basic abc', '/dashboard'), 'Basic abc');
  // Android relay whitelist carries the same auth/AJAX headers.
  const tunnel = fs.readFileSync(path.join(__dirname, '..',
    'android-remote-app/app/src/main/java/com/faznetwork/remote/TunnelService.kt'), 'utf8');
  for (const h of ['"authorization"', '"x-requested-with"', '"if-none-match"', '"if-modified-since"']) {
    assert.ok(tunnel.includes(h), 'Android relay allows ' + h);
  }
});

test('public branding: root helpline exposed, tenant never gets root number', async () => {
  const root = await svc.publicBranding({ tenantId: 1,
    brandLoader: async () => ({ company_name: 'FAZ NETWORK', logo_url: '', support_phone: '01339932887' }) });
  assert.equal(root.helpline, '01339932887');
  const tenant = await svc.publicBranding({ tenantId: 2,
    brandLoader: async () => ({ company_name: 'FAZ NETWORK', logo_url: 'x', support_phone: '01339932887' }) });
  assert.equal(tenant.helpline, '');
  const routes = fs.readFileSync(path.join(__dirname, '..', 'routes/remoteRouterRoutes.js'), 'utf8');
  assert.match(routes, /router\.get\('\/remote-router\/branding'/);
  const main = fs.readFileSync(path.join(__dirname, '..',
    'android-remote-app/app/src/main/java/com/faznetwork/remote/MainActivity.kt'), 'utf8');
  assert.ok(main.includes('/api/remote-router/branding'), 'app fetches startup branding');
  assert.ok(main.includes('ic_header_logo'), 'cropped header logo used');
});

test('digest router: challenge converted to Basic, proxy computes valid Digest for /', async () => {
  const crypto = require('node:crypto');
  const md5 = (v) => crypto.createHash('md5').update(v).digest('hex');
  const session = { id: 71, tenant_id: 2, status: 'active', gateway_ip: '192.168.0.1',
    expires_at: new Date(Date.now() + 60000) };
  svc.clearDigestChallenge(71);
  const seen = [];
  let nonceSeq = 0;
  const tunnelRequest = async (sess, req) => {
    seen.push(req);
    const reply = (status, headers, body) => ({ status, headers, body: Buffer.from(body).toString('base64') });
    const auth = req.headers.authorization || '';
    if (/^Basic\s/i.test(auth)) return reply(400, { 'content-type': 'text/html' }, 'bad request');
    if (!/^Digest\s/i.test(auth)) {
      nonceSeq += 1;
      return reply(401, {
        'www-authenticate': `Digest realm="Router", nonce="nonce${nonceSeq}", qop="auth", algorithm=MD5`,
        'content-type': 'text/html',
      }, 'sign in');
    }
    // Mock Digest router validates the MD5 response for uri="/".
    const param = (name) => (auth.match(new RegExp(name + '="([^"]*)"')) || [])[1]
      || (auth.match(new RegExp(name + '=([^,\\s]+)')) || [])[1];
    const ha1 = md5('admin:Router:secret');
    const ha2 = md5(`${req.method}:${param('uri')}`);
    const expected = md5(`${ha1}:${param('nonce')}:${param('nc')}:${param('cnonce')}:${param('qop')}:${ha2}`);
    return (param('uri') === '/' && param('response') === expected)
      ? reply(200, { 'content-type': 'text/html' }, '<html>digest admin ok</html>')
      : reply(401, { 'www-authenticate': 'Digest realm="Router", nonce="nonceX", qop="auth", algorithm=MD5' }, 'bad digest');
  };
  const app = express();
  app.use('/remote-router', express.raw({ type: () => true, limit: '10mb' }));
  app.use((req, res, next) => { req.tenantId = 2; req.session = { role: 'tenant_admin', tenantId: 2 }; next(); });
  app.get('/remote-router/session/:sessionId/', (req, res) =>
    remoteRoutes.proxyThroughTunnel(req, res,
      { sessionId: 71, prefix: '/remote-router/session/71', path: '/' },
      { session, tunnelRequest }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (headers) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/remote-router/session/71/', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.end();
  });
  try {
    // Cached Basic before any challenge stored (new session): router
    // 400s Basic; proxy must probe, learn Digest challenge, retry.
    const cached = await call({ authorization: 'Basic ' + Buffer.from('admin:secret').toString('base64') });
    assert.equal(cached.status, 200, 'cached Basic with no stored challenge still logs in via probe');
    svc.clearDigestChallenge(71);
    const challenge = await call({});
    assert.equal(challenge.status, 401);
    assert.equal(challenge.headers['www-authenticate'], 'Basic realm="Router Login"',
      'Digest challenge converted to Basic for the browser');
    const basic = 'Basic ' + Buffer.from('admin:secret').toString('base64');
    const ok = await call({ authorization: basic });
    assert.equal(ok.status, 200);
    assert.match(ok.body.toString(), /digest admin ok/);
    const sent = seen[seen.length - 1].headers.authorization;
    assert.match(sent, /^Digest username="admin", realm="Router", nonce="nonce[0-9]+", uri="\/"/,
      'proxy computed Digest for exact router path /');
    // Stale nonce: router challenges again, proxy retries automatically
    // with the Basic credentials already in hand.
    const seenBefore = seen.length;
    const again = await call({ authorization: basic });
    assert.equal(again.status, 200, 'stale/new nonce retry succeeds without browser round-trip');
    assert.equal(seen.length, seenBefore + 1, 'challenge persists: Basic translated to Digest directly, no 401 round-trip');
    assert.match(seen[seen.length - 1].headers.authorization, /^Digest /);
  } finally {
    svc.clearDigestChallenge(71);
    await new Promise((r) => server.close(r));
  }
});
