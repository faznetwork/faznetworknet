"use strict";

// Per-tenant WhatsApp (Baileys) sessions.
//
// Each tenant owns an independent session: its own socket, QR code, auth
// credentials, and lease. These tests prove the isolation with a fake
// Baileys factory and a fake tenant-keyed database — no network, no real DB,
// no real WhatsApp connection. A tenant that has not linked its own device
// must get a skipped result, never a send through another tenant's socket.

const test = require("node:test");
const assert = require("node:assert/strict");
const tenantContext = require("../services/tenantContext");
const whatsappService = require("../services/whatsappService");

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function fakeBaileys() {
  const created = [];
  const makeWASocket = () => {
    const handlers = {};
    const socket = {
      user: null,
      ev: {
        on(event, cb) { (handlers[event] = handlers[event] || []).push(cb); },
        emit(event, payload) { for (const cb of [...(handlers[event] || [])]) cb(payload); }
      },
      end() {},
      sent: [],
      async sendMessage(jid, content) {
        const record = { key: { id: "wamid-" + (socket.sent.length + 1) }, jid, content };
        socket.sent.push(record);
        return record;
      }
    };
    created.push(socket);
    return socket;
  };
  return {
    created,
    default: makeWASocket,
    makeWASocket,
    initAuthCreds: () => ({ registered: false }),
    BufferJSON: { replacer: (key, value) => value, reviver: (key, value) => value },
    fetchLatestWaWebVersion: async () => ({ version: [2, 3000, 1057625226], isLatest: true }),
    fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1057625226], isLatest: true }),
    DisconnectReason: { loggedOut: 401, connectionReplaced: 440, restartRequired: 515, timedOut: 408, badSession: 500 },
    Browsers: { ubuntu: (name) => ["Ubuntu", name, "1.0.0"] },
    proto: { Message: { AppStateSyncKeyData: { fromObject: (value) => value } } }
  };
}

