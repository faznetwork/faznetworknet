'use strict';
const express = require('express');
const { requireRole, currentRole } = require('../middleware/rbac');
const svc = require('../services/remoteTunnelService');
const { audit } = require('../services/auditService');
const router = express.Router();
const adminOnly = requireRole(['super_admin', 'tenant_admin', 'admin']);
const tenantOf = (req) => Number(req.tenantId || req.session?.tenantId || 1) || 1;
const fail = (res, e) => res.status(e.status || 500).json({ success: false, message: e.message });

// Customer 360 key is the PPPoE username (e.g. 10006), not customers.id:
// resolve id-or-username within the tenant; super-admin has global scope
// like the other Customer 360 endpoints.
const isSuper = (req) => currentRole(req) === 'super_admin';
async function resolveReqCustomer(req) {
  return svc.resolveCustomer({ tenantId: tenantOf(req), customerKey: req.params.id, allowAnyTenant: isSuper(req) });
}

// Admin: generate code for a customer
router.post('/customers/:id/remote-app-code', adminOnly, async (req, res) => {
  try {
    const out = await svc.createSession({ tenantId: tenantOf(req), customerId: req.params.id, allowAnyTenant: isSuper(req), createdBy: req.session?.adminUser || 'admin' });
    await audit(req, { action: 'REMOTE_ROUTER_CODE_CREATED', resourceType: 'customer', resourceId: req.params.id, details: { sessionId: out.session.id } });
    res.json({ success: true, code: out.code, code_6digit: out.code, appSecret: out.appSecret, sessionId: out.session.id, pairExpiresAt: out.pairExpiresAt });
  } catch (e) { fail(res, e); }
});
router.get('/customers/:id/remote-app-code/status', adminOnly, async (req, res) => {
  try {
    await svc.cleanupExpired();
    const cust = await resolveReqCustomer(req);
    if (!cust) return res.status(404).json({ success: false, message: 'Customer not found' });
    const db = require('../db');
    const r = await db.query(`SELECT id,customer_id,code_6digit,status,gateway_ip,wifi_ssid,device_name,expires_at,pair_expires_at,session_token IS NOT NULL AS has_token
      FROM remote_router_sessions WHERE tenant_id=$1 AND customer_id=$2 ORDER BY id DESC LIMIT 1`, [cust.tenant_id ?? tenantOf(req), cust.id]);
    const s = r.rows[0] || null;
    // sessionToken for Open Router is only exposed via a signed short path:
    // we return the proxy path using the stored hash lookup token the admin
    // received at creation is not kept, so status returns session id and the
    // UI opens /remote-router/session/:id which resolves server-side.
    res.json({ success: true, session: s, connected: Boolean(s && svc.tunnels.has(s.id)),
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
      [req.session?.adminUser || 'admin', cust.tenant_id ?? tenantOf(req), cust.id]);
    for (const row of r.rows) svc.closeTunnel(row.id, 'admin-stopped');
    await audit(req, { action: 'REMOTE_ROUTER_STOPPED', resourceType: 'customer', resourceId: req.params.id, details: { stopped: r.rows.length } });
    res.json({ success: true, stopped: r.rows.length });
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
    await svc.cleanupExpired();
    const db = require('../db');
    const r = await db.query(`SELECT id,customer_id,code_6digit,status,gateway_ip,wifi_ssid,device_name,expires_at,pair_expires_at,session_token IS NOT NULL AS has_token
      FROM remote_router_sessions WHERE tenant_id=$1 AND id=$2 LIMIT 1`, [tenantOf(req), Number(req.params.sessionId)]);
    const s = r.rows[0] || null;
    if (!s) return res.status(404).json({ success: false, message: 'Session not found' });
    res.json({ success: true, session: s, code: s.code_6digit, code_6digit: s.code_6digit,
      connected: Boolean(svc.tunnels.has(s.id)),
      openPath: s.status === 'active' ? `/remote-router/session/${s.id}/` : null });
  } catch (e) { fail(res, e); }
});
router.post('/remote-router/admin/code/:sessionId/stop', adminOnly, async (req, res) => {
  try {
    const db = require('../db');
    const r = await db.query(`UPDATE remote_router_sessions SET status='stopped',stopped_by=$1,ended_at=NOW()
      WHERE tenant_id=$2 AND id=$3 AND status IN ('pending','active') RETURNING id`,
      [req.session?.adminUser || 'admin', tenantOf(req), Number(req.params.sessionId)]);
    for (const row of r.rows) svc.closeTunnel(row.id, 'admin-stopped');
    await audit(req, { action: 'REMOTE_ROUTER_STOPPED', resourceType: 'remote_router_session', resourceId: req.params.sessionId, details: { stopped: r.rows.length, global: true } });
    res.json({ success: true, stopped: r.rows.length });
  } catch (e) { fail(res, e); }
});

// Public app pairing (code + app_secret)
router.post('/remote-router/pair/preview', async (req, res) => {
  try { res.json({ success: true, ...(await svc.preview({ code: req.body.code, wifiSsid: req.body.wifi_ssid, gatewayIp: req.body.gateway_ip, deviceName: req.body.device_name })) }); }
  catch (e) { fail(res, e); }
});
router.post('/remote-router/pair/allow', async (req, res) => {
  try {
    const out = await svc.allow({ code: req.body.code, appSecret: req.body.app_secret });
    await audit({ tenantId: out.session.tenant_id, actorUsername: 'customer-app', actorRole: 'customer' },
      { action: 'REMOTE_ROUTER_ALLOWED', resourceType: 'customer', resourceId: out.session.customer_id, tenantId: out.session.tenant_id, details: { sessionId: out.session.id } });
    res.json({ success: true, sessionToken: out.sessionToken, expiresAt: out.expiresAt, wsNamespace: out.wsNamespace });
  } catch (e) { fail(res, e); }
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
async function proxy(req, res) {
  try {
    const db = require('../db');
    let session = null;
    if (req.params.sessionToken) session = await svc.sessionByToken(req.params.sessionToken);
    else {
      const r = await db.query('SELECT * FROM remote_router_sessions WHERE id=$1 AND tenant_id=$2', [Number(req.params.sessionId), tenantOf(req)]);
      session = r.rows[0] || null;
    }
    if (!session || session.tenant_id !== tenantOf(req)) return res.status(404).send('Session not found');
    if (session.status !== 'active') return res.status(410).send('Session is not active');
    const prefix = req.params.sessionToken ? `/remote-router/${req.params.sessionToken}` : `/remote-router/session/${session.id}`;
    const path = '/' + (req.params[0] || '') + (req.url.includes('?') ? '?' + req.url.split('?').slice(1).join('?') : '');
    const headers = { ...req.headers };
    delete headers.cookie; delete headers['content-length']; delete headers['accept-encoding'];
    // The router must see itself as Host/Origin/Referer, not the panel:
    // many router UIs reject form posts whose Origin/Referer is foreign.
    if (session.gateway_ip) {
      headers.host = session.gateway_ip;
      if (headers.origin) headers.origin = `http://${session.gateway_ip}`;
      if (headers.referer) headers.referer = `http://${session.gateway_ip}/`;
    } else delete headers.host;
    const body = ['GET', 'HEAD'].includes(req.method) ? null
      : (Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {})));
    const out = await svc.tunnelRequest(session, { method: req.method, path, headers, body });
    const outHeaders = out.headers || {};
    for (const [k, v] of Object.entries(outHeaders)) {
      const lk = k.toLowerCase();
      if (['content-length', 'transfer-encoding', 'connection'].includes(lk)) continue;
      if (lk === 'location') res.setHeader(k, svc.rewriteLocation(v, prefix, session.gateway_ip));
      else if (lk === 'set-cookie') res.setHeader(k, (Array.isArray(v) ? v : [v]).map((c) => svc.rewriteSetCookie(c, prefix)));
      else res.setHeader(k, v);
    }
    const buf = svc.rewriteBody(Buffer.from(out.body || '', 'base64'), outHeaders['content-type'] || outHeaders['Content-Type'], prefix, session.gateway_ip);
    res.status(Number(out.status) || 200).send(buf);
  } catch (e) { res.status(e.status || 502).send(e.message); }
}
router.all('/remote-router/session/:sessionId/*', adminOnly, proxy);
router.all('/remote-router/:sessionToken/*', adminOnly, proxy);
module.exports = router;
