"use strict";

const crypto = require("crypto");
const db = require("../db");
const tenantContext = require("./tenantContext");

// Per-tenant WhatsApp (Baileys) sessions.
//
// Every tenant (tenant_id >= 1) owns an independent session: its own Baileys
// socket, QR code, auth credentials, connection state, and socket lease.
// State lives in `sessions`, a Map keyed by tenantId. Nothing ever falls
// back to another tenant's socket: a tenant without its own linked device
// gets a skipped/not-connected result, never a send through tenant 1.
//
// Tenant resolution: HTTP handlers resolve the tenant from the request's
// AsyncLocalStorage context (set by middleware/tenantResolver.js). Baileys
// callbacks (`creds.update`, `connection.update`, reconnect timers) fire
// asynchronously OUTSIDE any request, so they must NEVER re-read the
// context (it would default to tenant 1). Every callback and timer carries
// the tenantId captured from its own session object, and every SQL statement
// filters on an explicit tenant_id parameter. The whatsapp_* tables are
// deliberately NOT in TENANT_SCOPED_TABLES, so db.js never rewrites these
// queries — explicit tenant_id parameters are the only scoping.

function resolveTenantId(value) {
  const raw = value !== undefined && value !== null ? value : tenantContext.getCurrentTenantId();
  const id = tenantContext.parseValidTenantId(raw);
  if (!id) {
    const err = new Error("Valid tenant_id is required for WhatsApp service operation.");
    err.code = "TENANT_CONTEXT_REQUIRED";
    err.statusCode = 400;
    throw err;
  }
  return id;
}

function createSessionState(tenantId) {
  return {
    tenantId,
    socket: null,
    activeCreds: null,
    qrDataUrl: null,
    qrText: null,
    connection: "disconnected",
    lastError: null,
    connectPromise: null,
    reconnectTimer: null,
    reconnectAttempt: 0,
    authConfigured: false,
    reconnectAllowed: true,
    accountMetadata: null,
    socketOwner: false,
    socketOwnerToken: null,
    socketHeartbeatTimer: null,
    freshQrResetPending: false,
    consecutive405Closes: 0,
    handshakeGraceTimer: null
  };
}

const sessions = new Map();

function getSession(tenantId) {
  const id = resolveTenantId(tenantId);
  let session = sessions.get(id);
  if (!session) {
    session = createSessionState(id);
    sessions.set(id, session);
  }
  return session;
}

function peekSession(tenantId) {
  return sessions.get(resolveTenantId(tenantId)) || null;
}

// Drop Map entries that never linked and hold no live work (no socket, no
// QR, no pending connect/reconnect, not registered). The Map is bounded to
// one entry per tenant, but a QR attempt that never links must not leave a
// stale entry behind forever.
function pruneIdleSessions() {
  for (const [tenantId, session] of [...sessions.entries()]) {
    if (session.socket || session.qrDataUrl || session.connectPromise ||
        session.reconnectTimer || session.handshakeGraceTimer) continue;
    if (session.connection !== "disconnected" || session.authConfigured) continue;
    sessions.delete(tenantId);
  }
}

function getBaileys() {
  return require("@whiskeysockets/baileys");
}

// WhatsApp rejects the WhatsApp Web client version bundled with Baileys
// (connection closed, statusCode 405) since ~1 Dec 2026. Fetch the live
// version on every connect — web.whatsapp.com first, then the Baileys repo —
// and pass it to makeWASocket. The fetch helpers never throw: on failure
// they return the bundled version with isLatest false, so check isLatest
// and fall back to the last good version instead of the stale bundled one.
// A hung version lookup must never hang connect(): race each fetcher
// against a short timeout and abandon it on expiry.
function withWaVersionTimeout(promise, ms, source) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Version lookup timed out after " + ms + "ms (" + source + ")")), ms);
    // NOTE: do NOT unref() this timer. An unref'd timer does not keep the
    // event loop alive, so if the fetcher never settles, the loop drains
    // before the timeout fires and the race never settles (on Node 20 the
    // test runner cancels the test with "Promise resolution is still
    // pending but the event loop has already resolved"). The timer is
    // cleared in .finally() as soon as the race settles, so it only holds
    // the loop while the lookup is genuinely in flight (max `ms`).
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

let lastGoodWaVersion;
const FALLBACK_WA_VERSION = [2, 3000, 1056491763];
const WA_VERSION_LOOKUP_TIMEOUT_MS = 8000;
const MAX_CONSECUTIVE_405_CLOSES = 3;
const SOCKET_LEASE_KEY = 20261017;
const SOCKET_LOCK_STALE_MS = 90_000;
const SOCKET_HEARTBEAT_MS = 20_000;
const RESTORE_RETRY_DELAYS = [500, 1500];
const INITIAL_HANDSHAKE_GRACE_MS = 15000;

async function fetchLiveWaVersion(baileys) {
  const fetchers = [
    ["web.whatsapp.com", baileys.fetchLatestWaWebVersion],
    ["Baileys repo", baileys.fetchLatestBaileysVersion]
  ];
  for (const [source, fetchLatest] of fetchers) {
    if (typeof fetchLatest !== "function") continue;
    try {
      const result = await withWaVersionTimeout(Promise.resolve().then(() => fetchLatest()), WA_VERSION_LOOKUP_TIMEOUT_MS, source);
      if (result && result.isLatest && Array.isArray(result.version) && result.version.length === 3 && result.version.every((n) => Number.isInteger(n))) {
        lastGoodWaVersion = result.version;
        console.log("[WhatsApp] Using WhatsApp Web version " + result.version.join(".") + " (from " + source + ").");
        return result.version;
      }
      console.warn("[WhatsApp] Version lookup (" + source + ") did not return a fresh version; trying the next source.");
    } catch (error) {
      console.warn("[WhatsApp] Version lookup failed (" + source + "):", error.message);
    }
  }
  if (lastGoodWaVersion) {
    console.warn("[WhatsApp] Version lookup failed; reusing last good version " + lastGoodWaVersion.join(".") + ".");
    return lastGoodWaVersion;
  }
  console.warn("[WhatsApp] Version lookup failed; using hardcoded fallback WA version " + FALLBACK_WA_VERSION.join(".") + " (the bundled version may be rejected with 405).");
  return FALLBACK_WA_VERSION;
}

function normalizePhone(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("00880")) digits = digits.slice(2);
  if (digits.startsWith("01") && digits.length === 11) digits = "88" + digits;
  if (digits.startsWith("1") && digits.length === 10) digits = "880" + digits;
  if (!/^8801[3-9]\d{8}$/.test(digits)) {
    throw new Error("Enter a valid Bangladesh mobile number (01XXXXXXXXX or 8801XXXXXXXXX).");
  }
  return digits;
}

// Canonical per-tenant DDL lives in db/schema.sql; these ensures are the
// defensive path for installs where the schema file has not run yet. Each
// one is idempotent: CREATE TABLE IF NOT EXISTS with the new shape, ADD
// COLUMN IF NOT EXISTS for the upgrade, a DO block that migrates the old
// single-tenant primary key only when it still lacks tenant_id, then the
// tenant index.
const tableReadyByDatabase = new WeakMap();