// Sessions keyed `${tenantId}:${key}`, leases keyed by tenantId, tenants
// enumerated from a fake tenants table — mirroring the real schema.
function fakeDb(tenantIds = [1, 2]) {
  const sessions = new Map();
  const events = [];
  const audits = [];
  const leases = new Map();
  const db = {
    sessions, events, audits, leases,
    async query(sql, params = []) {
      const flat = sql.trim().replace(/\s+/g, " ");
      if (flat.startsWith("DO ")) return { rows: [] };
      if (flat.startsWith("CREATE TABLE") || flat.startsWith("ALTER TABLE") || flat.startsWith("CREATE INDEX")) return { rows: [] };
      if (flat.startsWith("INSERT INTO whatsapp_connection_events")) {
        events.push({ tenantId: params[0], event: params[1], reason: params[2], statusCode: params[3], detail: params[4] });
        return { rows: [] };
      }
      if (flat.startsWith("INSERT INTO audit_logs")) { audits.push({ action: params[2], details: params[3] }); return { rows: [] }; }
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(flat)) return { rows: [] };
      if (flat.startsWith("SELECT value FROM whatsapp_sessions WHERE tenant_id = $1 AND key = $2")) {
        const value = sessions.get(params[0] + ":" + params[1]);
        return { rows: value === undefined ? [] : [{ value }] };
      }
      if (flat.startsWith("SELECT key, value FROM whatsapp_sessions WHERE tenant_id = $1 AND key = ANY")) {
        return { rows: params[1].filter(key => sessions.has(params[0] + ":" + key)).map(key => ({ key, value: sessions.get(params[0] + ":" + key) })) };
      }
      if (flat.startsWith("INSERT INTO whatsapp_sessions")) {
        sessions.set(params[0] + ":" + params[1], JSON.parse(params[2]));
        return { rows: [] };
      }
      if (flat.startsWith("DELETE FROM whatsapp_sessions WHERE tenant_id = $1 AND (key = $2 OR key LIKE $3)")) {
        for (const key of [...sessions.keys()]) {
          const sep = key.indexOf(":");
          if (Number(key.slice(0, sep)) !== params[0]) continue;
          const plain = key.slice(sep + 1);
          if (plain === params[1] || (params[2] === "key:%" && plain.startsWith("key:"))) sessions.delete(key);
        }
        return { rows: [] };
      }
      if (flat.startsWith("DELETE FROM whatsapp_sessions WHERE tenant_id = $1 AND key = $2")) {
        sessions.delete(params[0] + ":" + params[1]);
        return { rows: [] };
      }
      if (flat.startsWith("DELETE FROM whatsapp_sessions WHERE tenant_id = $1")) {
        for (const key of [...sessions.keys()]) {
          if (Number(key.slice(0, key.indexOf(":"))) === params[0]) sessions.delete(key);
        }
        return { rows: [] };
      }
      if (flat.startsWith("SELECT owner_token,")) {
        const row = leases.get(params[0]);
        return { rows: row ? [{ owner_token: row.owner_token, age_ms: row.age_ms }] : [] };
      }
      if (flat.startsWith("INSERT INTO whatsapp_socket_lease")) {
        const row = leases.get(params[0]);
        const stale = !row || row.age_ms > 90000;
        if (!stale) return { rows: [] };
        leases.set(params[0], { owner_token: params[3], age_ms: 0 });
        return { rows: [{ owner_token: params[3] }], rowCount: 1 };
      }
      if (flat.startsWith("UPDATE whatsapp_socket_lease SET heartbeat_at")) {
        const row = leases.get(params[0]);
        if (row && row.owner_token === params[2]) { row.age_ms = 0; return { rowCount: 1, rows: [] }; }
        return { rowCount: 0, rows: [] };
      }
      if (flat.startsWith("DELETE FROM whatsapp_socket_lease WHERE tenant_id=$1 AND lock_key=$2 AND owner_token=$3")) {
        const row = leases.get(params[0]);
        if (row && row.owner_token === params[2]) leases.delete(params[0]);
        return { rows: [], rowCount: 1 };
      }
      if (flat.includes("FROM tenants")) {
        return { rows: tenantIds.map(id => ({ id, slug: "tenant-" + id, name: "Tenant " + id, is_root: id === 1 })) };
      }
      throw new Error("Unexpected query: " + flat);
    },
    async withTransaction(callback) { return callback({ query: (...args) => db.query(...args) }); }
  };
  return db;
}

let activeDb = null;
test.afterEach(async () => {
  // Shut down every session (timers, sockets, leases) so no state leaks
  // between tests in this file.
  await whatsappService._resetSessionsForTests(activeDb || undefined);
  activeDb = null;
});

// The QR/open handlers are async (QR rendering, credential + metadata
// writes), so wait for the resulting state instead of a fixed sleep —
// under parallel test load a fixed 25ms is not enough.
async function waitFor(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await sleep(10);
  }
}

async function openSocket(socket, user, tenantId) {
  socket.user = user;
  socket.ev.emit("connection.update", { connection: "open" });
  await waitFor(() => tenantContext.run(tenantId, () => whatsappService.getStatus()).connected);
}

test("tenant 2 connect() emits its own QR while tenant 1 stays disconnected with no QR", async () => {
  const db = fakeDb();
  activeDb = db;
  const baileys = fakeBaileys();

  await whatsappService.connect({ tenantId: 2, database: db, baileys });
  assert.equal(baileys.created.length, 1);
  const socket2 = baileys.created[0];
  socket2.ev.emit("connection.update", { qr: "qr-payload-tenant-2" });
  await waitFor(() => tenantContext.run(2, () => whatsappService.getStatus()).qrDataUrl);

  const status2 = tenantContext.run(2, () => whatsappService.getStatus());
  assert.equal(status2.connected, false);
  assert.equal(status2.hasQr, true);
  assert.match(status2.qrDataUrl, /^data:image\/png;base64,/);
  assert.equal(status2.isolated, undefined);

  const status1 = tenantContext.run(1, () => whatsappService.getStatus());
  assert.equal(status1.connected, false);
  assert.equal(status1.hasQr, false);
  assert.equal(status1.qrDataUrl, null);
  assert.equal(status1.account, null);

  // A QR attempt for tenant 2 must not create any tenant 1 auth rows.
  assert.equal(db.sessions.has("1:creds"), false);
  assert.equal(db.sessions.has("1:metadata"), false);
});

