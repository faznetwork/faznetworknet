'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const fup = require('../services/fupService');
const usage = require('../services/customerUsageService');

const GB = 1024 ** 3;
function dailyRow(over = {}) {
  return {
    id: 7, username: 'user7', full_name: 'User Seven', phone: '01700000000',
    whatsapp_phone: null, status: 'active', profile: 'Home-50',
    package_name: 'Home-50', expiration_date: '2027-01-15',
    billing_cycle: 'monthly', billing_duration_days: null,
    fup_throttled: false, fup_throttled_at: null, fup_warned_at: null,
    fup_warn_only_sent_at: null, fup_notice_sent_at: null,
    fup_cycle_bytes: 0, fup_cycle_start: '2026-12-14',
    fup_enabled: true, fup_cap_bytes: 10 * GB, fup_rate_limit: '2M/2M',
    fup_throttle_profile: 'Home-50-FUP', fup_reset_mode: 'daily',
    fup_warn_percent: 80,
    pkg_local_address: '10.0.0.1', pkg_remote_address: 'PPPoE_Pool',
    pkg_dns_server: '8.8.8.8', pkg_change_tcp_mss: 'default',
    ...over,
  };
}
function harness(today = '2026-12-14', now = '2026-12-14T10:00:00+06:00') {
  const calls = { queries: [], router: [], wa: [], audit: [] };
  const deps = {
    today, now, tenantId: 1, companyName: 'FAZ NETWORK',
    query: async (sql, params) => {
      calls.queries.push({ sql, params });
      if (/fup_warned_at=NOW\(\)/.test(sql)) return { rows: [{ id: 7 }] };
      return { rows: [] };
    },
    router: {
      ensureFupProfile: async (d) => { calls.router.push(['ensure', d]); return { name: d.name }; },
      changeSecretProfile: async (u, p) => { calls.router.push(['change', u, p]); },
      kickActiveUser: async (u) => { calls.router.push(['kick', u]); return { kicked: true }; },
    },
    sendWhatsApp: async (m) => { calls.wa.push(m); return { success: true }; },
    audit: async (e) => { calls.audit.push(e); },
  };
  return { calls, deps };
}

test('Asia/Dhaka midnight boundary: never UTC midnight', () => {
  // 17:59:59Z = 23:59:59 Dhaka (still Dec 13); 18:00:00Z = Dec 14 Dhaka.
  assert.equal(usage.dhakaToday(new Date('2026-12-13T17:59:59Z')), '2026-12-13');
  assert.equal(usage.dhakaToday(new Date('2026-12-13T18:00:00Z')), '2026-12-14');
  assert.equal(usage.dhakaDayStartInstant('2026-12-14').toISOString(), '2026-12-13T18:00:00.000Z');
  assert.equal(usage.dhakaDayStartInstant('2026-01-01').toISOString(), '2025-12-31T18:00:00.000Z');
  assert.equal(fup.fupPeriodStart(dailyRow(), '2026-12-14'), '2026-12-14');
  assert.equal(fup.normalizeResetMode('daily'), 'daily');
  assert.equal(fup.normalizeResetMode('weekly'), 'cycle');
  const cfg = fup.getEffectiveFupConfig(dailyRow({
    fup_override_mode: 'custom', fup_custom_cap_bytes: 5 * GB,
    fup_custom_rate_limit: '1M/1M', fup_custom_throttle_profile: 'user7-FUP',
    fup_custom_reset_mode: 'daily',
  }));
  assert.equal(cfg.resetMode, 'daily');
});

test('daily usage: only today counts for FUP; cycle/monthly totals intact', async () => {
  const today = usage.dhakaToday();
  const yesterday = usage.shiftUsageDate(today, -1);
  const data = await usage.getCustomerUsage(
    async () => ({ rows: [
      { usage_date: today, download_bytes: 6 * GB, upload_bytes: 2 * GB },
      { usage_date: yesterday, download_bytes: 90 * GB, upload_bytes: 10 * GB },
    ] }),
    {
      id: 7, username: 'user7', expiration_date: usage.shiftUsageDate(today, 10),
      billing_cycle: 'monthly', fup_enabled: true, fup_cap_bytes: 10 * GB,
      fup_rate_limit: '2M/2M', fup_throttle_profile: 'Home-50-FUP',
      fup_reset_mode: 'daily', fup_warn_percent: 80, fup_throttled: false,
    });
  assert.equal(data.fup.periodStart, today);
  assert.equal(data.fup.usedBytes, String(8 * GB), 'FUP sees today only');
  assert.equal(data.fup.percentUsed, 80);
  // Billing-cycle summary still includes yesterday (reports unchanged).
  assert.equal(data.summary.totalBytes, String(108 * GB));
  assert.equal(data.monthly.reduce((n, m) => n + Number(m.totalBytes), 0), 108 * GB);
});

