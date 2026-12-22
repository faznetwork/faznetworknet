"use strict";

// PR1: Customer 360 router remote access (direct open + temporary public
// dst-nat forward). Panel is the source of truth: every temporary rule we
// create on MikroTik carries a unique comment tag and is recorded in
// router_temp_forwards; cleanup only ever removes rules whose comment
// matches our own tag, never foreign NAT rules.

const crypto = require("node:crypto");
const net = require("node:net");
const tls = require("node:tls");

const COMMENT_PREFIX = "faz-temp-forward:";
const MIN_TTL_MINUTES = 15;
const MAX_TTL_MINUTES = 30;
const DEFAULT_REMOTE_PORT = 8080; // legacy export only; never assumed anymore
const CANDIDATE_PORTS = [80, 8080, 8888, 8081, 8000, 443, 8443, 88];
const SESSION_FRESH_MS = 3 * 60 * 1000;
const PROBE_TIMEOUT_MS = 700;

function protocolForPort(port) {
  return [443, 8443].includes(Number(port)) ? "https" : "http";
}

function fail(message, statusCode = 400, code = "ROUTER_REMOTE_INVALID") {
  return Object.assign(new Error(message), { statusCode, code });
}

function isValidIpv4(value) {
  const parts = String(value || "").trim().split(".");
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

function isValidHost(value) {
  const host = String(value || "").trim();
  if (!host || host.length > 253 || /[\s/@?#:]/.test(host) || host.includes("://")) return false;
  if (/^[\d.]+$/.test(host)) return isValidIpv4(host);
  return /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/.test(host);
}

function validateRemotePort(value) {
  if (value === null || value === undefined || value === "") return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw fail("Router remote port must be a whole number between 1 and 65535.");
  }
  return port;
}

function validateProtocol(value) {
  const protocol = String(value || "http").trim().toLowerCase();
  if (!["http", "https"].includes(protocol)) throw fail("Router remote protocol must be http or https.");
  return protocol;
}

function validateCustomerRemoteSettings(body = {}) {
  return {
    router_remote_port: validateRemotePort(body.router_remote_port ?? body.routerRemotePort),
    router_remote_protocol: validateProtocol(body.router_remote_protocol ?? body.routerRemoteProtocol),
    router_brand: String(body.router_brand ?? body.routerBrand ?? "").trim().slice(0, 80) || null
  };
}

// "1075-1090" -> {start,end}; empty -> null. Range capped at 1024 ports so a
// typo cannot reserve the whole port space.
function parsePortRange(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const match = text.match(/^(\d{1,5})\s*-\s*(\d{1,5})$/);
  if (!match) throw fail("Temp forward port range must look like 1075-1090.");
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (start < 1 || end > 65535 || start > end) throw fail("Temp forward port range must be within 1-65535, low-high.");
  if (end - start + 1 > 1024) throw fail("Temp forward port range is too large (max 1024 ports).");
  return { start, end, text: `${start}-${end}` };
}

function validateRouterPublicSettings(body = {}) {
  const hostRaw = String(body.public_access_host ?? body.publicAccessHost ?? "").trim();
  const range = parsePortRange(body.temp_forward_port_range ?? body.tempForwardPortRange);
  if (hostRaw && !isValidHost(hostRaw)) {
    throw fail("Public access host must be a valid IPv4 address or hostname (no protocol or port).");
  }
  if (Boolean(hostRaw) !== Boolean(range)) {
    throw fail("Set both the public access host and the temp forward port range, or leave both empty.");
  }
  return { public_access_host: hostRaw || null, temp_forward_port_range: range ? range.text : null };
}

function clampTtlMinutes(value) {
  const minutes = Number(value);
  if (!Number.isFinite(minutes)) return MAX_TTL_MINUTES;
  return Math.min(MAX_TTL_MINUTES, Math.max(MIN_TTL_MINUTES, Math.round(minutes)));
}

function directUrl({ protocol, ip, port }) {
  if (!isValidIpv4(ip)) return null;
  const validPort = validateRemotePort(port);
  if (!validPort) return null;
  return `${validateProtocol(protocol)}://${String(ip).trim()}:${validPort}`;
}

function tempUrl({ protocol, publicHost, publicPort }) {
  if (!isValidHost(publicHost)) return null;
  return `${validateProtocol(protocol)}://${String(publicHost).trim()}:${validateRemotePort(publicPort)}`;
}

function pickFreePort(range, usedPorts) {
  const used = new Set((usedPorts || []).map(Number));
  for (let port = range.start; port <= range.end; port++) {
    if (!used.has(port)) return port;
  }
  return null;
}

// Random unused port in range (never sequential/predictable). randomInt is
// injectable for tests; defaults to crypto.randomInt.
function pickRandomFreePort(range, usedPorts, randomInt) {
  const used = new Set((usedPorts || []).map(Number));
  const free = [];
  for (let port = range.start; port <= range.end; port++) {
    if (!used.has(port)) free.push(port);
  }
  if (!free.length) return null;
  const pick = typeof randomInt === "function" ? randomInt : crypto.randomInt;
  const index = Math.abs(Math.floor(pick(free.length))) % free.length;
  return free[index];
}

// Single-source live IP: prober /ppp/active snapshot first (same source as
// the Customer 360 header). When the prober has a session list it is
// authoritative (not found = offline). Only when it has none do we fall
// back to pppoe_live_sessions, and only if received_at is <= 3 min old.
// The saved customers.remote_address is never used.
function resolveLiveIp({ username, sessionRow, proberSnapshot, now = new Date() }) {
  const snapshot = proberSnapshot;
  const sessions = snapshot && snapshot.state === "online" && snapshot.data
    && Array.isArray(snapshot.data.sessions) ? snapshot.data.sessions : null;
  if (sessions) {
    const target = String(username || "").trim().toLowerCase();
    const session = sessions.find((item) => item
      && String(item.username || item.name || "").trim().toLowerCase() === target
      && (!item.service || String(item.service).toLowerCase() === "pppoe"));
    const ip = session && isValidIpv4(session.address) ? String(session.address).trim() : null;
    return { liveIp: ip, source: ip ? "prober" : null, online: Boolean(ip) };
  }
  const receivedMs = sessionRow?.received_at ? new Date(sessionRow.received_at).getTime() : NaN;
  const ageMs = now.getTime() - receivedMs;
  if (sessionRow && isValidIpv4(sessionRow.address)
      && Number.isFinite(ageMs) && ageMs >= -60000 && ageMs <= SESSION_FRESH_MS) {
    return { liveIp: String(sessionRow.address).trim(), source: "pppoe_live_sessions", online: true };
  }
  return { liveIp: null, source: null, online: false };
}

function defaultProberSnapshot() {
  try {
    return require("./routerStatusProber").getRouterStatusSnapshot();
  } catch (_) {
    return null;
  }
}

// One port probe from this server: HTTP HEAD for http ports, TLS handshake
// for https ports. Resolves true only when a web UI actually answers.
function probePort(ip, port, { timeoutMs = PROBE_TIMEOUT_MS, protocol } = {}) {
  const proto = protocol || protocolForPort(port);
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => { if (!done) { done = true; try { socket.destroy(); } catch (_) {} resolve(value); } };
    const socket = proto === "https"
      ? tls.connect({ host: ip, port, servername: ip, rejectUnauthorized: false, timeout: timeoutMs })
      : net.connect({ host: ip, port, timeout: timeoutMs });
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    if (proto === "https") {
      socket.once("secureConnect", () => finish(true));
    } else {
      socket.once("connect", () => {
        socket.write(`HEAD / HTTP/1.0\r\nHost: ${ip}\r\nConnection: close\r\n\r\n`);
      });
      socket.once("data", (chunk) => finish(/^HTTP\//.test(String(chunk))));
      socket.once("close", () => finish(false));
    }
  });
}

// Auto-detect: parallel local probe first (fast on LAN/VPN), then serial
// MikroTik /tool/fetch fallback (cloud, where private IPs are unroutable
// from Node). Highest-priority candidate that answers wins locally.
async function detectRemotePort({ ip, ports = CANDIDATE_PORTS, probeFn, mikrotik, timeoutMs = PROBE_TIMEOUT_MS }) {
  const probe = typeof probeFn === "function" ? probeFn : probePort;
  const candidates = [...new Set((ports || []).map(Number).filter((p) => p >= 1 && p <= 65535))];
  const results = await Promise.all(candidates.map(async (port) => {
    try { return await probe(ip, port, { timeoutMs, protocol: protocolForPort(port) }); }
    catch (_) { return false; }
  }));
  const localIndex = results.findIndex(Boolean);
  if (localIndex >= 0) {
    const port = candidates[localIndex];
    return { port, protocol: protocolForPort(port), method: "local" };
  }
  if (mikrotik && typeof mikrotik.probeHttpViaFetch === "function") {
    for (const port of candidates) {
      try {
        const ok = await mikrotik.probeHttpViaFetch({ ip, port, protocol: protocolForPort(port), timeoutMs });
        if (ok) return { port, protocol: protocolForPort(port), method: "mikrotik-fetch" };
      } catch (_) { /* try next candidate */ }
    }
  }
  return null;
}

async function probeOnePort({ ip, port, protocol, probeFn, mikrotik, timeoutMs = PROBE_TIMEOUT_MS }) {
  const probe = typeof probeFn === "function" ? probeFn : probePort;
  try {
    if (await probe(ip, port, { timeoutMs, protocol })) return "local";
  } catch (_) {}
  if (mikrotik && typeof mikrotik.probeHttpViaFetch === "function") {
    try {
      if (await mikrotik.probeHttpViaFetch({ ip, port, protocol, timeoutMs })) return "mikrotik-fetch";
    } catch (_) {}
  }
  return null;
}

function commentTag(token) {
  return COMMENT_PREFIX + token;
}

function isOwnRuleComment(comment, token) {
  const text = String(comment || "");
  if (token) return text === commentTag(token);
  return text.startsWith(COMMENT_PREFIX);
}

async function getCustomerRemoteState(query, tenantId, customerId, options = {}) {
  // Customer 360 URLs carry the PPPoE username (admin-app links use
  // username), so accept id-or-username exactly like usage-records/FUP.
  const customerRes = await query(
    `SELECT id, username, status, router_remote_port, router_remote_protocol, router_brand,
            router_remote_detected_port, router_remote_detected_protocol, router_remote_detected_at
       FROM customers
      WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND tenant_id=$2 ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1`,
    [String(customerId), tenantId]
  );
  const customer = customerRes.rows?.[0];
  if (!customer) throw fail("Customer not found.", 404, "CUSTOMER_NOT_FOUND");
  const [sessionRes, routerRes, forwardRes] = await Promise.all([
    query(
      `SELECT address, received_at FROM pppoe_live_sessions
        WHERE tenant_id=$1 AND LOWER(username)=LOWER($2)
        ORDER BY received_at DESC LIMIT 1`,
      [tenantId, customer.username]
    ),
    query(
      `SELECT id, router_name, public_access_host, temp_forward_port_range
         FROM router_devices
        WHERE tenant_id=$1 AND is_active=TRUE AND api_type='native_api'
        ORDER BY id ASC LIMIT 1`,
      [tenantId]
    ),
    query(
      `SELECT id, public_host, public_port, target_ip, target_port, protocol, expires_at, created_at
         FROM router_temp_forwards
        WHERE tenant_id=$1 AND customer_id=$2 AND status='active' AND expires_at > NOW()
        ORDER BY expires_at DESC LIMIT 1`,
      [tenantId, customer.id]
    )
  ]);
  const now = options.now instanceof Date ? options.now : new Date();
  const proberSnapshot = options.proberSnapshot !== undefined
    ? options.proberSnapshot : defaultProberSnapshot();
  const { liveIp, source: liveIpSource, online } = resolveLiveIp({
    username: customer.username,
    sessionRow: sessionRes.rows?.[0] || null,
    proberSnapshot,
    now
  });
  // Manual port always wins; otherwise the cached auto-detected port.
  // No port is ever assumed (the old silent 8080 default is gone).
  const manualPort = customer.router_remote_port || null;
  const detectedPort = customer.router_remote_detected_port || null;
  const effectivePort = manualPort || detectedPort || null;
  const portSource = manualPort ? "manual" : detectedPort ? "detected" : null;
  const protocol = manualPort
    ? (customer.router_remote_protocol || "http")
    : (customer.router_remote_detected_protocol || customer.router_remote_protocol || "http");
  const router = routerRes.rows?.[0] || null;
  const forward = forwardRes.rows?.[0] || null;
  return {
    customer: {
      id: customer.id,
      username: customer.username,
      status: customer.status,
      routerRemotePort: manualPort,
      detectedRemotePort: detectedPort,
      detectedRemoteProtocol: customer.router_remote_detected_protocol || null,
      detectedRemoteAt: customer.router_remote_detected_at || null,
      effectiveRemotePort: effectivePort,
      portSource,
      routerRemoteProtocol: protocol,
      routerBrand: customer.router_brand
    },
    liveIp,
    liveIpSource,
    directIp: liveIp,
    online,
    directUrl: online && effectivePort
      ? directUrl({ protocol, ip: liveIp, port: effectivePort }) : null,
    router: router
      ? {
          id: router.id,
          name: router.router_name,
          publicAccessHost: router.public_access_host,
          tempForwardPortRange: router.temp_forward_port_range,
          tempLinkConfigured: Boolean(router.public_access_host && router.temp_forward_port_range)
        }
      : null,
    tempForward: forward
      ? {
          id: forward.id,
          url: tempUrl({ protocol: forward.protocol, publicHost: forward.public_host, publicPort: forward.public_port }),
          publicHost: forward.public_host,
          publicPort: forward.public_port,
          targetIp: forward.target_ip,
          targetPort: forward.target_port,
          expiresAt: forward.expires_at,
          createdAt: forward.created_at
        }
      : null
  };
}

// Resolve a reachable management endpoint for Access Router / Temp Link:
// live IP -> manual or cached port probed first -> auto-detect candidates
// -> cache detected port/protocol. Throws a clear 409 (with liveIp) when
// no common port answers, so the UI never opens a dead tab.
async function resolveAccessTarget({ query, tenantId, customerId, mikrotik, probeFn,
    timeoutMs = PROBE_TIMEOUT_MS, now, proberSnapshot, state: givenState }) {
  const state = givenState || await getCustomerRemoteState(query, tenantId, customerId, { now, proberSnapshot });
  if (!state.online || !state.liveIp) {
    throw fail("Customer is offline, so there is no live PPPoE IP to open.", 409, "CUSTOMER_OFFLINE");
  }
  const ip = state.liveIp;
  const knownPort = state.customer.effectiveRemotePort;
  const knownProtocol = state.customer.routerRemoteProtocol;
  if (knownPort) {
    const method = await probeOnePort({ ip, port: knownPort, protocol: knownProtocol, probeFn, mikrotik, timeoutMs });
    if (method) {
      return { ...state, port: knownPort, protocol: knownProtocol,
        portSource: state.customer.portSource, method, detected: false,
        directUrl: directUrl({ protocol: knownProtocol, ip, port: knownPort }) };
    }
  }
  const remaining = CANDIDATE_PORTS.filter((port) => port !== knownPort);
  const found = await detectRemotePort({ ip, ports: remaining, probeFn, mikrotik, timeoutMs });
  if (!found) {
    const error = fail(
      `Customer is online at ${ip}, but Remote Web Management is not responding on common ports. `
      + "Enable remote management on the customer router, then try again.",
      409, "ROUTER_REMOTE_NO_PORT");
    error.liveIp = ip;
    error.customerId = state.customer.id;
    throw error;
  }
  // Cache in dedicated detected columns; a manual port is never overwritten.
  await query(
    `UPDATE customers
        SET router_remote_detected_port=$1, router_remote_detected_protocol=$2,
            router_remote_detected_at=NOW(), updated_at=NOW()
      WHERE id=$3 AND tenant_id=$4`,
    [found.port, found.protocol, state.customer.id, tenantId]
  );
  return { ...state, port: found.port, protocol: found.protocol,
    portSource: "detected", method: found.method, detected: true,
    directUrl: directUrl({ protocol: found.protocol, ip, port: found.port }) };
}

async function updateCustomerRemoteSettings(query, tenantId, customerId, body) {
  const settings = validateCustomerRemoteSettings(body);
  const result = await query(
    `UPDATE customers
        SET router_remote_port=$1, router_remote_protocol=$2, router_brand=$3, updated_at=NOW()
      WHERE id=(SELECT id FROM customers WHERE (id::text=$4 OR LOWER(username)=LOWER($4)) AND (id::text=$4 OR $4 !~ '^[0-9]+$') AND tenant_id=$5 ORDER BY CASE WHEN id::text=$4 THEN 0 ELSE 1 END,id LIMIT 1) AND tenant_id=$5
      RETURNING id, router_remote_port, router_remote_protocol, router_brand`,
    [settings.router_remote_port, settings.router_remote_protocol, settings.router_brand, String(customerId), tenantId]
  );
  if (!result.rows?.[0]) throw fail("Customer not found.", 404, "CUSTOMER_NOT_FOUND");
  return result.rows[0];
}

async function updateRouterPublicSettings(query, tenantId, routerId, body) {
  const settings = validateRouterPublicSettings(body);
  const result = await query(
    `UPDATE router_devices
        SET public_access_host=$1, temp_forward_port_range=$2, updated_at=NOW()
      WHERE id=$3 AND tenant_id=$4
      RETURNING id, router_name, public_access_host, temp_forward_port_range`,
    [settings.public_access_host, settings.temp_forward_port_range, routerId, tenantId]
  );
  if (!result.rows?.[0]) throw fail("Router not found.", 404, "ROUTER_NOT_FOUND");
  return result.rows[0];
}

// deps.mikrotik: service with createTempDstNat/removeTempDstNat (resolved for
// the tenant's active router by the caller).
async function createTempForward({ query, tenantId, customerId, ttlMinutes, createdBy, mikrotik, now = new Date(), probeFn, randomInt, proberSnapshot }) {
  const state = await getCustomerRemoteState(query, tenantId, customerId, { now, proberSnapshot });
  if (!state.online || !state.liveIp) {
    throw fail("Customer is offline, so there is no live PPPoE IP to forward to.", 409, "CUSTOMER_OFFLINE");
  }
  if (!state.router?.tempLinkConfigured) {
    throw fail(
      "Temp public link is not configured for this router. Set the public access host and temp forward port range in Router settings.",
      409,
      "TEMP_LINK_NOT_CONFIGURED"
    );
  }
  if (state.tempForward) {
    throw fail("A temporary link is already active for this customer. Close it first.", 409, "TEMP_FORWARD_ACTIVE");
  }
  // Same live IP + manual/cached/auto-detected port as Access Router.
  const target = await resolveAccessTarget({
    query, tenantId, customerId, mikrotik, probeFn, now, proberSnapshot, state
  });
  const range = parsePortRange(state.router.tempForwardPortRange);
  const usedRes = await query(
    `SELECT public_port FROM router_temp_forwards
      WHERE tenant_id=$1 AND router_device_id=$2 AND status='active' AND expires_at > NOW()`,
    [tenantId, state.router.id]
  );
  const publicPort = pickRandomFreePort(range, (usedRes.rows || []).map((r) => r.public_port), randomInt);
  if (!publicPort) throw fail("No free port left in the temp forward range. Try again later.", 409, "TEMP_RANGE_EXHAUSTED");

  const ttl = clampTtlMinutes(ttlMinutes);
  const token = crypto.randomBytes(12).toString("hex");
  const comment = commentTag(token);
  const expiresAt = new Date(now.getTime() + ttl * 60 * 1000);

  // Router rule first, then the DB record. If the record fails we remove the
  // rule again so an untracked public forward can never linger.
  const rule = await mikrotik.createTempDstNat({
    publicPort,
    targetIp: state.liveIp,
    targetPort: target.port,
    comment
  });
  try {
    const inserted = await query(
      `INSERT INTO router_temp_forwards
         (tenant_id, customer_id, router_device_id, public_host, public_port,
          target_ip, target_port, protocol, mikrotik_rule_id, comment_token,
          status, created_by, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'active',$11,$12)
       RETURNING id, expires_at, created_at`,
      [
        tenantId, state.customer.id, state.router.id, state.router.publicAccessHost, publicPort,
        state.liveIp, target.port, target.protocol,
        rule?.id || null, token, createdBy || null, expiresAt.toISOString()
      ]
    );
    const row = inserted.rows[0];
    return {
      id: row.id,
      url: tempUrl({ protocol: target.protocol, publicHost: state.router.publicAccessHost, publicPort }),
      publicHost: state.router.publicAccessHost,
      publicPort,
      targetIp: state.liveIp,
      targetPort: target.port,
      protocol: target.protocol,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      ttlMinutes: ttl
    };
  } catch (error) {
    try { await mikrotik.removeTempDstNat({ ruleId: rule?.id, comment }); } catch (_) {}
    throw error;
  }
}

async function closeTempForward({ query, tenantId, customerId, forwardId, mikrotik, status = "closed" }) {
  const result = await query(
    `SELECT f.id, f.mikrotik_rule_id, f.comment_token FROM router_temp_forwards f
       JOIN customers c ON c.id=f.customer_id AND c.tenant_id=f.tenant_id
      WHERE f.id=$1 AND f.tenant_id=$2
        AND (c.id::text=$3 OR LOWER(c.username)=LOWER($3)) AND (c.id::text=$3 OR $3 !~ '^[0-9]+$') AND f.status='active' LIMIT 1`,
    [forwardId, tenantId, String(customerId)]
  );
  const row = result.rows?.[0];
  if (!row) throw fail("Temporary link not found or already closed.", 404, "TEMP_FORWARD_NOT_FOUND");
  await mikrotik.removeTempDstNat({ ruleId: row.mikrotik_rule_id, comment: commentTag(row.comment_token) });
  await query(
    `UPDATE router_temp_forwards SET status=$1, closed_at=NOW() WHERE id=$2 AND tenant_id=$3`,
    [status, row.id, tenantId]
  );
  return { id: row.id, status };
}

// Cleanup for one tenant. Router failures leave the row active so the next
// run retries; the rule is only removed when its comment matches our tag
// (enforced inside mikrotik.removeTempDstNat).
async function cleanupExpiredForTenant({ query, tenantId, mikrotik, now = new Date() }) {
  const result = await query(
    `SELECT id, customer_id, mikrotik_rule_id, comment_token FROM router_temp_forwards
      WHERE tenant_id=$1 AND status='active' AND expires_at <= $2
      ORDER BY expires_at ASC LIMIT 100`,
    [tenantId, now.toISOString()]
  );
  let removed = 0;
  let failed = 0;
  for (const row of result.rows || []) {
    try {
      await mikrotik.removeTempDstNat({ ruleId: row.mikrotik_rule_id, comment: commentTag(row.comment_token) });
      await query(
        `UPDATE router_temp_forwards SET status='expired', closed_at=NOW() WHERE id=$1 AND tenant_id=$2`,
        [row.id, tenantId]
      );
      removed++;
    } catch (error) {
      failed++;
      console.warn("[RouterRemote] Expired forward cleanup failed:", row.id, error.message);
    }
  }
  return { checked: (result.rows || []).length, removed, failed };
}

// Passive observations from explicit, authenticated access requests only.
const observations = new Map();
const observationKey = (tenant, customer, ip) => JSON.stringify([String(tenant), String(customer), ip]);
function rememberAccess(tenant, customer, ip, result) {
  const key = observationKey(tenant, customer, ip);
  observations.delete(key);
  if (observations.size >= 4096) observations.delete(observations.keys().next().value);
  observations.set(key, { ...result, checkedAt: Date.now() });
}
function observedAccess(tenant, customer, ip) {
  const key = observationKey(tenant, customer, ip);
  const result = observations.get(key);
  if (result && Date.now() - result.checkedAt < 180000) return result;
  observations.delete(key);
  return { portStatus: 'unknown', checkedAt: null };
}
function forgetAccess(tenant, customer) {
  for (const key of observations.keys()) {
    const [t, c] = JSON.parse(key);
    if (t === String(tenant) && c === String(customer)) observations.delete(key);
  }
}

module.exports = {
  rememberAccess, observedAccess, forgetAccess,
  COMMENT_PREFIX,
  DEFAULT_REMOTE_PORT,
  MIN_TTL_MINUTES,
  MAX_TTL_MINUTES,
  isValidIpv4,
  isValidHost,
  validateRemotePort,
  validateProtocol,
  validateCustomerRemoteSettings,
  parsePortRange,
  validateRouterPublicSettings,
  clampTtlMinutes,
  directUrl,
  tempUrl,
  pickFreePort,
  pickRandomFreePort,
  CANDIDATE_PORTS,
  SESSION_FRESH_MS,
  PROBE_TIMEOUT_MS,
  protocolForPort,
  resolveLiveIp,
  probePort,
  detectRemotePort,
  resolveAccessTarget,
  commentTag,
  isOwnRuleComment,
  getCustomerRemoteState,
  updateCustomerRemoteSettings,
  updateRouterPublicSettings,
  createTempForward,
  closeTempForward,
  cleanupExpiredForTenant
};