test("tenant 1 and tenant 2 connect independently with different QRs and different accounts", async () => {
  const db = fakeDb();
  activeDb = db;
  const baileys = fakeBaileys();

  await whatsappService.connect({ tenantId: 1, database: db, baileys });
  const socket1 = baileys.created[0];
  socket1.ev.emit("connection.update", { qr: "qr-payload-tenant-1" });
  const qr1 = await waitFor(() => tenantContext.run(1, () => whatsappService.getStatus()).qrDataUrl);
  assert.match(qr1, /^data:image\/png;base64,/);

  await whatsappService.connect({ tenantId: 2, database: db, baileys });
  const socket2 = baileys.created[1];
  assert.notEqual(socket2, socket1);
  socket2.ev.emit("connection.update", { qr: "qr-payload-tenant-2" });
  const qr2 = await waitFor(() => tenantContext.run(2, () => whatsappService.getStatus()).qrDataUrl);
  assert.match(qr2, /^data:image\/png;base64,/);
  assert.notEqual(qr2, qr1);

  // Opening tenant 1 connects only tenant 1.
  await openSocket(socket1, { id: "8801712345678:12@s.whatsapp.net", name: "Tenant One" }, 1);
  const status1 = tenantContext.run(1, () => whatsappService.getStatus());
  assert.equal(status1.connected, true);
  assert.equal(status1.account.phone, "+8801712345678");
  const status2 = tenantContext.run(2, () => whatsappService.getStatus());
  assert.equal(status2.connected, false);
  assert.equal(status2.account, null);
  assert.equal(status2.hasQr, true);

  // Opening tenant 2 connects only tenant 2, with its own account.
  await openSocket(socket2, { id: "8801812345678:12@s.whatsapp.net", name: "Tenant Two" }, 2);
  const status2After = tenantContext.run(2, () => whatsappService.getStatus());
  assert.equal(status2After.connected, true);
  assert.equal(status2After.account.phone, "+8801812345678");
  assert.equal(tenantContext.run(1, () => whatsappService.getStatus()).account.phone, "+8801712345678");

  // Each tenant persisted only its own auth rows.
  assert.equal(db.sessions.has("1:creds"), true);
  assert.equal(db.sessions.has("2:creds"), true);
  assert.equal(db.sessions.get("1:metadata").phone, "+8801712345678");
  assert.equal(db.sessions.get("2:metadata").phone, "+8801812345678");
});

test("tenant 2 sendMessage() is skipped and never touches tenant 1's socket", async () => {
  const db = fakeDb();
  activeDb = db;
  const baileys = fakeBaileys();

  await whatsappService.connect({ tenantId: 1, database: db, baileys });
  const socket1 = baileys.created[0];
  await openSocket(socket1, { id: "8801712345678:12@s.whatsapp.net", name: "Tenant One" }, 1);
  assert.equal(tenantContext.run(1, () => whatsappService.getStatus()).connected, true);

  const skipped = await tenantContext.run(2, () => whatsappService.sendMessage({ to: "01700000000", message: "hello tenant 2" }));
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.success, false);
  assert.match(skipped.reason, /not linked/i);
  assert.equal(socket1.sent.length, 0);

  const sent = await tenantContext.run(1, () => whatsappService.sendMessage({ to: "01712345678", message: "hello tenant 1" }));
  assert.equal(sent.success, true);
  assert.equal(socket1.sent.length, 1);
  assert.equal(socket1.sent[0].jid, "8801712345678@s.whatsapp.net");
});

