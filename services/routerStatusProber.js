'use strict';

/**
 * In-memory last-known-good MikroTik status for the admin dashboard,
 * one prober state + one MikroTikService client per tenant.
 *
 * Why this exists: the dashboard badge used to race a fresh RouterOS probe
 * against a 1500 ms deadline on every poll. From Render's datacenter the
 * router answers in many seconds, so the badge always showed the router
 * "Unavailable" even though the router itself was up. A slow path is not
 * a dead router, so the probe now runs in the background with a generous
 * deadline and the dashboard serves the last-known status immediately.
 *
 * Why per tenant: every tenant runs its own router (router_devices is
 * tenant-scoped). A single global prober could only ever see tenant 1's
 * router, so every tenant-2 admin saw "No router configured" and every
 * tenant-2 customer rendered Offline. Each tenant now gets its own state
 * and its own client; the interval tick walks every active tenant via
 * tenantContext.forEachActiveTenant, and each probe runs inside that
 * tenant's ALS context — so _getConfig resolves that tenant's router and
 * the last_seen_at stamp only ever touches that tenant's customers.
 *
 * Rules (the badge must reflect the ROUTER's real state, nothing else):
 * - Online  — a probe succeeded within the staleness window (120 s).
 * - Checking — no probe has ever succeeded and none has failed yet
 *   (e.g. the first probe is still running after a server restart).
 * - Unconfigured — the tenant has no active native-API router in
 *   router_devices (the probe failed with ROUTER_NOT_CONFIGURED and
 *   never succeeded). The dashboard shows "No router configured".
 * - Offline — ONLY when a probe actually failed (connection error or the
 *   generous deadline expired) after the last success, or when the last
 *   success is older than the staleness window. A slow probe never
 *   flips the badge to Offline on its own.
 *
 * One best-effort database write per successful poll: after a successful
 * probe, customers.last_seen_at is stamped for every username in the live
 * session snapshot (the external session collector is dead since Oct 2026,
 * so the prober is now the only live source for the Customer 360 offline
 * duration). A stamp failure only logs and never affects the verdict or the
 * snapshot. All other state lives in this module. Each tenant's prober uses
 * its own MikroTikService instance (its own API session and operation
 * queue), so a long probe never blocks interactive router operations and
 * one tenant's RouterOS session can never serve another tenant.
 */

const db = require('../db');

const DEFAULT_PROBE_INTERVAL_MS = 30000;
const DEFAULT_PROBE_TIMEOUT_MS = 30000;
const DEFAULT_STALE_WINDOW_MS = 120000;
const MAX_TIMEOUT_MS = 60000;

let timer = null;
let started = false;
let probeIntervalMs = DEFAULT_PROBE_INTERVAL_MS;
let probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS;
let staleWindowMs = DEFAULT_STALE_WINDOW_MS;
// Test injection: a single fake client shared by every tenant. Production
// never passes one, so each tenant gets its own real MikroTikService.
let injectedClient = null;
const statesByTenant = new Map();
const clientsByTenant = new Map();
const inFlightByTenant = new Map();

function freshState() {
  return {
    lastSuccessAt: null,
    lastFailureAt: null,
    lastAttemptAt: null,
    lastError: null,
    consecutiveFailures: 0,
    unconfigured: false,
    data: null
  };
}

function stateForTenant(tenantId) {
  let state = statesByTenant.get(tenantId);
  if (!state) {
    state = freshState();
    statesByTenant.set(tenantId, state);
  }
  return state;
}

function normaliseMs(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(parsed, max));
}

function defaultClient() {
  const { MikroTikService } = require('./mikrotikService');
  return new MikroTikService();
}

function clientForTenant(tenantId) {
  // options.client may be a single client (shared) or a factory
  // (tenantId) => client, so tests can give each tenant its own fake.
  if (typeof injectedClient === 'function') return injectedClient(tenantId);
  if (injectedClient) return injectedClient;
  let client = clientsByTenant.get(tenantId);
  if (!client) {
    client = defaultClient();
    clientsByTenant.set(tenantId, client);
  }
  return client;
}

function currentTenantId() {
  const tenantContext = require('./tenantContext');
  return tenantContext.requireTenantId();
}

function deriveState(state, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  if (state.lastSuccessAt !== null) {
    if (state.lastFailureAt !== null && state.lastFailureAt > state.lastSuccessAt) return 'offline';
    if (now - state.lastSuccessAt > staleWindowMs) return 'offline';
    return 'online';
  }
  if (state.unconfigured) return 'unconfigured';
  if (state.lastFailureAt !== null) return 'offline';
  return 'checking';
}

function getRouterStatusSnapshot(nowMs) {
  const state = stateForTenant(currentTenantId());
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const status = deriveState(state, now);
  return {
    state: status,
    online: status === 'online' ? true : status === 'offline' || status === 'unconfigured' ? false : null,
    lastSeenAt: state.lastSuccessAt ? new Date(state.lastSuccessAt).toISOString() : null,
    lastAttemptAt: state.lastAttemptAt ? new Date(state.lastAttemptAt).toISOString() : null,
    lastError: state.lastError,
    ageMs: state.lastSuccessAt ? now - state.lastSuccessAt : null,
    consecutiveFailures: state.consecutiveFailures,
    data: state.data
  };
}

