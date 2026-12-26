'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const svc = require('../services/remoteTunnelService');

function fakeDb() {
  const rows = []; let id = 0;
  const query = async (sql, p = []) => {
    if (/FROM customers/.test(sql)) {
      // customers: id 34 = username 10006 (Customer 360 key), id 5 = cust5; both tenant 1.
      const customers = [{ id: 34, tenant_id: 1, username: '10006' }, { id: 5, tenant_id: 1, username: 'cust5' }];
      const key = String(p[0]);
      const hits = customers.filter((c) => (p[2] ? c.username.toLowerCase() === key.toLowerCase() : /^\d+$/.test(key) ? String(c.id) === key : c.username.toLowerCase() === key.toLowerCase())
        && c.tenant_id === p[1]);
      hits.sort((a, b) => (String(a.id) === key ? 0 : 1) - (String(b.id) === key ? 0 : 1));
      return { rows: hits.slice(0, 1) };
    }
    if (/INSERT INTO remote_router_sessions/.test(sql)) {
      if (rows.some((r) => r.code_6digit === p[2] && ['pending', 'active'].includes(r.status))) throw new Error('duplicate key unique');
      const r = { id: ++id, tenant_id: p[0], customer_id: p[1], code_6digit: p[2], app_secret_hash: p[3], status: 'pending', pair_expires_at: p[4], created_by: p[5] };
      rows.push(r); return { rows: [r] };
    }
    if (/tenant_name/.test(sql)) { const r = rows.find((x) => x.code_6digit === p[0] && x.status === 'pending'); return { rows: r ? [{ ...r, tenant_name: 'FAZ' }] : [] }; }
    if (/UPDATE remote_router_sessions SET gateway_ip/.test(sql)) { const r = rows.find((x) => x.id === p[4]); Object.assign(r, { gateway_ip: p[0], wifi_ssid: p[1], device_name: p[2], app_secret_hash: p[3] }); return { rows: [r] }; }
    if (/SET status='active'/.test(sql)) { const r = rows.find((x) => x.id === p[2] && x.status === 'pending'); if (!r) return { rows: [] }; Object.assign(r, { status: 'active', session_token: p[0], expires_at: p[1] }); return { rows: [r] }; }
    if (/SET status='stopped'/.test(sql)) { const r = rows.find((x) => (p[1] === x.session_token || p[1] === x.code_6digit) && ['pending', 'active'].includes(x.status)); if (!r) return { rows: [] }; r.status = 'stopped'; return { rows: [r] }; }
    if (/SET status='expired'/.test(sql)) { const out = rows.filter((r) => (r.status === 'pending' && r.pair_expires_at < p[0]) || (r.status === 'active' && r.expires_at < p[0])); out.forEach((r) => r.status = 'expired'); return { rows: out.map((r) => ({ id: r.id })) }; }
    if (/WHERE session_token/.test(sql)) return { rows: rows.filter((r) => r.session_token === p[0]) };
    return { rows: [] };
  };
  return { rows, query };
}

