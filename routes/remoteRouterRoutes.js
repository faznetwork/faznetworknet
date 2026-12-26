'use strict';
const express = require('express');
const { requireRole } = require('../middleware/rbac');
const svc = require('../services/remoteTunnelService');
const { resolveLiveIp, observedAccess, forgetAccess, rememberAccess, detectRemotePort, protocolForPort } = require('../services/routerRemoteService');
// Exact Customer 360 live source: routerStatusProber snapshot first
// (authoritative when present), pppoe_live_sessions <=3min fallback.
function proberSnapshot() {
  try { return require('../services/routerStatusProber').getRouterStatusSnapshot(); }
  catch (_) { return null; }
}
function liveFor(c, snapshot) {
  return resolveLiveIp({ username: c.username, snapshot: undefined,
    sessionRow: c.live_ip ? { address: c.live_ip, received_at: c.received_at } : null,
    proberSnapshot: snapshot });
}
function customerOut(c, snapshot) {
  const live = liveFor(c, snapshot);
  return { id: c.id, username: c.username, name: c.full_name, phone: c.phone || null,
    package: c.package_name || c.profile || null, mac: c.onu_mac || null,
    online: live.online, liveIp: live.liveIp, liveIpSource: live.source,
    customPort: c.router_remote_port || null,
    detectedPort: c.router_remote_detected_port || null,
    detectedProtocol: c.router_remote_detected_protocol || null,
    // A saved preference or last detection does not verify the current PPPoE address.
    portStatus: 'unknown',
    port: c.router_remote_port || c.router_remote_detected_port || null,
    protocol: c.router_remote_port ? (c.router_remote_protocol || 'http')
      : (c.router_remote_detected_protocol || null) };
}
const { audit } = require('../services/auditService');
const router = express.Router();
const adminOnly = requireRole(['super_admin', 'tenant_admin', 'admin']);
const { requestTenantId: tenantOf } = require('../utils/customerIdentity');
const fail = (res, e) => res.status(e.status || 500).json({ success: false, message: e.message });

function paging(req, fallback) {
  const positive = (value, otherwise) => {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : otherwise;
  };
  const page = positive(req.query?.page, 1);
  const limit = Math.min(100, positive(req.query?.limit, fallback));
  return { page, limit, offset: (page - 1) * limit };
}
function pageResult(rows, { page, limit, offset }, field) {
  return { success: true, page, limit, total: rows.length, hasMore: offset + limit < rows.length,
    [field]: rows.slice(offset, offset + limit) };
}
function currentSession(row) {
  if (!row) return null;
  const until = row.status === 'active' ? row.expires_at : row.pair_expires_at;
  return ['active', 'pending'].includes(row.status) && new Date(until).getTime() <= Date.now()
    ? { ...row, status: 'expired' } : row;
}

// Customer pairing is always restricted to the current tenant, including super-admins.
async function resolveReqCustomer(req) {
  return svc.resolveCustomer({ tenantId: tenantOf(req), customerKey: req.params.id, byUsername: req.query?.by === 'username' });
}

// Admin: generate code for a customer
router.post('/customers/:id/remote-app-code', adminOnly, async (req, res) => {
  try {
    const out = await svc.createSession({ tenantId: tenantOf(req), customerId: req.params.id, createdBy: req.session?.adminUser || 'admin', byUsername: req.query?.by === 'username' });
    await audit(req, { action: 'REMOTE_ROUTER_CODE_CREATED', resourceType: 'customer', resourceId: req.params.id, details: { sessionId: out.session.id } });
    res.json({ success: true, code: out.code, code_6digit: out.code, appSecret: out.appSecret, sessionId: out.session.id, pairExpiresAt: out.pairExpiresAt });
  } catch (e) { fail(res, e); }
});
router.get('/customers/:id/remote-app-code/status', adminOnly, async (req, res) => {
  try {
    const cust = await resolveReqCustomer(req);
    if (!cust) return res.status(404).json({ success: false, message: 'Customer not found' });
    const db = require('../db');
    const r = await db.query(`SELECT id,customer_id,code_6digit,status,gateway_ip,wifi_ssid,device_name,expires_at,pair_expires_at,session_token IS NOT NULL AS has_token
      FROM remote_router_sessions WHERE tenant_id=$1 AND customer_id=$2 ORDER BY id DESC LIMIT 1`, [tenantOf(req), cust.id]);
    const s = currentSession(r.rows[0]);
    // sessionToken for Open Router is only exposed via a signed short path:
    // we return the proxy path using the stored hash lookup token the admin
    // received at creation is not kept, so status returns session id and the
    // UI opens /remote-router/session/:id which resolves server-side.
    res.json({ success: true, session: s, connected: Boolean(s && s.status === 'active' && svc.tunnels.get(s.id)?.socket),
      openPath: s && s.status === 'active' ? `/remote-router/session/${s.id}/` : null });
  } catch (e) { fail(res, e); }
});
router.post('/customers/:id/remote-app-code/stop', adminOnly, async (req, res) => {
  try {
    const cust = await resolveReqCustomer(req);
    if (!cust) return res.status(404).json({ success: false, message: 'Customer not found' });
    const db = require('../db');
    const r = await db.query(`UPDATE remote_router_sessions SET status='stopped',stopped_by=$1,ended_at=NOW()
      WHERE tenant_id=$2 AND customer_id=$3 AND status IN ('pending','active') RETURNING id`,
      [req.session?.adminUser || 'admin', tenantOf(req), cust.id]);
    for (const row of r.rows) svc.closeTunnel(row.id, 'admin-stopped');
    await audit(req, { action: 'REMOTE_ROUTER_STOPPED', resourceType: 'customer', resourceId: req.params.id, details: { stopped: r.rows.length } });
    res.json({ success: true, stopped: r.rows.length });
  } catch (e) { fail(res, e); }
});