async function ensureSessionTable(database = db) {
  let ready = tableReadyByDatabase.get(database);
  if (!ready) {
    ready = (async () => {
      await database.query(
        `CREATE TABLE IF NOT EXISTS whatsapp_sessions (
          tenant_id INTEGER NOT NULL DEFAULT 1,
          key VARCHAR(255) NOT NULL,
          value JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (tenant_id, key)
        )`
      );
      await database.query("ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1");
      await database.query(
        `DO $faz_wa_sessions_pk$
         BEGIN
           IF EXISTS (
             SELECT 1 FROM pg_constraint
             WHERE conrelid = 'whatsapp_sessions'::regclass
               AND contype = 'p'
               AND pg_get_constraintdef(oid) NOT LIKE '%tenant_id%'
           ) THEN
             ALTER TABLE whatsapp_sessions DROP CONSTRAINT whatsapp_sessions_pkey;
             ALTER TABLE whatsapp_sessions ADD PRIMARY KEY (tenant_id, key);
           END IF;
         END;
         $faz_wa_sessions_pk$`
      );
      await database.query("CREATE INDEX IF NOT EXISTS idx_whatsapp_sessions_tenant ON whatsapp_sessions (tenant_id)");
    })().catch(error => {
      tableReadyByDatabase.delete(database);
      throw error;
    });
    tableReadyByDatabase.set(database, ready);
  }
  return ready;
}

const connectionEventsReadyByDatabase = new WeakMap();

async function ensureConnectionEventsTable(database = db) {
  let ready = connectionEventsReadyByDatabase.get(database);
  if (!ready) {
    ready = (async () => {
      await database.query(
        `CREATE TABLE IF NOT EXISTS whatsapp_connection_events (
          id SERIAL PRIMARY KEY,
          tenant_id INTEGER NOT NULL DEFAULT 1,
          event TEXT NOT NULL,
          reason TEXT,
          status_code INTEGER,
          detail TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`
      );
      await database.query("ALTER TABLE whatsapp_connection_events ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1");
      await database.query("CREATE INDEX IF NOT EXISTS idx_whatsapp_connection_events_tenant ON whatsapp_connection_events (tenant_id, created_at DESC)");
    })().catch(error => {
      connectionEventsReadyByDatabase.delete(database);
      throw error;
    });
    connectionEventsReadyByDatabase.set(database, ready);
  }
  return ready;
}

// Fire-and-forget diagnostic log: every connect/disconnect lands in
// whatsapp_connection_events so "why did it disconnect" is always
// answerable from the database. Never throws — a logging failure must
// never break connection handling.
async function recordConnectionEvent(event, reason, statusCode, detail, database = db, tenantId = 1) {
  try {
    await ensureConnectionEventsTable(database);
    await database.query(
      "INSERT INTO whatsapp_connection_events (tenant_id, event, reason, status_code, detail) VALUES ($1,$2,$3,$4,$5)",
      [resolveTenantId(tenantId), event, reason || null, Number.isInteger(statusCode) ? statusCode : null, detail || null]
    );
  } catch (_) {}
}

// Audit log for credential deletions: a wipe must always be traceable.
// Writes through the injected database (same pattern as the rest of this
// service) with the audit_logs columns from utils/auditLogger.js, and
// never throws — a logging failure must not break the unlink/reset.
// Runs inside tenantContext.run(tenantId) so the tenant-scoped audit_logs
// rewrite attributes the row to the right tenant even when called from a
// Baileys callback outside any HTTP request.
async function logWhatsAppAudit(database, action, details, tenantId) {
  try {
    const tid = resolveTenantId(tenantId);
    await tenantContext.run(tid, () => database.query(
      "INSERT INTO audit_logs (customer_id, admin_id, action, details, ip_address) VALUES ($1,$2,$3,$4,$5)",
      [null, "system", String(action).slice(0, 50), typeof details === "object" ? JSON.stringify(details) : String(details || ""), null]
    ));
  } catch (_) {}
}

function deserialize(value, BufferJSON) {
  if (value === null || value === undefined) return value;
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  return JSON.parse(serialized, BufferJSON.reviver);
}

function serialize(value, BufferJSON) {
  return JSON.stringify(value, BufferJSON.replacer);
}

/**
 * PostgreSQL-backed Baileys AuthenticationState for ONE tenant. Credential
 * writes are queued in event order and Signal-key batches commit atomically.
 * Every read/write filters on tenant_id — the auth state of tenant 2 can
 * never see or overwrite tenant 1's creds or keys.
 */
