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
// Per-request ceiling for one proxied router page/asset, including any
// brief wait for the app to reconnect (see grace handling in attach).
const REQUEST_TIMEOUT_MS = 30 * 1000;
// Socket.IO ping interval (server.js) + app heartbeat: 15 seconds.
const KEEPALIVE_MS = 15 * 1000;
// How long a tunnel entry survives a brief app disconnect so a page
// reload during a mobile-data blip reuses the same active session
// instead of failing as a dead session.
const RECONNECT_GRACE_MS = 90 * 1000;
// Hop-by-hop and encoding headers are never relayed in either
// direction. OkHttp decompresses gzip on the phone, so the router's
// original content-encoding/content-length/transfer-encoding no longer
// describe the body the browser receives; forwarding them hangs or
// truncates assets (partial rendering). Express sets the exact
// Content-Length of the final body itself.
const HOP_BY_HOP_HEADERS = new Set([
  'content-encoding', 'transfer-encoding', 'content-length',
  'connection', 'keep-alive', 'upgrade', 'te', 'trailers',
  'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
]);
function sanitizeRelayHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!HOP_BY_HOP_HEADERS.has(String(k).toLowerCase())) out[k] = v;
  }
  return out;
}
// Panel session cookies must never reach the customer's router, but the
// router's OWN cookies must round-trip or its login session dies on
// every reload ("session timeout" on the router page). Strip only the
// panel's cookie names, forward the rest.
const PANEL_COOKIE_NAMES = new Set(['connect.sid', 'faz_customer_session']);
function stripPanelCookies(cookieHeader) {
  if (!cookieHeader) return undefined;
  const kept = String(cookieHeader).split(';').map((c) => c.trim()).filter(Boolean)
    .filter((c) => !PANEL_COOKIE_NAMES.has(c.split('=')[0].trim()));
  return kept.length ? kept.join('; ') : undefined;
}
// Cookie isolation by Path scoping, NOT name renaming: many routers
// read their own session cookie via client-side JS (document.cookie),
// so renaming it (the v2.2 rr_<sessionId>_ prefix) broke login — the
// page never saw its session and looped back to the login screen.
// Instead the router's EXACT cookie name/value is kept and Set-Cookie
// Path is rewritten to /remote-router/<prefix>/ (see rewriteSetCookie),
// so the browser only sends it back under that proxy path and router
// JS can read it. Panel/Cloudflare/analytics cookies are stripped by
// name before anything reaches the router. Legacy rr_<id>_ cookies
// left in browsers by v2.2 are un-namespaced on the way through.
const FOREIGN_COOKIE_RE = /^(connect\.sid|faz_customer_session|cf_.*|__cf.*|_ga.*|_gid|_gat.*)$/;
function forwardableRouterCookies(cookieHeader) {
  if (!cookieHeader) return undefined;
  const kept = [];
  for (const part of String(cookieHeader).split(';')) {
    const c = part.trim();
    const eq = c.indexOf('=');
    if (eq <= 0) continue;
    let name = c.slice(0, eq).trim();
    if (!name || /[\s;]/.test(name) || FOREIGN_COOKIE_RE.test(name)) continue;
    const legacy = name.match(/^rr_\d+_(.+)$/);
    if (legacy) name = legacy[1];
    kept.push(`${name}=${c.slice(eq + 1)}`);
  }
  return kept.length ? kept.join('; ') : undefined;
}
// Back-compat alias (v2.2 name); sessionId no longer namespaces names.
function extractRouterCookies(cookieHeader) { return forwardableRouterCookies(cookieHeader); }
// ONLY this whitelist is sent to the router. Embedded router HTTP
// servers (TP-Link/Tenda/Mercusys/Netis/Huawei) have small header
// buffers and answer 400 Bad Request when browser/Cloudflare/Express
// headers (cf_*, __cf_bm, X-Forwarded-*, CF-Connecting-IP, Sec-Fetch-*,
// Upgrade-Insecure-Requests, Accept-Encoding: br/zstd, panel cookies)
// are forwarded. Values are length-capped for the same reason. No
// Content-Length/Transfer-Encoding/Connection on any method (OkHttp
// sets what it needs); Accept-Encoding is omitted so OkHttp negotiates
// gzip itself and decompresses.
// Digest Auth: the browser computes uri="/remote-router/..." (the
// proxied URL it requested); routers that compare uri against the
// request path reject it, so rewrite uri to the actual router path.
function rewriteDigestUri(authorization, targetPath) {
  const v = String(authorization || '');
  if (!/^\s*Digest\s/i.test(v)) return v;
  const target = targetPath && String(targetPath).startsWith('/') ? String(targetPath) : '/';
  return v.replace(/uri="[^"]*"/i, `uri="${target}"`);
}

