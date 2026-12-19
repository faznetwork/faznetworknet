'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fup = require('../services/fupService');

const GB = 1024 ** 3;
function baseRow(over = {}) {
  return {
    id: 7, username: 'user7', full_name: 'User Seven', phone: '01700000000',
    whatsapp_phone: null, status: 'active', profile: 'Home-50',
    package_name: 'Home-50', expiration_date: '2027-01-15',
    billing_cycle: 'monthly', billing_duration_days: null,
    fup_throttled: false, fup_throttled_at: null, fup_warned_at: null,
    fup_cycle_bytes: 0, fup_cycle_start: '2026-12-15',
    fup_enabled: true, fup_cap_bytes: 100 * GB, fup_rate_limit: '2M/2M',
    fup_throttle_profile: 'Home-50-FUP', fup_reset_mode: 'cycle',
    fup_warn_percent: 80,
    pkg_local_address: '10.0.0.1', pkg_remote_address: 'PPPoE_Pool',
    pkg_dns_server: '8.8.8.8', pkg_change_tcp_mss: 'default',
    ...over,
  };
}
function harness({ claimRows = [{ id: 7 }], waResult = { success: true } } = {}) {
  const calls = { queries: [], router: [], wa: [], audit: [] };
  const deps = {
    today: '2026-12-20', tenantId: 1,
    query: async (sql, params) => {
      calls.queries.push({ sql, params });
      if (/fup_warned_at=NOW\(\)/.test(sql)) return { rows: claimRows };
      return { rows: [] };
    },
    router: {
      ensureFupProfile: async (d) => { calls.router.push(['ensure', d]); return { name: d.name }; },
      changeSecretProfile: async (u, p) => { calls.router.push(['change', u, p]); },
      kickActiveUser: async (u) => { calls.router.push(['kick', u]); return { kicked: true }; },
    },
    sendWhatsApp: async (m) => { calls.wa.push(m); return waResult; },
    audit: async (e) => { calls.audit.push(e); },
  };
  return { calls, deps };
}

test('period start: cycle vs monthly_1st', () => {
  assert.equal(fup.fupPeriodStart(baseRow(), '2026-12-20'), '2026-12-15');
  assert.equal(fup.fupPeriodStart(baseRow({ fup_reset_mode: 'monthly_1st' }), '2026-12-20'), '2026-12-01');
  assert.equal(fup.fupPeriodStart(baseRow({ billing_cycle: '30_days', expiration_date: '2027-01-10' }), '2026-12-20'), '2026-12-11');
});

test('below warn threshold: no warn, no throttle, state persisted', async () => {
  const { calls, deps } = harness();
  const r = await fup.evaluateRows([baseRow()], new Map([[7, 50 * GB]]), deps);
  assert.deepEqual([r.warned, r.throttled, r.restored], [0, 0, 0]);
  assert.equal(calls.wa.length, 0);
  assert.equal(calls.router.length, 0);
  assert.ok(calls.queries.some((q) => /fup_cycle_bytes=\$1/.test(q.sql)));
});

test('warn_only at 80%: idempotent WhatsApp warn once per cycle', async () => {
  const { calls, deps } = harness();
  const r = await fup.evaluateRows([baseRow({fup_action_mode:'warn_only'})], new Map([[7, 85 * GB]]), deps);
  assert.equal(r.warned, 1);
  assert.equal(calls.wa.length, 1);
  assert.equal(calls.wa[0].event, 'fup_warn_only');
  assert.ok(calls.audit.some((a) => a.action === 'FUP_WARN_ONLY'));
  // Already warned this cycle -> no second message.
  const h2 = harness();
  const r2 = await fup.evaluateRows(
    [baseRow({ fup_action_mode:'warn_only', fup_warned_at: '2026-12-19T00:00:00Z' })],
    new Map([[7, 90 * GB]]), h2.deps);
  assert.equal(r2.warned, 0);
  assert.equal(h2.calls.wa.length, 0);
  // Claim lost (concurrent pass) -> no message.
  const h3 = harness({ claimRows: [] });
  const r3 = await fup.evaluateRows([baseRow({fup_action_mode:'warn_only'})], new Map([[7, 85 * GB]]), h3.deps);
  assert.equal(r3.warned, 0);
  assert.equal(h3.calls.wa.length, 0);
});