const routerRemoteCtrl = require('../controllers/routerRemoteController');
router.get('/remote-router/admin/rescue-dhcp/status', adminOnly, routerRemoteCtrl.getRescueDhcpStatus);
router.post('/remote-router/admin/rescue-dhcp/apply', adminOnly, routerRemoteCtrl.applyRescueDhcp);
router.post('/remote-router/admin/rescue-dhcp/remove', adminOnly, routerRemoteCtrl.removeRescueDhcp);


// Manage Customer Router hub: tenant-scoped live search + active sessions.
router.get('/remote-router/admin/search', adminOnly, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 80);
    const pagingInfo = paging(req, 15);
    if (q.length < 2) return res.json(pageResult([], pagingInfo, 'customers'));
    const db = require('../db');
    const like = '%' + q.replace(/[%_\\]/g, '\\$&') + '%';
    const search = offset => db.query(
      `SELECT COUNT(*) OVER() AS matches, c.id, c.username, c.full_name, c.phone, c.package_name, c.profile,
              c.onu_mac, c.status, c.router_remote_port, c.router_remote_protocol,
              c.router_remote_detected_port, c.router_remote_detected_protocol,
              ls.address AS live_ip, ls.received_at
         FROM customers c
         LEFT JOIN LATERAL (
           SELECT address, received_at FROM pppoe_live_sessions
            WHERE tenant_id=c.tenant_id AND LOWER(username)=LOWER(c.username)
            ORDER BY received_at DESC LIMIT 1
         ) ls ON TRUE
        WHERE c.tenant_id=$1 AND (
              c.username ILIKE $2 OR c.full_name ILIKE $2 OR c.phone ILIKE $2
              OR COALESCE(c.onu_mac,'') ILIKE $2 OR COALESCE(ls.address,'') ILIKE $2)
        ORDER BY (LOWER(c.username)=LOWER($3)) DESC, c.username ASC, c.id
        LIMIT $4 OFFSET $5`, [tenantOf(req), like, q, pagingInfo.limit, offset]);
    const r = await search(pagingInfo.offset);
    const first = r.rows[0] || (pagingInfo.offset && (await search(0)).rows[0]);
    const total = Number(first?.matches ?? r.rows.length);
    const snapshot = proberSnapshot();
    res.json({ success: true, total, page: pagingInfo.page, limit: pagingInfo.limit,
      hasMore: pagingInfo.offset + pagingInfo.limit < total, customers: r.rows.map((c) => customerOut(c, snapshot)) });
  } catch (e) { fail(res, e); }
});

router.put('/remote-router/admin/customers/:customerId/mgmt-port', adminOnly, async (req, res) => {
  try {
    const id = Number(req.params.customerId);
    const port = req.body?.port;
    if (!Number.isSafeInteger(id) || id < 1 ||
        (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535))) {
      return res.status(400).json({ success: false, message: 'Enter a port from 1 to 65535 or clear it.' });
    }
    const result = await require('../db').query(
      `UPDATE customers SET router_remote_port=$1::integer,
          router_remote_protocol=CASE WHEN $1::integer IS NULL THEN 'http'
            WHEN router_remote_port=$1 THEN router_remote_protocol
            WHEN $1 IN (443,8443) THEN 'https' ELSE 'http' END,
          updated_at=NOW()
        WHERE id=$2 AND tenant_id=$3 RETURNING id`, [port, id, tenantOf(req)]);
    if (!result.rows.length) return res.status(404).json({ success:false, message:'Customer not found' });
    forgetAccess(tenantOf(req), id);
    return res.json({ success:true, customPort:port });
  } catch (e) { fail(res, e); }
});

