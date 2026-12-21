"use strict";
// PPPoE usage collector: deltas must never double-count, never lose bytes,
// and never store a 0 baseline when the interface row is missing.
// Root causes fixed:
//  - getPppoeLiveTraffic fell back to session bytes that /ppp/active/print
//    never carries, so a missing interface row yielded 0 and the next good
//    sample added the whole session counter as one day's usage.
//  - Two collector instances (local PM2 + Render, same DB + router) could
//    read the same previous counters and add the same delta twice.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

// Intercept requires while loading a module under test (same pattern as
// customer360PaymentHistory.test.js). Needed because
// services/mikrotikService exports a Proxy whose get trap ignores
// property assignment.
function loadModule(file, mocks) {
  const resolved = path.resolve(__dirname, "../" + file);
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return original.call(this, request, parent, isMain);
  };
  try { delete require.cache[resolved]; return require(resolved); }
  finally { Module._load = original; }
}

// Fake db: answers the collector's queries from in-memory state and records
// every write so tests can prove what was (not) stored.
function makeDb({ customers, prevCounters, lockHeld = true }) {
  const counters = new Map(Object.entries(prevCounters || {}).map(([k, v]) => [Number(k), { ...v }]));
  const daily = new Map();
  const lockQueries = [];
  const seenSql = [];
  const client = {
    query: async (sql) => { lockQueries.push(sql); return { rows: [{ locked: lockHeld }] }; },
    release: () => {},
  };
  const calls = { countersUpserts: [], dailyUpserts: [], dailyNoop: [] };
  const db = {
    withTransaction: async callback => callback(db),
    query: async (sql, params) => {
      seenSql.push(sql);
      if (sql.includes("CREATE TABLE IF NOT EXISTS job_leases")) {
        lockQueries.push(sql);
        return { rows: [] };
      }
      if (sql.includes("INTO job_leases")) {
        lockQueries.push(sql);
        return { rows: lockHeld ? [{ owner_token: params[2] }] : [] };
      }
      if (sql.includes("DELETE FROM job_leases")) {
        lockQueries.push(sql);
        return { rows: [] };
      }
      if (sql.includes("FROM customer_usage_counters")) {
        const prev = counters.get(params[0]);
        return { rows: prev ? [{ ...prev }] : [] };
      }
      if (sql.includes("FROM customers")) return { rows: customers };
      if (sql.includes("INTO customer_usage_counters")) {
        const [customerId, username, interfaceName, download, upload, sessionId] = params;
        counters.set(customerId, { download_bytes: download, upload_bytes: upload, session_id: sessionId, interface_name: interfaceName });
        calls.countersUpserts.push({ customerId, download, upload, sessionId });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INTO customer_usage_daily")) {
        const [customerId, date] = params;
        if (sql.includes("DO NOTHING")) { calls.dailyNoop.push({ customerId, date }); return { rows: [] }; }
        const [, , download, upload] = params;
        const key = customerId + "|" + date;
        const cur = daily.get(key) || { download: 0, upload: 0 };
        cur.download += download; cur.upload += upload;
        daily.set(key, cur);
        calls.dailyUpserts.push({ customerId, date, download, upload });
        return { rows: [] };
      }
      throw new Error("unexpected SQL: " + sql);
    },
    getPool: () => ({ connect: async () => client }),
  };
  return { db, counters, daily, calls, lockQueries, seenSql };
}

// Fake MikroTik: case-insensitive username lookup, mirroring the service's
// session find (RouterOS usernames match case-insensitively).
function makeLive(map) {
  return {
    getPppoeLiveTraffic: async (username) => {
      const key = Object.keys(map).find((k) => k.toLowerCase() === String(username).toLowerCase());
      if (!key) return { online: false, username };
      return map[key];
    },
  };
}

function loadCollector(db, live) {
  return loadModule("jobs/customerUsageCollector.js", {
    "../db": db,
    "../services/mikrotikService": live,
  });
}

function liveRow(overrides) {
  return {
    online: true, username: "user1", interface: "<pppoe-user1>",
    downloadBytes: 1500, uploadBytes: 2600, bytesOut: 1500, bytesIn: 2600,
    sessionId: "s1", ...overrides,
  };
}

