'use strict';
// Branding isolation + remote-router referer fallback + pairing limit.
// No database: db.query is stubbed per test and restored, the tunnel is a
// mock, and the proxy is exercised through a real express app on loopback.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const ejs = require('ejs');

const db = require('../db');
const appSettings = require('../services/appSettings');
const tenantBrand = require('../services/tenantBrand');
const tenantContext = require('../services/tenantContext');
const manifestService = require('../services/manifestService');
const svc = require('../services/remoteTunnelService');
const remoteRoutes = require('../routes/remoteRouterRoutes');

function stubDb(handler) {
  const original = db.query;
  db.query = handler;
  return () => { db.query = original; };
}

// Tenant 2 settings + brand assets; root settings are different on purpose.
function tenantDbStub({ tenantSettings = {}, tenantAssets = [], rootSettings = {} } = {}) {
  return stubDb(async (sql, params = []) => {
    const q = String(sql);
    if (q.includes('FROM tenant_settings')) {
      return { rows: Object.entries(tenantSettings).map(([key, value]) => ({ key, value })) };
    }
    if (q.includes('FROM app_settings')) {
      return { rows: Object.entries(rootSettings).map(([key, value]) => ({ key, value })) };
    }
    if (q.includes('FROM hotspot_portal_settings')) return { rows: [] };
    if (q.includes('FROM brand_assets')) {
      // Must be bound to the requested tenant, never the root.
      assert.equal(Number(params[0]), 2, 'brand_assets read must bind the tenant id');
      return { rows: tenantAssets };
    }
    if (q.includes('FROM tenants')) return { rows: [{ name: 'Riding ISP' }] };
    return { rows: [] };
  });
}

test('tenant brand: own name/logo, cache-busted by its own asset version, never root', async () => {
  const restore = tenantDbStub({
    tenantSettings: { company_name: 'Riding ISP', logo_url: '/api/brand-media/logo', favicon_url: '/api/brand-media/favicon' },
    tenantAssets: [
      { slot: 'logo', mime: 'image/png', updated_at: new Date('2026-12-15T10:00:00Z'), size_bytes: 1234 },
      { slot: 'favicon', mime: 'image/png', updated_at: new Date('2026-12-15T11:00:00Z'), size_bytes: 99 },
    ],
    rootSettings: { company_name: 'FAZ NETWORK', logo_url: '/api/brand-media/logo' },
  });
  try {
    appSettings.invalidate(2);
    const brand = await appSettings.getBrandSettings(2);
    assert.equal(brand.company_name, 'Riding ISP');
    assert.equal(brand.brand_initials, 'RI');
    assert.match(brand.logo_url, /^\/api\/brand-media\/logo\?v=\d+-1234$/);
    assert.match(brand.favicon_url, /^\/api\/brand-media\/favicon\?v=\d+-99$/);
    assert.equal(brand.logo_is_png, true);
    assert.ok(!JSON.stringify(brand).includes('FAZ NETWORK'));
  } finally { restore(); appSettings.invalidate(2); }
});

test('tenant with no logo/name: neutral fallback + initials, no root identity', async () => {
  const restore = tenantDbStub({ tenantSettings: {}, tenantAssets: [] });
  try {
    appSettings.invalidate(2);
    const brand = await appSettings.getBrandSettings(2);
    // Name comes from the tenants row, logo stays empty (initials render).
    assert.equal(brand.company_name, 'Riding ISP');
    assert.equal(brand.logo_url, '');
    assert.equal(brand.favicon_url, '');
    assert.equal(brand.brand_initials, 'RI');
  } finally { restore(); appSettings.invalidate(2); }

  // Stale root copy in tenant settings is scrubbed to the tenant row name.
  const restore2 = tenantDbStub({ tenantSettings: { company_name: 'FAZ NETWORK' }, tenantAssets: [] });
  try {
    appSettings.invalidate(2);
    const brand = await appSettings.getBrandSettings(2);
    assert.equal(brand.company_name, 'Riding ISP');
  } finally { restore2(); appSettings.invalidate(2); }
});

