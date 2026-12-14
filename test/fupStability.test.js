"use strict";
// End-to-end FUP stability regressions: no disconnect loops, no sync fights,
// exact RouterOS profile handling, and customer alerts that never leak the
// silent speed reduction or the hidden GB cap.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const fup = require("../services/fupService");
const mikrotik = require("../services/mikrotikService");
const MikroTikService = mikrotik.MikroTikService;
const ROOT = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const GB = 1024 ** 3;

function baseRow(over = {}) {
  return {
    id: 7, username: "user7", full_name: "User Seven", phone: "01700000000",
    whatsapp_phone: null, status: "active", profile: "Home-50",
    package_name: "Home-50", expiration_date: "2027-01-15",
    billing_cycle: "monthly", billing_duration_days: null,
    fup_throttled: false, fup_throttled_at: null, fup_active_profile: null,
    fup_warned_at: null, fup_warn_only_sent_at: null,
    fup_cycle_bytes: 0, fup_cycle_start: "2026-12-15",
    fup_enabled: true, fup_cap_bytes: 100 * GB, fup_rate_limit: "2M/2M",
    fup_throttle_profile: "Home-50-FUP", fup_reset_mode: "cycle",
    fup_warn_percent: 80, fup_action_mode: "throttle",
    pkg_local_address: "10.0.0.1", pkg_remote_address: "PPPoE_Pool",
    pkg_dns_server: "8.8.8.8", pkg_change_tcp_mss: "default",
    tenant_id: 9,
    ...over
  };
}

// Minimal stateful DB good enough to replay several evaluator passes against
// the same customer row and observe router/message side effects.
function makeDb(initialRow) {
  const state = { ...initialRow };
  const queries = [];
  const query = async (sql, params = []) => {
    queries.push({ sql, params });
    const periodStart = params[1];
    if (/fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL/.test(sql)) {
      state.fup_throttled = false;
      state.fup_throttled_at = null;
      state.fup_active_profile = null;
      state.fup_warned_at = null;
      state.fup_warn_only_sent_at = null;
      state.fup_manual_forced = false;
      state.fup_cycle_bytes = params[0];
      state.fup_cycle_start = periodStart;
      return { rows: [] };
    }
    if (/fup_throttled=CASE WHEN fup_cycle_start IS DISTINCT FROM \$2::date THEN FALSE ELSE fup_throttled END/.test(sql)) {
      if (state.fup_cycle_start !== periodStart) {
        state.fup_throttled = false;
        state.fup_throttled_at = null;
        state.fup_active_profile = null;
        state.fup_warned_at = null;
        state.fup_warn_only_sent_at = null;
      }
      state.fup_cycle_bytes = params[0];
      state.fup_cycle_start = periodStart;
      return { rows: [] };
    }
    if (/fup_warned_at=NOW\(\),fup_warn_only_sent_at=NOW\(\)/.test(sql)) {
      const newCycle = state.fup_cycle_start !== periodStart;
      if (!newCycle && (state.fup_warned_at || state.fup_warn_only_sent_at)) return { rows: [] };
      state.fup_warned_at = new Date().toISOString();
      state.fup_warn_only_sent_at = new Date().toISOString();
      state.fup_cycle_bytes = params[0];
      state.fup_cycle_start = periodStart;
      return { rows: [{ id: state.id }] };
    }
    if (/fup_throttled=TRUE,fup_throttled_at=NOW\(\),fup_active_profile=\$1/.test(sql)) {
      state.fup_throttled = true;
      state.fup_throttled_at = new Date().toISOString();
      state.fup_active_profile = params[0];
      state.fup_cycle_bytes = params[1];
      state.fup_cycle_start = params[2];
      return { rows: [] };
    }
    if (/fup_warned_at=NULL,fup_warn_only_sent_at=NULL/.test(sql)) {
      state.fup_warned_at = null;
      state.fup_warn_only_sent_at = null;
      return { rows: [] };
    }
    return { rows: [] };
  };
  return { state, query, queries };
}

function makeRouter() {
  const calls = { ensure: [], change: [], kick: [] };
  const router = {
    ensureFupProfile: async (d) => { calls.ensure.push(d); return { name: d.name }; },
    changeSecretProfile: async (u, p) => { calls.change.push([u, p]); },
    kickActiveUser: async (u) => { calls.kick.push(u); return { kicked: true }; }
  };
  return { calls, router };
}