test('reconnect-safe: collector accumulates deltas into the Dhaka daily row', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const collector = read('jobs/customerUsageCollector.js');
  // Dhaka calendar date, session-change delta = new session counters only,
  // daily upsert ADDS deltas — a reconnect never resets today's total.
  assert.ok(collector.includes('timeZone:"Asia/Dhaka"'));
  assert.ok(collector.includes('prev.session_id!==live.sessionId'));
  assert.ok(collector.includes('download_bytes=customer_usage_daily.download_bytes+EXCLUDED.download_bytes'));
  assert.ok(collector.includes('ON CONFLICT(customer_id,usage_date) DO UPDATE'));
});

test('midnight restore once, then day-2 re-throttle over cap', async () => {
  // Day 1 throttled; first pass after Dhaka midnight, today usage low.
  const h = harness('2026-12-15', '2026-12-15T00:05:00+06:00');
  const r = await fup.evaluateRows(
    [dailyRow({ fup_throttled: true, fup_cycle_start: '2026-12-14', fup_notice_sent_at: '2026-12-14T20:00:00+06:00' })],
    new Map([[7, 1 * GB]]), h.deps);
  assert.equal(r.restored, 1);
  assert.deepEqual(h.calls.router.map((c) => c[0]), ['change', 'kick']);
  assert.equal(h.calls.router[0][2], 'Home-50');
  assert.equal(h.calls.wa.length, 0);
  // Restore update must not clear the anti-spam notice stamp.
  const restoreSql = h.calls.queries.find((q) => /fup_throttled=FALSE/.test(q.sql));
  assert.ok(restoreSql && !restoreSql.sql.includes('fup_notice_sent_at=NULL'));
  // Later pass same day, still under cap: no repeat router writes.
  const h2 = harness('2026-12-15', '2026-12-15T01:00:00+06:00');
  const r2 = await fup.evaluateRows(
    [dailyRow({ fup_cycle_start: '2026-12-15' })], new Map([[7, 2 * GB]]), h2.deps);
  assert.deepEqual([r2.restored, r2.throttled], [0, 0]);
  assert.equal(h2.calls.router.length, 0);
  // Day 2 over the daily cap again: throttle once, silently (cooldown).
  const h3 = harness('2026-12-15', '2026-12-15T20:00:00+06:00');
  const r3 = await fup.evaluateRows(
    [dailyRow({ fup_cycle_start: '2026-12-15', fup_notice_sent_at: '2026-12-14T20:00:00+06:00' })],
    new Map([[7, 11 * GB]]), h3.deps);
  assert.equal(r3.throttled, 1);
  assert.deepEqual(h3.calls.router.map((c) => c[0]), ['ensure', 'change', 'kick']);
  assert.equal(h3.calls.wa.length, 0, 'no daily message spam inside cooldown');
});

test('rollover already over cap: stay throttled, zero router writes', async () => {
  const h = harness('2026-12-15', '2026-12-15T12:00:00+06:00');
  const r = await fup.evaluateRows(
    [dailyRow({ fup_throttled: true, fup_cycle_start: '2026-12-14' })],
    new Map([[7, 12 * GB]]), h.deps);
  assert.deepEqual([r.restored, r.throttled], [0, 0]);
  assert.equal(h.calls.router.length, 0, 'no restore+re-throttle reconnect pair');
  assert.ok(h.calls.queries.some((q) => q.params && q.params[1] === '2026-12-15'));
});

test('expired/suspended/left never restored at midnight', async () => {
  for (const over of [
    { status: 'expired' }, { status: 'suspended' }, { status: 'left' },
    { status: 'inactive' }, { expiration_date: '2026-12-15' },
  ]) {
    const h = harness('2026-12-15', '2026-12-15T00:05:00+06:00');
    const r = await fup.evaluateRows(
      [dailyRow({ fup_throttled: true, fup_cycle_start: '2026-12-14', ...over })],
      new Map([[7, 0]]), h.deps);
    assert.equal(r.restored, 0, JSON.stringify(over));
    assert.equal(h.calls.router.length, 0, JSON.stringify(over));
  }
});