async function createDatabaseAuthState(options = {}) {
  const database = options.database || db;
  const baileys = options.baileys || getBaileys();
  const tenantId = resolveTenantId(options.tenantId);
  const session = options.session || null;
  const BufferJSON = baileys.BufferJSON;
  if (!BufferJSON || typeof baileys.initAuthCreds !== "function") {
    throw new Error("Baileys auth serialization helpers are unavailable.");
  }

  await ensureSessionTable(database);
  const credsResult = await database.query(
    "SELECT value FROM whatsapp_sessions WHERE tenant_id = $1 AND key = $2 LIMIT 1",
    [tenantId, "creds"]
  );
  const storedCreds = credsResult.rows && credsResult.rows[0] ? credsResult.rows[0].value : null;
  const creds = storedCreds ? deserialize(storedCreds, BufferJSON) : baileys.initAuthCreds();
  let credentialWriteQueue = Promise.resolve();

  const keys = {
    async get(type, ids) {
      if (!Array.isArray(ids) || ids.length === 0) return {};
      const names = ids.map(id => "key:" + type + ":" + id);
      const result = await database.query(
        "SELECT key, value FROM whatsapp_sessions WHERE tenant_id = $1 AND key = ANY($2::varchar[])",
        [tenantId, names]
      );
      const byName = new Map((result.rows || []).map(row => [row.key, row.value]));
      const output = {};
      for (let index = 0; index < ids.length; index += 1) {
        const raw = byName.get(names[index]);
        if (raw === undefined || raw === null) continue;
        let value = deserialize(raw, BufferJSON);
        if (type === "app-state-sync-key" && value && baileys.proto?.Message?.AppStateSyncKeyData) {
          value = baileys.proto.Message.AppStateSyncKeyData.fromObject(value);
        }
        output[ids[index]] = value;
      }
      return output;
    },
    async set(data) {
      const entries = [];
      const removals = [];
      for (const [type, records] of Object.entries(data || {})) {
        for (const [id, value] of Object.entries(records || {})) {
          const key = "key:" + type + ":" + id;
          if (value === null || value === undefined) removals.push(key);
          else entries.push({ key, value: serialize(value, BufferJSON) });
        }
      }
      const persistBatch = async transaction => {
        for (const key of removals) {
          await transaction.query("DELETE FROM whatsapp_sessions WHERE tenant_id = $1 AND key = $2", [tenantId, key]);
        }
        for (const entry of entries) {
          await transaction.query(
            `INSERT INTO whatsapp_sessions(tenant_id, key, value, updated_at)
             VALUES ($1, $2, $3::jsonb, NOW())
             ON CONFLICT(tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [tenantId, entry.key, entry.value]
          );
        }
      };
      if (typeof database.withTransaction === "function") {
        await database.withTransaction(persistBatch);
        return;
      }
      await database.query("BEGIN");
      try {
        await persistBatch(database);
        await database.query("COMMIT");
      } catch (error) {
        try { await database.query("ROLLBACK"); } catch (_) {}
        throw error;
      }
    }
  };

  const saveCreds = () => {
    // Snapshot inside the queue, not before it: a queued callback must never
    // persist an older credential state after a newer creds.update event.
    const write = credentialWriteQueue.then(async () => {
      const snapshot = serialize(creds, BufferJSON);
      await database.query(
        `INSERT INTO whatsapp_sessions(tenant_id, key, value, updated_at)
         VALUES ($1, $2, $3::jsonb, NOW())
         ON CONFLICT(tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [tenantId, "creds", snapshot]
      );
      if (session) session.authConfigured = creds.registered === true;
    });
    credentialWriteQueue = write.catch(() => {});
    return write;
  };

  return { state: { creds, keys }, saveCreds };
}

function extractConnectedAccount(user, linkedSince = new Date().toISOString()) {
  const rawId = String(user?.id || user?.jid || "");
  const jidUser = rawId.split(":")[0].split("@")[0];
  const digits = jidUser.replace(/\D/g, "");
  let phone = null;
  try {
    if (digits) phone = "+" + normalizePhone(digits);
  } catch (_) {}
  const name = String(user?.name || user?.verifiedName || "").trim() || null;
  return { phone, name, linkedSince };
}

async function readStoredAccount(database, tenantId) {
  await ensureSessionTable(database);
  const result = await database.query(
    "SELECT value FROM whatsapp_sessions WHERE tenant_id = $1 AND key = $2 LIMIT 1",
    [resolveTenantId(tenantId), "metadata"]
  );
  const value = result.rows && result.rows[0] ? result.rows[0].value : null;
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch (_) { return null; }
  }
  return null;
}

async function persistConnectedAccount(user, database, tenantId, session) {
  const tid = resolveTenantId(tenantId);
  const extracted = extractConnectedAccount(user);
  if (!extracted.phone) {
    console.warn("[WhatsApp] Connected, but the socket did not expose a valid phone JID.");
    return session ? session.accountMetadata : null;
  }
  let previous = session ? session.accountMetadata : null;
  if (!previous) {
    try { previous = await readStoredAccount(database, tid); } catch (_) {}
  }
  const linkedSince = previous?.phone === extracted.phone && previous?.linkedSince
    ? previous.linkedSince
    : new Date().toISOString();
  const accountMetadata = { ...extracted, linkedSince };
  if (session) session.accountMetadata = accountMetadata;
  await ensureSessionTable(database);
  await database.query(
    `INSERT INTO whatsapp_sessions(tenant_id, key, value, updated_at)
     VALUES ($1, $2, $3::jsonb, NOW())
     ON CONFLICT(tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [tid, "metadata", JSON.stringify(accountMetadata)]
  );
  return accountMetadata;
}

async function inspectStoredSession(database = db, tenantId = 1) {
  const tid = resolveTenantId(tenantId);
  const session = getSession(tid);
  const baileys = getBaileys();
  await ensureSessionTable(database);
  try {
    const account = await readStoredAccount(database, tid);
    if (account) session.accountMetadata = account;
  } catch (_) {}
  const result = await database.query(
    "SELECT value FROM whatsapp_sessions WHERE tenant_id = $1 AND key = $2 LIMIT 1",
    [tid, "creds"]
  );
  const row = result.rows && result.rows[0];
  if (!row) {
    session.authConfigured = false;
    return { registered: false, reason: "missing_creds" };
  }
  const creds = deserialize(row.value, baileys.BufferJSON);
  session.authConfigured = Boolean(creds && creds.registered);
  return session.authConfigured
    ? { registered: true, reason: "registered" }
    : { registered: false, reason: "unlinked" };
}

/** Remove only stale auth material after confirming the stored creds are not registered.
 * Linked-account metadata and any registered session are never touched here.
 * Scoped to one tenant: only that tenant's rows are read or deleted.
 */
async function resetUnregisteredAuthRows(database = db, baileys = getBaileys(), tenantId = 1) {
  const tid = resolveTenantId(tenantId);
  await ensureSessionTable(database);
  const result = await database.query(
    "SELECT value FROM whatsapp_sessions WHERE tenant_id = $1 AND key = $2 LIMIT 1",
    [tid, "creds"]
  );
  const raw = result.rows?.[0]?.value;
  const stored = raw ? deserialize(raw, baileys.BufferJSON) : null;
  if (stored?.registered === true) {
    return { reset: false, reason: "registered" };
  }
  const purge = async tx => {
    await tx.query("DELETE FROM whatsapp_sessions WHERE tenant_id = $1 AND (key = $2 OR key LIKE $3)", [tid, "creds", "key:%"]);
  };
  if (typeof database.withTransaction === "function") await database.withTransaction(purge);
  else {
    await database.query("BEGIN");
    try { await purge(database); await database.query("COMMIT"); }
    catch (error) { try { await database.query("ROLLBACK"); } catch (_) {} throw error; }
  }
  const resetReason = raw ? "unregistered" : "missing_creds";
  await logWhatsAppAudit(database, "WHATSAPP_SESSION_RESET_UNREGISTERED", { message: "Unregistered WhatsApp session cleared for fresh pairing", reason: resetReason }, tid);
  const session = peekSession(tid);
  if (session) {
    session.activeCreds = null;
    session.authConfigured = false;
  }
  return { reset: true, reason: resetReason };
}

// A registered session that WhatsApp revoked server-side can never emit a QR
// code: Baileys retries the dead credentials instead of pairing. Clear the
// dead rows (creds, Signal keys, and linked-account metadata) so the next
// pairing starts clean. Only called when WhatsApp itself already reported the
// session logged out, or the user explicitly unlinks the device.
// Scoped to one tenant: only that tenant's rows are deleted.
async function resetRegisteredAuthRows(database = db, tenantId = 1) {
  const tid = resolveTenantId(tenantId);
  await ensureSessionTable(database);
  const purge = async tx => {
    await tx.query("DELETE FROM whatsapp_sessions WHERE tenant_id = $1 AND (key = $2 OR key LIKE $3)", [tid, "creds", "key:%"]);
    await tx.query("DELETE FROM whatsapp_sessions WHERE tenant_id = $1 AND key = $2", [tid, "metadata"]);
  };
  if (typeof database.withTransaction === "function") await database.withTransaction(purge);
  else {
    await database.query("BEGIN");
    try { await purge(database); await database.query("COMMIT"); }
    catch (error) { try { await database.query("ROLLBACK"); } catch (_) {} throw error; }
  }
  await logWhatsAppAudit(database, "WHATSAPP_SESSION_RESET_REGISTERED", { message: "Registered WhatsApp session revoked — cleared for fresh pairing", reason: "registered_revoked" }, tid);
  const session = peekSession(tid);
  if (session) {
    session.activeCreds = null;
    session.authConfigured = false;
    session.accountMetadata = null;
  }
  return { reset: true, reason: "registered_revoked" };
}

async function ensureSocketLeaseTable(database = db) {
  await database.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_socket_lease (
      tenant_id INTEGER NOT NULL DEFAULT 1,
      lock_key BIGINT NOT NULL,
      owner_pid INTEGER NOT NULL,
      owner_token TEXT,
      heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (tenant_id, lock_key)
    )
  `);
  // owner_token identifies one acquire. It is the ONLY ownership identity:
  // never use pg_backend_pid() to match a heartbeat or a release, because
  // under Supavisor transaction pooling the backend behind a query can
  // differ per query.
  await database.query("ALTER TABLE whatsapp_socket_lease ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1");
  await database.query("ALTER TABLE whatsapp_socket_lease ADD COLUMN IF NOT EXISTS owner_token TEXT");
  await database.query(
    `DO $faz_wa_lease_pk$
     BEGIN
       IF EXISTS (
         SELECT 1 FROM pg_constraint
         WHERE conrelid = 'whatsapp_socket_lease'::regclass
           AND contype = 'p'
           AND pg_get_constraintdef(oid) NOT LIKE '%tenant_id%'
       ) THEN
         ALTER TABLE whatsapp_socket_lease DROP CONSTRAINT whatsapp_socket_lease_pkey;
         ALTER TABLE whatsapp_socket_lease ADD PRIMARY KEY (tenant_id, lock_key);
       END IF;
     END;
     $faz_wa_lease_pk$`
  );
  await database.query("CREATE INDEX IF NOT EXISTS idx_whatsapp_socket_lease_tenant ON whatsapp_socket_lease (tenant_id)");
}

// Heartbeat runs on the ordinary pool: a failed heartbeat (DB blip, DNS
// outage) only logs a warning and never ends the socket — the socket stays
// connected to WhatsApp and the lease simply goes stale after 90s, letting
// the other instance take over cleanly. But a heartbeat that matches zero
// rows means the lease was taken by another owner: stop this tenant's socket
// instead of connecting again and getting kicked (connectionReplaced) in a loop.
async function heartbeatSocketLease(database = db, tenantId) {
  const tid = resolveTenantId(tenantId);
  const session = peekSession(tid);
  try {
    if (!session || !session.socketOwnerToken) return;
    const result = await database.query(
      "UPDATE whatsapp_socket_lease SET heartbeat_at=NOW() WHERE tenant_id=$1 AND lock_key=$2 AND owner_token=$3",
      [tid, SOCKET_LEASE_KEY, session.socketOwnerToken]
    );
    if (result && result.rowCount === 0) {
      console.warn("[WhatsApp] Socket lease lost to another instance; stopping this socket.");
      session.socketOwner = false;
      session.socketOwnerToken = null;
      if (session.socketHeartbeatTimer) { clearInterval(session.socketHeartbeatTimer); session.socketHeartbeatTimer = null; }
      const activeSocket = session.socket;
      session.socket = null;
      if (activeSocket) { try { activeSocket.end(undefined); } catch (_) {} }
      session.connection = "disconnected";
      session.lastError = "WhatsApp socket ownership moved to another instance; reconnecting only when the lease is free.";
      scheduleReconnect(session);
    }
  } catch (error) {
    console.warn("[WhatsApp] Ownership heartbeat failed:", error.message);
  }
}

async function acquireSocketOwnership(databaseOverride, tenantId) {
  // Single-owner gate for ONE tenant's WhatsApp socket. The exclusion
  // primitive is ONE atomic lease-row statement — never a session-level
  // advisory lock, and never an in-memory flag on its own. Why: this app
  // connects through the Supabase pooler (Supavisor, transaction mode),
  // where the backend behind a client can be recycled silently. A
  // session-level advisory lock then vanishes without any error, while
  // this process still believes it owns the socket — and the other
  // instance (Render) believes the same. Both connect with the same
  // PostgreSQL-backed creds, WhatsApp allows only one live session, so
  // each side is kicked with connectionReplaced (440) and reconnects ~4
  // seconds later: thousands of reconnects, panel showing "unlinked" again
  // and again. The lease row is a plain table row, so it survives pooling,
  // and the INSERT ... ON CONFLICT ... WHERE stale below is atomic:
  // exactly one instance can hold a fresh lease at a time — per tenant.
  const database = databaseOverride || db;
  const tid = resolveTenantId(tenantId);
  const session = getSession(tid);
  // Re-validate on every call: a fresh lease row carrying our own token is
  // the only proof we still own the socket.
  if (session.socketOwner && session.socketOwnerToken) {
    const held = await database.query(
      "SELECT owner_token, (EXTRACT(EPOCH FROM (NOW()-heartbeat_at))*1000)::bigint AS age_ms FROM whatsapp_socket_lease WHERE tenant_id=$1 AND lock_key=$2",
      [tid, SOCKET_LEASE_KEY]
    );
    const row = held.rows?.[0];
    if (row && row.owner_token === session.socketOwnerToken && Number(row.age_ms) <= SOCKET_LOCK_STALE_MS) return;
    // Our lease is gone or stale: fall through and re-acquire cleanly instead
    // of connecting on a stale belief of ownership.
    session.socketOwner = false;
    session.socketOwnerToken = null;
    if (session.socketHeartbeatTimer) { clearInterval(session.socketHeartbeatTimer); session.socketHeartbeatTimer = null; }
  }
  await ensureSocketLeaseTable(database);
  const token = crypto.randomUUID();
  const claimed = await database.query(
    `INSERT INTO whatsapp_socket_lease(tenant_id, lock_key, owner_pid, owner_token, heartbeat_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT(tenant_id, lock_key) DO UPDATE SET owner_pid=EXCLUDED.owner_pid, owner_token=EXCLUDED.owner_token, heartbeat_at=NOW()
     WHERE whatsapp_socket_lease.heartbeat_at < NOW() - INTERVAL '90 seconds'
     RETURNING owner_token`,
    [tid, SOCKET_LEASE_KEY, process.pid, token]
  );
  if (claimed.rows?.[0]?.owner_token !== token) {
    const error = new Error("WhatsApp socket is owned by another application instance.");
    error.code = "WHATSAPP_SOCKET_OWNED_ELSEWHERE";
    throw error;
  }
  session.socketOwner = true;
  session.socketOwnerToken = token;
  if (session.socketHeartbeatTimer) clearInterval(session.socketHeartbeatTimer);
  session.socketHeartbeatTimer = setInterval(() => { heartbeatSocketLease(database, tid); }, SOCKET_HEARTBEAT_MS);
  if (typeof session.socketHeartbeatTimer.unref === "function") session.socketHeartbeatTimer.unref();
}

async function releaseSocketOwnership(database = db, tenantId) {
  const tid = resolveTenantId(tenantId);
  const session = peekSession(tid);
  if (!session) return;
  const token = session.socketOwnerToken;
  session.socketOwner = false;
  session.socketOwnerToken = null;
  if (session.socketHeartbeatTimer) { clearInterval(session.socketHeartbeatTimer); session.socketHeartbeatTimer = null; }
  if (!token) return;
  try {
    await database.query("DELETE FROM whatsapp_socket_lease WHERE tenant_id=$1 AND lock_key=$2 AND owner_token=$3", [tid, SOCKET_LEASE_KEY, token]);
  } catch (_) {}
}

async function shutdownSession(session, database = db) {
  session.reconnectAllowed = false;
  if (session.reconnectTimer) { clearTimeout(session.reconnectTimer); session.reconnectTimer = null; }
  if (session.handshakeGraceTimer) { clearTimeout(session.handshakeGraceTimer); session.handshakeGraceTimer = null; }
  const activeSocket = session.socket;
  session.socket = null;
  if (activeSocket) { try { activeSocket.end(undefined); } catch (_) {} }
  session.connection = "disconnected";
  await releaseSocketOwnership(database, session.tenantId);
}

async function shutdown(database = db) {
  for (const session of [...sessions.values()]) {
    await shutdownSession(session, database);
  }
}

async function handleConnectionClose(update, baileys, closedSocket, database = db, tenantId = 1) {
  const tid = resolveTenantId(tenantId);
  const session = getSession(tid);
  if (session.socket === closedSocket) session.socket = null;
  const code = update?.lastDisconnect?.error?.output?.statusCode;
  // Log EVERY close with its reason. The old code logged nothing for
  // non-loggedOut closes, so a connectionReplaced (440) storm — another
  // instance connecting with the same creds — was invisible in the logs
  // and looked like the session "unlinking itself" over and over.
  const reasonEntries = Object.entries(baileys.DisconnectReason || {});
  const reasonNames = reasonEntries.filter(([, value]) => value === code).map(([name]) => name);
  const reason = reasonNames.length > 0 ? reasonNames.join("/") : `unknown(${code ?? "n/a"})`;
  console.warn(`[WhatsApp] Connection closed: ${reason} (statusCode ${code ?? "n/a"}).`);
  recordConnectionEvent("disconnected", reason, code, code === 405 ? "WhatsApp rejected the outdated WhatsApp Web version (405)." : null, database, tid);
  if (code === 405) {
    session.consecutive405Closes += 1;
    session.lastError = "WhatsApp rejected the connection (405) — the WhatsApp Web version is outdated. The app will retry with the latest version; if this keeps happening, reconnect from the Notification Hub.";
    if (session.consecutive405Closes >= MAX_CONSECUTIVE_405_CLOSES) {
      session.connection = "error";
      if (session.reconnectTimer) {
        clearTimeout(session.reconnectTimer);
        session.reconnectTimer = null;
      }
      console.warn("[WhatsApp] Stopped auto-reconnecting after " + MAX_CONSECUTIVE_405_CLOSES + " consecutive 405 closes; manual reconnect is required.");
      try { closedSocket?.end?.(undefined); } catch (_) {}
      return getStatusForTenant(tid);
    }
  } else {
    session.consecutive405Closes = 0;
  }
  if (code === baileys.DisconnectReason?.loggedOut && session.reconnectAllowed) {
    session.connection = "reconnect_required";
    session.lastError = "WhatsApp session was logged out remotely. PostgreSQL auth rows were preserved; reconnect or explicitly unlink from Notification Hub.";
    session.authConfigured = false;
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
      session.reconnectTimer = null;
    }
    console.warn("[WhatsApp] Session requires re-linking; preserving PostgreSQL auth rows.");
    if (session.freshQrResetPending) {
      // A fresh-QR request was waiting on exactly this verdict: the stored
      // session is dead, so clear it and pair fresh instead of retrying it.
      // The scheduled reconnect then starts a clean pairing and emits a QR.
      session.freshQrResetPending = false;
      try {
        await resetRegisteredAuthRows(database, tid);
        console.log("[WhatsApp] Logged-out session cleared for the pending fresh-QR request; starting a clean pairing.");
      } catch (error) {
        console.warn("[WhatsApp] Could not clear revoked auth rows:", error.message);
      }
      session.reconnectAttempt = 0;
      scheduleReconnect(session);
    }
  } else if (!session.reconnectAllowed) {
    session.connection = "disconnected";
  } else {
    session.connection = "disconnected";
    if (code !== 405) session.lastError = "WhatsApp connection closed; reconnecting automatically.";
    scheduleReconnect(session);
  }
  try { closedSocket?.end?.(undefined); } catch (_) {}
  return getStatusForTenant(tid);
}

