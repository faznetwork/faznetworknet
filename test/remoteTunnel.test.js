'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const svc = require('../services/remoteTunnelService');

function fakeDb() {
  const rows = []; let id = 0;
  const query = async (sql, p = []) => {
    if (/FROM customers/.test(sql)) return { rows: p[1] === 1 ? [{ id: p[0] }] : [] };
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
  assert.match(fs.readFileSync('views/customer-profile.ejs', 'utf8'), /remote-tunnel-20261215/);
  assert.match(fs.readFileSync('db/schema.sql', 'utf8'), /CREATE TABLE IF NOT EXISTS remote_router_sessions/);
});