function makeWa() {
  const messages = [];
  return {
    messages,
    send: async (payload) => { messages.push(payload); return { success: true }; }
  };
}

function deps(db, router, wa, over = {}) {
  const routerImpl = router && router.router ? router.router : router;
  return {
    query: db.query, router: routerImpl, sendWhatsApp: wa.send,
    today: "2026-12-20", tenantId: 9, companyName: "FAZ NETWORK", lang: "bn",
    audit: async () => {}, ...over
  };
}

test("idempotency: repeated FUP cron passes never re-kick an already-throttled customer", async () => {
  const db = makeDb(baseRow());
  const { calls, router } = makeRouter();
  const wa = makeWa();
  const d = deps(db, router, wa);

  const r1 = await fup.evaluateRows([db.state], new Map([[7, 120 * GB]]), d);
  assert.equal(r1.throttled, 1);
  assert.equal(calls.ensure.length, 1);
  assert.equal(calls.change.length, 1);
  assert.equal(calls.kick.length, 1);
  assert.equal(wa.messages.length, 1);
  assert.equal(db.state.fup_throttled, true);
  assert.equal(db.state.fup_active_profile, "Home-50-FUP");

  for (let pass = 2; pass <= 4; pass++) {
    const r = await fup.evaluateRows([db.state], new Map([[7, (120 + pass) * GB]]), d);
    assert.equal(r.throttled, 0, `pass ${pass} must not throttle again`);
    assert.equal(r.skippedThrottled, 1, `pass ${pass} must be a no-op`);
    assert.equal(calls.ensure.length, 1, `pass ${pass} must not re-ensure profile`);
    assert.equal(calls.change.length, 1, `pass ${pass} must not rewrite /ppp/secret`);
    assert.equal(calls.kick.length, 1, `pass ${pass} must not kick the PPPoE session`);
    assert.equal(wa.messages.length, 1, `pass ${pass} must not re-notify`);
  }
  assert.ok(db.queries.some((q) => /fup_active_profile=\$1/.test(q.sql)), "exact active profile is persisted");
});

test("one polite notice per cycle across 80%, 100%, warn-only and manual apply", async () => {
  const db = makeDb(baseRow());
  const { router } = makeRouter();
  const wa = makeWa();
  const d = deps(db, router, wa);

  await fup.evaluateRows([db.state], new Map([[7, 85 * GB]]), d);
  assert.equal(wa.messages.length, 1);
  assert.equal(wa.messages[0].event, "fup_warning");

  const r2 = await fup.evaluateRows([db.state], new Map([[7, 100 * GB]]), d);
  assert.equal(r2.throttled, 1);
  assert.equal(wa.messages.length, 1, "100% must not send a second upgrade request");

  // Manual apply shares the same atomic claim.
  const manual = await fup.sendPoliteUpgradeOnce({
    query: db.query, sendWhatsApp: wa.send, row: db.state, companyName: "FAZ NETWORK",
    lang: "bn", event: "fup_throttled", tenantId: 9, periodStart: "2026-12-15", cycleBytes: 100 * GB
  });
  assert.equal(manual, false);
  assert.equal(wa.messages.length, 1);
});

test("customer FUP alerts contain zero GB numbers and zero speed-cut/throttle/suspend wording", () => {
  const row = { full_name: "User Seven", username: "user7" };
  const bn = fup.politeUpgradeMessage(row, "FAZ NETWORK", "bn");
  const en = fup.politeUpgradeMessage(row, "FAZ NETWORK", "en");
  assert.equal(bn, "প্রিয় User Seven, আমাদের সিস্টেমে আপনার অতিরিক্ত ডাটা ব্যবহারের তথ্য পাওয়া গেছে। আরও ভালো ও নিরবচ্ছিন্ন ইন্টারনেট সেবা উপভোগ করতে অনুগ্রহ করে আপনার প্যাকেজটি আপগ্রেড করার জন্য অনুরোধ করা হলো। ধন্যবাদ — FAZ NETWORK।");
  assert.equal(en, "Dear User Seven, our system has detected high data usage on your connection. To continue enjoying uninterrupted high-speed internet, we kindly request you to upgrade your package. Thank you — FAZ NETWORK.");
  const forbidden = /\b\d+(?:\.\d+)?\s*(?:GB|MB|%)\b|GB|%|FUP|throttl|suspend|blocked|cut|slow|speed reduction|সীমা|গতি কম|ধীর/i;
  for (const message of [bn, en]) {
    assert.ok(!forbidden.test(message), `leaking FUP alert: ${message}`);
    assert.ok(message.includes("User Seven") && message.includes("FAZ NETWORK"));
    assert.ok(/upgrade|আপগ্রেড/i.test(message), "polite upgrade request only");
  }
});