test('warn send failure releases claim for retry', async () => {
  const { calls, deps } = harness({ waResult: { success: false, skipped: true } });
  const r = await fup.evaluateRows([baseRow({fup_action_mode:'warn_only'})], new Map([[7, 85 * GB]]), deps);
  assert.equal(r.warned, 0);
  assert.ok(calls.queries.some((q) => /fup_warned_at=NULL/.test(q.sql)));
});

test('at 100%: ensure profile, swap secret, kick, audit, notify', async () => {
  const { calls, deps } = harness();
  const r = await fup.evaluateRows([baseRow()], new Map([[7, 100 * GB]]), deps);
  assert.equal(r.throttled, 1);
  assert.deepEqual(calls.router.map((c) => c[0]), ['ensure', 'change', 'kick']);
  assert.equal(calls.router[1][2], 'Home-50-FUP');
  assert.equal(calls.router[0][1].rateLimit, '2M/2M');
  assert.ok(calls.queries.some((q) => /fup_throttled=TRUE/.test(q.sql)));
  assert.ok(calls.queries.some((q) => /fup_active_profile=\$1/.test(q.sql)));
  assert.ok(calls.audit.some((a) => a.action === 'FUP_THROTTLE'));
  assert.equal(calls.wa[0].event, 'fup_throttled');
  // Already throttled this cycle -> no repeat router writes.
  const h2 = harness();
  const r2 = await fup.evaluateRows(
    [baseRow({ fup_throttled: true })], new Map([[7, 120 * GB]]), h2.deps);
  assert.equal(r2.throttled, 0);
  assert.equal(h2.calls.router.length, 0);
});

test('restore on new cycle and on monthly reset; never when blocked', async () => {
  // New cycle: stored start is previous period, usage now low.
  const h = harness();
  const r = await fup.evaluateRows(
    [baseRow({ fup_throttled: true, fup_cycle_start: '2026-11-15' })],
    new Map([[7, 1 * GB]]), h.deps);
  assert.equal(r.restored, 1);
  assert.deepEqual(h.calls.router.map((c) => c[0]), ['change', 'kick']);
  assert.equal(h.calls.router[0][2], 'Home-50');
  assert.ok(h.calls.audit.some((a) => a.action === 'FUP_RESTORE'));
  // Monthly reset.
  const h2 = harness();
  const r2 = await fup.evaluateRows(
    [baseRow({ fup_throttled: true, fup_reset_mode: 'monthly_1st', fup_cycle_start: '2026-11-01' })],
    new Map([[7, 0]]), h2.deps);
  assert.equal(r2.restored, 1);
  // FUP disabled on package -> restore.
  const h3 = harness();
  const r3 = await fup.evaluateRows(
    [baseRow({ fup_throttled: true, fup_enabled: false })],
    new Map(), h3.deps);
  assert.equal(r3.restored, 1);
  // Blocked statuses + expired date: NEVER un-throttle.
  for (const over of [
    { status: 'expired' }, { status: 'suspended' }, { status: 'left' },
    { status: 'inactive' }, { expiration_date: '2026-12-20' },
    { expiration_date: '2026-12-01' },
  ]) {
    const hb = harness();
    const rb = await fup.evaluateRows(
      [baseRow({ fup_throttled: true, fup_cycle_start: '2026-11-15', ...over })],
      new Map([[7, 0]]), hb.deps);
    assert.equal(rb.restored, 0, JSON.stringify(over));
    assert.equal(hb.calls.router.length, 0, JSON.stringify(over));
  }
});

test('blocked customer is never warned/throttled either', async () => {
  const { calls, deps } = harness();
  const r = await fup.evaluateRows(
    [baseRow({ status: 'suspended' })], new Map([[7, 200 * GB]]), deps);
  assert.deepEqual([r.warned, r.throttled], [0, 0]);
  assert.equal(calls.router.length, 0);
  assert.equal(calls.wa.length, 0);
});

