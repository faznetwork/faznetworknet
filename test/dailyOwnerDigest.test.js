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
    if (sql.includes("UPDATE report_subscriptions SET last_sent_date")) return { rows: [{ id: params[1] }] };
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

test("digest preview builds bn+en from subscription sections/language, sends nothing", async () => {
  const { buildDigestPreview } = require("../services/dailyDigestService");
  const { previewForTenant } = require("../controllers/reportSubscriptionController");
  const stats = { yesterdayCollection: 5000, yesterdayPayments: 4, expiringToday: 1, dueCount: 2, dueAmount: 900, offlineOnus: 3, lowStock: 0 };
  const direct = buildDigestPreview(stats, { lowStock: false }, "en");
  assert.equal(direct.sent, false);
  assert.match(direct.messages.bn, /গতকালের কালেকশন: ৳5,000/);
  assert.match(direct.message, /Yesterday's collection/);
  assert.doesNotMatch(direct.messages.en, /Low stock/);

  const queries = [];
  const query = async (sql, params = []) => {
    queries.push({ sql, params });
    if (sql.includes("FROM report_subscriptions")) {
      return { rows: [{ id: 5, tenant_id: 7, user_id: 9, channel: "both", send_time: "08:00", sections: { offlineOnus: false }, whatsapp_number: "", email: "", language: "en", enabled: true, last_sent_date: null }] };
    }
    if (sql.includes("FROM transactions")) return { rows: [{ total: 5000, count: 4 }] };
    if (sql.includes("FROM customers")) return { rows: [{ expiring_today: 1, due_count: 2, due_amount: 900 }] };
    if (sql.includes("olt_onu_inventory")) return { rows: [{ offline: 3 }] };
    if (sql.includes("inventory_items")) return { rows: [{ low: 0 }] };
    if (sql.includes("UPDATE report_subscriptions SET last_sent_date")) return { rows: [{ id: params[1] }] };
    throw new Error("unexpected query: " + sql);
  };
  const preview = await previewForTenant(7, 9, query);
  assert.equal(preview.sent, false);
  assert.equal(preview.language, "en");
  assert.match(preview.message, /Daily Report/);
  assert.doesNotMatch(preview.message, /Offline ONUs/);
  assert.match(preview.messages.bn, /দৈনিক রিপোর্ট/);
  assert.ok(queries.every((q) => q.params[0] === 7), "all preview queries tenant-scoped");
  assert.ok(!queries.some((q) => /INSERT|UPDATE|DELETE/i.test(q.sql)), "preview writes nothing");
});

test("digest preview route + UI wiring, no send path in controller", () => {
  const root = path.join(__dirname, "..");
  const routes = fs.readFileSync(path.join(root, "routes/reportRoutes.js"), "utf8");
  assert.match(routes, /digest-preview",adminOnly,digest\.getPreview/);
  const controller = fs.readFileSync(path.join(root, "controllers/reportSubscriptionController.js"), "utf8");
  assert.doesNotMatch(controller, /whatsappService|emailOutbox|sendMessage|enqueueEmail/);
  const ui = fs.readFileSync(path.join(root, "public/js/daily-digest-settings.js"), "utf8");
  assert.match(ui, /dailyDigestPreviewBtn/);
  assert.match(ui, /\/api\/reports\/digest-preview/);
  const admin = fs.readFileSync(path.join(root, "views/admin.ejs"), "utf8");
  assert.match(admin, /daily-digest-settings\.js\?v=digest-save-btn-20261217/);
  const en = JSON.parse(fs.readFileSync(path.join(root, "public/locales/en.json"), "utf8"));
  const bn = JSON.parse(fs.readFileSync(path.join(root, "public/locales/bn.json"), "utf8"));
  assert.ok(en.daily_digest_preview && bn.daily_digest_preview);
  assert.ok(en.daily_digest_preview_note && bn.daily_digest_preview_note);
});

test("toggle OFF: claim re-checks enabled, duplicate rows cannot send", async () => {
  const sentWhats = [];
  const query = async (sql) => {
    if (sql.includes("FROM report_subscriptions s")) return { rows: [{ id: 2, user_id: null, channel: "whatsapp", send_time: "08:00", sections: {}, whatsapp_number: "01712345678", email: null, language: "bn", enabled: true, last_sent_date: null }] };
    if (sql.includes("FROM transactions")) return { rows: [{ total: 0, count: 0 }] };
    if (sql.includes("FROM customers")) return { rows: [{ expiring_today: 0, due_count: 0, due_amount: 0 }] };
    // Claim fails: row was toggled OFF after SELECT.
    return { rows: [] };
  };
  const result = await runDailyOwnerDigest({
    skipLock: true, query, now: new Date("2026-12-13T02:30:00Z"),
    whatsapp: { sendMessage: async (m) => { sentWhats.push(m); return { success: true }; } },
    emailOutbox: { enqueueEmail: async () => ({}) },
    forEachActiveTenant: async (fn) => [{ tenantId: 7, ok: true, value: await fn(7) }]
  });
  assert.equal(result.sent, 0);
  assert.equal(sentWhats.length, 0);
  const ctrl = fs.readFileSync(path.join(__dirname, "..", "controllers/reportSubscriptionController.js"), "utf8");
  assert.match(ctrl, /UPDATE report_subscriptions SET enabled=FALSE/);
  const job = fs.readFileSync(path.join(__dirname, "..", "jobs/dailyOwnerDigest.js"), "utf8");
  assert.match(job, /AND enabled=TRUE[\s\S]*RETURNING id/);
});

test("stage3: empty whatsapp validation + unavailable metrics", () => {
  const { validateSubscription, buildDigestMessage } = require("../services/dailyDigestService");
  assert.throws(() => validateSubscription({ enabled: true, channel: "whatsapp", whatsappNumber: "" }), /valid WhatsApp/);
  assert.throws(() => validateSubscription({ enabled: true, channel: "email", email: "" }), /valid email/);
  assert.match(buildDigestMessage({ offlineOnus: null, lowStock: null }, undefined, "en"), /data unavailable/);
  const job = require("fs").readFileSync("jobs/dailyOwnerDigest.js", "utf8");
  assert.match(job, /sentDestinations/);
});

test("channel visibility, clearing destinations, false toggles persist", () => {
  const { validateSubscription } = require("../services/dailyDigestService");
  const { shape } = require("../controllers/reportSubscriptionController");

  // Both needs both destinations when enabled; single channel needs only its own.
  assert.throws(() => validateSubscription({ enabled: true, channel: "both", whatsappNumber: "01712345678", email: "" }), /valid email/);
  assert.throws(() => validateSubscription({ enabled: true, channel: "both", whatsappNumber: "", email: "a@b.com" }), /valid WhatsApp/);
  const waOnly = validateSubscription({ enabled: true, channel: "whatsapp", whatsappNumber: "01712345678", email: "" });
  assert.equal(waOnly.email, null);
  const emailOnly = validateSubscription({ enabled: true, channel: "email", whatsappNumber: "", email: "a@b.com" });
  assert.equal(emailOnly.whatsappNumber, null);
  // A hidden invalid email must not block a WhatsApp-only save.
  assert.equal(validateSubscription({ enabled: true, channel: "whatsapp", whatsappNumber: "01712345678", email: "not-an-email" }).channel, "whatsapp");

  // Clearing both destinations + unchecking everything persists as null/false.
  const cleared = validateSubscription({
    enabled: false, channel: "both", whatsappNumber: "", email: "  ",
    sections: { collection: false, expiriesDue: false, offlineOnus: false, lowStock: false }
  });
  assert.equal(cleared.enabled, false);
  assert.equal(cleared.whatsappNumber, null);
  assert.equal(cleared.email, null);
  assert.deepEqual(cleared.sections, { collection: false, expiriesDue: false, offlineOnus: false, lowStock: false });

  // Reload shape: cleared email on an existing row must not revert to the
  // admin account email; fallback only prefills before any row exists.
  const row = { id: 1, channel: "whatsapp", send_time: "08:00", sections: { collection: false }, whatsapp_number: null, email: null, language: "bn", enabled: false, last_sent_date: null };
  const shaped = shape(row, "admin@example.com");
  assert.equal(shaped.email, "");
  assert.equal(shaped.whatsappNumber, "");
  assert.equal(shaped.enabled, false);
  assert.equal(shaped.sections.collection, false);
  assert.equal(shape(null, "admin@example.com").email, "admin@example.com");

  // UI wiring: per-channel show/hide on load + change, real save feedback.
  const ui = fs.readFileSync(path.join(__dirname, "..", "public/js/daily-digest-settings.js"), "utf8");
  assert.match(ui, /id="digestWhatsappWrap"/);
  assert.match(ui, /id="digestEmailWrap"/);
  assert.match(ui, /applyChannelVisibility/);
  assert.match(ui, /digestChannel"\)\.addEventListener\("change", applyChannelVisibility\)/);
  assert.match(ui, /channel === "email"/);
  assert.match(ui, /channel === "whatsapp"/);
  assert.match(ui, /Saving…/);
  assert.match(ui, /dailyDigestSaveBtn/);
  // Inline button feedback only: spinner/check inside the button, fixed
  // min-width, green pulse, error below the button — no separate status ✓.
  assert.match(ui, /digest-save-btn\{min-width:200px/);
  assert.match(ui, /digest-save-spinner/);
  assert.match(ui, /digestSaveSpin/);
  assert.match(ui, /bi-check-lg/);
  assert.match(ui, /is-saved/);
  assert.match(ui, /digestSavePulse/);
  assert.match(ui, /is-error/);
  assert.match(ui, /dailyDigestSaveError/);
  assert.doesNotMatch(ui, /status\.textContent = "Saved/);
});