test("no fighting: every panel/router/renewal sync preserves or clears active FUP state", () => {
  const throttled = baseRow({ fup_throttled: true, fup_active_profile: "Exact-FUP-Profile" });
  assert.equal(fup.resolveRouterProfile(throttled, "Home-50"), "Exact-FUP-Profile");
  assert.equal(fup.resolveRouterProfile(baseRow(), "Home-50"), "Home-50");
  // Legacy throttled rows without the stored exact name still resolve from config.
  assert.equal(fup.resolveRouterProfile(baseRow({ fup_throttled: true, fup_active_profile: null }), "Home-50"), "Home-50-FUP");
  // Expired / suspended lines must never keep a throttle profile instead of quarantine.
  assert.equal(fup.resolveRouterProfile(baseRow({ fup_throttled: true, status: "expired" }), "EXPIRED-PROFILE"), "EXPIRED-PROFILE");
  assert.equal(fup.resolveRouterProfile(baseRow({ fup_throttled: true, status: "suspended" }), "EXPIRED-PROFILE"), "EXPIRED-PROFILE");

  const ctrl = read("controllers/customerController.js");
  assert.ok(ctrl.includes("resolveRouterProfile(customer,normalProfile)"), "bulk sync preserves FUP");
  assert.ok(ctrl.includes("resolveRouterProfile(row,preservePastDue?"), "single sync preserves FUP");
  assert.ok(ctrl.includes("effectiveRouterProfile"), "Edit Info preserves FUP");
  assert.ok(ctrl.includes("fup_active_profile=NULL"), "manual/exempt restores clear the exact profile");
  assert.ok(ctrl.includes("fup_active_profile=$1"), "manual apply stores the exact profile");
  assert.ok(ctrl.includes("fup_cycle_start=$2::date"), "manual apply pins the cycle to stop re-kicks");
  assert.match(read("controllers/pppoeController.js"), /resolveRouterProfile\(fupRow, data\.profile\)/, "PPPoE admin edit preserves FUP");

  const renewalFiles = [
    "controllers/paymentController.js",
    "controllers/pgwController.js",
    "controllers/resellerPortalController.js"
  ];
  for (const file of renewalFiles) {
    assert.match(read(file), /fup_active_profile\s*=\s*NULL/i, `${file} clears FUP on renewal`);
  }
  assert.match(read("controllers/customerSelfCareController.js"), /delete data\.fup/, "self-care API hides FUP");
  const dashboard = read("views/customer-dashboard.ejs");
  assert.ok(!/FUP|Throttled|Data Cap|fupHtml/i.test(dashboard), "self-care dashboard hides all FUP cap/speed UI");
  assert.ok(read("services/customerUsageService.js").includes("fup = {"), "admin 360 still receives full FUP state");
});