// Baileys can reject an internal passive-IQ promise with a transient 408 timeout
// after the socket has otherwise connected. On Node versions that treat unhandled
// rejections as fatal, contain only this known transport timeout and reconnect;
// unrelated unhandled rejections retain Node's normal fatal behavior. A 408
// cannot be attributed to one tenant from the rejection alone, so every
// currently live session is marked disconnected and rescheduled — each
// session reconnects with its own tenant-scoped credentials.
const handledBaileysTimeouts = new WeakSet();
process.on("unhandledRejection", (reason) => {
  const message = String(reason?.message || reason || "");
  const stack = String(reason?.stack || "");
  const statusCode = Number(reason?.output?.statusCode || reason?.data?.statusCode || 0);
  const isBaileysTimeout = /Timed Out|Request Time-out/i.test(message)
    && stack.includes("@whiskeysockets/baileys/lib/Utils/generics.js")
    && (statusCode === 408 || /statusCode: 408/.test(stack));
  if (!isBaileysTimeout) {
    console.error("[UnhandledRejection] Unrelated application rejection (not swallowed):", reason?.stack || reason);
    return;
  }
  if (reason && typeof reason === "object" && handledBaileysTimeouts.has(reason)) return;
  if (reason && typeof reason === "object") handledBaileysTimeouts.add(reason);
  console.warn("[WhatsApp] Contained transient Baileys 408 timeout; scheduling reconnect.");
  for (const session of sessions.values()) {
    if (session.connection === "connected" || session.connection === "connecting") {
      session.connection = "disconnected";
      session.lastError = "WhatsApp transport timed out; reconnecting without stopping the API server.";
      scheduleReconnect(session);
    }
  }
});