function firstErrorMessage(results) {
  for (const result of results) {
    if (result && result.status === 'rejected') {
      const reason = result.reason;
      if (reason && reason.message) return reason.message;
      if (reason) return String(reason);
    }
  }
  return 'Router resource and identity queries failed.';
}

function extractSessionUsernames(sessions) {
  if (!Array.isArray(sessions)) return [];
  const seen = new Set();
  for (const item of sessions) {
    if (!item || typeof item !== 'object') continue;
    if (item.service !== undefined && item.service !== null
      && String(item.service).toLowerCase() !== 'pppoe') continue;
    const name = typeof item.username === 'string' ? item.username.trim().toLowerCase() : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
  }
  return [...seen];
}

async function stampCustomerLastSeen(usernames, dbOverride) {
  const names = [...new Set((Array.isArray(usernames) ? usernames : [])
    .filter((name) => typeof name === 'string' && name.trim())
    .map((name) => name.trim().toLowerCase()))];
  if (!names.length) return { stamped: 0, skipped: true };
  try {
    const database = dbOverride || db;
    if (!database || typeof database.query !== 'function') return { stamped: 0, skipped: true };
    // Runs inside the probing tenant's ALS context, so db.query scopes
    // this UPDATE to that tenant's customers only. Usernames are unique
    // per tenant, never globally, so an unscoped stamp here would write
    // across tenants.
    // Throttled stamp: only rows whose last_seen_at is missing or older
    // than 5 minutes are written, and updated_at is left alone — the old
    // form mass-UPDATEd every online customer (and destroyed updated_at
    // semantics) on every 30s probe. last_seen_at stays fresh within
    // 5 minutes, which preserves Customer 360 offline-duration display.
    await database.query(
      "UPDATE customers SET last_seen_at = NOW() WHERE LOWER(BTRIM(username)) = ANY($1) AND (last_seen_at IS NULL OR last_seen_at < NOW() - INTERVAL '5 minutes')",
      [names]
    );
    return { stamped: names.length, skipped: false };
  } catch (error) {
    // Best-effort only: a DB failure must never break the probe or the server.
    console.warn('[Router Status] last_seen_at stamp failed:', error && error.message ? error.message : String(error));
    return { stamped: 0, skipped: true, error: error && error.message ? error.message : String(error) };
  }
}

async function probeTenant(tenantId, signal) {
  const state = stateForTenant(tenantId);
  const client = clientForTenant(tenantId);
  state.lastAttemptAt = Date.now();
  const timeoutOpts = {
    operationTimeoutMs: probeTimeoutMs,
    handshakeTimeoutMs: probeTimeoutMs
  };
  try {
    const [resourcesResult, interfacesResult, sessionsResult, identityResult] = await Promise.allSettled([
      client.getSystemResources(timeoutOpts),
      client.getInterfaces(timeoutOpts),
      client.getActiveSessions(timeoutOpts),
      client.testConnection(undefined, timeoutOpts)
    ]);
    if (signal.aborted) return;
    const resources = resourcesResult.status === 'fulfilled' ? resourcesResult.value : null;
    const interfaces = interfacesResult.status === 'fulfilled' && Array.isArray(interfacesResult.value)
      ? interfacesResult.value
      : null;
    const sessions = sessionsResult.status === 'fulfilled' && Array.isArray(sessionsResult.value)
      ? sessionsResult.value
      : null;
    const identity = identityResult.status === 'fulfilled' ? identityResult.value : null;
    // The verdict is "can we reach the router", so it rests on the
    // resource/identity queries only. A failed session or interface
    // list must never mark a reachable router Offline.
    if (!resources && !identity) {
      const configError = [resourcesResult, identityResult].find(
        (r) => r && r.status === 'rejected' && r.reason && r.reason.code === 'ROUTER_NOT_CONFIGURED'
      );
      if (configError) {
        const error = new Error(firstErrorMessage([resourcesResult, identityResult]));
        error.code = 'ROUTER_NOT_CONFIGURED';
        throw error;
      }
      throw new Error(firstErrorMessage([resourcesResult, identityResult]));
    }
    // Traffic for the aggregate interface set is best effort: it fills
    // in when it can and never affects the verdict.
    const trafficByInterface = { ...(state.data ? state.data.trafficByInterface || {} : {}) };
    const names = (interfaces || [])
      .filter((item) => item && item.running && !item.disabled
        && /^(ether|sfp|sfp-sfpplus|sfpplus|lte)/i.test(item.name || '')
        && !/pppoe|loopback/i.test(item.name || ''))
      .slice(0, 8)
      .map((item) => item.name);
    await Promise.all(names.map(async (name) => {
      try {
        const traffic = await client.getInterfaceTraffic(name, timeoutOpts);
        if (traffic) trafficByInterface[name] = traffic;
      } catch (_) {
        // Keep the previous value for this interface.
      }
    }));
    if (signal.aborted) return;
    state.data = {
      resources,
      interfaces: interfaces || (state.data ? state.data.interfaces || [] : []),
      // Sessions are stored as-is: null when the session list failed to
      // load, so the dashboard reports "unavailable" instead of "0 online".
      sessions,
      identity,
      trafficByInterface
    };
    state.lastSuccessAt = Date.now();
    state.lastError = null;
    state.consecutiveFailures = 0;
    state.unconfigured = false;
    // The external session collector is dead (last push Oct 2026), so the
    // prober is now the only live source that can stamp last_seen_at for
    // the Customer 360 offline duration. Best-effort and fire-and-forget:
    // stampCustomerLastSeen never throws, so it cannot affect the verdict,
    // the snapshot, or the next poll.
    if (Array.isArray(sessions) && sessions.length) {
      void stampCustomerLastSeen(extractSessionUsernames(sessions));
    }
    // Best-effort router overload & WAN saturation alert evaluation.
    // Runs inside this tenant's ALS context, so settings and recipients
    // resolve to this tenant; the alert state is keyed by tenantId.
    try {
      void require('./routerHealthAlertService').evaluateRouterHealth(state.data, { tenantId }).catch(() => {});
    } catch (_) {}
  } catch (error) {
    if (signal.aborted) return;
    state.lastFailureAt = Date.now();
    state.lastError = error && error.message ? error.message : String(error);
    state.consecutiveFailures += 1;
    if (error && error.code === 'ROUTER_NOT_CONFIGURED') state.unconfigured = true;
    console.warn('[Router Status] Probe failed:', state.lastError);
  }
}