test('code gen, tenant isolation, preview/allow/stop lifecycle', async () => {
  const db = fakeDb();
  await assert.rejects(() => svc.createSession({ tenantId: 2, customerId: 5, query: db.query }), /not found/);
  const { code, appSecret } = await svc.createSession({ tenantId: 1, customerId: 5, query: db.query });
  assert.match(code, /^\d{6}$/);
  const pv = await svc.preview({ code, wifiSsid: 'Home', gatewayIp: '192.168.0.1', deviceName: 'Pixel', query: db.query });
  assert.equal(pv.disclosureMinutes, 30);
  assert.ok(pv.app_secret, 'preview issues one-time app_secret');
  await assert.rejects(() => svc.preview({ code, gatewayIp: '8.8.8.8', query: db.query }), /private/);
  await assert.rejects(() => svc.allow({ code, appSecret: 'wrong', query: db.query }), /secret/);
  await assert.rejects(() => svc.allow({ code, appSecret, query: db.query }), /secret/, 'admin-side secret rotated out by preview');
  const al = await svc.allow({ code, appSecret: pv.app_secret, query: db.query });
  assert.ok(al.sessionToken); assert.equal(al.wsNamespace, '/ws/remote-router');
  const stopped = await svc.stop({ sessionToken: al.sessionToken, query: db.query });
  assert.equal(stopped.status, 'stopped');
});
test('expiry cleanup', async () => {
  const db = fakeDb(); const now = Date.now();
  await svc.createSession({ tenantId: 1, customerId: 5, query: db.query, now: now - svc.PAIR_TTL_MS - 1000 });
  assert.equal(await svc.cleanupExpired({ query: db.query, now }), 1);
});
test('tunnel round-trip mock + 50MB guard fields', async () => {
  const session = { id: 99, gateway_ip: '192.168.1.1', expires_at: new Date(Date.now() + 60000) };
  const handlers = {};
  const socket = { emit: (ev, msg) => { if (ev === 'tunnel:request') setImmediate(() => handlers['tunnel:response']({ reqId: msg.reqId, status: 200, headers: {}, body: Buffer.from('hi').toString('base64') })); },
    on: (ev, fn) => handlers[ev] = fn, disconnect: () => {} };
  svc.tunnels.set(99, { socket, pending: new Map(), bytes: 0, timer: setTimeout(() => {}, 1000) });
  // wire response handler like attach does
  handlers['tunnel:response'] = (msg) => { const t = svc.tunnels.get(99); const p = t.pending.get(msg.reqId); t.pending.delete(msg.reqId); p.resolve(msg); };
  const out = await svc.tunnelRequest(session, { method: 'GET', path: '/', headers: {}, body: null });
  assert.equal(Buffer.from(out.body, 'base64').toString(), 'hi');
  svc.closeTunnel(99);
});
test('proxy rewriting', () => {
  assert.equal(svc.rewriteLocation('http://192.168.0.1/login?x=1', '/remote-router/t'), '/remote-router/t/login?x=1');
  assert.equal(svc.rewriteLocation('/home', '/remote-router/t'), '/remote-router/t/home');
  assert.match(svc.rewriteSetCookie('sid=1; Path=/; Domain=192.168.0.1', '/remote-router/t'), /Path=\/remote-router\/t\//);
  const html = svc.rewriteBody(Buffer.from('<head></head><a href="/x">y</a><script src="/a.js"></script>'), 'text/html', '/remote-router/t').toString();
  assert.match(html, /base href="\/remote-router\/t\/"/); assert.match(html, /href="\/remote-router\/t\/x"/);
});
test('wiring: routes, socket namespace, UI, i18n, cache', () => {
  const server = fs.readFileSync('server.js', 'utf8');
  assert.match(server, /remoteTunnelService.*attach\(io\)/);
  const routes = fs.readFileSync('routes/remoteRouterRoutes.js', 'utf8');
  for (const s of ['pair/preview', 'pair/allow', 'pair/stop', 'remote-app-code', 'REMOTE_ROUTER_CODE_CREATED', 'adminOnly']) assert.ok(routes.includes(s), s);
  const ui = fs.readFileSync('public/js/router-remote.js', 'utf8');
  assert.match(ui, /remoteAppCodeBtn/); assert.match(ui, /remote_open_router/);
  const en = JSON.parse(fs.readFileSync('public/locales/en.json')); const bn = JSON.parse(fs.readFileSync('public/locales/bn.json'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.equal(en.remote_app_code, 'Remote App Code');
  assert.match(fs.readFileSync('views/customer-profile.ejs', 'utf8'), /phase2-dirty-20261217/);
  assert.match(fs.readFileSync('db/schema.sql', 'utf8'), /CREATE TABLE IF NOT EXISTS remote_router_sessions/);
});

test('global code: customerId optional, stored as NULL', async () => {
  const db = fakeDb();
  const out = await svc.createSession({ tenantId: 1, customerId: null, query: db.query });
  assert.match(out.code, /^\d{6}$/);
  assert.equal(db.rows[0].customer_id, null);
  const out2 = await svc.createSession({ tenantId: 1, query: db.query });
  assert.match(out2.code, /^\d{6}$/);
  await assert.rejects(() => svc.createSession({ tenantId: 1, customerId: 'abc', query: db.query }), /not found/);
});

test('proxy rewriting: gateway form action, base, location, cookie, srcset', () => {
  const prefix = '/remote-router/session/7';
  const html = svc.rewriteBody(Buffer.from(
    '<head><base href="http://192.168.0.1/"></head><form action="http://192.168.0.1:8080/login" method="post"></form>' +
    '<form action=/apply></form><img srcset="/a.png 1x, /b.png 2x">' +
    '<script>fetch("https://192.168.0.1/api/status")</script>'),
    'text/html', prefix, '192.168.0.1').toString();
  assert.match(html, new RegExp(`<base href="${prefix}/">`));
  assert.match(html, new RegExp(`action="${prefix}/login"`));
  assert.match(html, new RegExp(`action=${prefix}/apply`));
  assert.match(html, new RegExp(`srcset=" ${prefix}/a\\.png 1x, ${prefix}/b\\.png 2x"`));
  assert.match(html, new RegExp(`fetch\\("${prefix}/api/status"\\)`));
  assert.equal(svc.rewriteLocation('http://192.168.0.1/home', prefix, '192.168.0.1'), `${prefix}/home`);
  assert.equal(svc.rewriteLocation('//192.168.0.1/home', prefix, '192.168.0.1'), `${prefix}/home`);
  assert.equal(svc.rewriteLocation('https://example.com/x', prefix, '192.168.0.1'), 'https://example.com/x');
  assert.equal(svc.rewriteLocation('login.html', prefix, '192.168.0.1'), 'login.html');
  assert.equal(svc.rewriteLocation('../home', prefix, '192.168.0.1'), '../home');
  assert.match(svc.rewriteSetCookie('sid=1; Secure; Domain=192.168.0.1', prefix),
    new RegExp(`^sid=1; Path=${prefix}/$`));
});

test('tunnelRequest payload carries scheme https-first + gateway', async () => {
  const session = { id: 100, gateway_ip: '10.0.0.1', expires_at: new Date(Date.now() + 60000) };
  let sent = null;
  const socket = { emit: (ev, msg) => { if (ev === 'tunnel:request') { sent = msg;
      const t = svc.tunnels.get(100); const p = t.pending.get(msg.reqId);
      t.pending.delete(msg.reqId); p.resolve({ status: 200, headers: {}, body: '' }); } },
    on: () => {}, disconnect: () => {} };
  svc.tunnels.set(100, { socket, pending: new Map(), bytes: 0, timer: setTimeout(() => {}, 1000) });
  await svc.tunnelRequest(session, { method: 'GET', path: '/', headers: {}, body: null });
  assert.equal(sent.scheme, 'https-first');
  assert.equal(sent.gatewayIp, '10.0.0.1');
  svc.closeTunnel(100);
});

test('wiring: global code endpoints, code_6digit status, nullable schema, modal, android', () => {
  const routes = fs.readFileSync('routes/remoteRouterRoutes.js', 'utf8');
  for (const s of ["/remote-router/admin/code'", '/remote-router/admin/code/:sessionId/status',
    '/remote-router/admin/code/:sessionId/stop', 'code_6digit', 'customerId: null']) {
    assert.ok(routes.includes(s), s);
  }
  const schema = fs.readFileSync('db/schema.sql', 'utf8');
  assert.match(schema, /customer_id BIGINT,\r?\n  code_6digit/);
  assert.match(schema, /ALTER TABLE remote_router_sessions ALTER COLUMN customer_id DROP NOT NULL/);
  const init = fs.readFileSync('db/init.js', 'utf8');
  assert.match(init, /syncRemoteRouterSessions/);
  assert.ok(init.indexOf('await syncRemoteRouterSessions();') < init.indexOf('await db.query(schema);'),
    'remote table sync runs before the single-transaction schema');
  const ui = fs.readFileSync('public/js/router-remote.js', 'utf8');
  for (const s of ['remoteCopyBtn', 'remoteCodeError', 'remoteRetryBtn', 'data-remote-router-code',
    '/api/remote-router/admin/code', 's.code_6digit']) assert.ok(ui.includes(s), s);
  assert.ok(!fs.readFileSync('views/admin.ejs', 'utf8').includes('data-remote-router-code'), 'Remote App Code removed from Settings');
  assert.ok(!fs.readFileSync('public/js/admin-app.js', 'utf8').includes('data-remote-router-code'), 'Remote App Code removed from toolbar');
  const main = fs.readFileSync('android-remote-app/app/src/main/java/com/faznetwork/remote/MainActivity.kt', 'utf8');
  assert.ok(!main.includes('serverInput'), 'no server input in the app');
  assert.match(main, /PANEL_BASE_URL/);
  assert.match(main, /TunnelState\.gatewayIp = wifi\.gatewayIp/);
  const tunnel = fs.readFileSync('android-remote-app/app/src/main/java/com/faznetwork/remote/TunnelService.kt', 'utf8');
  assert.ok(!tunnel.includes('192.168.0.1'), 'no hardcoded gateway default');
  assert.ok(!tunnel.includes('https://faznetwork.com'), 'no hardcoded server default in TunnelService');
  // https-first with http fallback, cached per session after first success
  assert.match(tunnel, /preferredScheme \?: "https"/);
  assert.match(tunnel, /if \(first == "https"\) "http" else "https"/);
  const net = fs.readFileSync('android-remote-app/app/src/main/java/com/faznetwork/remote/NetworkHelper.kt', 'utf8');
  assert.match(net, /requestNetwork/);
  assert.match(net, /TRANSPORT_WIFI/);
  assert.match(net, /TRANSPORT_CELLULAR/);
  assert.match(fs.readFileSync('android-remote-app/app/build.gradle', 'utf8'), /^\s*versionCode (?:9|1[0-9])$/m);
});

test('Customer 360 username key resolves to customers.id', async () => {
  const db = fakeDb();
  const out = await svc.createSession({ tenantId: 1, customerId: '10006', byUsername: true, query: db.query });
  assert.match(out.code, /^\d{6}$/);
  assert.equal(db.rows[0].customer_id, 34, 'username 10006 stored as customers.id 34');
  const byId = await svc.createSession({ tenantId: 1, customerId: 34, query: db.query });
  assert.equal(db.rows[1].customer_id, 34);
  await assert.rejects(() => svc.createSession({ tenantId: 2, customerId: '10006', byUsername: true, query: db.query }), /not found/, 'tenant isolation');
  await assert.rejects(() => svc.createSession({ tenantId: 2, customerId: '10006', byUsername: true, allowAnyTenant: true, query: db.query }), /not found/, 'even privileged callers cannot cross tenant boundaries');
  assert.equal(db.rows.length, 2);
});

test('modal error hides waiting banner; routes resolve id-or-username', () => {
  const ui = fs.readFileSync('public/js/router-remote.js', 'utf8');
  assert.match(ui, /remoteCodeStatus"\)\.classList\.add\("d-none"\)/);
  assert.ok(!ui.includes('catch (e) {\n      modal.querySelector("#remoteCodeStatus").textContent = t("remote_waiting"'),
    'create failure must not restore waiting text');
  const routes = fs.readFileSync('routes/remoteRouterRoutes.js', 'utf8');
  assert.match(routes, /customerId: req\.params\.id/);
  assert.match(routes, /resolveReqCustomer/);
  assert.ok(!routes.includes('Number(req.params.id)'), 'no numeric cast of the 360 username key');
});