test("MikroTik FUP profile uses exact live name, inherits pool/DNS, and validates rate-limit", async () => {
  const svc = new MikroTikService();
  let createArgs = null, updateArgs = null;
  svc.createProfile = async (data) => { createArgs = data; return {}; };
  svc.updateProfile = async (id, data) => { updateArgs = { id, data }; return {}; };
  svc.fetchExistingProfiles = async () => ([
    { id: "*1", name: "Home-50-fup", rateLimit: "2M/2M", localAddress: "", remoteAddress: "", dnsServer: "", changeTcpMss: "default" },
    { id: "*2", name: "Home-50", rateLimit: "50M/50M", localAddress: "10.0.0.1", remoteAddress: "PPPoE_Pool", dnsServer: "8.8.8.8", changeTcpMss: "yes" }
  ]);

  const ensured = await svc.ensureFupProfile({
    name: "Home-50-FUP", rateLimit: "2M/2M", inheritFrom: "Home-50",
    localAddress: "", remoteAddress: "", dnsServer: "", changeTcpMss: ""
  });
  assert.equal(ensured.name, "Home-50-fup", "RouterOS exact case is used for /ppp/secret");
  assert.equal(createArgs, null, "existing profile must not be recreated");
  assert.ok(updateArgs, "missing inherited fields must be synced");
  assert.equal(updateArgs.data.remoteAddress, "PPPoE_Pool");
  assert.equal(updateArgs.data.dnsServer, "8.8.8.8");
  assert.equal(updateArgs.data.changeTcpMss, "yes");

  createArgs = null; updateArgs = null;
  svc.fetchExistingProfiles = async () => ([
    { id: "*2", name: "Home-50", rateLimit: "50M/50M", localAddress: "10.0.0.1", remoteAddress: "PPPoE_Pool", dnsServer: "8.8.8.8", changeTcpMss: "yes" }
  ]);
  const created = await svc.ensureFupProfile({
    name: "New-FUP", rateLimit: "1M/1M", inheritFrom: "Home-50",
    localAddress: "", remoteAddress: "", dnsServer: "", changeTcpMss: ""
  });
  assert.equal(created.name, "New-FUP");
  assert.equal(created.created, true);
  assert.ok(createArgs);
  assert.equal(createArgs.remoteAddress, "PPPoE_Pool");
  assert.equal(createArgs.dnsServer, "8.8.8.8");

  await assert.rejects(
    () => svc.ensureFupProfile({ name: "Bad-FUP", rateLimit: "2M/2M;=comment=bad" }),
    /rate-limit/i
  );
  await assert.rejects(
    () => svc.ensureFupProfile({ name: "default-FUP", rateLimit: "2M/2M" }),
    /reserved/i
  );
});

test("clean cycle restore happens once and never re-kicks on later passes", async () => {
  const db = makeDb(baseRow({
    fup_throttled: true, fup_active_profile: "Home-50-FUP",
    fup_cycle_start: "2026-11-15", fup_manual_forced: false
  }));
  const { calls, router } = makeRouter();
  const wa = makeWa();
  const d = deps(db, router, wa);

  const r1 = await fup.evaluateRows([db.state], new Map([[7, 1 * GB]]), d);
  assert.equal(r1.restored, 1);
  assert.deepEqual(calls.change, [["user7", "Home-50"]]);
  assert.equal(calls.kick.length, 1);
  assert.equal(db.state.fup_throttled, false);
  assert.equal(db.state.fup_active_profile, null);

  const r2 = await fup.evaluateRows([db.state], new Map([[7, 1 * GB]]), d);
  assert.equal(r2.restored, 0);
  assert.equal(calls.kick.length, 1, "restore must not repeat");
});

test("tenant isolation, i18n parity and Dark Mode-safe customer surface", async () => {
  const queries = [];
  const q = async (sql, params) => { queries.push({ sql, params }); return { rows: [] }; };
  await fup.clearFupState(q, 7, 9);
  assert.deepEqual(queries[0].params, [7, 9]);
  assert.match(queries[0].sql, /tenant_id=\$2/);
  assert.match(fup.CANDIDATES_SQL, /c\.tenant_id=\$1/);
  assert.match(read("services/fupService.js"), /claimPoliteNotice[\s\S]*tenant_id=\$4/);

  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort(), "en/bn parity");

  const dashboard = read("views/customer-dashboard.ejs");
  assert.ok(!dashboard.includes("bg-white p-4\"><div class=\"flex flex-wrap items-center justify-between gap-2\"><p class=\"text-[10px] font-extrabold uppercase tracking-wider text-slate-400\" data-key=\"fup_title\""),
    "hard-coded light-mode FUP card removed");
  assert.match(read("db/schema.sql"), /fup_active_profile/);
  const init = read("db/init.js");
  assert.match(init, /fup_active_profile/);
  assert.match(init, /UPDATE customers c[\s\S]*fup_throttled = TRUE AND c\.fup_active_profile IS NULL/, "legacy throttle profiles are backfilled");
});