function scheduleReconnect(session) {
  if (!session || !session.reconnectAllowed || session.reconnectTimer || session.connection === "connected") return;
  const delay = Math.min(30000, 1000 * (2 ** Math.min(session.reconnectAttempt, 5)));
  session.reconnectAttempt += 1;
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = null;
    // The timer fires outside any HTTP request: pass the tenant explicitly.
    // Re-reading the context here would silently default to tenant 1.
    connect({ tenantId: session.tenantId }).catch(error => {
      session.lastError = String(error.message || error);
      scheduleReconnect(session);
    });
  }, delay);
  if (typeof session.reconnectTimer.unref === "function") session.reconnectTimer.unref();
}

// Browser tuple for the WhatsApp Web handshake. Prefer Baileys' own
// Browsers.ubuntu('Chrome') so the client identifies as a current Ubuntu
// Chrome; fall back to a plain tuple if the export is unavailable.
function resolveBrowserTuple(baileys) {
  if (baileys && baileys.Browsers && typeof baileys.Browsers.ubuntu === "function") {
    return baileys.Browsers.ubuntu("Chrome");
  }
  return ["Ubuntu", "Chrome", "1.0.0"];
}

async function connect(options = {}) {
  const tenantId = resolveTenantId(options.tenantId);
  const database = options.database || db;
  const session = getSession(tenantId);
  if (session.connection === "connected" && session.socket) return getStatusForTenant(tenantId);
  if (session.connectPromise) return session.connectPromise;
  session.reconnectAllowed = true;
  session.connectPromise = (async () => {
    let baileys;
    let qrcode;
    let pino;
    try {
      baileys = options.baileys || getBaileys();
      qrcode = require("qrcode");
      pino = require("pino");
    } catch (_) {
      throw new Error("WhatsApp linking dependencies are unavailable. Install @whiskeysockets/baileys, qrcode, and pino, then restart the app.");
    }
    const makeWASocket = baileys.default || baileys.makeWASocket;
    if (typeof makeWASocket !== "function") {
      throw new Error("WhatsApp gateway could not load its socket implementation.");
    }

    // A previous QR attempt can leave an open-but-unregistered socket behind.
    // Replace that socket before creating a fresh QR; never create parallel sockets
    // against the same PostgreSQL auth state. Do NOT release the lease here:
    // acquireSocketOwnership re-validates it, and deleting our fresh lease
    // row would hand the socket to the other instance mid-reconnect.
    if (session.socket && session.connection !== "connected") {
      const staleSocket = session.socket;
      session.socket = null;
      try { staleSocket.end(undefined); } catch (_) {}
      session.qrDataUrl = null;
      session.qrText = null;
      session.connection = "disconnected";
    }

    if (options.freshQr === true) {
      // Manual pairing is a clean path only for unregistered/missing credentials.
      // Registered sessions are preserved and must reconnect silently — unless
      // WhatsApp already reported this session logged out, in which case the
      // stored creds are dead and can never emit a QR code. Clear them and
      // pair fresh; otherwise arm a reset if this attempt is then reported
      // logged out, so one Connect click still ends with a QR code.
      const reset = await resetUnregisteredAuthRows(database, baileys, tenantId);
      if (reset.reason === "registered") {
        const sessionKnownDead = session.connection === "reconnect_required" || /logged out/i.test(String(session.lastError || ""));
        if (sessionKnownDead) {
          await resetRegisteredAuthRows(database, tenantId);
          console.log("[WhatsApp] Fresh-QR request found a revoked registered session; cleared dead auth rows for a clean pairing.");
          if (session.socket) { try { session.socket.end(undefined); } catch (_) {} session.socket = null; }
          session.activeCreds = null;
          session.qrDataUrl = null;
          session.qrText = null;
          session.connection = "disconnected";
        } else {
          session.freshQrResetPending = true;
          console.log("[WhatsApp] Fresh-QR request found registered credentials; preserving auth and restoring existing session.");
        }
      } else {
        session.freshQrResetPending = false;
        console.log("[WhatsApp] Fresh pairing auth reset:", reset.reason);
        if (session.socket) { try { session.socket.end(undefined); } catch (_) {} session.socket = null; }
        session.activeCreds = null;
        session.qrDataUrl = null;
        session.qrText = null;
        session.connection = "disconnected";
      }
    }

    await acquireSocketOwnership(database, tenantId);
    const { state, saveCreds } = await createDatabaseAuthState({ database, baileys, tenantId, session });
    session.activeCreds = state.creds;
    session.authConfigured = state.creds?.registered === true;
    const waVersion = await fetchLiveWaVersion(baileys);
    const browserTuple = resolveBrowserTuple(baileys);
    session.socket = makeWASocket({
      ...(waVersion ? { version: waVersion } : {}),
      auth: state,
      printQRInTerminal: false,
      keepAliveIntervalMs: 20000,
      logger: pino({ level: "silent" }),
      browser: browserTuple
    });
    const socketForEvents = session.socket;
    session.connection = "connecting";
    session.lastError = null;
    session.qrDataUrl = null;
    session.qrText = null;

    socketForEvents.ev.on("creds.update", () => {
      saveCreds().catch(error => {
        session.lastError = "Could not persist WhatsApp credentials to PostgreSQL.";
        console.error("[WhatsApp] Credential persistence failed:", error.message);
      });
    });
    socketForEvents.ev.on("connection.update", async update => {
      // Ignore delayed events from a socket that has already been replaced.
      // The tenant is this session's own tenantId, captured in the closure:
      // this callback runs outside any HTTP request, so tenantContext would
      // default to tenant 1 here and must never be consulted.
      if (session.socket !== socketForEvents) return;
      if (update.qr && session.connection !== "connected") {
        session.qrText = update.qr;
        try {
          session.qrDataUrl = await qrcode.toDataURL(update.qr, { margin: 2, width: 280 });
        } catch (error) {
          session.lastError = "QR generation failed.";
        }
      }
      if (update.connection === "open") {
        session.reconnectAttempt = 0;
        session.consecutive405Closes = 0;
        session.lastError = null;
        // A successful QR scan can emit creds.update and connection.update in
        // quick succession. Do not assert registration until the initial
        // post-scan credential/key flush has had a 10-second grace window.
        session.qrDataUrl = null;
        session.qrText = null;
        const connectedSocket = socketForEvents;
        console.log("[WhatsApp] Handshake open! Connected as:", connectedSocket.user?.id || "(user not populated yet)");

        if (session.handshakeGraceTimer) {
          clearTimeout(session.handshakeGraceTimer);
          session.handshakeGraceTimer = null;
        }

        // A populated Baileys user is authoritative evidence that pairing
        // succeeded. Mark the in-memory auth state registered and synchronously
        // flush the credential snapshot before reporting the device as linked.
        if (connectedSocket.user) {
          state.creds.registered = true;
          try {
            await saveCreds();
            session.authConfigured = true;
            session.connection = "connected";
            session.lastError = null;
            recordConnectionEvent("connected", null, null, null, database, tenantId);
            require("./notificationOutboxService").flush({ tenantId, send: row => row.channel === "whatsapp" ? sendMessage({ to: row.recipient, message: row.message, event: row.event_key, tenantId }) : Promise.resolve({ success: false, reason: "sms sweep" }) }).catch(e => console.warn("[Notification Outbox] Flush failed:", e.message));
            try {
              await persistConnectedAccount(connectedSocket.user, database, tenantId, session);
            } catch (error) {
              console.warn("[WhatsApp] Could not persist connected account metadata:", error.message);
            }
          } catch (error) {
            session.lastError = "WhatsApp opened, but credential persistence to PostgreSQL failed.";
            session.connection = "error";
            session.authConfigured = false;
            console.error("[WhatsApp] Final credential persistence failed:", error.message);
          }
        } else {
          // Keep the handshake alive while Baileys finishes populating user and
          // registration fields. The timer performs strict checks only after
          // the initial post-scan grace period; it does not close the socket.
          session.connection = "connecting";
          session.handshakeGraceTimer = setTimeout(async () => {
            session.handshakeGraceTimer = null;
            if (session.socket !== connectedSocket || session.connection === "connected") return;
            if (connectedSocket.user) {
              state.creds.registered = true;
              try {
                await saveCreds();
                session.authConfigured = true;
                session.connection = "connected";
                session.lastError = null;
                try { await persistConnectedAccount(connectedSocket.user, database, tenantId, session); }
                catch (error) {
                  console.warn("[WhatsApp] Could not persist connected account metadata:", error.message);
                }
                return;
              } catch (error) {
                session.lastError = "WhatsApp opened, but credential persistence to PostgreSQL failed.";
                session.connection = "error";
                session.authConfigured = false;
                console.error("[WhatsApp] Grace-period credential persistence failed:", error.message);
                return;
              }
            }
            session.connection = "reconnect_required";
            session.lastError = "WhatsApp handshake did not expose a registered user within 15 seconds. Re-link this device using the QR code.";
            console.warn("[WhatsApp] Registration assertion failed after the 15-second initial handshake grace period.");
          }, INITIAL_HANDSHAKE_GRACE_MS);
          if (typeof session.handshakeGraceTimer.unref === "function") session.handshakeGraceTimer.unref();
        }
      }
      if (update.connection === "connecting") session.connection = "connecting";
      if (update.connection === "close") {
        const closedSocket = session.socket;
        await handleConnectionClose(update, baileys, closedSocket, database, tenantId);
      }
    });
    return getStatusForTenant(tenantId);
  })().catch(async error => {
    session.lastError = String(error.message || error);
    const ownershipConflict = error.code === "WHATSAPP_SOCKET_OWNED_ELSEWHERE";
    session.connection = ownershipConflict ? "owned_elsewhere" : "error";
    if (!session.socket) await releaseSocketOwnership(database, tenantId);
    // Retry after ANY connect failure, not just an ownership conflict: a
    // transient DB/pooler/version/socket error must keep retrying with
    // backoff instead of leaving the socket down until someone clicks
    // Connect. scheduleReconnect() is a no-op when reconnects are disabled,
    // a timer is already armed, or the socket is connected. A truly
    // logged-out session is handled by handleConnectionClose, which sets
    // reconnect_required and does NOT auto-reconnect — this catch never
    // revives a revoked session.
    scheduleReconnect(session);
    throw error;
  }).finally(() => {
    session.connectPromise = null;
  });
  return session.connectPromise;
}

