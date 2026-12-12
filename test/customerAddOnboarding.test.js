'use strict';

// Tests for PPPoE Add Customer onboarding upgrades:
//  1. Dynamic auto-serial PPPoE username increment (multi-tenant safe, zero hardcoding)
//  2. Hidden-by-default Phone & Email OTP rows (revealed only after Verify succeeds) + optional Email
//  3. Strictly manual PPPoE password (no auto-overwrite from phone)
//  4. Expired preset -> Expired Profile assignment without recharge notification
//  5. Active duration preset -> recharge/activation notification with package, duration, expiry

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const customerController = require('../controllers/customerController');

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    payload: null,
    set(k, v) { this.headers[k] = v; return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

test('computeNextSerialUsername increments numeric or prefixed sequences dynamically with zero hardcoded starting number', () => {
  assert.equal(customerController.computeNextSerialUsername([]), null);
  assert.equal(customerController.computeNextSerialUsername(['alice', 'bob']), null);
  assert.equal(customerController.computeNextSerialUsername(['10001', '10002', '10025', 'shafikul404']), '10026');
  // Ignores 11-digit phone usernames when a real serial sequence exists
  assert.equal(customerController.computeNextSerialUsername(['10001', '10002', '01712345678']), '10003');
  // Preserves prefix and zero-padding
  assert.equal(customerController.computeNextSerialUsername(['FAZ001', 'FAZ009']), 'FAZ010');
  assert.equal(customerController.computeNextSerialUsername(['net-04', 'net-05']), 'net-06');
});

test('getNextUsername scopes query to tenant POPs for resellers and returns next serial', async (t) => {
  let seenParams = null;
  t.mock.method(db, 'query', async (_sql, params) => {
    seenParams = params;
    return { rows: [{ username: '2001' }, { username: '2002' }, { username: '2009' }] };
  });
  const res = mockRes();
  await customerController.getNextUsername({ tenantScope: { isReseller: true, popIds: [7, 8] } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.nextUsername, '2010');
  assert.deepEqual(seenParams, [[7, 8]]);
});

test('formatDurationLabel derives 1 Month / 3 Months / 6 Months / 1 Year and ignores Expired', () => {
  assert.equal(customerController.formatDurationLabel('2026-12-10', '2027-01-10', '1 Month'), '1 Month');
  assert.equal(customerController.formatDurationLabel('2026-12-10', '2027-03-10', ''), '3 Months');
  assert.equal(customerController.formatDurationLabel('2026-12-10', '2027-06-10', ''), '6 Months');
  assert.equal(customerController.formatDurationLabel('2026-12-10', '2027-12-10', ''), '1 Year');
  assert.equal(customerController.formatDurationLabel('2026-12-10', '2026-12-09', 'Expired'), '');
});

test('effectiveProfile assigns configured Expired Profile when expiration date is past/today and active profile when future', () => {
  const prev = process.env.EXPIRED_PROFILE_NAME;
  try {
    delete process.env.EXPIRED_PROFILE_NAME;
    assert.equal(customerController.effectiveProfile('20Mbps', '2020-01-01'), 'EXPIRED-PROFILE');
    assert.equal(customerController.effectiveProfile('20Mbps', '2099-01-01'), '20Mbps');
    process.env.EXPIRED_PROFILE_NAME = '1Kbps-Expired';
    assert.equal(customerController.effectiveProfile('20Mbps', '2020-01-01'), '1Kbps-Expired');
  } finally {
    if (prev === undefined) delete process.env.EXPIRED_PROFILE_NAME;
    else process.env.EXPIRED_PROFILE_NAME = prev;
  }
});

test('admin.ejs hides OTP rows until Verify succeeds, marks Email optional, removes phoneCredentialHelper, adds Expired preset & auto-serial username', () => {
  const adminEjs = (fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8') + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(adminEjs, /Email Address <span class="text-muted fw-normal">\(Optional\)<\/span>/);
  assert.match(adminEjs, /codeSent:\s*false/);
  assert.match(adminEjs, /const showCodeBox = !showVerified && state\.codeSent/);
  assert.ok(!adminEjs.includes('id="phoneCredentialHelper"'), 'Use phone for credentials switch must be removed');
  assert.match(adminEjs, /data-preset="expired"/);
  assert.match(adminEjs, /function applyExpiredPreset\(\)/);
  assert.match(adminEjs, /async function prefillNextPppoeUsername\(\)/);
  assert.match(adminEjs, /\/api\/customers\/next-username/);
});

test('customerController ensures Expired Profile on expired create and dispatches recharge notification only on active create', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'customerController.js'), 'utf8');
  assert.match(src, /isExpiredOnCreate && typeof routerService\.ensureExpiredProfile === "function"/);
  assert.match(src, /if \(!createdAsExpired && !customer\.disabled && \(customer\.whatsappPhone \|\| customer\.phone\)\)/);
  assert.match(src, /event: "renewal"/);
  assert.match(src, /duration: durationLabel/);
});