async function probeOnce() {
  const tenantId = currentTenantId();
  const existing = inFlightByTenant.get(tenantId);
  if (existing) return existing;
  // Keep a hung probe from owning this tenant's polling slot indefinitely.
  const controller = new AbortController();
  let deadline;
  const run = Promise.race([
    probeTenant(tenantId, controller.signal),
    new Promise(resolve => {
      deadline = setTimeout(() => {
        controller.abort();
        const state = stateForTenant(tenantId);
        state.lastFailureAt = Date.now();
        state.lastError = 'Router status probe timed out';
        state.consecutiveFailures++;
        const client = clientsByTenant.get(tenantId);
        clientsByTenant.delete(tenantId);
        client?.retireProbeClient?.();
        resolve();
      }, Math.min(staleWindowMs, 2 * probeTimeoutMs + 5000));
    })
  ]);
  inFlightByTenant.set(tenantId, run);
  try {
    return await run;
  } finally {
    clearTimeout(deadline);
    if (inFlightByTenant.get(tenantId) === run) inFlightByTenant.delete(tenantId);
  }
}

function startRouterStatusProber(options = {}) {
  if (started) return { started: true };
  probeIntervalMs = normaliseMs(options.intervalMs, DEFAULT_PROBE_INTERVAL_MS, 5000, 3600000);
  probeTimeoutMs = normaliseMs(options.timeoutMs, DEFAULT_PROBE_TIMEOUT_MS, 1000, MAX_TIMEOUT_MS);
  staleWindowMs = normaliseMs(options.staleWindowMs, DEFAULT_STALE_WINDOW_MS, 10000, 3600000);
  if (options.client) injectedClient = options.client;
  started = true;
  const tenantContext = require('./tenantContext');
  const runAllTenants = () => tenantContext.forEachActiveTenant(async () => { await probeOnce(); });
  void runAllTenants().catch((error) => console.warn('[Router Status] Initial probe failed:', error && error.message ? error.message : String(error)));
  timer = setInterval(() => { void runAllTenants().catch(() => {}); }, probeIntervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return { started: true };
}

async function stopRouterStatusProber() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  started = false;
  const pending = [...inFlightByTenant.values()];
  if (pending.length) {
    try { await Promise.all(pending.map((p) => p.catch(() => {}))); } catch (_) {}
  }
  inFlightByTenant.clear();
  const clients = [...clientsByTenant.values()];
  if (injectedClient) clients.push(injectedClient);
  for (const client of clients) {
    if (client && typeof client.close === 'function') {
      try { await client.close(); } catch (_) {}
    }
  }
  clientsByTenant.clear();
  injectedClient = null;
  statesByTenant.clear();
  probeIntervalMs = DEFAULT_PROBE_INTERVAL_MS;
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS;
  staleWindowMs = DEFAULT_STALE_WINDOW_MS;
  return { stopped: true };
}

module.exports = {
  startRouterStatusProber,
  stopRouterStatusProber,
  getRouterStatusSnapshot,
  probeOnce,
  extractSessionUsernames,
  stampCustomerLastSeen,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_STALE_WINDOW_MS
};