router.get('/remote-router/admin/online', adminOnly, async (req, res) => {
  try {
    const db = require('../db');
    const snapshot = proberSnapshot();
    const proberUsers = snapshot && snapshot.state === 'online' && snapshot.data
      && Array.isArray(snapshot.data.sessions)
      ? snapshot.data.sessions.map((x) => String(x.username || x.name || '').toLowerCase()).filter(Boolean)
      : [];
    const r = await db.query(
      `SELECT c.id, c.username, c.full_name, c.phone, c.package_name, c.profile, c.onu_mac,
              c.router_remote_port, c.router_remote_protocol,
              c.router_remote_detected_port, c.router_remote_detected_protocol,
              ls.address AS live_ip, ls.received_at
         FROM customers c
         LEFT JOIN LATERAL (
           SELECT address, received_at FROM pppoe_live_sessions
            WHERE tenant_id=c.tenant_id AND LOWER(username)=LOWER(c.username)
            ORDER BY received_at DESC LIMIT 1
         ) ls ON TRUE
        WHERE c.tenant_id=$1 AND (
              LOWER(c.username) = ANY($2::text[])
              OR ls.received_at > NOW() - INTERVAL '3 minutes')
        ORDER BY c.username ASC, c.id`, [tenantOf(req), proberUsers]);
    const routers = r.rows.map((c) => customerOut(c, snapshot)).filter((c) => c.online);
    const result = pageResult(routers, paging(req, 100), 'routers');
    const tenant = tenantOf(req);
    for (const row of result.routers) Object.assign(row, observedAccess(tenant, row.id, row.liveIp));
    res.json(result);
  } catch (e) { fail(res, e); }
});

// Batched background auto-detection: max 8, tenant+online validated, cache 3min.
router.post('/remote-router/admin/check-ports', adminOnly, async (req, res) => {
  try {
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number))];
    if (!ids.length || ids.length > 8 || ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
      return res.status(400).json({ success: false, message: 'Send 1-8 valid customer IDs.' });
    }
    const force = req.body?.force === true;
    const tenant = tenantOf(req);
    const db = require('../db');
    const snapshot = proberSnapshot();
    const proberUsers = snapshot && snapshot.state === 'online' && snapshot.data && Array.isArray(snapshot.data.sessions)
      ? snapshot.data.sessions.map((x) => String(x.username || x.name || '').toLowerCase()).filter(Boolean) : [];
    const r = await db.query(
      `SELECT c.id, c.username, c.full_name, c.phone, c.package_name, c.profile, c.onu_mac,
              c.router_remote_port, c.router_remote_protocol,
              c.router_remote_detected_port, c.router_remote_detected_protocol,
              ls.address AS live_ip, ls.received_at
         FROM customers c
         LEFT JOIN LATERAL (SELECT address, received_at FROM pppoe_live_sessions
            WHERE tenant_id=c.tenant_id AND LOWER(username)=LOWER(c.username)
            ORDER BY received_at DESC LIMIT 1) ls ON TRUE
        WHERE c.tenant_id=$1 AND c.id = ANY($2::bigint[]) AND (
              LOWER(c.username) = ANY($3::text[]) OR ls.received_at > NOW() - INTERVAL '3 minutes')`,
      [tenant, ids, proberUsers]);
    const byId = new Map(r.rows.map((c) => [Number(c.id), customerOut(c, snapshot)]));
    const results = await Promise.all(ids.map(async (id) => {
      const c = byId.get(id);
      if (!c || !c.online || !c.liveIp) return { id, portStatus: 'unknown', checkedAt: null };
      const cached = observedAccess(tenant, id, c.liveIp);
      if (!force && cached.portStatus !== 'unknown') return { id, ...cached };
      const ports = c.customPort ? [c.customPort] : [8080, 80, 8081, 8888, 8443, 443];
      let found = null;
      try { found = await detectRemotePort({ ip: c.liveIp, ports, timeoutMs: 900 }); } catch (_) {}
      const result = found
        ? { portStatus: 'open', detectedPort: found.port, detectedProtocol: found.protocol, port: found.port, protocol: found.protocol }
        : { portStatus: 'closed', detectedPort: null, detectedProtocol: null, port: c.customPort || null, protocol: c.protocol || null };
      rememberAccess(tenant, id, c.liveIp, result);
      return { id, ...result, checkedAt: Date.now() };
    }));
    res.json({ success: true, results });
  } catch (e) { fail(res, e); }
});