test('anti-spam cooldown: notice once, then silent daily throttles for 30 days', async () => {
  // First hit: message sent, claim is cooldown-gated and stamps notice.
  const h = harness('2026-12-14', '2026-12-14T20:00:00+06:00');
  const r = await fup.evaluateRows([dailyRow()], new Map([[7, 11 * GB]]), h.deps);
  assert.equal(r.throttled, 1);
  assert.equal(h.calls.wa.length, 1);
  assert.ok(!/GB|%|FUP|throttl|suspend/i.test(h.calls.wa[0].message), 'cap stays hidden');
  const claim = h.calls.queries.find((q) => /fup_notice_sent_at=NOW\(\)/.test(q.sql));
  assert.ok(claim, 'claim stamps fup_notice_sent_at');
  assert.ok(/fup_notice_sent_at IS NULL OR fup_notice_sent_at < \$5::timestamptz/.test(claim.sql));
  assert.equal(claim.params[4], new Date('2026-11-14T14:00:00.000Z').toISOString(), 'cutoff = now - 30d');
  // Next day over cap again: throttles, but no message and no claim attempt.
  const h2 = harness('2026-12-15', '2026-12-15T20:00:00+06:00');
  const r2 = await fup.evaluateRows(
    [dailyRow({ fup_cycle_start: '2026-12-15', fup_notice_sent_at: '2026-12-14T20:00:00+06:00' })],
    new Map([[7, 11 * GB]]), h2.deps);
  assert.equal(r2.throttled, 1);
  assert.equal(h2.calls.wa.length, 0);
  assert.ok(!h2.calls.queries.some((q) => /fup_warned_at=NOW\(\)/.test(q.sql)));
  // After the cooldown expires the polite notice may go out again.
  const h3 = harness('2027-01-20', '2027-01-20T20:00:00+06:00');
  const r3 = await fup.evaluateRows(
    [dailyRow({ fup_cycle_start: '2027-01-20', expiration_date: '2027-02-15', fup_notice_sent_at: '2026-12-14T20:00:00+06:00' })],
    new Map([[7, 11 * GB]]), h3.deps);
  assert.equal(r3.warned, 1);
  assert.equal(h3.calls.wa.length, 1);
});

test('manual force expires at Dhaka midnight in daily mode', async () => {
  const h = harness('2026-12-15', '2026-12-15T00:05:00+06:00');
  const r = await fup.evaluateRows(
    [dailyRow({ fup_throttled: true, fup_manual_forced: true, fup_cycle_start: '2026-12-14' })],
    new Map([[7, 1 * GB]]), h.deps);
  assert.equal(r.restored, 1);
});

test('daily wiring: validation, schema/init, UI, locales, cache', async () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const pkg = require('../controllers/packageController');
  const ok = await pkg.normalize({
    planName: 'Home-50', price: 500, durationMonths: 1,
    fupEnabled: true, fupCapGb: 10, fupRateLimit: '2M/2M', fupResetMode: 'daily',
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.value.fupResetMode, 'daily');
  assert.ok(read('controllers/customerController.js').includes('"cycle","monthly_1st","daily"'));
  for (const f of ['db/schema.sql', 'db/init.js']) {
    const src = read(f);
    assert.ok(src.includes("'cycle','monthly_1st','daily'"), f + ' daily check');
    assert.ok(src.includes('fup_notice_sent_at'), f + ' notice column');
  }
  assert.ok(read('public/js/admin-app.js').includes('value="daily" data-key="fup_reset_daily"'));
  assert.ok(read('views/customer-profile.ejs').includes('value="daily" data-key="fup_reset_daily"'));
  assert.ok(read('views/admin.ejs').includes('admin-app.js?v=static-ip-pool-modal-20261218'));
  assert.ok(read('views/customer-profile.ejs').includes('customer-fup.js?v=c360-fup-staticip-20261218'));
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort(), 'i18n parity');
  assert.ok(en.fup_reset_daily && bn.fup_reset_daily);
  // Daily rollover paths never clear the notice cooldown stamp.
  const svc = read('services/fupService.js');
  assert.ok(!/fup_cycle_start IS DISTINCT FROM \$2::date THEN NULL ELSE fup_notice/.test(svc));
});