async function restoreOneTenant(tenantId, database, baileys) {
  const session = getSession(tenantId);
  const ownershipRetryDelays = [1000, 3000, 10000];
  for (let attempt = 0; attempt <= Math.max(RESTORE_RETRY_DELAYS.length, ownershipRetryDelays.length); attempt += 1) {
    try {
      const stored = await inspectStoredSession(database, tenantId);
      if (stored.reason === "missing_creds") {
        console.log("[WhatsApp] PostgreSQL session restore skipped: credentials row is missing.");
        return { restored: false, reason: "missing_creds" };
      }
      if (stored.reason === "unlinked") {
        console.log("[WhatsApp] PostgreSQL credentials exist but are not registered; rows are preserved and manual linking may be required.");
        return { restored: false, reason: "unlinked" };
      }
      console.log("[WhatsApp] Restoring registered session from PostgreSQL.");
      const status = await connect({ tenantId, database, baileys });
      return { restored: true, status };
    } catch (error) {
      session.lastError = String(error.message || error);
      const ownershipConflict = error.code === "WHATSAPP_SOCKET_OWNED_ELSEWHERE";
      const retryDelays = ownershipConflict ? ownershipRetryDelays : RESTORE_RETRY_DELAYS;
      if (attempt < retryDelays.length) {
        const delay = retryDelays[attempt];
        console.warn(
          ownershipConflict
            ? "[WhatsApp] Another instance currently owns the socket; retrying ownership acquisition."
            : "[WhatsApp] Session restore attempt failed; retrying after transient startup delay.",
          { attempt: attempt + 1, nextDelayMs: delay, error: session.lastError }
        );
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      if (ownershipConflict) {
        scheduleReconnect(session);
        console.warn("[WhatsApp] Ownership is still held elsewhere; automatic takeover retries remain scheduled.");
        return { restored: false, reason: "owned_elsewhere", retryScheduled: true };
      }
      console.warn("[WhatsApp] Automatic session restore failed after bounded retries:", session.lastError);
      scheduleReconnect(session);
      return { restored: false, error: session.lastError, retryScheduled: true };
    }
  }
  return { restored: false, reason: "restore_attempts_exhausted" };
}

// Restore every active tenant's linked session at boot. Each tenant is
// restored independently: a missing/unlinked/failed session for one tenant
// never blocks or impersonates another. With a single tenant the legacy
// single-result shape is returned unchanged.
async function restoreSession(options = {}) {
  const database = options.database || db;
  pruneIdleSessions();
  let tenantIds = [1];
  try {
    const listed = await tenantContext.forEachActiveTenant(async (tid) => tid, { db: database });
    const ids = listed.filter(entry => entry.ok).map(entry => Number(entry.value)).filter(id => Number.isSafeInteger(id) && id >= 1);
    if (ids.length) tenantIds = [...new Set(ids)];
  } catch (_) {
    tenantIds = [1];
  }
  const results = [];
  for (const tenantId of tenantIds) {
    const result = await restoreOneTenant(tenantId, database, options.baileys);
    results.push({ tenantId, ...result });
  }
  if (results.length === 1) {
    const only = results[0];
    const { tenantId: _tenantId, ...legacy } = only;
    return legacy;
  }
  return { restored: results.some(entry => entry.restored), results };
}

function isSocketReady(sock, creds, state = "connected") {
  return Boolean(state === "connected" && sock && sock.user && creds?.registered === true);
}

function buildStatus(state, account) {
  const live = isSocketReady(state.socket, state.activeCreds, state.connection);
  const reportedConnection = live ? "connected" : (state.connection === "connected" ? "reconnect_required" : state.connection);
  const user = state.socket?.user ? { id: state.socket.user.id || null, name: state.socket.user.name || null } : null;
  const status = live ? "connected" : (reportedConnection === "connecting" ? "connecting" : "disconnected");
  return {
    connection: reportedConnection,
    connected: live,
    status,
    isLinked: Boolean(live),
    user,
    hasQr: Boolean(state.qrDataUrl),
    qrDataUrl: state.qrDataUrl,
    qrText: Boolean(state.qrText),
    lastError: state.lastError,
    authConfigured: state.authConfigured,
    account: account ? { ...account } : null,
    socketStatus: live ? "Active & Ready" : reportedConnection
  };
}

function getStatusForTenant(tenantId) {
  const tid = resolveTenantId(tenantId);
  const session = peekSession(tid);
  return buildStatus(session || createSessionState(tid), session ? session.accountMetadata : null);
}

function getStatus() {
  return getStatusForTenant();
}

async function getStatusSnapshot(tenantId) {
  const tid = resolveTenantId(tenantId);
  const session = peekSession(tid);
  let account = session ? session.accountMetadata : null;
  // Always refresh account details from PostgreSQL instead of depending on a
  // prior Connect response held in this process's memory.
  try {
    const stored = await readStoredAccount(db, tid);
    if (stored) {
      account = stored;
      if (session) session.accountMetadata = stored;
    }
  } catch (error) {
    console.warn("[WhatsApp] Could not reload linked-account metadata:", error.message);
  }
  return buildStatus(session || createSessionState(tid), account);
}

function normalizeWhatsAppJid(value) {
  return normalizePhone(value) + "@s.whatsapp.net";
}

// Send through THIS tenant's socket only. A tenant that has not linked its
// own WhatsApp gets a skipped result — never a silent send through tenant
// 1's socket, and never an exception that would fail the whole notification
// (the dispatcher maps `skipped` to a skipped channel result). A real
// delivery failure from the socket still throws, exactly as before.
async function sendMessage({ to, message, event = "manual", userType = null, sensitive = false, tenantId: explicitTenantId = null, failWhenDisconnected = false } = {}) {
  const tenantId = resolveTenantId(explicitTenantId);
  const session = peekSession(tenantId);
  const history = require("./messageHistoryService");
  let result = null, failure = null, disconnectedFail = false;
  const body = String(message || "").slice(0, 4000);
  try {
    if (!session || !isSocketReady(session.socket, session.activeCreds, session.connection)) {
      if (failWhenDisconnected) {
        disconnectedFail = true;
        return { success: false, error: "WhatsApp session disconnected" };
      }
      return { success: false, skipped: true, reason: "WhatsApp is not linked for this tenant. Open Notification Hub and connect the WhatsApp device first." };
    }
    const jid = normalizeWhatsAppJid(to);
    result = await session.socket.sendMessage(jid, { text: body });
    return { success: true, messageId: result?.key?.id || null };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await history.recordMessage({
      channel: "whatsapp", to, message: sensitive ? "[sensitive message payload omitted]" : body, event,
      status: (failure || disconnectedFail) ? "failed" : (result ? "sent" : "skipped"),
      error: failure ? String(failure.message || failure) : (disconnectedFail ? "WhatsApp session disconnected" : (result ? null : "WhatsApp is not linked for this tenant.")),
      gateway: "baileys",
      providerMessageId: result?.key?.id || null, userType
    });
  }
}

async function clearStoredAuth(database = db, tenantId = 1) {
  const tid = resolveTenantId(tenantId);
  await ensureSessionTable(database);
  await database.query("DELETE FROM whatsapp_sessions WHERE tenant_id = $1", [tid]);
  const session = peekSession(tid);
  if (session) session.accountMetadata = null;
}

async function unlink(options = {}) {
  const database = options.database || db;
  const tenantId = resolveTenantId(options.tenantId);
  const session = getSession(tenantId);
  session.reconnectAllowed = false;
  if (session.handshakeGraceTimer) {
    clearTimeout(session.handshakeGraceTimer);
    session.handshakeGraceTimer = null;
  }
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }
  try {
    if (session.socket) {
      const current = session.socket;
      session.socket = null;
      current.end(undefined);
    }
  } catch (_) {}
  session.connection = "disconnected";
  session.qrDataUrl = null;
  session.qrText = null;
  session.lastError = null;
  session.authConfigured = false;
  session.reconnectAttempt = 0;
  await clearStoredAuth(database, tenantId);
  await logWhatsAppAudit(database, "WHATSAPP_UNLINK", { message: "WhatsApp device unlinked from Notification Hub", reason: "manual_unlink" }, tenantId);
  await releaseSocketOwnership(database, tenantId);
  pruneIdleSessions();
  return getStatusForTenant(tenantId);
}