test('package normalize: FUP validation + defaults', async () => {
  const pkg = require('../controllers/packageController');
  const ok = await pkg.normalize({
    planName: 'Home-50', price: 500, durationMonths: 1,
    fupEnabled: true, fupCapGb: 300, fupRateLimit: '2M/2M',
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.value.fupCapBytes, 300 * GB);
  assert.equal(ok.value.fupThrottleProfile, 'Home-50-FUP');
  assert.equal(ok.value.fupWarnPercent, 80);
  assert.equal(ok.value.fupResetMode, 'cycle');
  const noCap = await pkg.normalize({ planName: 'X', price: 1, fupEnabled: true, fupRateLimit: '2M/2M' });
  assert.match(noCap.error, /cap/i);
  const noRate = await pkg.normalize({ planName: 'X', price: 1, fupEnabled: true, fupCapGb: 10 });
  assert.match(noRate.error, /speed/i);
  const badMode = await pkg.normalize({ planName: 'X', price: 1, fupResetMode: 'weekly' });
  assert.match(badMode.error, /reset/i);
  const reserved = await pkg.normalize({
    planName: 'X', price: 1, fupEnabled: true, fupCapGb: 10,
    fupRateLimit: '2M/2M', fupThrottleProfile: 'EXPIRED-PROFILE',
  });
  assert.match(reserved.error, /reserved/i);
});

test('schema/init/collector/UI wiring + i18n parity', () => {
  const root = path.join(__dirname, '..');
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  const schema = read('db/schema.sql');
  for (const col of ['fup_enabled', 'fup_cap_bytes', 'fup_rate_limit', 'fup_throttle_profile',
    'fup_reset_mode', 'fup_warn_percent', 'fup_throttled', 'fup_warned_at', 'fup_cycle_bytes',
    'fup_active_profile', 'fup_warn_only_sent_at']) {
    assert.ok(schema.includes(col), 'schema ' + col);
  }
  assert.ok(read('db/init.js').includes('syncFupColumns'));
  assert.ok(read('jobs/fupEvaluator.js').includes('evaluateFup')); assert.ok(read('server.js').includes('startFupEvaluator'));
  assert.ok(read('services/mikrotikService.js').includes('ensureFupProfile'));
  assert.ok(read('controllers/packageController.js').includes('ensureFupProfile'));
  assert.ok(read('controllers/customerController.js').includes('fup_throttled=FALSE'));
  assert.ok(read('controllers/paymentController.js').includes('fup_throttled=FALSE'));
  const adminApp = read('public/js/admin-app.js');
  assert.ok(adminApp.includes('planFupEnabled'));
  assert.ok(adminApp.includes('cpFupBox'));
  assert.ok(adminApp.includes('fup_throttled_badge'));
  assert.ok(read('views/admin.ejs').includes('cpFupBox'));
  assert.ok(read('views/admin.ejs').includes('admin-app.js?v=no-sync-expired-btn-20261219'));
  assert.ok(!read('views/customer-dashboard.ejs').includes('fupHtml'), 'self-care dashboard no longer renders FUP cap/speed UI');
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.ok(en.fup_throttled_badge && bn.fup_throttled_badge);
});

test('usage service exposes fup object; report shape carries fup fields', async () => {
  const usage = require('../services/customerUsageService');
  const today = usage.dhakaToday();
  const data = await usage.getCustomerUsage(
    async () => ({ rows: [{ usage_date: today, download_bytes: 60 * GB, upload_bytes: 25 * GB }] }),
    {
      id: 7, username: 'user7', expiration_date: usage.shiftUsageDate(today, 10),
      billing_cycle: 'monthly', fup_enabled: true, fup_cap_bytes: 100 * GB,
      fup_rate_limit: '2M/2M', fup_throttle_profile: 'Home-50-FUP', fup_reset_mode: 'monthly_1st', fup_warn_percent: 80,
      fup_throttled: false,
    });
  assert.equal(data.fup.enabled, true);
  assert.equal(data.fup.percentUsed, 85);
  assert.equal(data.fup.throttled, false);
  const report = require('../controllers/reportController');
  const row = report.shapeUsageRow({
    customer_id: 7, username: 'user7', fup_enabled: true, fup_cap_bytes: 100 * GB,
    fup_cycle_bytes: 100 * GB, fup_throttled: true, download_bytes: 1, upload_bytes: 2, total_bytes: 3,
  }, 'pppoe');
  assert.equal(row.fup_throttled, true);
  assert.equal(row.fup_percent, 100);
  assert.match(report.buildUsageCsv([row], 'pppoe'), /Throttled \(FUP\)/);
});

test('effective config: inherit / custom / exempt', () => {
  const inherit = fup.getEffectiveFupConfig(baseRow());
  assert.deepEqual([inherit.mode, inherit.enabled, inherit.capBytes], ['inherit', true, 100 * GB]);
  const custom = fup.getEffectiveFupConfig(baseRow({
    fup_override_mode: 'custom', fup_custom_cap_bytes: 10 * GB,
    fup_custom_rate_limit: '1M/1M', fup_custom_throttle_profile: 'user7-FUP',
    fup_custom_reset_mode: 'monthly_1st',
  }));
  assert.deepEqual([custom.mode, custom.enabled, custom.capBytes, custom.rateLimit, custom.throttleProfile, custom.resetMode],
    ['custom', true, 10 * GB, '1M/1M', 'user7-FUP', 'monthly_1st']);
  // Custom works even when package FUP is off.
  assert.equal(fup.getEffectiveFupConfig(baseRow({
    fup_enabled: false, fup_override_mode: 'custom', fup_custom_cap_bytes: 10 * GB,
    fup_custom_rate_limit: '1M/1M', fup_custom_throttle_profile: 'user7-FUP',
  })).enabled, true);
  const exempt = fup.getEffectiveFupConfig(baseRow({ fup_override_mode: 'exempt', fup_manual_forced: true }));
  assert.deepEqual([exempt.exempt, exempt.enabled, exempt.manualForced], [true, false, false]);
  assert.equal(fup.getEffectiveFupConfig(baseRow({ fup_override_mode: 'bogus' })).mode, 'inherit');
});

test('exempt never throttles and restores a throttled line', async () => {
  const h = harness();
  const r = await fup.evaluateRows([baseRow({ fup_override_mode: 'exempt' })], new Map([[7, 500 * GB]]), h.deps);
  assert.equal(r.throttled, 0);
  assert.equal(h.calls.router.length, 0);
  const h2 = harness();
  const r2 = await fup.evaluateRows([baseRow({ fup_override_mode: 'exempt', fup_throttled: true })], new Map([[7, 500 * GB]]), h2.deps);
  assert.equal(r2.restored, 1);
  assert.deepEqual(h2.calls.router.map((c) => c[0]), ['change', 'kick']);
  assert.equal(h2.calls.router[0][2], 'Home-50');
  assert.ok(h2.calls.audit.some((a) => a.action === 'FUP_RESTORE' && a.details.reason === 'fup_exempt'));
  // Blocked exempt line is never un-throttled.
  const h3 = harness();
  const r3 = await fup.evaluateRows([baseRow({ fup_override_mode: 'exempt', fup_throttled: true, status: 'suspended' })], new Map([[7, 500 * GB]]), h3.deps);
  assert.equal(r3.restored, 0);
  assert.equal(h3.calls.router.length, 0);
});

test('custom cap throttles at custom limit with custom profile', async () => {
  const h = harness();
  const row = baseRow({
    fup_override_mode: 'custom', fup_custom_cap_bytes: 10 * GB,
    fup_custom_rate_limit: '1M/1M', fup_custom_throttle_profile: 'user7-FUP',
    fup_custom_reset_mode: 'cycle',
  });
  const r = await fup.evaluateRows([row], new Map([[7, 11 * GB]]), h.deps);
  assert.equal(r.throttled, 1);
  assert.equal(h.calls.router.find((c) => c[0] === 'ensure')[1].name, 'user7-FUP');
  assert.equal(h.calls.router.find((c) => c[0] === 'change')[2], 'user7-FUP');
});

test('manual forced throttles below cap and is not auto-restored under cap', async () => {
  const h = harness();
  const r = await fup.evaluateRows([baseRow({ fup_manual_forced: true })], new Map([[7, 1 * GB]]), h.deps);
  assert.equal(r.throttled, 1);
  const h2 = harness();
  const r2 = await fup.evaluateRows([baseRow({ fup_manual_forced: true, fup_throttled: true })], new Map([[7, 1 * GB]]), h2.deps);
  assert.equal(r2.restored, 0);
  assert.equal(h2.calls.router.length, 0);
});

test('override wiring: schema, init, API routes, 360 UI, locales', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const schema = read('db/schema.sql'), init = read('db/init.js');
  for (const col of ['fup_override_mode', 'fup_custom_cap_bytes', 'fup_custom_rate_limit', 'fup_custom_throttle_profile', 'fup_custom_reset_mode', 'fup_manual_forced']) {
    assert.ok(schema.includes(col), 'schema ' + col);
    assert.ok(init.includes(col), 'init ' + col);
  }
  const routes = read('routes/customerRoutes.js');
  // PR3 entitlement guard: FUP override routes require the tenant's 'fup'
  // feature before ownership/admin checks.
  assert.ok(routes.includes("const requireFup=require('../services/tenantEntitlementService').requireFeature('fup');"));
  assert.ok(routes.includes("router.put('/:id/fup',requireFup,requireCustomerOwnership,requireAdminOnly,controller.updateCustomerFup)"));
  assert.ok(routes.includes("router.post('/:id/fup/apply',requireFup,requireCustomerOwnership,requireAdminOnly,controller.applyCustomerFupNow)"));
  assert.ok(routes.includes("router.post('/:id/fup/restore',requireFup,requireCustomerOwnership,requireAdminOnly,controller.restoreCustomerFupSpeed)"));
  const ctrl = read('controllers/customerController.js');
  for (const a of ['FUP_OVERRIDE_UPDATE', 'FUP_MANUAL_APPLY', 'FUP_MANUAL_RESTORE']) assert.ok(ctrl.includes(a), a);
  assert.ok(ctrl.includes('cannot be restored to full speed'));
  const profile = read('views/customer-profile.ejs');
  assert.ok(profile.includes('id="fup360Card"') && profile.includes('id="fup360Modal"'));
  assert.ok(profile.includes('customer-fup.js?v=auto-fup-fix-20261218'));
  const en = JSON.parse(read('public/locales/en.json')), bn = JSON.parse(read('public/locales/bn.json'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  for (const k of ['fup_edit_customer', 'fup_apply_now', 'fup_restore_speed', 'fup_mode_exempt']) {
    assert.ok(en[k] && bn[k], k);
  }
});

test('FUP save SQL: no parameter reused across SET target and CASE (inconsistent types 503)', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const ctrl = read('controllers/customerController.js');
  // Root cause of the live 503: fup_override_mode=$1 (varchar SET target)
  // plus CASE WHEN $1='exempt' (text comparison) in one statement.
  assert.ok(!ctrl.includes("fup_manual_forced=CASE WHEN $1='exempt'"), 'mode param must not be reused in CASE');
  assert.ok(ctrl.includes("fup_manual_forced=CASE WHEN $8='exempt'"), 'CASE uses duplicated mode param $8');
  assert.ok(ctrl.includes('[mode,capBytes,rateLimit,profile,resetMode,row.id,row.tenant_id,mode,actionMode,actionMode]'), 'mode/actionMode passed twice, never reused across SET+CASE');
  // Lookup accepts numeric codes (10009) and text usernames: key is cast
  // to text in both branches so $1 has one deduced type.
  assert.ok(ctrl.includes('c.id::text=$1::text OR LOWER(c.username)=LOWER($1::text)'), 'id/username lookup casts $1::text');
  // Same anti-pattern must not exist in accounting/VAT/SaaS SQL: a param
  // that is a SET target and also a CASE WHEN comparison in one statement.
  for (const f of ['controllers/glController.js', 'controllers/taxController.js', 'controllers/saasBillingController.js',
    'services/glService.js', 'services/invoiceService.js', 'services/saasBillingService.js']) {
    const src = read(f);
    for (const m of src.matchAll(/SET\s+([a-z_]+)=\$(\d+)[^;"]*CASE WHEN \$\2\b/gi)) {
      assert.fail(`${f}: $${m[2]} reused as SET target and CASE comparison`);
    }
  }
  assert.ok(read('controllers/saasBillingController.js').includes('!isRootSuperAdmin && Number(invoice.tenant_id) !== tenantId'));
  assert.ok(read('services/glService.js').includes('SELECT $1::bigint, $2::bigint, id, $4::bigint, $5::bigint'));
});


test('warn_only: polite hidden-cap message, zero router writes at 80% and 100%', async () => {
  const forbidden = /GB|%|FUP|throttl|suspend|slow|speed cut|সীমা|গতি কম|ধীর/i;
  for (const used of [85 * GB, 150 * GB]) {
    const { calls, deps } = harness();
    deps.companyName = 'FAZ NETWORK';
    const r = await fup.evaluateRows(
      [baseRow({ fup_action_mode: 'warn_only', fup_rate_limit: null, fup_throttle_profile: null })],
      new Map([[7, used]]), deps);
    assert.equal(r.warned, 1);
    assert.equal(r.throttled, 0);
    assert.equal(calls.router.length, 0, 'warn_only must never touch MikroTik');
    assert.equal(calls.wa.length, 1);
    assert.equal(calls.wa[0].event, 'fup_warn_only');
    assert.equal(calls.wa[0].message,
      'প্রিয় User Seven, আমাদের সিস্টেমে আপনার অতিরিক্ত ডাটা ব্যবহারের তথ্য পাওয়া গেছে। আরও ভালো ও নিরবচ্ছিন্ন ইন্টারনেট সেবা উপভোগ করতে অনুগ্রহ করে আপনার প্যাকেজটি আপগ্রেড করার জন্য অনুরোধ করা হলো। ধন্যবাদ — FAZ NETWORK।');
    assert.ok(!forbidden.test(calls.wa[0].message));
    assert.ok(calls.audit.some((a) => a.action === 'FUP_WARN_ONLY'));
    assert.ok(!calls.queries.some((q) => /fup_throttled=TRUE/.test(q.sql)));
  }
  // English variant is exact and equally hidden.
  const en = fup.politeUpgradeMessage({ full_name: 'User Seven' }, 'FAZ NETWORK', 'en');
  assert.equal(en, 'Dear User Seven, our system has detected high data usage on your connection. To continue enjoying uninterrupted high-speed internet, we kindly request you to upgrade your package. Thank you — FAZ NETWORK.');
  assert.ok(!forbidden.test(en));
});

test('warn_only dedupe: once per cycle across stamps, claim stamps both', async () => {
  // Already sent warn-only this cycle (100% pass after 80% pass).
  const h = harness();
  const r = await fup.evaluateRows(
    [baseRow({ fup_action_mode: 'warn_only', fup_warn_only_sent_at: '2026-12-19T00:00:00Z' })],
    new Map([[7, 150 * GB]]), h.deps);
  assert.equal(r.warned, 0);
  assert.equal(h.calls.wa.length, 0);
  // Already warned in throttle mode this cycle, then switched to warn_only.
  const h2 = harness();
  const r2 = await fup.evaluateRows(
    [baseRow({ fup_action_mode: 'warn_only', fup_warned_at: '2026-12-19T00:00:00Z' })],
    new Map([[7, 150 * GB]]), h2.deps);
  assert.equal(r2.warned, 0);
  assert.equal(h2.calls.wa.length, 0);
  // Claim SQL stamps both columns and guards on both.
  const h3 = harness();
  await fup.evaluateRows([baseRow({ fup_action_mode: 'warn_only' })], new Map([[7, 90 * GB]]), h3.deps);
  const claim = h3.calls.queries.find((q) => /fup_warned_at=NOW\(\)/.test(q.sql));
  assert.ok(/fup_warned_at=NOW\(\),fup_warn_only_sent_at=NOW\(\)/.test(claim.sql));
  assert.ok(/fup_warned_at IS NULL AND fup_warn_only_sent_at IS NULL/.test(claim.sql));
  assert.equal(claim.params[1], '2026-12-15');
});

test('warn_only config: enabled without rate/profile; custom override wins; manual force ignored', async () => {
  const pkgWarn = fup.getEffectiveFupConfig(baseRow({ fup_action_mode: 'warn_only', fup_rate_limit: null, fup_throttle_profile: null, fup_manual_forced: true }));
  assert.equal(pkgWarn.enabled, true);
  assert.equal(pkgWarn.actionMode, 'warn_only');
  assert.equal(pkgWarn.manualForced, false);
  const customWarn = fup.getEffectiveFupConfig(baseRow({
    fup_override_mode: 'custom', fup_custom_cap_bytes: 10 * GB,
    fup_custom_rate_limit: null, fup_custom_throttle_profile: null,
    fup_custom_action_mode: 'warn_only',
  }));
  assert.equal(customWarn.enabled, true);
  assert.equal(customWarn.actionMode, 'warn_only');
  const customThrottle = fup.getEffectiveFupConfig(baseRow({
    fup_action_mode: 'warn_only', fup_override_mode: 'custom',
    fup_custom_cap_bytes: 10 * GB, fup_custom_rate_limit: '1M/1M',
    fup_custom_throttle_profile: 'user7-FUP', fup_custom_action_mode: 'throttle',
  }));
  assert.equal(customThrottle.actionMode, 'throttle');
  // Manual-forced warn-only customer is never throttled by the evaluator.
  const { calls, deps } = harness();
  const r = await fup.evaluateRows(
    [baseRow({ fup_action_mode: 'warn_only', fup_manual_forced: true })],
    new Map([[7, 1 * GB]]), deps);
  assert.equal(r.throttled, 0);
  assert.equal(calls.router.length, 0);
});

test('throttle mode messages also hide cap/GB/percent/FUP terms', async () => {
  const forbidden = /GB|%|FUP|throttl|suspend|slow|speed cut|সীমা|গতি কম|ধীর/i;
  for (const used of [100 * GB]) {
    const { calls, deps } = harness();
    deps.companyName = 'FAZ NETWORK';
    await fup.evaluateRows([baseRow()], new Map([[7, used]]), deps);
    assert.equal(calls.wa.length, 1);
    assert.ok(!forbidden.test(calls.wa[0].message), calls.wa[0].message);
  }
});

test('warn_only wiring: schema, init, controllers, UI, locales', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  for (const col of ['fup_action_mode', 'fup_custom_action_mode', 'fup_warn_only_sent_at']) {
    assert.ok(read('db/schema.sql').includes(col), col + ' in schema');
    assert.ok(read('db/init.js').includes(col), col + ' in init');
  }
  assert.ok(read('controllers/packageController.js').includes('fupActionMode'));
  assert.ok(read('controllers/customerController.js').includes('customActionMode'));
  assert.ok(read('controllers/customerController.js').includes('warn-only mode; throttling is disabled'));
  assert.ok(read('public/js/admin-app.js').includes('planFupActionMode'));
  assert.ok(read('public/js/customer-fup.js').includes('fup360ActionMode'));
  assert.ok(read('views/customer-profile.ejs').includes('fup360ActionMode'));
  const dashboard = read('views/customer-dashboard.ejs');
  assert.ok(!/FUP|Throttled|Data Cap|fupHtml/i.test(dashboard), 'self-care hides every FUP cap/speed term');
  assert.ok(read('controllers/customerSelfCareController.js').includes('delete data.fup'), 'self-care API omits FUP state');
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort(), 'i18n parity');
  for (const k of ['fup_action_mode', 'fup_action_throttle', 'fup_action_warn_only', 'fup_warn_only_badge']) {
    assert.ok(en[k] && bn[k], k);
  }
});

test('reconcile: DB throttled but secret reverted -> re-apply once', async () => {
  const h = harness();
  h.deps.router.getSecretProfile = async () => ({ username: 'cust1', profile: 'Home-50' });
  const r = await fup.evaluateRows(
    [baseRow({ fup_throttled: true, fup_active_profile: 'Home-50-FUP' })],
    new Map([[7, 120 * GB]]), h.deps);
  assert.equal(r.throttled, 1);
  assert.deepEqual(h.calls.router.map((c) => c[0]), ['ensure', 'change', 'kick']);
  assert.equal(h.calls.router[1][2], 'Home-50-FUP');
  assert.ok(h.calls.audit.some((a) => a.action === 'FUP_RECONCILE'));
  // Matching secret profile -> zero writes (no disconnect loop).
  const h2 = harness();
  h2.deps.router.getSecretProfile = async () => ({ username: 'cust1', profile: 'Home-50-FUP' });
  const r2 = await fup.evaluateRows(
    [baseRow({ fup_throttled: true, fup_active_profile: 'Home-50-FUP' })],
    new Map([[7, 120 * GB]]), h2.deps);
  assert.equal(r2.throttled, 0);
  assert.equal(h2.calls.router.length, 0);
});