test('fallbackCompanyName: root only for root, tenant never gets root name', () => {
  assert.equal(tenantBrand.fallbackCompanyName('', { tenantId: 1 }), 'FAZ NETWORK');
  assert.equal(tenantBrand.fallbackCompanyName('FAZ NETWORK', { tenantId: 1 }), 'FAZ NETWORK');
  assert.equal(tenantBrand.fallbackCompanyName('', { tenantId: 2, tenantName: 'Riding ISP' }), 'Riding ISP');
  assert.equal(tenantBrand.fallbackCompanyName('FAZ NETWORK', { tenantId: 2, tenantName: 'Riding ISP' }), 'Riding ISP');
  assert.equal(tenantBrand.fallbackCompanyName('', { tenantId: 2 }), 'ISP Workspace');
  assert.equal(tenantBrand.fallbackCompanyName('Speed Net', { tenantId: 2 }), 'Speed Net');
  return tenantContext.runWithTenant({ tenantId: 2, isRoot: false, tenant: { id: 2, name: 'Riding ISP' } }, async () => {
    assert.equal(tenantBrand.fallbackCompanyName(''), 'Riding ISP');
    assert.equal(tenantBrand.fallbackCompanyName('FAZ NETWORK'), 'Riding ISP');
  });
});

test('cacheBustBrandMediaUrl: versions brand-media only, replaces stale v', () => {
  const bust = appSettings.cacheBustBrandMediaUrl;
  assert.equal(bust('/api/brand-media/logo', { logo: '1-2' }), '/api/brand-media/logo?v=1-2');
  assert.equal(bust('/api/brand-media/logo?v=old', { logo: '3-4' }), '/api/brand-media/logo?v=3-4');
  assert.equal(bust('/api/brand-media/logo', {}), '/api/brand-media/logo');
  assert.equal(bust('https://cdn.example/logo.png', { logo: '1-2' }), 'https://cdn.example/logo.png');
  assert.equal(bust('', { logo: '1-2' }), '');
  const { isBrandMediaUrl } = require('../controllers/brandMediaController');
  assert.equal(isBrandMediaUrl('/api/brand-media/logo'), true);
  assert.equal(isBrandMediaUrl('/api/brand-media/logo?v=123-45'), true);
  assert.equal(isBrandMediaUrl('/api/brand-media/evil?v=1'), false);
});

test('manifest: tenant gets own name/logo, no root stock icons', () => {
  const tenant = manifestService.buildManifest({ company_name: 'Riding ISP', logo_url: '/api/brand-media/logo?v=1-2', logo_is_png: true }, 2);
  assert.equal(tenant.name, 'Riding ISP Self-Care');
  assert.deepEqual(tenant.icons.map((i) => i.src), ['/api/brand-media/logo?v=1-2']);
  const tenantNoLogo = manifestService.buildManifest({}, 2);
  assert.equal(tenantNoLogo.name, 'ISP Workspace Self-Care');
  assert.deepEqual(tenantNoLogo.icons, []);
  const root = manifestService.buildManifest({}, 1);
  assert.equal(root.name, 'FAZ NETWORK Self-Care');
  assert.equal(root.icons.length, 4);
});

test('admin shell + login render tenant initials and no root name when no logo', () => {
  const locals = {
    brandSettings: { company_name: 'Riding ISP', logo_url: '', favicon_url: '/api/brand-media/favicon?v=1-2' },
    isRootTenant: false, tenant: { id: 2, name: 'Riding ISP' },
    currentRole: 'tenant_admin', currentAdminUser: 'boss', currentAdminId: 5, dbConnected: true,
  };
  const shell = ejs.render(
    fs.readFileSync(path.join(__dirname, '..', 'views', 'partials', 'admin-shell-open.ejs'), 'utf8'),
    { ...locals, pageTitle: 'Accounts' }, { filename: 'views/partials/admin-shell-open.ejs' });
  assert.match(shell, /class="brand-initials"[^>]*>RI</);
  assert.ok(shell.includes('Riding ISP'));
  assert.ok(!shell.includes('FAZ NETWORK'), 'tenant shell must not show root name');

  const login = ejs.render(
    fs.readFileSync(path.join(__dirname, '..', 'views', 'login.ejs'), 'utf8'),
    { ...locals, next: '/admin', error: null }, { filename: 'views/login.ejs' });
  assert.match(login, /class="brand-initials[^"]*"[^>]*>RI</);
  assert.match(login, /rel="icon" href="\/api\/brand-media\/favicon\?v=1-2"/);
  assert.ok(!login.includes('FAZ NETWORK'));
});