// --- HTTP Digest translation -------------------------------------------
// A Digest router's challenge cannot be passed to the admin browser:
// the browser would compute the response hash over the proxied
// /remote-router/... URI, and rewriting uri= afterwards invalidates
// that hash, so login loops on 401 forever. Instead the proxy stores
// the router's Digest challenge per session, challenges the browser
// with Basic (over HTTPS), and computes a valid RFC 2617/7616 Digest
// header itself for the exact router path.
const digestChallenges = new Map(); // sessionId -> challenge
function parseDigestChallenge(value) {
  const v = String(value || '');
  if (!/^\s*Digest\s/i.test(v)) return null;
  const params = {};
  const re = /(\w+)=(?:"([^"]*)"|([^,]*))/g;
  let m;
  while ((m = re.exec(v))) params[m[1].toLowerCase()] = (m[2] !== undefined ? m[2] : m[3]).trim();
  if (!params.nonce) return null;
  return {
    realm: params.realm || '', nonce: params.nonce,
    qop: params.qop || '', opaque: params.opaque || '',
    algorithm: params.algorithm || 'MD5',
    stale: /^true$/i.test(params.stale || ''),
  };
}
function storeDigestChallenge(sessionId, value) {
  const challenge = parseDigestChallenge(value);
  if (challenge && sessionId != null) digestChallenges.set(Number(sessionId), challenge);
  return challenge;
}
function getDigestChallenge(sessionId) { return digestChallenges.get(Number(sessionId)) || null; }
function clearDigestChallenge(sessionId) { digestChallenges.delete(Number(sessionId)); }
function parseBasicCredentials(value) {
  const m = String(value || '').match(/^\s*Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  if (!m) return null;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return { username: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}
function buildDigestAuthorization({ challenge, username, password, method, uri, body }) {
  const algoRaw = String(challenge.algorithm || 'MD5');
  const sess = /-sess$/i.test(algoRaw);
  const algo = /sha-?256/i.test(algoRaw) ? 'sha256' : 'md5';
  const H = (v) => crypto.createHash(algo).update(String(v)).digest('hex');
  const cnonce = crypto.randomBytes(8).toString('hex');
  const nc = '00000001';
  let ha1 = H(`${username}:${challenge.realm}:${password}`);
  if (sess) ha1 = H(`${ha1}:${challenge.nonce}:${cnonce}`);
  const qops = String(challenge.qop || '').split(',').map((q) => q.trim()).filter(Boolean);
  const qop = qops.includes('auth') ? 'auth' : (qops.includes('auth-int') ? 'auth-int' : '');
  const ha2 = qop === 'auth-int'
    ? H(`${method}:${uri}:${H(body ? Buffer.from(body).toString('utf8') : '')}`)
    : H(`${method}:${uri}`);
  const response = qop
    ? H(`${ha1}:${challenge.nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : H(`${ha1}:${challenge.nonce}:${ha2}`);
  const esc = (v) => String(v).replace(/"/g, '');
  let out = `Digest username="${esc(username)}", realm="${esc(challenge.realm)}", `
    + `nonce="${esc(challenge.nonce)}", uri="${esc(uri)}", response="${response}", `
    + `algorithm=${algoRaw}`;
  if (qop) out += `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"`;
  if (challenge.opaque) out += `, opaque="${esc(challenge.opaque)}"`;
  return out;
}
function buildRouterHeaders({ method, headers, gatewayIp, sessionId, path: targetPath } = {}) {
  const src = {};
  for (const [k, v] of Object.entries(headers || {})) src[String(k).toLowerCase()] = v;
  const cap = (v, n) => (v == null ? undefined : String(v).slice(0, n));
  const out = {};
  if (gatewayIp) out.host = String(gatewayIp);
  if (src['user-agent']) out['user-agent'] = cap(src['user-agent'], 256);
  if (src.accept) out.accept = cap(src.accept, 256);
  if (src['accept-language']) out['accept-language'] = cap(src['accept-language'], 64);
  if (gatewayIp && src.origin) out.origin = `http://${gatewayIp}`;
  if (gatewayIp && src.referer) out.referer = `http://${gatewayIp}/`;
  if (['POST', 'PUT', 'PATCH'].includes(String(method || '').toUpperCase()) && src['content-type']) {
    out['content-type'] = cap(src['content-type'], 128);
  }
  const cookie = forwardableRouterCookies(src.cookie);
  if (cookie) out.cookie = cookie;
  // Router HTTP auth + AJAX/cache validators must pass through or
  // Basic/Digest routers loop on 401 forever (www-authenticate was
  // already forwarded back, but the browser's answer was stripped).
  if (src.authorization) out.authorization = rewriteDigestUri(cap(src.authorization, 2048), targetPath);
  if (src['x-requested-with']) out['x-requested-with'] = cap(src['x-requested-with'], 64);
  if (src['if-none-match']) out['if-none-match'] = cap(src['if-none-match'], 256);
  if (src['if-modified-since']) out['if-modified-since'] = cap(src['if-modified-since'], 128);
  return out;
}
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

// Customer 360 uses canonical customer IDs. Explicit username callers can
// opt in; even super-admin requests stay inside the authenticated tenant.
async function resolveCustomer({ tenantId, customerKey, query, byUsername = false }) {
  if (!require('./tenantContext').parseValidTenantId(tenantId)) throw Object.assign(new Error('Valid tenant context required.'), {status:403});
  const key = String(customerKey ?? '').trim();
  if (!key) return null;
  const r = await q(query)(
    `SELECT id, tenant_id, username FROM customers
      WHERE (id::text=$1 OR LOWER(username)=LOWER($1))
        AND tenant_id=$2 AND (CASE WHEN $3::boolean THEN LOWER(username)=LOWER($1) WHEN $1 ~ '^[0-9]+$' THEN id::text=$1 ELSE LOWER(username)=LOWER($1) END)
      ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END, id
      LIMIT 1`,
    [key, tenantId, byUsername]);
  return r.rows[0] || null;
}

async function createSession({ tenantId, customerId, createdBy, query, now = Date.now(), byUsername = false }) {
  if (!require('./tenantContext').parseValidTenantId(tenantId)) throw Object.assign(new Error('Valid tenant context required.'), {status:403});
  const run = q(query);
  // customerId is optional: a global code (admin sidebar / Customers header)
  // is not tied to any customer; the gateway comes from the app at pairing.
  // When given it may be customers.id OR the PPPoE username (Customer 360).
  let cid = null;
  if (customerId != null && customerId !== '') {
    const cust = await resolveCustomer({ tenantId, customerKey: customerId, query, byUsername });
    if (!cust) { const e = new Error('Customer not found'); e.status = 404; throw e; }
    cid = cust.id;
    if (Number(cust.tenant_id) !== Number(tenantId)) throw Object.assign(new Error('Customer not found'), {status:404});
  }
  await cleanupExpired({ query, now, tenantId });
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
  let helpline = '';
  try {
    const loadBrand = brandLoader || ((tid) => require('./appSettings').getBrandSettings(tid));
    const brand = await loadBrand(s.tenant_id) || {};
    brandName = String(brand.company_name || '').trim();
    logo = String(brand.logo_url || '').trim();
    // Dynamic helpline: the session tenant's configured support phone
    // from Settings (root's own number for root sessions). A tenant
    // with no number configured gets '' — never the root number.
    helpline = String(brand.support_phone || '').trim().slice(0, 40);
    if (Number(s.tenant_id) > 1 && brandName === 'FAZ NETWORK') { brandName = ''; logo = ''; helpline = ''; }
  } catch (_) { brandName = ''; logo = ''; helpline = ''; }
  if (!brandName) {
    const rowName = String(s.tenant_name || '').trim();
    brandName = (rowName && !(Number(s.tenant_id) > 1 && rowName === 'FAZ NETWORK'))
      ? rowName
      : require('./tenantBrand').fallbackCompanyName('', { tenantId: s.tenant_id });
  }
  return { tenantName: brandName, brandName, logoUrl: logo, logo_url: logo, helpline, support_phone: helpline, disclosureMinutes: 30, gatewayIp, wifiSsid: wifiSsid || '', app_secret: appSecret };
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
// Public startup branding for the app's initial screen (before a code
// is entered): root helpline on the root host, the tenant's own on a
// tenant host. A tenant never receives the root name/number.
async function publicBranding({ tenantId, brandLoader } = {}) {
  const tid = require('./tenantContext').parseValidTenantId(tenantId);
  if(!tid) throw Object.assign(new Error('Valid tenant context required.'), {status:403});
  let brandName = ''; let logo = ''; let helpline = '';
  try {
    const loadBrand = brandLoader || ((t) => require('./appSettings').getBrandSettings(t));
    const brand = await loadBrand(tid) || {};
    brandName = String(brand.company_name || '').trim();
    logo = String(brand.logo_url || '').trim();
    helpline = String(brand.support_phone || '').trim().slice(0, 40);
    if (tid > 1 && brandName === 'FAZ NETWORK') { brandName = ''; logo = ''; helpline = ''; }
  } catch (_) { brandName = ''; logo = ''; helpline = ''; }
  return { brandName, logoUrl: logo, logo_url: logo, helpline, support_phone: helpline };
}
function closeTunnel(sessionId, reason) {
  const t = tunnels.get(sessionId); if (!t) return;
  tunnels.delete(sessionId); clearTimeout(t.timer); clearTimeout(t.graceTimer);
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
async function cleanupExpired({ query, now = Date.now(), tenantId } = {}) {
  const r = await q(query)(`UPDATE remote_router_sessions SET status='expired',ended_at=NOW()
    WHERE ((status='pending' AND pair_expires_at<$1) OR (status='active' AND expires_at<$1))${tenantId != null?' AND tenant_id=$2':''} RETURNING id`, tenantId != null?[new Date(now),tenantId]:[new Date(now)]);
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
    // Reconnect of the same active session (mobile-data blip, page
    // reload): keep the session and its in-flight idempotent requests.
    // GET/HEAD pending requests are re-sent on the new socket; a
    // non-idempotent request is rejected instead of resubmitted, so a
    // router form post is never applied twice.
    const prev = tunnels.get(s.id);
    const pending = prev ? prev.pending : new Map();
    const bytes = prev ? prev.bytes : 0;
    if (prev) {
      clearTimeout(prev.timer); clearTimeout(prev.graceTimer);
      if (prev.socket && prev.socket !== socket) {
        try { prev.socket.emit('tunnel:closed', { reason: 'replaced' }); prev.socket.disconnect(true); } catch (_) {}
      }
    }
    const msLeft = new Date(s.expires_at).getTime() - Date.now();
    const t = { socket, pending, bytes, expiresAt: s.expires_at, graceTimer: null,
      timer: setTimeout(async () => { await cleanupExpired({ query }).catch(() => {}); closeTunnel(s.id, 'expired'); }, msLeft) };
    if (t.timer.unref) t.timer.unref();
    tunnels.set(s.id, t);
    socket.emit('ready', { expiresAt: s.expires_at, gatewayIp: s.gateway_ip });
    for (const [reqId, p] of [...pending.entries()]) {
      if (['GET', 'HEAD'].includes(p.request?.method) || !p.sent) {
        p.sent = true;
        socket.emit('tunnel:request', { reqId, ...p.request });
      } else {
        pending.delete(reqId);
        p.reject(new Error('Connection to customer app was lost; please retry'));
      }
    }
    socket.on('tunnel:ping', () => socket.emit('tunnel:pong', { at: Date.now() }));
    socket.on('tunnel:response', (msg) => {
      const p = t.pending.get(msg?.reqId); if (!p) return;
      t.pending.delete(msg.reqId);
      const size = Buffer.byteLength(String(msg.body || ''), 'base64');
      t.bytes += size;
      if (t.bytes > MAX_BYTES) { p.reject(new Error('Session data limit reached')); return closeTunnel(s.id, 'data-limit'); }
      // Normalize again on the server: an older app build may still
      // relay the router's gzip/length headers for a decompressed body.
      p.resolve({ ...msg, headers: sanitizeRelayHeaders(msg.headers) });
    });
    socket.on('disconnect', () => {
      if (tunnels.get(s.id) !== t) return;
      // Brief disconnect: hold the tunnel for the grace window so the
      // app's automatic reconnect (same sessionToken) resumes the same
      // session and any reload in between waits instead of failing.
      t.socket = null;
      // Keep the entry until session expiry: the app may be backgrounded
      // (Chrome switch, Doze) and reconnect minutes later with the same
      // token. Deleting after a short grace made reloads fail with
      // "Customer app is not connected" while the app still showed
      // connected. Requests wait in pending for the reconnect instead.
      clearTimeout(t.graceTimer); t.graceTimer = null;
    });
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
  // scheme: the app tries https://gateway first, then falls back to
  // http://gateway on a connect/TLS failure (most home routers are
  // http-only, some force https with a self-signed cert). The app
  // caches the scheme that worked, so reloads skip the failed probe.
  const request = { method, path, headers: sanitizeRelayHeaders(headers), body: payload, gatewayIp: session.gateway_ip, scheme: 'https-first' };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      t.pending.delete(reqId);
      const e = new Error('Router did not respond within 30 seconds');
      e.status = 504;
      reject(e);
    }, REQUEST_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    t.pending.set(reqId, { request, sent: Boolean(t.socket), resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    // If the app is mid-reconnect (grace window) the request stays
    // pending and attach() emits it as soon as the socket returns;
    // the 30s ceiling above still bounds the total wait.
    if (t.socket) t.socket.emit('tunnel:request', { reqId, ...request });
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
  // Exact router cookie name/value preserved (router JS reads it via
  // document.cookie); isolation comes from Path scoping to the proxy
  // prefix, with Domain/Secure stripped so the browser stores and
  // returns it under /remote-router/... only.
  let s = String(value).replace(/;\s*Domain=[^;]*/i, '');
  s = s.replace(/;\s*Secure\b/i, '');
  return /;\s*Path=/i.test(s)
    ? s.replace(/;\s*Path=[^;]*/i, `; Path=${prefix}/`)
    : `${s}; Path=${prefix}/`;
}
function rewriteBody(buf, contentType, prefix, gatewayIp) {
  if (!/text\/html|javascript|text\/css|application\/json/i.test(contentType || '')) return buf;
  let s = buf.toString('utf8');
  if (gatewayIp) {
    // Absolute gateway URLs in links, form actions and JS fetches:
    // http://192.168.0.1/login -> <prefix>/login (any port, both schemes).
    const gw = String(gatewayIp).replace(/\./g, '\\.');
    s = s.replace(new RegExp(`https?://${gw}(?::\\d+)?(?=/|["'\\s)<]|$)`, 'gi'), prefix);
    s = s.replace(new RegExp(`//${gw}(?::\\d+)?(?=/|["'\\s)<]|$)`, 'gi'), prefix);
  }
  if (/application\/json/i.test(contentType || '')) {
    // AJAX login replies carry redirect/session URLs as JSON strings
    // ("/dashboard", "/cgi-bin/luci/;stok=.../admin"): keep them under
    // the proxy prefix or the browser leaves the tunnel after login.
    // Only known router path shapes are rewritten, never arbitrary
    // strings that happen to start with a slash.
    const notPrefixJson = `(?!\/|${prefix.replace(/^\//, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\/?)`;
    s = s.replace(new RegExp(`"\/${notPrefixJson}((?:cgi-bin|luci-static|webpages|api|dashboard|home|login|index|main)(?:[/?#;][^"]*)?)"`, 'gi'),
      `"${prefix}/$1"`);
    return Buffer.from(s);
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
module.exports = { PAIR_TTL_MS, SESSION_TTL_MS, MAX_BYTES, REQUEST_TIMEOUT_MS, KEEPALIVE_MS, RECONNECT_GRACE_MS, HOP_BY_HOP_HEADERS, sanitizeRelayHeaders, stripPanelCookies, forwardableRouterCookies, extractRouterCookies, buildRouterHeaders, rewriteDigestUri, parseDigestChallenge, storeDigestChallenge, getDigestChallenge, clearDigestChallenge, parseBasicCredentials, buildDigestAuthorization, generateCode, isPrivateGateway, resolveCustomer, createSession, preview, allow, stop, publicBranding, cleanupExpired, sessionByToken, attach, tunnelRequest, closeTunnel, tunnels, rewriteLocation, rewriteSetCookie, rewriteBody, sha };