test("tenant 2 unlink() deletes only tenant 2 rows and lease, leaving tenant 1 connected", async () => {
  const db = fakeDb();
  activeDb = db;
  const baileys = fakeBaileys();

  await whatsappService.connect({ tenantId: 1, database: db, baileys });
  await openSocket(baileys.created[0], { id: "8801712345678:12@s.whatsapp.net", name: "Tenant One" }, 1);
  await whatsappService.connect({ tenantId: 2, database: db, baileys });
  await openSocket(baileys.created[1], { id: "8801812345678:12@s.whatsapp.net", name: "Tenant Two" }, 2);
  assert.equal(tenantContext.run(1, () => whatsappService.getStatus()).connected, true);
  assert.equal(tenantContext.run(2, () => whatsappService.getStatus()).connected, true);
  assert.equal(db.leases.has(1), true);
  assert.equal(db.leases.has(2), true);

  const unlinked = await tenantContext.run(2, () => whatsappService.unlink({ database: db }));
  assert.equal(unlinked.connected, false);
  assert.equal(unlinked.isLinked, false);

  // Tenant 2's rows and lease are gone; tenant 1's are untouched.
  assert.equal([...db.sessions.keys()].some(key => key.startsWith("2:")), false);
  assert.equal(db.sessions.has("1:creds"), true);
  assert.equal(db.sessions.has("1:metadata"), true);
  assert.equal(db.leases.has(2), false);
  assert.equal(db.leases.has(1), true);
  assert.ok(db.audits.some(entry => entry.action === "WHATSAPP_UNLINK"));

  // Tenant 1 is still connected on its own socket.
  const status1 = tenantContext.run(1, () => whatsappService.getStatus());
  assert.equal(status1.connected, true);
  assert.equal(status1.account.phone, "+8801712345678");
});

test("createDatabaseAuthState reads and writes strictly per tenant_id", async () => {
  const db = fakeDb();
  activeDb = db;
  const baileys = fakeBaileys();

  const auth2 = await whatsappService.createDatabaseAuthState({ database: db, baileys, tenantId: 2 });
  await auth2.state.keys.set({ session: { abc: { private: "tenant-2-key" } } });
  await auth2.saveCreds();

  assert.equal(db.sessions.has("2:key:session:abc"), true);
  assert.equal(db.sessions.has("2:creds"), true);
  assert.equal(db.sessions.has("1:key:session:abc"), false);
  assert.equal(db.sessions.has("1:creds"), false);

  const auth1 = await whatsappService.createDatabaseAuthState({ database: db, baileys, tenantId: 1 });
  const keys1 = await auth1.state.keys.get("session", ["abc"]);
  assert.deepEqual(keys1, {});
  assert.equal(auth1.state.creds.registered, false);

  const auth2Again = await whatsappService.createDatabaseAuthState({ database: db, baileys, tenantId: 2 });
  const keys2 = await auth2Again.state.keys.get("session", ["abc"]);
  assert.deepEqual(keys2.abc, { private: "tenant-2-key" });
});

test("restoreSession() restores only the tenant with registered creds", async () => {
  const db = fakeDb();
  activeDb = db;
  const baileys = fakeBaileys();

  db.sessions.set("2:creds", { registered: true });
  const result = await whatsappService.restoreSession({ database: db, baileys });

  assert.equal(result.restored, true);
  assert.equal(result.results.length, 2);
  const t1 = result.results.find(entry => entry.tenantId === 1);
  const t2 = result.results.find(entry => entry.tenantId === 2);
  assert.deepEqual(t1, { tenantId: 1, restored: false, reason: "missing_creds" });
  assert.equal(t2.restored, true);

  // Exactly one socket was created — for tenant 2. Tenant 1 got none.
  assert.equal(baileys.created.length, 1);
  assert.equal(tenantContext.run(1, () => whatsappService.getStatus()).connected, false);
  assert.equal(tenantContext.run(2, () => whatsappService.getStatus()).connection, "connecting");
});