test('preview returns settings brand name + versioned logo, not tenants-table name', async () => {
  const rows = [{ id: 7, tenant_id: 2, customer_id: 5, code_6digit: '123456', status: 'pending', pair_expires_at: new Date(Date.now() + 60000), app_secret_hash: 'x', tenant_name: 'Table Name ISP' }];
  const query = async (sql, p = []) => {
    if (/tenant_name/.test(sql)) return { rows: rows.filter((r) => r.code_6digit === p[0]) };
    if (/UPDATE remote_router_sessions SET gateway_ip/.test(sql)) return { rows: [rows[0]] };
    return { rows: [] };
  };
  const pv = await svc.preview({
    code: '123456', gatewayIp: '192.168.0.1', query,
    brandLoader: async (tid) => {
      assert.equal(tid, 2);
      return { company_name: 'Riding ISP', logo_url: '/api/brand-media/logo?v=9-9' };
    },
  });
  assert.equal(pv.tenantName, 'Riding ISP');
  assert.equal(pv.brandName, 'Riding ISP');
  assert.equal(pv.logoUrl, '/api/brand-media/logo?v=9-9');

  // Settings unavailable: tenant row name, no logo, never root.
  const pv2 = await svc.preview({
    code: '123456', gatewayIp: '192.168.0.1', query,
    brandLoader: async () => { throw new Error('down'); },
  });
  assert.equal(pv2.tenantName, 'Table Name ISP');
  assert.equal(pv2.logoUrl, '');
});

test('pairing limiter: 5 failures lock IP+code, success clears, expiry unlocks', () => {
  let now = 1_000_000;
  const limiter = remoteRoutes.createPairingRateLimiter({ now: () => now });
  for (let i = 0; i < 4; i++) {
    assert.equal(limiter.check('1.2.3.4', '123456').locked, false);
    limiter.recordFailure('1.2.3.4', '123456');
  }
  assert.equal(limiter.check('1.2.3.4', '123456').locked, false, '4 failures still allowed');
  limiter.recordFailure('1.2.3.4', '123456');
  const gate = limiter.check('1.2.3.4', '123456');
  assert.equal(gate.locked, true, '5th failure locks');
  assert.ok(gate.retryAfterSeconds > 0 && gate.retryAfterSeconds <= 900);
  assert.equal(limiter.check('1.2.3.4', '654321').locked, false, 'other code unaffected');
  assert.equal(limiter.check('5.6.7.8', '123456').locked, false, 'other IP unaffected');
  now += remoteRoutes.PAIR_LOCKOUT_MS + 1;
  assert.equal(limiter.check('1.2.3.4', '123456').locked, false, 'lockout expires');
  limiter.recordFailure('1.2.3.4', '123456');
  limiter.recordSuccess('1.2.3.4', '123456');
  assert.equal(limiter._entries.size, 0, 'success clears counter');
});

// --- Referer fallback proxy through a real express app + mock tunnel ---
function mockRouter(session) {
  const seen = [];
  const tunnelRequest = async (sess, req) => {
    seen.push({ sessionId: sess.id, ...req });
    const reply = (status, headers, body) => ({ status, headers, body: Buffer.from(body).toString('base64') });
    if (req.path.startsWith('/css/')) return reply(200, { 'content-type': 'text/css' }, 'body{background:url(/img/bg.png)}');
    if (req.path.startsWith('/js/')) return reply(200, { 'content-type': 'application/javascript' }, 'fetch("/api/status")');
    if (req.path.startsWith('/api/')) return reply(200, { 'content-type': 'application/json' }, '{"ok":true}');
    if (req.path.startsWith('/cgi-bin/')) return reply(302, { location: 'http://192.168.0.1/home', 'set-cookie': ['sid=abc; Path=/; Domain=192.168.0.1; Secure'] }, '');
    if (req.path.startsWith('/images/')) return { status: 200, headers: { 'content-type': 'image/png' }, body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]).toString('base64') };
    return reply(404, { 'content-type': 'text/plain' }, 'router 404');
  };
  return { seen, tunnelRequest, session };
}

