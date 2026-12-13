"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { validateSubscription, isDue, dhakaParts, buildDigestMessage } = require("../services/dailyDigestService");
const { runDailyOwnerDigest } = require("../jobs/dailyOwnerDigest");

test("subscription validation normalizes and rejects bad channel/time/email", () => {
  const ok = validateSubscription({ channel: "BOTH", sendTime: "07:30", enabled: true, whatsappNumber: "+880 1712-345678", email: "a@b.com", sections: { lowStock: false } });
  assert.equal(ok.channel, "both");
  assert.equal(ok.sendTime, "07:30");
  assert.equal(ok.sections.lowStock, false);
  assert.equal(ok.sections.collection, true);
  assert.throws(() => validateSubscription({ channel: "sms" }), /Channel/);
  assert.throws(() => validateSubscription({ sendTime: "25:00" }), /Send time/);
  assert.throws(() => validateSubscription({ email: "nope" }), /valid email/);
});

test("due-time logic uses Asia/Dhaka and last_sent_date", () => {
  // 2026-12-13T02:30Z = 08:30 Dhaka
  const now = new Date("2026-12-13T02:30:00Z");
  assert.deepEqual(dhakaParts(now), { date: "2026-12-13", time: "08:30" });
  assert.equal(isDue({ enabled: true, send_time: "08:00", last_sent_date: null }, now), true);
  assert.equal(isDue({ enabled: true, send_time: "09:00", last_sent_date: null }, now), false);
  assert.equal(isDue({ enabled: true, send_time: "08:00", last_sent_date: "2026-12-13" }, now), false);
  assert.equal(isDue({ enabled: false, send_time: "08:00" }, now), false);
});

test("message builder bn/en respects sections", () => {
  const stats = { yesterdayCollection: 12500, yesterdayPayments: 20, expiringToday: 3, dueCount: 5, dueAmount: 2500, offlineOnus: 2, lowStock: 1 };
  const bn = buildDigestMessage(stats, { collection: true, expiriesDue: true, offlineOnus: true, lowStock: true }, "bn");
  assert.match(bn, /গতকালের কালেকশন: ৳12,500/);
  assert.match(bn, /অফলাইন ONU: 2/);
  const en = buildDigestMessage(stats, { collection: true, expiriesDue: false, offlineOnus: false, lowStock: false }, "en");
  assert.match(en, /Yesterday's collection/);
  assert.doesNotMatch(en, /Offline ONUs/);
});

test("job sends per tenant only, marks last_sent_date, tenant-scoped queries", async () => {
  const queries = [];
  const sentWhats = [], sentMail = [];
  const query = async (sql, params = []) => {
    queries.push({ sql, params });
    if (sql.includes("FROM report_subscriptions s")) {
      return { rows: params[0] === 7 ? [{ id: 1, user_id: 9, channel: "both", send_time: "08:00", sections: {}, whatsapp_number: "01712345678", email: "o@x.com", language: "bn", enabled: true, last_sent_date: null }] : [] };
    }
    if (sql.includes("FROM transactions")) return { rows: [{ total: 1000, count: 2 }] };
    if (sql.includes("FROM customers")) return { rows: [{ expiring_today: 1, due_count: 2, due_amount: 500 }] };
    if (sql.includes("olt_onu_inventory")) return { rows: [{ offline: 1 }] };
    if (sql.includes("inventory_items")) return { rows: [{ low: 0 }] };
    return { rows: [] };
  };
  const result = await runDailyOwnerDigest({
    skipLock: true, query, now: new Date("2026-12-13T02:30:00Z"),
    whatsapp: { sendMessage: async (m) => { sentWhats.push(m); return { success: true }; } },
    emailOutbox: { enqueueEmail: async (m) => { sentMail.push(m); return { accepted: true }; } },
    forEachActiveTenant: async (fn) => {
      const out = [];
      for (const id of [7, 8]) out.push({ tenantId: id, ok: true, value: await fn(id) });
      return out;
    }
  });
  assert.equal(result.sent, 1);
  assert.equal(sentWhats.length, 1);
  assert.equal(sentMail.length, 1);
  assert.match(sentMail[0].idempotencyKey, /daily-digest:7:1:2026-12-13/);
  const statQueries = queries.filter((q) => /FROM (transactions|customers|olt_onu_inventory|inventory_items)/.test(q.sql));
  assert.ok(statQueries.length >= 4 && statQueries.every((q) => q.params[0] === 7 && q.sql.includes("tenant_id=$1")));
  assert.ok(queries.some((q) => q.sql.includes("SET last_sent_date") && q.params[0] === 7));
});

test("schema, scope, routes, locales parity wiring", () => {
  const root = path.join(__dirname, "..");
  const schema = fs.readFileSync(path.join(root, "db/schema.sql"), "utf8");
  assert.match(schema, /CREATE TABLE IF NOT EXISTS report_subscriptions/);
  assert.match(schema, /last_sent_date DATE/);
  const scope = fs.readFileSync(path.join(root, "services/tenantSqlScope.js"), "utf8");
  assert.match(scope, /"report_subscriptions"/);
  const routes = fs.readFileSync(path.join(root, "routes/reportRoutes.js"), "utf8");
  assert.match(routes, /digest-subscription",adminOnly/);
  const en = JSON.parse(fs.readFileSync(path.join(root, "public/locales/en.json"), "utf8"));
  const bn = JSON.parse(fs.readFileSync(path.join(root, "public/locales/bn.json"), "utf8"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.ok(en.daily_digest && bn.daily_digest);
});