test("delta accumulation: same session, grown counters add only the diff", async () => {
  const { db, counters, calls, lockQueries } = makeDb({
    customers: [{ id: 1, username: "user1" }],
    prevCounters: { 1: { download_bytes: 1000, upload_bytes: 2000, session_id: "s1", interface_name: "<pppoe-user1>" } },
  });
  const collector = loadCollector(db, makeLive({ user1: liveRow() }));
  const result = await collector.collectCustomerUsage();
  assert.equal(result.sampled, 1);
  assert.equal(calls.dailyUpserts.length, 1);
  assert.deepEqual([calls.dailyUpserts[0].download, calls.dailyUpserts[0].upload], [500, 600]);
  assert.deepEqual([counters.get(1).download_bytes, counters.get(1).upload_bytes], [1500, 2600]);
  assert.ok(lockQueries.some((sql) => sql.includes("DELETE FROM job_leases")), "lease must be released after the pass");
});

test("session change with counter reset: delta is the new counter, not a giant diff", async () => {
  const { db, calls } = makeDb({
    customers: [{ id: 1, username: "user1" }],
    prevCounters: { 1: { download_bytes: 9000, upload_bytes: 8000, session_id: "s1", interface_name: "<pppoe-user1>" } },
  });
  const collector = loadCollector(db, makeLive({ user1: liveRow({ downloadBytes: 100, uploadBytes: 50, bytesOut: 100, bytesIn: 50, sessionId: "s2" }) }));
  const result = await collector.collectCustomerUsage();
  assert.equal(result.sampled, 1);
  assert.deepEqual([calls.dailyUpserts[0].download, calls.dailyUpserts[0].upload], [100, 50]);
});

test("session change with counter grown past previous: delta is the full new counter", async () => {
  const { db, calls } = makeDb({
    customers: [{ id: 1, username: "user1" }],
    prevCounters: { 1: { download_bytes: 1000, upload_bytes: 1000, session_id: "s1", interface_name: "<pppoe-user1>" } },
  });
  const collector = loadCollector(db, makeLive({ user1: liveRow({ downloadBytes: 5000, uploadBytes: 4000, bytesOut: 5000, bytesIn: 4000, sessionId: "s2" }) }));
  await collector.collectCustomerUsage();
  // The old session's counters do not apply to the new session: the whole
  // new counter is fresh usage, not the diff against the old session.
  assert.deepEqual([calls.dailyUpserts[0].download, calls.dailyUpserts[0].upload], [5000, 4000]);
});

test("router reboot counter decrease (same session id): delta is the new counter", async () => {
  const { db, calls } = makeDb({
    customers: [{ id: 1, username: "user1" }],
    prevCounters: { 1: { download_bytes: 9000, upload_bytes: 8000, session_id: "s1", interface_name: "<pppoe-user1>" } },
  });
  const collector = loadCollector(db, makeLive({ user1: liveRow({ downloadBytes: 100, uploadBytes: 50, bytesOut: 100, bytesIn: 50, sessionId: "s1" }) }));
  await collector.collectCustomerUsage();
  assert.deepEqual([calls.dailyUpserts[0].download, calls.dailyUpserts[0].upload], [100, 50]);
});

test("offline customer: no writes, previous counters preserved", async () => {
  const { db, counters, calls } = makeDb({
    customers: [{ id: 1, username: "user1" }],
    prevCounters: { 1: { download_bytes: 1000, upload_bytes: 2000, session_id: "s1", interface_name: "<pppoe-user1>" } },
  });
  const collector = loadCollector(db, makeLive({}));
  const result = await collector.collectCustomerUsage();
  assert.equal(result.sampled, 0);
  assert.equal(calls.countersUpserts.length, 0);
  assert.equal(calls.dailyUpserts.length, 0);
  assert.deepEqual([counters.get(1).download_bytes, counters.get(1).upload_bytes], [1000, 2000]);
});

test("interface row missing (null counters): sample skipped, baseline kept", async () => {
  const { db, counters, calls } = makeDb({
    customers: [{ id: 1, username: "user1" }],
    prevCounters: { 1: { download_bytes: 1000, upload_bytes: 2000, session_id: "s1", interface_name: "<pppoe-user1>" } },
  });
  const collector = loadCollector(db, makeLive({ user1: liveRow({ downloadBytes: null, uploadBytes: null, bytesOut: null, bytesIn: null, interface: "" }) }));
  const result = await collector.collectCustomerUsage();
  assert.equal(result.skippedNoInterface, 1);
  assert.equal(result.sampled, 0);
  assert.equal(calls.countersUpserts.length, 0);
  assert.equal(calls.dailyUpserts.length, 0);
  // Baseline untouched, so the next good sample diffs against it instead
  // of adding the whole session counter as one day's usage.
  assert.deepEqual([counters.get(1).download_bytes, counters.get(1).upload_bytes], [1000, 2000]);
});