async function withProxyApp(deps, fn) {
  const app = express();
  app.use(express.raw({ type: () => true, limit: '1mb' }));
  app.use((req, res, next) => { req.tenantId = deps.tenantId ?? 2; req.session = { isAdmin: true, role: 'tenant_admin', tenantId: req.tenantId }; next(); });
  app.use(remoteRoutes.createRemoteRefererFallback({
    adminOnly: (req, res, next) => (req.headers['x-test-admin'] === 'no'
      ? res.status(401).json({ success: false, message: 'Authentication required' }) : next()),
    session: deps.session,
    tunnelRequest: deps.tunnelRequest,
  }));
  app.use((req, res) => res.status(418).send('panel'));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (pathName, headers = {}, method = 'GET', body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathName, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  try { await fn(call, port); } finally { await new Promise((r) => server.close(r)); }
}

test('referer fallback proxies css/js/api/cgi-bin/images with header/cookie/binary fidelity', async () => {
  const session = { id: 7, tenant_id: 2, status: 'active', gateway_ip: '192.168.0.1', expires_at: new Date(Date.now() + 60000) };
  const mock = mockRouter(session);
  await withProxyApp({ session, tunnelRequest: mock.tunnelRequest }, async (call, port) => {
    const referer = `http://127.0.0.1:${port}/remote-router/session/7/`;
    const css = await call('/css/main.css', { referer, cookie: 'connect.sid=panel-secret' });
    assert.equal(css.status, 200);
    assert.match(css.body.toString(), /url\(\/remote-router\/session\/7\/img\/bg\.png\)/, 'css url() rewritten under prefix');
    assert.equal(mock.seen[0].path, '/css/main.css');
    assert.equal(mock.seen[0].headers.host, '192.168.0.1', 'router sees itself as Host');
    assert.equal(mock.seen[0].headers.cookie, undefined, 'panel cookie never forwarded');

    const js = await call('/js/app.js', { referer });
    assert.equal(js.status, 200);
    assert.equal(mock.seen[1].path, '/js/app.js');

    const api = await call('/api/status?x=1', { referer, 'content-type': 'application/json' }, 'POST', '{"a":1}');
    assert.equal(api.status, 200);
    assert.equal(api.body.toString(), '{"ok":true}');
    assert.equal(mock.seen[2].path, '/api/status?x=1');
    assert.equal(mock.seen[2].body.toString(), '{"a":1}', 'XHR body forwarded');

    const redir = await call('/cgi-bin/login', { referer });
    assert.equal(redir.status, 302);
    assert.equal(redir.headers.location, '/remote-router/session/7/home', 'redirect stays in proxy');
    assert.match(String(redir.headers['set-cookie']), /rr_7_sid=abc; Path=\/remote-router\/session\/7\//);
    assert.ok(!/Domain=|Secure/.test(String(redir.headers['set-cookie'])));

    const png = await call('/images/logo.png', { referer });
    assert.equal(png.status, 200);
    assert.deepEqual([...png.body], [0x89, 0x50, 0x4e, 0x47, 0x00, 0xff], 'binary body untouched');

    // No referer / foreign referer / panel path: falls through to panel.
    assert.equal((await call('/css/main.css')).status, 418);
    assert.equal((await call('/css/main.css', { referer: 'http://evil.example/remote-router/session/7/' })).status, 418);
    assert.equal((await call('/admin/dashboard', { referer })).status, 418);
    // Unauthenticated admin gate refuses instead of serving panel asset.
    assert.equal((await call('/css/main.css', { referer, 'x-test-admin': 'no' })).status, 401);
  });
});

test('referer fallback: tenant mismatch and inactive session are refused', async () => {
  const otherTenant = { id: 7, tenant_id: 3, status: 'active', gateway_ip: '192.168.0.1' };
  const mock = mockRouter(otherTenant);
  await withProxyApp({ session: otherTenant, tunnelRequest: mock.tunnelRequest, tenantId: 2 }, async (call, port) => {
    const res = await call('/css/main.css', { referer: `http://127.0.0.1:${port}/remote-router/session/7/` });
    assert.equal(res.status, 404);
    assert.equal(mock.seen.length, 0, 'tunnel never touched on tenant mismatch');
  });
  const inactive = { id: 7, tenant_id: 2, status: 'stopped', gateway_ip: '192.168.0.1' };
  await withProxyApp({ session: inactive, tunnelRequest: mock.tunnelRequest }, async (call, port) => {
    const res = await call('/js/app.js', { referer: `http://127.0.0.1:${port}/remote-router/session/7/` });
    assert.equal(res.status, 410);
  });
});

test('wiring: server mounts referer fallback before static; pairing gate + integrity in routes', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(server.indexOf('remoteRefererFallback.shouldHandle') < server.indexOf('app.use(express.static'),
    'fallback gate must run before static assets');
  assert.match(server, /buildManifest\(res\.locals\.brandSettings\|\|\{\},req\.tenantId\)/);
  const routes = fs.readFileSync(path.join(__dirname, '..', 'routes', 'remoteRouterRoutes.js'), 'utf8');
  assert.match(routes, /PAIR_MAX_FAILURES = 5/);
  assert.match(routes, /x-app-integrity/);
  assert.match(routes, /status\(429\)/);
});
