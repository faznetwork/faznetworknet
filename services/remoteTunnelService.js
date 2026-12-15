'use strict';
/* Customer-assisted remote router tunnel (Phase 1).
   Transport: existing socket.io server, namespace /ws/remote-router
   (documented equivalent of a raw WebSocket endpoint; no new dependency).
   App protocol:
     connect auth {sessionToken} -> server emits 'ready'
     server -> app 'tunnel:request' {reqId,method,path,headers,body(base64)}
     app -> server 'tunnel:response' {reqId,status,headers,body(base64)}
     app -> server 'tunnel:ping' / server 'tunnel:pong' heartbeat
   Hard limits: 30 min active session, 50 MB per session. */
const crypto = require('crypto');
const PAIR_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_BYTES = 50 * 1024 * 1024;
const tunnels = new Map(); // sessionId -> {socket,pending:Map,bytes,expiresAt,timer}

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
function generateCode(rand = crypto.randomInt) { return String(rand(0, 1000000)).padStart(6, '0'); }
function isPrivateGateway(ip) {
  const m = String(ip || '').trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some((x) => Number(x) > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
function q(query) { return query || require('../db').query; }

// Customer 360 URLs carry the PPPoE username (e.g. 10006), not
// customers.id — same id-or-username resolution as resolveCustomer360 /
// requireCustomerOwnership. Username match wins: the 360 key IS the
// username, and a numeric username must not resolve to an unrelated
// customer whose id happens to equal it. Tenant-scoped, except a
// super-admin (global scope, like the other 360 endpoints) may resolve
// across tenants; the session then belongs to the customer's tenant.
async function resolveCustomer({ tenantId, customerKey, allowAnyTenant = false, query }) {
  const key = String(customerKey ?? '').trim();
  if (!key) return null;
  const r = await q(query)(
    `SELECT id, tenant_id, username FROM customers
      WHERE (id::text=$1 OR LOWER(username)=LOWER($1))
        AND ($2::boolean OR tenant_id=$3)
      ORDER BY CASE WHEN LOWER(username)=LOWER($1) THEN 0 ELSE 1 END, id
      LIMIT 1`,
    [key, Boolean(allowAnyTenant), tenantId]);
  return r.rows[0] || null;
}

async function createSession({ tenantId, customerId, createdBy, query, now = Date.now(), allowAnyTenant = false }) {
  const run = q(query);
  // customerId is optional: a global code (admin sidebar / Customers header)
  // is not tied to any customer; the gateway comes from the app at pairing.
  // When given it may be customers.id OR the PPPoE username (Customer 360).
  let cid = null;
  if (customerId != null && customerId !== '') {
    const cust = await resolveCustomer({ tenantId, customerKey: customerId, allowAnyTenant, query });
    if (!cust) { const e = new Error('Customer not found'); e.status = 404; throw e; }
    cid = cust.id;
    tenantId = cust.tenant_id ?? tenantId;
  }
  await cleanupExpired({ query, now });
  for (let i = 0; i < 10; i++) {
    const code = generateCode();
    const appSecret = crypto.randomBytes(24).toString('hex');
    try {
      const r = await run(
        `INSERT INTO remote_router_sessions(tenant_id,customer_id,code_6digit,app_secret_hash,status,pair_expires_at,created_by)
         VALUES($1,$2,$3,$4,'pending',$5,$6) RETURNING *`,
        [tenantId, cid, code, sha(appSecret), new Date(now + PAIR_TTL_MS), createdBy || null]);
      return { session: r.rows[0], code, appSecret, pairExpiresAt: new Date(now + PAIR_TTL_MS) };
    } catch (e) { if (!/unique|duplicate/i.test(e.message)) throw e; }
  }
  throw new Error('Could not generate a unique code');
}
async function findByCode(code, query) {
  const r = await q(query)(`SELECT s.*,t.name AS tenant_name FROM remote_router_sessions s
    LEFT JOIN tenants t ON t.id=s.tenant_id WHERE s.code_6digit=$1 AND s.status='pending' ORDER BY s.id DESC LIMIT 1`, [String(code || '')]);
  return r.rows[0] || null;
}
async function preview({ code, wifiSsid, gatewayIp, deviceName, query, now = Date.now(), brandLoader }) {
  if (!isPrivateGateway(gatewayIp)) { const e = new Error('Gateway must be a private LAN IP'); e.status = 400; throw e; }
  const s = await findByCode(code, query);
  if (!s || new Date(s.pair_expires_at).getTime() < now) { const e = new Error('Code expired or invalid'); e.status = 410; throw e; }
  // One-time app_secret is issued here, bound to this preview: the app
  // cannot know the secret returned to the admin at code creation, so
  // preview rotates the stored hash and returns the fresh secret once.
  // Allow must present code + this secret; any earlier secret is invalid.
  const appSecret = crypto.randomBytes(24).toString('hex');
  await q(query)('UPDATE remote_router_sessions SET gateway_ip=$1,wifi_ssid=$2,device_name=$3,app_secret_hash=$4 WHERE id=$5',
    [gatewayIp, String(wifiSsid || '').slice(0, 100), String(deviceName || '').slice(0, 100), sha(appSecret), s.id]);
  // Brand shown in the app's consent screen comes from the session
  // tenant's saved Brand Identity (settings company_name + logo), not the
  // tenants-table name, and the logo URL is cache-busted by
  // getBrandSettings. A tenant never receives the root name: if settings
  // are unavailable or still carry a stale root copy, fall back to the
  // tenant's own row name / a neutral label, with no logo.
  let brandName = '';
  let logo = '';
  try {
    const loadBrand = brandLoader || ((tid) => require('./appSettings').getBrandSettings(tid));
    const brand = await loadBrand(s.tenant_id) || {};
    brandName = String(brand.company_name || '').trim();
    logo = String(brand.logo_url || '').trim();
    if (Number(s.tenant_id) > 1 && brandName === 'FAZ NETWORK') { brandName = ''; logo = ''; }
  } catch (_) { brandName = ''; logo = ''; }
  if (!brandName) {
    const rowName = String(s.tenant_name || '').trim();
    brandName = (rowName && !(Number(s.tenant_id) > 1 && rowName === 'FAZ NETWORK'))
      ? rowName
      : require('./tenantBrand').fallbackCompanyName('', { tenantId: s.tenant_id });
  }
  return { tenantName: brandName, brandName, logoUrl: logo, logo_url: logo, disclosureMinutes: 30, gatewayIp, wifiSsid: wifiSsid || '', app_secret: appSecret };
}
async function allow({ code, appSecret, query, now = Date.now() }) {
  const s = await findByCode(code, query);
  if (!s || new Date(s.pair_expires_at).getTime() < now) { const e = new Error('Code expired or invalid'); e.status = 410; throw e; }
  if (!appSecret || sha(appSecret) !== s.app_secret_hash) { const e = new Error('Invalid app secret'); e.status = 403; throw e; }
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(now + SESSION_TTL_MS);
  const r = await q(query)(`UPDATE remote_router_sessions SET status='active',session_token=$1,expires_at=$2,connected_at=NOW()
    WHERE id=$3 AND status='pending' RETURNING *`, [sha(token), expiresAt, s.id]);
  if (!r.rows.length) { const e = new Error('Session already used'); e.status = 409; throw e; }
  return { session: r.rows[0], sessionToken: token, expiresAt, wsNamespace: '/ws/remote-router' };
}
function closeTunnel(sessionId, reason) {
  const t = tunnels.get(sessionId); if (!t) return;
  tunnels.delete(sessionId); clearTimeout(t.timer);
  for (const p of t.pending.values()) p.reject(new Error(reason || 'Tunnel closed'));
  try { t.socket.emit('tunnel:closed', { reason: reason || 'closed' }); t.socket.disconnect(true); } catch (_) {}
}
async function stop({ sessionToken, code, stoppedBy, query }) {
  const run = q(query);
  const r = sessionToken
    ? await run(`UPDATE remote_router_sessions SET status='stopped',stopped_by=$1,ended_at=NOW() WHERE session_token=$2 AND status IN ('pending','active') RETURNING *`, [stoppedBy || 'customer', sha(sessionToken)])
    : await run(`UPDATE remote_router_sessions SET status='stopped',stopped_by=$1,ended_at=NOW() WHERE code_6digit=$2 AND status IN ('pending','active') RETURNING *`, [stoppedBy || 'customer', String(code || '')]);
  const s = r.rows[0]; if (s) closeTunnel(s.id, 'stopped');
  return s || null;
}
async function cleanupExpired({ query, now = Date.now() } = {}) {
  const r = await q(query)(`UPDATE remote_router_sessions SET status='expired',ended_at=NOW()
    WHERE (status='pending' AND pair_expires_at<$1) OR (status='active' AND expires_at<$1) RETURNING id`, [new Date(now)]);
  for (const row of r.rows) closeTunnel(row.id, 'expired');
  return r.rows.length;
}
async function sessionByToken(token, query) {
  const r = await q(query)('SELECT * FROM remote_router_sessions WHERE session_token=$1', [sha(token || '')]);
  return r.rows[0] || null;
}
function attach(io, { query } = {}) {
  const ns = io.of('/ws/remote-router');
  ns.on('connection', async (socket) => {
    const token = socket.handshake.auth?.sessionToken || socket.handshake.query?.sessionToken;
    const s = await sessionByToken(token, query).catch(() => null);
    if (!s || s.status !== 'active' || new Date(s.expires_at).getTime() < Date.now()) { socket.emit('tunnel:error', { message: 'Session invalid or expired' }); return socket.disconnect(true); }
    closeTunnel(s.id, 'replaced');
    const msLeft = new Date(s.expires_at).getTime() - Date.now();
    const t = { socket, pending: new Map(), bytes: 0, expiresAt: s.expires_at,
      timer: setTimeout(async () => { await cleanupExpired({ query }).catch(() => {}); closeTunnel(s.id, 'expired'); }, msLeft) };
    if (t.timer.unref) t.timer.unref();
    tunnels.set(s.id, t);
    socket.emit('ready', { expiresAt: s.expires_at, gatewayIp: s.gateway_ip });
    socket.on('tunnel:ping', () => socket.emit('tunnel:pong', { at: Date.now() }));
    socket.on('tunnel:response', (msg) => {
      const p = t.pending.get(msg?.reqId); if (!p) return;
      t.pending.delete(msg.reqId);
      const size = Buffer.byteLength(String(msg.body || ''), 'base64');
      t.bytes += size;
      if (t.bytes > MAX_BYTES) { p.reject(new Error('Session data limit reached')); return closeTunnel(s.id, 'data-limit'); }
      p.resolve(msg);
    });
    socket.on('disconnect', () => { if (tunnels.get(s.id) === t) closeTunnel(s.id, 'disconnected'); });
  });
  return ns;
}
async function tunnelRequest(session, { method, path, headers, body }) {
  const t = tunnels.get(session.id);
  if (!t) { const e = new Error('Customer app is not connected'); e.status = 502; throw e; }
  if (new Date(session.expires_at).getTime() < Date.now()) { closeTunnel(session.id, 'expired'); const e = new Error('Session expired'); e.status = 410; throw e; }
  const payload = body ? Buffer.from(body).toString('base64') : '';
  t.bytes += Buffer.byteLength(payload, 'base64');
  if (t.bytes > MAX_BYTES) { closeTunnel(session.id, 'data-limit'); const e = new Error('Session data limit reached'); e.status = 413; throw e; }
  const reqId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { t.pending.delete(reqId); reject(new Error('Router did not respond')); }, 30000);
    t.pending.set(reqId, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    // scheme: the app tries https://gateway first, then falls back to
    // http://gateway on a connect/TLS failure (most home routers are
    // http-only, some force https with a self-signed cert).
    t.socket.emit('tunnel:request', { reqId, method, path, headers, body: payload, gatewayIp: session.gateway_ip, scheme: 'https-first' });
  });
}
function rewriteLocation(value, prefix, gatewayIp) {
  if (!value) return value;
  const v = String(value).trim();
  // Protocol-relative //host/path and absolute URLs: only the gateway's own
  // redirects stay inside the proxy; a real external Location is untouched.
  try {
    const u = new URL(v.startsWith('//') ? 'http:' + v : v);
    if (gatewayIp && u.hostname !== gatewayIp && !isPrivateGateway(u.hostname)) return value;
    return prefix + u.pathname + u.search + u.hash;
  } catch (_) {}
  if (v.startsWith('/')) return prefix + v;
  // Plain relative (login.html, ../home): the browser resolves it against
  // the current proxied URL, which is already under the prefix.
  return value;
}
function rewriteSetCookie(value, prefix) {
  let s = String(value).replace(/;\s*Domain=[^;]*/i, '');
  // Secure cookies would never be sent back over the http proxy path.
  s = s.replace(/;\s*Secure\b/i, '');
  return /;\s*Path=/i.test(s)
    ? s.replace(/;\s*Path=[^;]*/i, `; Path=${prefix}/`)
    : `${s}; Path=${prefix}/`;
}
function rewriteBody(buf, contentType, prefix, gatewayIp) {
  if (!/text\/html|javascript|text\/css/i.test(contentType || '')) return buf;
  let s = buf.toString('utf8');
  if (gatewayIp) {
    // Absolute gateway URLs in links, form actions and JS fetches:
    // http://192.168.0.1/login -> <prefix>/login (any port, both schemes).
    const gw = String(gatewayIp).replace(/\./g, '\\.');
    s = s.replace(new RegExp(`https?://${gw}(?::\\d+)?(?=/|["'\\s)<]|$)`, 'gi'), prefix);
    s = s.replace(new RegExp(`//${gw}(?::\\d+)?(?=/|["'\\s)<]|$)`, 'gi'), prefix);
  }
  // Root-relative href/src/action (quoted and unquoted) and srcset. The
  // negative lookahead stops a second prefix on URLs the gateway rewrite
  // above already turned into <prefix>/... .
  const notPrefix = `(?!\\/|${prefix.replace(/^\//, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/)`;
  s = s.replace(new RegExp(`((?:href|src|action|formaction|poster)\\s*=\\s*["'])\\/${notPrefix}`, 'gi'), `$1${prefix}/`);
  s = s.replace(new RegExp(`((?:href|src|action|formaction|poster)\\s*=\\s*)\\/${notPrefix}([^\\s>"']*)`, 'gi'), `$1${prefix}/$2`);
  s = s.replace(/srcset\s*=\s*(["'])([^"']*)\1/gi, (m, quote, val) =>
    `srcset=${quote}${val.replace(new RegExp(`(^|,)\\s*\\/${notPrefix}`, 'g'), `$1 ${prefix}/`)}${quote}`);
  s = s.replace(new RegExp(`url\\(\\s*(["']?)\\/${notPrefix}`, 'gi'), `url($1${prefix}/`);
  // A router <base href="/"> or <base href="http://gateway/"> would undo
  // every relative rewrite; point it at the proxy prefix instead.
  s = s.replace(/<base\b[^>]*>/i, `<base href="${prefix}/">`);
  if (/text\/html/i.test(contentType) && !/<base/i.test(s)) s = s.replace(/<head([^>]*)>/i, `<head$1><base href="${prefix}/">`);
  return Buffer.from(s);
}
module.exports = { PAIR_TTL_MS, SESSION_TTL_MS, MAX_BYTES, generateCode, isPrivateGateway, resolveCustomer, createSession, preview, allow, stop, cleanupExpired, sessionByToken, attach, tunnelRequest, closeTunnel, tunnels, rewriteLocation, rewriteSetCookie, rewriteBody, sha };