test("case-insensitive matching: panel username User1 matches router session USER1", async () => {
  const { db, calls } = makeDb({
    customers: [{ id: 1, username: "User1" }],
    prevCounters: {},
  });
  const collector = loadCollector(db, makeLive({ USER1: liveRow({ username: "USER1" }) }));
  const result = await collector.collectCustomerUsage();
  assert.equal(result.sampled, 1);
  assert.equal(calls.dailyUpserts.length, 0); // first sample is only a baseline
  assert.equal(calls.countersUpserts.length, 1);
});

test("advisory lock held by another instance: whole pass skipped, nothing read", async () => {
  const { db, calls, seenSql } = makeDb({
    customers: [{ id: 1, username: "user1" }],
    prevCounters: {},
    lockHeld: false,
  });
  const collector = loadCollector(db, makeLive({ user1: liveRow() }));
  const result = await collector.collectCustomerUsage();
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "lock-held");
  assert.ok(!seenSql.some((sql) => sql.includes("FROM customers")), "customers must not be read while the lock is held");
  assert.equal(calls.countersUpserts.length, 0);
  assert.equal(calls.dailyUpserts.length, 0);
});

test("FUP reconnect does not oscillate usage: repeated same-session samples add only the delta", async () => {
  // A normal -> throttled transition kicks the PPPoE session once. The first
  // sample after reconnect counts the new session's counters; later samples
  // in that same session must NOT keep re-adding the whole counter (which
  // would inflate usage and make the cap oscillate around 100%).
  const state = makeDb({
    customers: [{ id: 1, username: "user1" }],
    prevCounters: { 1: { download_bytes: 9000, upload_bytes: 8000, session_id: "s1", interface_name: "<pppoe-user1>" } },
  });
  const first = loadCollector(state.db, makeLive({ user1: liveRow({ downloadBytes: 100, uploadBytes: 50, bytesOut: 100, bytesIn: 50, sessionId: "s2" }) }));
  await first.collectCustomerUsage();
  assert.equal(state.calls.dailyUpserts.length, 1);
  assert.deepEqual([state.calls.dailyUpserts[0].download, state.calls.dailyUpserts[0].upload], [100, 50]);

  const second = loadCollector(state.db, makeLive({ user1: liveRow({ downloadBytes: 150, uploadBytes: 80, bytesOut: 150, bytesIn: 80, sessionId: "s2" }) }));
  await second.collectCustomerUsage();
  assert.equal(state.calls.dailyUpserts.length, 2);
  assert.deepEqual([state.calls.dailyUpserts[1].download, state.calls.dailyUpserts[1].upload], [50, 30]);
});

test("overlapping sample loses the baseline comparison and cannot add its delta", async () => {
  const {db, calls} = makeDb({
    customers:[{id:1,username:"user1",pass_started:"2026-12-21 10:01:00+00"}],
    prevCounters:{1:{download_bytes:1000,upload_bytes:2000,session_id:"s1",sample_version:"2026-12-21 10:00:00+00"}}
  });
  let compared=false;
  db.withTransaction=async callback=>callback({query:async(sql,args)=>{
    assert.match(sql,/ON CONFLICT.*DO UPDATE/s);
    assert.match(sql,/customer_usage_counters\.sampled_at=\$8/);
    assert.match(sql,/tenant_id=EXCLUDED.tenant_id/);
    assert.deepEqual(args.slice(6),[true,"2026-12-21 10:00:00+00",1000,2000,"s1","2026-12-21 10:01:00+00"]);
    compared=true;
    return {rowCount:0};
  }});
  const result=await loadCollector(db,makeLive({user1:liveRow()})).collectCustomerUsage();
  assert.ok(compared);
  assert.equal(result.failed,0);
  assert.equal(result.sampled,0);
  assert.equal(calls.dailyUpserts.length,0);
});

test("aggregate error aborts the same transaction as the baseline write", async () => {
  const {db} = makeDb({
    customers:[{id:1,username:"user1"}],
    prevCounters:{1:{download_bytes:1000,upload_bytes:2000,session_id:"s1"}}
  });
  const writes=[];
  db.withTransaction=async callback=>callback({query:async sql=>{
    writes.push(sql.split("(")[0]);
    if(sql.includes("customer_usage_daily"))throw new Error("aggregate failure");
    return {rowCount:1};
  }});
  const result=await loadCollector(db,makeLive({user1:liveRow()})).collectCustomerUsage();
  assert.deepEqual(writes,["INSERT INTO customer_usage_counters","INSERT INTO customer_usage_daily"]);
  assert.equal(result.failed,1);
  assert.equal(result.sampled,0);
});