router.get('/remote-router/admin/sessions', adminOnly, async (req, res) => {
  try {
    const db = require('../db');
    const r = await db.query(
      `SELECT s.id, s.customer_id, s.status, s.gateway_ip, s.wifi_ssid, s.device_name,
              s.expires_at, s.pair_expires_at, c.username, c.full_name
         FROM remote_router_sessions s
         LEFT JOIN customers c ON c.id=s.customer_id AND c.tenant_id=s.tenant_id
        WHERE s.tenant_id=$1 AND s.status IN ('pending','active')
          AND CASE WHEN s.status='active' THEN s.expires_at ELSE s.pair_expires_at END > NOW()
        ORDER BY s.id DESC`, [tenantOf(req)]);
    const result = pageResult(r.rows, paging(req, 30), 'sessions');
    res.json({ ...result, sessions: result.sessions.map((s) => ({ ...s,
      connected: Boolean(s.status === 'active' && svc.tunnels.get(s.id)?.socket),
      openPath: s.status === 'active' ? `/remote-router/session/${s.id}/` : null })) });
  } catch (e) { fail(res, e); }
});

// Admin: global code, not tied to a customer (sidebar / Customers header).
// Status/stop are by session id so the modal polls exactly its own session.
router.post('/remote-router/admin/code', adminOnly, async (req, res) => {
  try {
    const out = await svc.createSession({ tenantId: tenantOf(req), customerId: null, createdBy: req.session?.adminUser || 'admin' });
    await audit(req, { action: 'REMOTE_ROUTER_CODE_CREATED', resourceType: 'remote_router_session', resourceId: out.session.id, details: { sessionId: out.session.id, global: true } });
    res.json({ success: true, code: out.code, code_6digit: out.code, sessionId: out.session.id, pairExpiresAt: out.pairExpiresAt });
  } catch (e) { fail(res, e); }
});
router.get('/remote-router/admin/code/:sessionId/status', adminOnly, async (req, res) => {
  try {
    const sid = Number(req.params.sessionId);
    if (!Number.isSafeInteger(sid) || sid < 1) return res.status(400).json({ success: false, message: 'Invalid session ID' });
    const db = require('../db');
    const r = await db.query(`SELECT id,customer_id,code_6digit,status,gateway_ip,wifi_ssid,device_name,expires_at,pair_expires_at,session_token IS NOT NULL AS has_token
      FROM remote_router_sessions WHERE tenant_id=$1 AND id=$2 LIMIT 1`, [tenantOf(req), sid]);
    const s = currentSession(r.rows[0]);
    if (!s) return res.status(404).json({ success: false, message: 'Session not found' });
    res.json({ success: true, session: s, code: s.code_6digit, code_6digit: s.code_6digit,
      connected: Boolean(s.status === 'active' && svc.tunnels.get(s.id)?.socket),
      openPath: s.status === 'active' ? `/remote-router/session/${s.id}/` : null });
  } catch (e) { fail(res, e); }
});
router.post('/remote-router/admin/code/:sessionId/stop', adminOnly, async (req, res) => {
  try {
    const sid = Number(req.params.sessionId);
    if (!Number.isSafeInteger(sid) || sid < 1) return res.status(400).json({ success: false, message: 'Invalid session ID' });
    const db = require('../db');
    const r = await db.query(`UPDATE remote_router_sessions SET status='stopped',stopped_by=$1,ended_at=NOW()
      WHERE tenant_id=$2 AND id=$3 AND status IN ('pending','active') RETURNING id`,
      [req.session?.adminUser || 'admin', tenantOf(req), sid]);
    for (const row of r.rows) svc.closeTunnel(row.id, 'admin-stopped');
    await audit(req, { action: 'REMOTE_ROUTER_STOPPED', resourceType: 'remote_router_session', resourceId: sid, details: { stopped: r.rows.length, global: true } });
    res.json({ success: true, stopped: r.rows.length });
  } catch (e) { fail(res, e); }
});