// Render sends SIGTERM during deploys. Close every tenant's socket and
// release every lease row before exiting so the replacement instance can
// connect promptly.
let shutdownSignalHandled = false;
async function handleShutdownSignal(signal) {
  if (shutdownSignalHandled) return;
  shutdownSignalHandled = true;
  console.log("[WhatsApp] Received " + signal + "; releasing socket ownership.");
  try { await shutdown(); }
  catch (error) { console.warn("[WhatsApp] Graceful shutdown cleanup failed:", error.message); }
  process.exit(0);
}
process.once("SIGTERM", () => { handleShutdownSignal("SIGTERM"); });
process.once("SIGINT", () => { handleShutdownSignal("SIGINT"); });

module.exports = {
  connect,
  restoreSession,
  getStatus,
  getStatusSnapshot,
  sendMessage,
  normalizePhone,
  normalizeWhatsAppJid,
  unlink,
  shutdown,
  extractConnectedAccount,
  createDatabaseAuthState,
  _resetUnregisteredAuthRows: resetUnregisteredAuthRows,
  _resetRegisteredAuthRows: resetRegisteredAuthRows,
  _handleConnectionClose: handleConnectionClose,
  _inspectStoredSession: inspectStoredSession,
  _isSocketReady: isSocketReady,
  _acquireSocketOwnership: acquireSocketOwnership,
  _releaseSocketOwnership: releaseSocketOwnership,
  _heartbeatSocketLease: heartbeatSocketLease,
  _shutdown: shutdown,
  _getSessionState: peekSession,
  _resetSessionsForTests: async (database = db) => { await shutdown(database); sessions.clear(); },
  _isReconnectScheduled: () => {
    const session = peekSession();
    return Boolean(session && session.reconnectTimer);
  },
  _setReconnectAllowed: value => { getSession().reconnectAllowed = Boolean(value); },
  _fetchLiveWaVersion: fetchLiveWaVersion,
  _resolveBrowserTuple: resolveBrowserTuple,
  _withWaVersionTimeout: withWaVersionTimeout,
  _getConsecutive405Closes: () => {
    const session = peekSession();
    return session ? session.consecutive405Closes : 0;
  },
  _setLastGoodWaVersion: value => { lastGoodWaVersion = Array.isArray(value) ? value : undefined; },
  _FALLBACK_WA_VERSION: FALLBACK_WA_VERSION
};
