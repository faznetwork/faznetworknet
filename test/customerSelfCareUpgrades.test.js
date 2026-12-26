'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

process.env.CUSTOMER_SESSION_SECRET = process.env.CUSTOMER_SESSION_SECRET || 'test-customer-secret-32chars-minimum!!';

const db = require('../db');
const controller = require('../controllers/customerSelfCareController');

function makeCustomerCookie(sub = '10009', tenantId = 2) {
  const token = controller.issueToken({ sub, type: 'pppoe', name: 'Test User', phone: '01700000000', tenantId });
  return `faz_customer_session=${encodeURIComponent(token)}`;
}

function makeRes() {
  const chunks = [];
  const res = {
    statusCode: 200,
    headers: {},
    headersSent: false,
    body: null,
    set(k, v) { this.headers[k.toLowerCase()] = v; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(obj) { this.headersSent = true; this.body = obj; return this; },
    write(buf) { chunks.push(Buffer.from(buf)); return true; },
    end(buf) {
      if (buf) chunks.push(Buffer.from(buf));
      this.headersSent = true;
      this.rawBody = Buffer.concat(chunks);
      return this;
    }
  };
  return res;
}

test('classifySignalHealth classifies rxPowerDbm bands accurately', () => {
  const { classifySignalHealth } = controller._testHelpers;
  assert.equal(classifySignalHealth(null), 'unknown');
  assert.equal(classifySignalHealth(-20.5), 'good');
  assert.equal(classifySignalHealth(-25.0), 'good');
  assert.equal(classifySignalHealth(-26.5), 'warning');
  assert.equal(classifySignalHealth(-28.0), 'warning');
  assert.equal(classifySignalHealth(-28.1), 'critical');
});

test('GET /api/customer/onu scopes by tenant_id and handles unlinked vs linked ONU', async (t) => {
  controller._testHelpers.actionCooldowns.clear();
  const seenSql = [];
  t.mock.method(db, 'query', async (sql) => {
    seenSql.push(sql);
    if (/FROM customers/.test(sql)) {
      return { rows: [{ id: 5, tenant_id: 2, username: '10009', onu_mac: 'AA:BB:CC:DD:EE:FF', router_mac: null, caller_id: null }] };
    }
    if (/FROM olt_onu_inventory/.test(sql)) {
      return { rows: [] };
    }
    return { rows: [] };
  });

  const req = { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2 };
  const res = makeRes();
  await controller.getOnuStatus(req, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { success: true, linked: false });
  assert.ok(seenSql.some((s) => /FROM customers c[\s\S]*WHERE c\.tenant_id=\$2/.test(s)));
  assert.ok(seenSql.some((s) => /FROM olt_onu_inventory o/.test(s) && /o\.tenant_id=\$1/.test(s)));

  // Now linked ONU
  t.mock.method(db, 'query', async (sql) => {
    if (/FROM customers/.test(sql)) {
      return { rows: [{ id: 5, tenant_id: 2, username: '10009', onu_mac: 'AA:BB:CC:DD:EE:FF' }] };
    }
    if (/FROM olt_onu_inventory/.test(sql)) {
      return {
        rows: [{
          olt_device_id: 11,
          onu_id: 'EPON0/1:5',
          pon_port: 'EPON0/1',
          onu_mac: 'AA:BB:CC:DD:EE:FF',
          status: 'online',
          rx_power_dbm: -22.4,
          tx_power_dbm: 2.1,
          observed_at: '2026-12-26T04:00:00Z'
        }]
      };
    }
    return { rows: [] };
  });
  const res2 = makeRes();
  await controller.getOnuStatus(req, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.linked, true);
  assert.equal(res2.body.signalHealth, 'good');
  assert.equal(res2.body.rxPowerDbm, -22.4);
  assert.equal(res2.body.canReboot, true);
  assert.equal(res2.body.canReset, true);
});

test('POST /api/customer/onu/reboot and /reset ignore forged body IDs (zero IDOR) and enforce 120s cooldown', async (t) => {
  controller._testHelpers.actionCooldowns.clear();
  const called = [];
  t.mock.method(db, 'query', async (sql) => {
    if (/FROM customers/.test(sql)) {
      return { rows: [{ id: 5, tenant_id: 2, username: '10009', onu_mac: 'AA:BB:CC:DD:EE:FF' }] };
    }
    if (/FROM olt_onu_inventory/.test(sql)) {
      return { rows: [{ olt_device_id: 11, onu_id: 'EPON0/1:5' }] };
    }
    return { rows: [] };
  });

  controller._testHelpers.setHardwareDeps({
    loadOltDevice: async (id, tid) => ({ id, tenantId: tid, host: '10.200.11.2' }),
    coordinator: { run: async (_d, _o, fn) => fn(null) },
    vsolCli: {
      instantRebootOnu: async (d, onuId) => { called.push({ op: 'reboot', d: d.id, onuId }); return { ok: true }; },
      resetOnu: async (d, onuId) => { called.push({ op: 'reset', d: d.id, onuId }); return { ok: true }; }
    },
    audit: async () => {}
  });
  t.after(() => controller._testHelpers.setHardwareDeps({}));

  // Forged oltDeviceId=999, onuId='EPON0/4:99' in req.body must be ignored
  const reqReboot = { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2, body: { oltDeviceId: 999, onuId: 'EPON0/4:99' } };
  const res1 = makeRes();
  await controller.rebootCustomerOnu(reqReboot, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.ok, true);
  assert.equal(res1.body.cooldownSec, 120);
  assert.deepEqual(called[0], { op: 'reboot', d: 11, onuId: 'EPON0/1:5' });

  // Second reboot within 120s -> 429
  const res2 = makeRes();
  await controller.rebootCustomerOnu(reqReboot, res2);
  assert.equal(res2.statusCode, 429);
  assert.ok(res2.body.retryAfterSec >= 1);

  // Reset succeeds once, then 429
  const res3 = makeRes();
  await controller.resetCustomerOnu(reqReboot, res3);
  assert.equal(res3.statusCode, 200);
  assert.deepEqual(called[1], { op: 'reset', d: 11, onuId: 'EPON0/1:5' });

  const res4 = makeRes();
  await controller.resetCustomerOnu(reqReboot, res4);
  assert.equal(res4.statusCode, 429);
});

test('POST /api/customer/pppoe/refresh kicks session and enforces 60s cooldown', async (t) => {
  controller._testHelpers.actionCooldowns.clear();
  t.mock.method(db, 'query', async () => ({
    rows: [{ id: 5, tenant_id: 2, username: '10009', router_id: 3 }]
  }));
  let kickedUser = null;
  controller._testHelpers.setHardwareDeps({
    mikrotikService: {
      getMikroTikService: async () => ({
        kickActiveUser: async (u) => { kickedUser = u; return { kicked: true, count: 1 }; }
      })
    },
    audit: async () => {}
  });
  t.after(() => controller._testHelpers.setHardwareDeps({}));

  const req = { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2 };
  const res1 = makeRes();
  await controller.refreshPppoeSession(req, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.ok, true);
  assert.equal(res1.body.kicked, true);
  assert.equal(kickedUser, '10009');

  const res2 = makeRes();
  await controller.refreshPppoeSession(req, res2);
  assert.equal(res2.statusCode, 429);
  assert.ok(res2.body.retryAfterSec >= 1);
});

test('GET /api/customer/live-speed returns Mbps online and falls back gracefully on timeout', async (t) => {
  t.mock.method(db, 'query', async () => ({
    rows: [{ id: 5, tenant_id: 2, username: '10009' }]
  }));
  controller._testHelpers.setHardwareDeps({
    mikrotikService: {
      getPppoeLiveTraffic: async () => ({ txBitsPerSecond: 15_500_000, rxBitsPerSecond: 3_250_000 })
    }
  });
  t.after(() => controller._testHelpers.setHardwareDeps({}));

  const req = { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2 };
  const res1 = makeRes();
  await controller.getLiveSpeed(req, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.online, true);
  assert.equal(res1.body.downloadMbps, 15.5);
  assert.equal(res1.body.uploadMbps, 3.25);

  controller._testHelpers.setHardwareDeps({
    mikrotikService: {
      getPppoeLiveTraffic: async () => { throw new Error('Router timeout'); }
    }
  });
  const res2 = makeRes();
  await controller.getLiveSpeed(req, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.online, false);
  assert.equal(res2.body.downloadMbps, 0);
});

test('Speed test ping, clamped download size, upload byte count and 413 cap', async (t) => {
  controller._testHelpers.actionCooldowns.clear();
  t.mock.method(db, 'query', async () => ({
    rows: [{ id: 5, tenant_id: 2, username: '10009' }]
  }));

  // Ping
  const pingRes = makeRes();
  await controller.speedtestPing({ headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2 }, pingRes);
  assert.equal(pingRes.statusCode, 200);
  assert.equal(pingRes.body.ok, true);

  // Download clamps 99MB -> 5MB
  const dlRes = makeRes();
  await controller.speedtestDownload(
    { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2, query: { bytes: String(99 * 1024 * 1024) } },
    dlRes
  );
  assert.equal(dlRes.headers['content-length'], String(5 * 1024 * 1024));
  assert.equal(dlRes.rawBody.length, 5 * 1024 * 1024);

  // Second download within 15s -> 429
  const dlRes2 = makeRes();
  await controller.speedtestDownload(
    { headers: { cookie: makeCustomerCookie('10009', 2) }, tenantId: 2, query: {} },
    dlRes2
  );
  assert.equal(dlRes2.statusCode, 429);

  // Upload stream count
  const upReq = new EventEmitter();
  upReq.headers = { cookie: makeCustomerCookie('10009', 2) };
  upReq.tenantId = 2;
  const upRes = makeRes();
  const pUp = controller.speedtestUpload(upReq, upRes);
  setImmediate(() => {
    upReq.emit('data', Buffer.alloc(1024));
    upReq.emit('data', Buffer.alloc(2048));
    upReq.emit('end');
  });
  await pUp;
  assert.equal(upRes.statusCode, 200);
  assert.equal(upRes.body.receivedBytes, 3072);

  // Upload > 3MB -> 413
  const bigRes = makeRes();
  await controller.speedtestUpload(
    { headers: { cookie: makeCustomerCookie('10009', 2), 'content-length': String(4 * 1024 * 1024) }, tenantId: 2 },
    bigRes
  );
  assert.equal(bigRes.statusCode, 413);
});

test('Phase 2 UI: customer-dashboard typography, warm-stone/forest-charcoal theme, 4-tab i18n parity & sw.js v3', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const view = fs.readFileSync(path.join(root, 'views', 'customer-dashboard.ejs'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'public', 'sw.js'), 'utf8');
  const en = JSON.parse(fs.readFileSync(path.join(root, 'public', 'locales', 'en.json'), 'utf8'));
  const bn = JSON.parse(fs.readFileSync(path.join(root, 'public', 'locales', 'bn.json'), 'utf8'));

  // Fonts & tabular-nums
  assert.ok(view.includes('Google+Sans') && view.includes('Google Sans'), 'Google Sans font loaded');
  assert.ok(view.includes('Hind+Siliguri') && view.includes('Hind Siliguri'), 'Hind Siliguri font loaded');
  assert.ok(view.includes('Noto+Sans+Bengali') && view.includes('Noto Sans Bengali'), 'Noto Sans Bengali font loaded');
  assert.ok(view.includes('tabular-nums'), 'tabular-nums enabled for numeric readouts');

  // Zero forbidden slate hexes or slate-* / bg-blue-* classes
  const FORBIDDEN_SLATE = /#(?:0f172a|1e293b|334155|475569|64748b|94a3b8|cbd5e1|e2e8f0|f1f5f9|f8fafc)\b/i;
  assert.doesNotMatch(view, FORBIDDEN_SLATE, 'customer-dashboard.ejs must have 0 forbidden slate hexes');
  assert.doesNotMatch(view, /\bslate-\d+\b/, 'customer-dashboard.ejs must have 0 slate-* classes');
  assert.doesNotMatch(view, /\bbg-blue-\d+\b/, 'customer-dashboard.ejs must have 0 bg-blue-* classes');

  // Obsidian Charcoal + Warm Stone light mode + Forest-Charcoal dark mode tokens
  assert.ok(view.includes('#fafaf9') && view.includes('#1c1917') && view.includes('#18181b') && view.includes('#27272a'), 'Obsidian Charcoal & Warm-Stone light palette present');
  assert.ok(view.includes('#0d1511') && view.includes('#121d17') && view.includes('#e8c87e'), 'Forest-charcoal dark palette & warm-gold accents present');

  // Dynamic branding & 4-tab structure
  assert.ok(view.includes('isRootTenant') && view.includes('FAZ Care Support'), 'Dynamic FAZ Care Support branding present');
  assert.ok(view.includes('/api/customer/live-speed') && view.includes('/api/customer/onu') && view.includes('/api/customer/pppoe/refresh'), 'Live speed, ONU, and PPPoE refresh wired');
  assert.ok(view.includes('/api/customer/speedtest/ping') && view.includes('/api/customer/speedtest/download') && view.includes('/api/customer/speedtest/upload'), 'Speed test endpoints wired');

  // Service worker v15 & Billing Cycle + Today Data Usage / SSLCommerz-style Pay Portal Modal / Cloudflare Speed Test / zero TrxID form
  assert.ok(sw.includes('faz-selfcare-shell-v15'), 'sw.js bumped to faz-selfcare-shell-v15');
  assert.ok(view.includes('speed.cloudflare.com') && view.includes('/api/customer/speedtest/ping'), 'Speed test uses Cloudflare Edge with server fallback');
  assert.ok(view.includes('faz-logo.png'), 'Transparent web logo asset wired');
  assert.ok(view.includes('usageTotalPill') && view.includes('usagePanelCycle') && view.includes('usagePanelToday') && view.includes('sc-usage-svg-line'), 'Data Usage Billing Cycle SVG graph & Today tab present');
  assert.ok(view.includes('payPortalModal') && view.includes('/img/mfs/bkash-logo.png') && view.includes('/img/mfs/nagad-logo.png'), 'SSLCommerz-style Pay Portal Modal with original bKash/Nagad logos present');
  assert.ok(!view.includes('renewForm') && !view.includes('renewTrx'), 'customer-dashboard.ejs must not contain manual TrxID renewForm');
  assert.ok(!view.includes('/api/customer/wallet') && !view.includes('topupModal') && !view.includes('billingTopupPanel'), 'Customer Self-Care Wallet UI and endpoints removed');
  assert.ok(view.includes('grid-cols-3') && view.includes('qaPayBtn') && view.includes('qaOnuResetBtn') && !view.includes('qaBillingBtn') && !view.includes('qaReferBtn'), 'Quick-Action Grid tightened to 3x2 (6 icons)');
  assert.ok(view.includes('sc_restart_pppoe'), 'PPPoE session action labeled Restart PPPoE');
  const enJson = JSON.parse(fs.readFileSync(path.join(root, 'public', 'locales', 'en.json'), 'utf8'));
  const bnJson = JSON.parse(fs.readFileSync(path.join(root, 'public', 'locales', 'bn.json'), 'utf8'));
  assert.deepEqual(Object.keys(enJson).sort(), Object.keys(bnJson).sort(), 'en.json and bn.json must maintain 100% key parity');
  assert.ok(view.includes('localStorage.getItem("faz_lang")'), 'Customer dashboard defaults to bn when no saved preference exists');
  assert.ok(view.includes('/downloads/faz-care.apk'), 'customer-dashboard.ejs must link /downloads/faz-care.apk for browser fallback');
  assert.ok(!view.includes('cdn.tailwindcss.com'), 'customer-dashboard.ejs must not depend on cdn.tailwindcss.com');
  assert.ok(!view.includes('"/portal"') && !view.includes("'/portal'"), 'customer-dashboard.ejs must not redirect to /portal');
  assert.ok(view.includes('inlineLoginForm') && view.includes('/api/customer/login'), 'customer-dashboard.ejs must render inline customer login');
  assert.ok(view.includes('Promise.race([window.FazI18n.ready'), 'customer-dashboard.ejs must guard FazI18n.ready with timeout');
  assert.ok(view.includes('.absolute{position:absolute}') && view.includes('button{border:0;'), 'customer-dashboard.ejs must include .absolute and button reset');
  assert.ok(view.includes('id="liveSpeedRx" class="num-tabular whitespace-nowrap'), 'liveSpeedRx must use whitespace-nowrap');
  const oltCtrlSrc = fs.readFileSync(path.join(root, 'controllers', 'oltController.js'), 'utf8');
  assert.ok(/function deviceForPoll[\s\S]*tenantId:\s*row\.tenantId/.test(oltCtrlSrc), 'deviceForPoll must include tenantId');

  // Regression: date-format.js (never faz-date.js), deviceForPoll in runCustomerOnuAction, liveMac/onuMac fallback
  assert.ok(view.includes('/js/date-format.js'), 'customer-dashboard.ejs must load /js/date-format.js');
  assert.ok(!view.includes('/js/faz-date.js'), 'customer-dashboard.ejs must not reference nonexistent /js/faz-date.js');
  assert.ok(view.includes('c.lockedMac||c.liveMac||c.onuMac'), 'customer-dashboard.ejs must fall back to liveMac/onuMac');

  const ctrlSrc = fs.readFileSync(path.join(root, 'controllers', 'customerSelfCareController.js'), 'utf8');
  assert.doesNotMatch(ctrlSrc, /(?:SELECT|,)\s*(?:c\.)?caller_id\b[^;]*FROM\s+customers\b/i, 'must not select caller_id directly from customers');
  assert.doesNotMatch(ctrlSrc, /\brouter_device_id\b/, 'must use router_id, not router_device_id');
  assert.doesNotMatch(ctrlSrc, /olt_onu_inventory[^;]*customer_id/i, 'must not reference nonexistent olt_onu_inventory.customer_id');
  assert.ok(ctrlSrc.includes('deviceForPoll'), 'runCustomerOnuAction must use deviceForPoll to decrypt OLT credentials');
  assert.ok(ctrlSrc.includes('liveMac:') && ctrlSrc.includes('onuMac:'), 'profile() must return liveMac and onuMac');

  // Regression: fetchLiveSpeedOnce must read downloadMbps/uploadMbps without !d.available gate
  assert.ok(view.includes('d.downloadMbps') && view.includes('d.uploadMbps'), 'customer-dashboard.ejs must read downloadMbps and uploadMbps');
  assert.ok(!view.includes('!d.available'), 'customer-dashboard.ejs must not gate live speed on !d.available');

  // Regression: Data Usage, Refer & Earn, 2-tap confirm, Photo Avatar, Invoice PDF, 3-step OTP Top-Up, FazCareNative
  assert.ok(view.includes('d.summary') && view.includes('d.cycle') && view.includes('d.daily') && view.includes('d.today'), 'loadUsage must read summary/cycle/daily/today');
  assert.ok(!view.includes('d.usage'), 'loadUsage must not read nonexistent d.usage');
  assert.ok(view.includes('totalReferrals') && view.includes('totalEarned'), 'loadReferralCard must read totalReferrals and totalEarned');
  assert.ok(!view.includes('totalReferred') && !view.includes('totalBonus'), 'loadReferralCard must not read totalReferred/totalBonus');
  assert.ok(!view.includes('window.confirm('), 'must have 0 window.confirm calls (use 2-tap confirm)');
  assert.ok(view.includes('/api/customer/invoice/pdf') && view.includes('c.photoUrl'), 'must include Invoice PDF download and c.photoUrl avatar');
  assert.ok(view.includes('purpose:"bill_payment"'), 'must support direct bill_payment PGW checkout');
  assert.ok(view.includes('FazCareNative') && view.includes('openRemoteSupport'), 'must include FazCareNative.openRemoteSupport hook');

  // Verify EJS renders cleanly for both root tenant and SaaS tenant
  const ejs = require('ejs');
  const rootHtml = ejs.render(view, { isRootTenant: true, brandSettings: { company_name: 'FAZ NETWORK' } });
  assert.ok(rootHtml.includes('FAZ Care'), 'root tenant renders FAZ Care');
  const saasHtml = ejs.render(view, { isRootTenant: false, tenant: { name: 'Alpha Net' }, brandSettings: { company_name: 'Alpha Net' } });
  assert.ok(saasHtml.includes('<title>Alpha Net — Alpha Net</title>') && !saasHtml.includes('<title>FAZ Care'), 'SaaS tenant uses dynamic brandName');

  // Verify dashboard fetches /api/customer/profile (never /api/customer/me) and /api/customer/referrals
  assert.ok(view.includes('fetch("/api/customer/profile"'), 'customer-dashboard.ejs must fetch /api/customer/profile');
  assert.ok(!view.includes('/api/customer/me'), 'customer-dashboard.ejs must not fetch nonexistent /api/customer/me');
  assert.ok(view.includes('/api/customer/referrals'), 'customer-dashboard.ejs must fetch /api/customer/referrals');

  // Locale parity
  const enKeys = Object.keys(en);
  const bnKeys = Object.keys(bn);
  assert.equal(enKeys.length, bnKeys.length, 'en.json and bn.json must have identical key count');
  for (const k of ['dashboard_tab_support', 'sc_live_speed', 'sc_speedtest_title', 'sc_onu_title', 'sc_pppoe_refresh', 'sc_support_6digit_title']) {
    assert.ok(typeof en[k] === 'string' && en[k].length > 0, `en.json missing ${k}`);
    assert.ok(typeof bn[k] === 'string' && bn[k].length > 0, `bn.json missing ${k}`);
  }
});