// ---------------------------------------------------------------------------
// Pairing abuse limit: 5 FAILED preview/allow attempts per IP+code, then a
// lockout for the rest of the pairing window. In-memory by design (single
// Render instance serves pairing; a restart clears counters, which is
// acceptable because codes themselves expire in 15 minutes and a fresh code
// must be issued by an admin). Success clears the counter for that IP+code.
// ---------------------------------------------------------------------------
const PAIR_MAX_FAILURES = 5;
const PAIR_LOCKOUT_MS = 15 * 60 * 1000;
function createPairingRateLimiter({ maxFailures = PAIR_MAX_FAILURES, lockoutMs = PAIR_LOCKOUT_MS, now = Date.now } = {}) {
  const entries = new Map(); // ip|code -> { failures, lockedUntil, lastAt }
  const keyOf = (ip, code) => String(ip || 'unknown') + '|' + String(code || '').trim();
  function prune(at) {
    for (const [k, e] of entries) if (e.lockedUntil <= at && at - e.lastAt > lockoutMs) entries.delete(k);
  }
  return {
    // Returns { locked, retryAfterSeconds } for an attempt about to run.
    check(ip, code) {
      const at = now(); prune(at);
      const e = entries.get(keyOf(ip, code));
      if (e && e.lockedUntil > at) return { locked: true, retryAfterSeconds: Math.ceil((e.lockedUntil - at) / 1000) };
      return { locked: false, retryAfterSeconds: 0 };
    },
    recordFailure(ip, code) {
      const at = now(); prune(at);
      const k = keyOf(ip, code);
      const e = entries.get(k) || { failures: 0, lockedUntil: 0, lastAt: at };
      e.failures += 1; e.lastAt = at;
      if (e.failures >= maxFailures) e.lockedUntil = at + lockoutMs;
      entries.set(k, e);
      return { failures: e.failures, locked: e.lockedUntil > at, retryAfterSeconds: e.lockedUntil > at ? Math.ceil((e.lockedUntil - at) / 1000) : 0 };
    },
    recordSuccess(ip, code) { entries.delete(keyOf(ip, code)); },
    _entries: entries,
  };
}
const pairingRateLimiter = createPairingRateLimiter();
const pairClientIp = (req) => String(req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown');
// App-integrity attestation (Play Integrity etc.) is accepted and logged
// when the app sends it, but never required: older app builds without it
// must keep pairing. Only presence is logged, never the token value.
function noteIntegrity(req, stage) {
  const present = Boolean(req.headers?.['x-app-integrity'] || req.headers?.['x-play-integrity'] || req.body?.integrity_token || req.body?.integrityToken);
  console.info('[RemotePair] ' + stage + ' integrity ' + (present ? 'present' : 'absent (legacy app)'));
  return present;
}
function pairGate(req, res) {
  const gate = pairingRateLimiter.check(pairClientIp(req), req.body?.code);
  if (!gate.locked) return true;
  res.setHeader('Retry-After', String(gate.retryAfterSeconds));
  res.status(429).json({ success: false, message: 'Too many failed pairing attempts. Try again later.', retryAfterSeconds: gate.retryAfterSeconds });
  return false;
}

// Public startup branding: helpline on the app's initial screen,
// before a code is entered. Tenant comes from the request host.
router.get('/remote-router/branding', async (req, res) => {
  try {
    const out = await svc.publicBranding({ tenantId: tenantOf(req) });
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json({ success: true, ...out });
  } catch (e) { fail(res, e); }
});

// Public app pairing (code + app_secret)
router.post('/remote-router/pair/preview', async (req, res) => {
  noteIntegrity(req, 'preview');
  if (!pairGate(req, res)) return;
  try {
    const out = await svc.preview({ code: req.body.code, wifiSsid: req.body.wifi_ssid, gatewayIp: req.body.gateway_ip, deviceName: req.body.device_name });
    pairingRateLimiter.recordSuccess(pairClientIp(req), req.body?.code);
    res.json({ success: true, ...out });
  } catch (e) { pairingRateLimiter.recordFailure(pairClientIp(req), req.body?.code); fail(res, e); }
});
router.post('/remote-router/pair/allow', async (req, res) => {
  noteIntegrity(req, 'allow');
  if (!pairGate(req, res)) return;
  try {
    const out = await svc.allow({ code: req.body.code, appSecret: req.body.app_secret });
    pairingRateLimiter.recordSuccess(pairClientIp(req), req.body?.code);
    await audit({ tenantId: out.session.tenant_id, actorUsername: 'customer-app', actorRole: 'customer' },
      { action: 'REMOTE_ROUTER_ALLOWED', resourceType: 'customer', resourceId: out.session.customer_id, tenantId: out.session.tenant_id, details: { sessionId: out.session.id } });
    res.json({ success: true, sessionToken: out.sessionToken, expiresAt: out.expiresAt, wsNamespace: out.wsNamespace });
  } catch (e) { pairingRateLimiter.recordFailure(pairClientIp(req), req.body?.code); fail(res, e); }
});
router.post('/remote-router/pair/stop', async (req, res) => {
  try {
    const s = await svc.stop({ sessionToken: req.body.session_token, code: req.body.code, stoppedBy: 'customer' });
    if (s) await audit({ tenantId: s.tenant_id, actorUsername: 'customer-app', actorRole: 'customer' },
      { action: 'REMOTE_ROUTER_STOPPED', resourceType: 'customer', resourceId: s.customer_id, tenantId: s.tenant_id, details: { by: 'customer' } });
    res.json({ success: true, stopped: Boolean(s) });
  } catch (e) { fail(res, e); }
});

// Admin reverse proxy over the tunnel. Token form per spec, plus session-id
// form used by Customer 360 (token itself never needs to reach the browser).
//
// Referer fallback: router pages loaded through the proxy sometimes request
// root-relative assets/XHR that body rewriting cannot catch (JS-built URLs,
// fetch('/api/...'), <link> injected at runtime). Those requests land on the
// panel at /css/..., /js/..., /cgi-bin/..., /webpages/..., /luci-static/...,
// /api/... etc. When the Referer is a proxied router page
// (/remote-router/session/:id/... or /remote-router/:token/...) the request
// is proxied through that session's tunnel instead of hitting the panel.
// Strict gates, all required: same-host Referer (and Origin when present),
// admin role (adminOnly), session belongs to the request tenant, session
// active. Anything else is refused, never served from the panel.
const REFERER_FALLBACK_PREFIXES = ['/css/', '/js/', '/cgi-bin/', '/webpages/', '/luci-static/', '/api/', '/images/', '/img/', '/assets/', '/fonts/', '/static/', '/html/', '/dashboard', '/home', '/main'];
const REFERER_SESSION_RE = /^\/remote-router\/session\/(\d+)(?:\/|$)/;
const REFERER_TOKEN_RE = /^\/remote-router\/([^/]+)(?:\/|$)/;
const REFERER_RESERVED = new Set(['session', 'pair', 'admin']);

function parseRefererSession(req) {
  const referer = String(req.headers?.referer || req.headers?.referrer || '');
  if (!referer) return null;
  let url;
  try { url = new URL(referer); } catch (_) { return null; }
  // Same-host only: a foreign page must never be able to aim an admin's
  // browser (and its session cookie) at a tunnel session.
  const host = String(req.headers?.host || '').toLowerCase();
  if (host && url.host.toLowerCase() !== host) return null;
  const origin = String(req.headers?.origin || '');
  if (origin) {
    try { if (new URL(origin).host.toLowerCase() !== host) return null; } catch (_) { return null; }
  }
  const byId = url.pathname.match(REFERER_SESSION_RE);
  if (byId) return { sessionId: Number(byId[1]), prefix: '/remote-router/session/' + byId[1] };
  const byToken = url.pathname.match(REFERER_TOKEN_RE);
  if (byToken && !REFERER_RESERVED.has(byToken[1])) return { sessionToken: byToken[1], prefix: '/remote-router/' + byToken[1] };
  return null;
}

const REFERER_FALLBACK_EXACT = new Set(['/', '/index.html', '/login.html', '/home.html', '/main.html', '/dashboard.html', '/login', '/index', '/favicon.ico']);
function refererFallbackTarget(req) {
  const pathOnly = String(req.path || String(req.url || '').split('?')[0] || '');
  if (!REFERER_FALLBACK_EXACT.has(pathOnly)
      && !REFERER_FALLBACK_PREFIXES.some((prefix) => pathOnly.startsWith(prefix))) return null;
  return parseRefererSession(req);
}

async function loadProxySession(ref, req, query) {
  const run = query || require('../db').query;
  if (ref.sessionToken) return svc.sessionByToken(ref.sessionToken, query);
  const r = await run('SELECT * FROM remote_router_sessions WHERE id=$1 AND tenant_id=$2', [Number(ref.sessionId), tenantOf(req)]);
  return r.rows[0] || null;
}

// Shared proxy core for the explicit /remote-router/... routes and the
// referer fallback. `deps` lets tests inject a mock tunnel + session lookup.

// Per-session static asset cache: embedded router TLS serves each
// css/js/image in seconds (live log: 5-7s gaps between assets), and a
// reload re-fetches all of them through the tunnel. Cache GET 200
// static assets per session and serve repeats instantly.
const assetCache = new Map(); // sessionId -> Map(path -> {status,headers,body})
const ASSET_RE = /\.(css|js|png|jpe?g|gif|svg|ico|woff2?|ttf)(\?|$)/i;
function cachedAsset(sessionId, path) {
  return assetCache.get(Number(sessionId))?.get(path) || null;
}
function storeAsset(sessionId, path, out) {
  if (!ASSET_RE.test(path) || Number(out.status) !== 200) return;
  const body = Buffer.from(out.body || '', 'base64');
  if (body.length > 2 * 1024 * 1024) return;
  let m = assetCache.get(Number(sessionId));
  if (!m) { m = new Map(); assetCache.set(Number(sessionId), m); }
  if (m.size >= 100) m.clear();
  m.set(path, { status: 200, headers: out.headers || {}, body: out.body });
}
async function proxyThroughTunnel(req, res, ref, deps = {}) {
  try {
    const session = deps.session !== undefined ? deps.session : await loadProxySession(ref, req, deps.query);
    // Tenant check is strict even for the token form: the session must
    // belong to the workspace this request resolved to.
    if (!session || Number(session.tenant_id) !== tenantOf(req)) return res.status(404).send('Session not found');
    if (session.status !== 'active') return res.status(410).send('Session is not active');
    const prefix = ref.prefix || (ref.sessionToken ? `/remote-router/${ref.sessionToken}` : `/remote-router/session/${session.id}`);
    const path = ref.path !== undefined ? ref.path
      : '/' + (req.params[0] || '') + (req.url.includes('?') ? '?' + req.url.split('?').slice(1).join('?') : '');
    // ONLY a clean minimal whitelist goes to the router: embedded
    // router servers 400 on browser/Cloudflare/Express header bulk
    // (connect.sid, cf_*, X-Forwarded-*, Sec-Fetch-*, br/zstd...).
    // Host is strictly the gateway; Origin/Referer are rewritten to
    // the gateway; router cookies round-trip via Path scoping
    // (exact cookie names) so panel cookies never reach
    // the router and router JS can read its own session cookie.
    const headers = svc.buildRouterHeaders({
      method: req.method, headers: req.headers,
      gatewayIp: session.gateway_ip, sessionId: session.id, path,
    });
    // Exact raw POST/PUT bytes: /remote-router is mounted with
    // express.raw BEFORE the global json/urlencoded parsers (server.js)
    // and the referer fallback captures raw too, so a router login form
    // body arrives here untouched. If a parser ever ran first, rebuild
    // the exact form encoding instead of JSON-stringifying it (that
    // silently broke router logins).
    let body = null;
    if (!['GET', 'HEAD'].includes(req.method)) {
      if (Buffer.isBuffer(req.body)) body = req.body;
      else if (typeof req.body === 'string') body = Buffer.from(req.body);
      else if (req.body && typeof req.body === 'object' && Object.keys(req.body).length) {
        body = Buffer.from(/x-www-form-urlencoded/i.test(req.headers['content-type'] || '')
          ? new URLSearchParams(req.body).toString()
          : JSON.stringify(req.body));
      } else body = Buffer.alloc(0);
      // Exact length of the relayed body (Android/OkHttp sets its own
      // on the wire; this keeps the tunnel payload self-describing).
      headers['content-length'] = String(body.length);
    }
    const tunnelRequest = deps.tunnelRequest || svc.tunnelRequest;
    if (req.method === 'GET' && ASSET_RE.test(path)) {
      const hit = cachedAsset(session.id, path);
      if (hit) {
        const hitHeaders = svc.sanitizeRelayHeaders(hit.headers);
        for (const [k, v] of Object.entries(hitHeaders)) {
          if (k.toLowerCase() !== 'set-cookie') res.setHeader(k, v);
        }
        const buf = svc.rewriteBody(Buffer.from(hit.body || '', 'base64'),
          hitHeaders['content-type'] || hitHeaders['Content-Type'], prefix, session.gateway_ip);
        res.setHeader('Content-Length', String(buf.length));
        return res.status(200).send(buf);
      }
    }
    // Digest translation: browser answered our Basic challenge over
    // HTTPS; compute the router's Digest header for the exact path.
    const basicCreds = svc.parseBasicCredentials(req.headers.authorization);
    const applyDigest = () => {
      const challenge = svc.getDigestChallenge(session.id);
      if (basicCreds && challenge) {
        headers.authorization = svc.buildDigestAuthorization({
          challenge, username: basicCreds.username, password: basicCreds.password,
          method: req.method, uri: path, body,
        });
        return true;
      }
      return false;
    };
    applyDigest();
    let out = await tunnelRequest(session, { method: req.method, path, headers, body });
    // Router answered 401 Digest (first challenge, or stale nonce):
    // store it; with Basic credentials already in hand, retry once
    // automatically with a fresh Digest response.
    const challengeOf = (o) => {
      const h = {};
      for (const [k, v] of Object.entries(o.headers || {})) h[String(k).toLowerCase()] = v;
      return svc.parseDigestChallenge(h['www-authenticate']);
    };
    if (Number(out.status) === 401 && challengeOf(out)) {
      svc.storeDigestChallenge(session.id,
        Object.entries(out.headers || {}).find(([k]) => String(k).toLowerCase() === 'www-authenticate')?.[1]);
      if (basicCreds && applyDigest()) {
        out = await tunnelRequest(session, { method: req.method, path, headers, body });
        if (Number(out.status) === 401 && challengeOf(out)) {
          svc.storeDigestChallenge(session.id,
            Object.entries(out.headers || {}).find(([k]) => String(k).toLowerCase() === 'www-authenticate')?.[1]);
        }
      }
    }
    // Do NOT clear the challenge on success: the browser keeps sending
    // Basic for every asset, and each request must be translated to
    // Digest again (live log: clearing it made parallel assets go out
    // as Basic and the Netis router answered 400).
    // Race cover: an asset sent as Basic before the challenge was
    // stored gets 400/401 from a Digest router — retry once as Digest.
    // Browser may send cached Basic before any challenge is stored for
    // this session (new session / server restart): a Digest router
    // answers 400, never 401, so the challenge is never learned.
    // Probe once without credentials to learn it, then retry as Digest.
    if (Number(out.status) >= 400 && basicCreds
        && /^Basic\s/i.test(headers.authorization || '')
        && !svc.getDigestChallenge(session.id)) {
      const probeHeaders = { ...headers };
      delete probeHeaders.authorization;
      delete probeHeaders['content-length'];
      const probe = await tunnelRequest(session, { method: 'GET', path: '/', headers: probeHeaders, body: null });
      if (challengeOf(probe)) {
        svc.storeDigestChallenge(session.id,
          Object.entries(probe.headers || {}).find(([k]) => String(k).toLowerCase() === 'www-authenticate')?.[1]);
      }
    }
    if (Number(out.status) >= 400 && basicCreds
        && /^Basic\s/i.test(headers.authorization || '')
        && svc.getDigestChallenge(session.id) && applyDigest()) {
      out = await tunnelRequest(session, { method: req.method, path, headers, body });
      if (Number(out.status) === 401 && challengeOf(out)) {
        svc.storeDigestChallenge(session.id,
          Object.entries(out.headers || {}).find(([k]) => String(k).toLowerCase() === 'www-authenticate')?.[1]);
      }
    }
    if (req.method === 'GET') storeAsset(session.id, path, out);
    const outHeaders = svc.sanitizeRelayHeaders(out.headers || {});
    for (const [k, v] of Object.entries(outHeaders)) {
      const lk = k.toLowerCase();
      if (lk === 'www-authenticate' && svc.parseDigestChallenge(v)) {
        // Never pass a Digest challenge to the browser (hash would be
        // computed over the proxied URI); challenge with Basic instead
        // and translate server-side on the retry.
        svc.storeDigestChallenge(session.id, v);
        res.setHeader(k, 'Basic realm="Router Login"');
      }
      else if (lk === 'location') res.setHeader(k, svc.rewriteLocation(v, prefix, session.gateway_ip));
      else if (lk === 'set-cookie') res.setHeader(k, (Array.isArray(v) ? v : [v]).map((c) => svc.rewriteSetCookie(c, prefix)));
      else res.setHeader(k, v);
    }
    const buf = svc.rewriteBody(Buffer.from(out.body || '', 'base64'), outHeaders['content-type'] || outHeaders['Content-Type'], prefix, session.gateway_ip);
    // Exact length of the final (decompressed, rewritten) body: the
    // router's original content-length was stripped above, and a
    // missing/wrong length is what made browsers hang on assets.
    if (![204, 304].includes(Number(out.status))) res.setHeader('Content-Length', String(buf.length));
    res.status(Number(out.status) || 200).send(buf);
  } catch (e) { res.status(e.status || 502).send(e.message); }
}

async function proxy(req, res) {
  const ref = req.params.sessionToken
    ? { sessionToken: req.params.sessionToken }
    : { sessionId: Number(req.params.sessionId) };
  return proxyThroughTunnel(req, res, ref);
}
router.all('/remote-router/session/:sessionId/*', adminOnly, proxy);
router.all('/remote-router/:sessionToken/*', adminOnly, proxy);

// Middleware for server.js: mounted BEFORE express.static and the panel API
// routes so a router's /css or /api request is not answered by the panel.
// Non-matching requests fall through untouched; matching requests must pass
// admin auth + tenant check or are refused here.
function createRemoteRefererFallback(deps = {}) {
  const auth = deps.adminOnly || adminOnly;
  const middleware = function remoteRefererFallback(req, res, next) {
    const target = refererFallbackTarget(req);
    if (!target) return next();
    return auth(req, res, (err) => {
      if (err) return next(err);
      if (res.headersSent) return;
      const q = String(req.url || '').includes('?') ? '?' + String(req.url).split('?').slice(1).join('?') : '';
      const pathOnly = String(req.path || String(req.url || '').split('?')[0] || '');
      return proxyThroughTunnel(req, res, { ...target, path: pathOnly + q }, deps);
    });
  };
  middleware.shouldHandle = (req) => Boolean(refererFallbackTarget(req));
  return middleware;
}
const remoteRefererFallback = createRemoteRefererFallback();

module.exports = router;
module.exports.remoteRefererFallback = remoteRefererFallback;
module.exports.createRemoteRefererFallback = createRemoteRefererFallback;
module.exports.refererFallbackTarget = refererFallbackTarget;
module.exports.parseRefererSession = parseRefererSession;
module.exports.proxyThroughTunnel = proxyThroughTunnel;
module.exports.createPairingRateLimiter = createPairingRateLimiter;
module.exports.pairingRateLimiter = pairingRateLimiter;
module.exports.PAIR_MAX_FAILURES = PAIR_MAX_FAILURES;
module.exports.PAIR_LOCKOUT_MS = PAIR_LOCKOUT_MS;
