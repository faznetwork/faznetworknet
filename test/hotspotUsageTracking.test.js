'use strict';

// Tests for persistent Hotspot usage tracking, rollover-safe delta accumulation,
// 100% dynamic quota resolution (zero hardcoded package names/caps/durations),
// subscriber detail/quick-action APIs, and the upgraded Subscriber 360 modal UI.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const mikrotikService = require('../services/mikrotikService');
const hotspotController = require('../controllers/hotspotController');
const {
  parseDataLimitBytes,
  computeHotspotUsageDelta,
  recordHotspotSample,
  resolveDynamicQuota,
  getHotspotSubscriberUsage
} = require('../services/hotspotUsageService');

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

test('parseDataLimitBytes parses dynamic numeric and human-readable data caps', () => {
  assert.equal(parseDataLimitBytes(0), 0);
  assert.equal(parseDataLimitBytes(null), 0);
  assert.equal(parseDataLimitBytes('unlimited'), 0);
  assert.equal(parseDataLimitBytes(5368709120), 5368709120);
  assert.equal(parseDataLimitBytes('5GB'), 5 * 1073741824);
  assert.equal(parseDataLimitBytes('500 MB'), 500 * 1048576);
  assert.equal(parseDataLimitBytes('1.5G'), Math.trunc(1.5 * 1073741824));
  assert.equal(parseDataLimitBytes('2TB'), 2 * 1099511627776);
});

test('computeHotspotUsageDelta handles online growth, logout flush without double-counting, and router reboot rollover', () => {
  // 1. First sample establishes baseline
  const first = computeHotspotUsageDelta(null, {
    userDownloadBytes: 1000, userUploadBytes: 200,
    activeDownloadBytes: 500, activeUploadBytes: 100
  });
  assert.equal(first.isFirstSample, true);
  assert.equal(first.initialDownload, 1500);
  assert.equal(first.initialUpload, 300);

  // 2. While online, active counters grow by +400 dl / +50 ul
  const grow = computeHotspotUsageDelta(
    { download_bytes: 1000, upload_bytes: 200, active_download_bytes: 500, active_upload_bytes: 100 },
    { userDownloadBytes: 1000, userUploadBytes: 200, activeDownloadBytes: 900, activeUploadBytes: 150 }
  );
  assert.equal(grow.downloadDelta, 400);
  assert.equal(grow.uploadDelta, 50);

  // 3. Logout: RouterOS flushes active (900/150) into user (1900/350), active becomes 0 -> delta MUST be 0
  const logout = computeHotspotUsageDelta(
    { download_bytes: 1000, upload_bytes: 200, active_download_bytes: 900, active_upload_bytes: 150 },
    { userDownloadBytes: 1900, userUploadBytes: 350, activeDownloadBytes: 0, activeUploadBytes: 0 }
  );
  assert.equal(logout.downloadDelta, 0);
  assert.equal(logout.uploadDelta, 0);

  // 4. Router reboot / counter reset: counters drop below previous effective -> full new value is counted
  const reboot = computeHotspotUsageDelta(
    { download_bytes: 1900, upload_bytes: 350, active_download_bytes: 0, active_upload_bytes: 0 },
    { userDownloadBytes: 0, userUploadBytes: 0, activeDownloadBytes: 250, activeUploadBytes: 60 }
  );
  assert.equal(reboot.downloadDelta, 250);
  assert.equal(reboot.uploadDelta, 60);
});

test('resolveDynamicQuota derives data-capped vs unlimited dynamically for any future package', () => {
  // Brand-new future data-capped package from MikroTik limit-bytes-total
  const routerCap = resolveDynamicQuota({
    voucher: { profile: 'Future-Promo-12GB-2027', validity: '', created_at: '2026-12-01T00:00:00Z' },
    mikrotikUser: { limitBytesTotal: 12 * 1073741824, limitUptime: '' }
  });
  assert.equal(routerCap.isDataCapped, true);
  assert.equal(routerCap.limitBytesTotal, 12 * 1073741824);

  // Brand-new future data-capped package from metadata
  const metaCap = resolveDynamicQuota({
    voucher: { profile: 'Custom-7GB-Pack', created_at: '2026-12-01T00:00:00Z' },
    profileMeta: { validityUnit: 'gb', validityValue: 7 }
  });
  assert.equal(metaCap.isDataCapped, true);
  assert.equal(metaCap.limitBytesTotal, 7 * 1073741824);

  // Brand-new future time-based unlimited package
  const timeOnly = resolveDynamicQuota({
    voucher: { profile: 'Super-45-Days-Unlimited', validity: '45d', expires_at: '2027-01-20T00:00:00Z', created_at: '2026-12-06T00:00:00Z' },
    profileMeta: { validityUnit: 'days', validityValue: 45 }
  });
  assert.equal(timeOnly.isDataCapped, false);
  assert.equal(timeOnly.limitBytesTotal, 0);
  assert.equal(timeOnly.packageType, 'TIME_ONLY');
});

test('recordHotspotSample and getHotspotSubscriberUsage persist daily rows and compute dynamic quota progress', async () => {
  const counters = new Map();
  const daily = new Map();
  const fakeQuery = async (sql, params = []) => {
    if (sql.includes('FROM hotspot_usage_counters WHERE voucher_id=$1')) {
      const row = counters.get(params[0]);
      return { rows: row ? [row] : [] };
    }
    if (sql.includes('SELECT 1 FROM hotspot_usage_daily WHERE voucher_id=$1')) {
      const has = [...daily.values()].some((r) => r.voucher_id === params[0]);
      return { rows: has ? [{ '?column?': 1 }] : [] };
    }
    if (sql.includes('INSERT INTO hotspot_usage_counters')) {
      counters.set(params[0], {
        voucher_id: params[0], username: params[1],
        download_bytes: params[2], upload_bytes: params[3],
        active_session_id: params[4], active_download_bytes: params[5],
        active_upload_bytes: params[6], uptime: params[7]
      });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO hotspot_usage_daily')) {
      const key = params[0] + '|' + params[1];
      const existing = daily.get(key) || { voucher_id: params[0], usage_date: params[1], download_bytes: 0, upload_bytes: 0 };
      existing.download_bytes += Number(params[2]);
      existing.upload_bytes += Number(params[3]);
      daily.set(key, existing);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('FROM hotspot_usage_daily')) {
      const rows = [...daily.values()]
        .filter((r) => r.voucher_id === params[0] && r.usage_date >= params[1] && r.usage_date <= params[2])
        .sort((a, b) => (a.usage_date < b.usage_date ? 1 : -1));
      return { rows };
    }
    return { rows: [] };
  };

  const voucher = { id: 55, username: 'AA:BB:CC:DD:EE:55', profile: 'Dynamic-2GB', first_login_at: new Date().toISOString() };
  // Sample 1: initial 500MB dl + 100MB ul
  await recordHotspotSample(fakeQuery, voucher, {
    userRow: { bytesOut: 0, bytesIn: 0 },
    activeSession: { id: '*1', bytesOut: 500 * 1048576, bytesIn: 100 * 1048576, uptime: '10m' }
  });
  // Sample 2: +200MB dl + 24MB ul
  await recordHotspotSample(fakeQuery, voucher, {
    userRow: { bytesOut: 0, bytesIn: 0 },
    activeSession: { id: '*1', bytesOut: 700 * 1048576, bytesIn: 124 * 1048576, uptime: '15m' }
  });

  const usage = await getHotspotSubscriberUsage(fakeQuery, voucher, {
    mikrotikUser: { limitBytesTotal: 2 * 1073741824 }
  });
  assert.equal(usage.quota.isDataCapped, true);
  assert.equal(usage.quota.limitBytesTotal, 2 * 1073741824);
  assert.equal(Number(usage.cycle.downloadBytes), 700 * 1048576);
  assert.equal(Number(usage.cycle.uploadBytes), 124 * 1048576);
  assert.equal(Number(usage.cycle.totalBytes), 824 * 1048576);
  assert.equal(Number(usage.quota.remainingBytes), 2 * 1073741824 - 824 * 1048576);
  assert.equal(usage.daily.length, 1);
});

test('hotspotController quick actions: disconnectSubscriberSession and unlockSubscriberMac', async (t) => {
  let disconnectedArgs = null;
  let clearedMacUser = null;
  t.mock.method(mikrotikService, 'disconnectHotspotActiveSessions', async (args) => {
    disconnectedArgs = args;
    return { disconnected: 1 };
  });
  t.mock.method(mikrotikService, 'clearHotspotUserMac', async (u) => {
    clearedMacUser = u;
    return { updated: 1 };
  });
  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes('FROM hotspot_vouchers')) {
      return {
        rows: [{
          id: 77, username: 'AA:BB:CC:DD:EE:77', customer_name: 'Test User',
          phone: '01700000077', mac_address: 'AA:BB:CC:DD:EE:77', mac_lock: true,
          profile: '30Days', status: 'active'
        }]
      };
    }
    if (sql.includes('UPDATE hotspot_vouchers SET mac_lock=FALSE')) {
      return { rows: [{ id: 77, username: 'AA:BB:CC:DD:EE:77', mac_lock: false }] };
    }
    return { rows: [] };
  });

  const kickRes = mockRes();
  await hotspotController.disconnectSubscriberSession({ params: { id: '77' }, body: { sessionId: '*99' } }, kickRes);
  assert.equal(kickRes.statusCode, 200);
  assert.equal(kickRes.payload.success, true);
  assert.equal(kickRes.payload.disconnected, 1);
  assert.equal(disconnectedArgs.username, 'AA:BB:CC:DD:EE:77');
  assert.equal(disconnectedArgs.sessionId, '*99');

  const unlockRes = mockRes();
  await hotspotController.unlockSubscriberMac({ params: { id: '77' }, body: {} }, unlockRes);
  assert.equal(unlockRes.statusCode, 200);
  assert.equal(unlockRes.payload.success, true);
  assert.equal(unlockRes.payload.router_sync, true);
  assert.equal(clearedMacUser, 'AA:BB:CC:DD:EE:77');
});

test('getSubscriberUsageDetails matches live active session by MAC fallback and returns Online, IP, Uptime, Traffic & sessionId', async (t) => {
  let receivedArgs = null;
  t.mock.method(mikrotikService, 'getHotspotSubscriberLiveSnapshot', async (args) => {
    receivedArgs = args;
    return {
      activeSession: {
        id: '*7100470A',
        username: 'CA:3E:69:AD:93:A4',
        address: '10.71.0.113',
        macAddress: 'CA:3E:69:AD:93:A4',
        uptime: '35m44s',
        bytesIn: 5249966,
        bytesOut: 29349298,
        sessionTimeLeft: '4w1d23h24m16s',
        idleTime: '0s',
        server: 'hotspot1',
        profile: ''
      },
      routerUser: {
        id: '*12',
        username: 'CA:3E:69:AD:93:A4',
        profile: '30-Day',
        uptime: '35m44s',
        limitBytesTotal: 0,
        limitUptime: '',
        bytesIn: 0,
        bytesOut: 0
      },
      routerProfiles: [{ id: '*1', name: '30-Day', sessionTimeout: '30d' }]
    };
  });
  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes('FROM hotspot_vouchers')) {
      return {
        rows: [{
          id: 129, username: 'LM8O', customer_name: 'Rabbi', phone: '01700000129',
          mac_address: 'CA:3E:69:AD:93:A4', profile: '30-Day', validity: '30d',
          price: 300, status: 'active', server: 'hotspot1', mac_lock: true,
          expires_at: new Date(Date.now() + 29 * 86400000).toISOString(),
          first_login_at: new Date().toISOString(), created_at: new Date().toISOString()
        }]
      };
    }
    if (sql.includes("FROM app_settings WHERE key='hotspot_profile_metadata'")) {
      return { rows: [{ value: JSON.stringify({ '30-Day': { validityUnit: 'days', validityValue: 30 } }) }] };
    }
    return { rows: [] };
  });

  const res = mockRes();
  await hotspotController.getSubscriberUsageDetails({ params: { id: '129' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(receivedArgs.username, 'LM8O');
  assert.equal(receivedArgs.macAddress, 'CA:3E:69:AD:93:A4');
  assert.equal(res.payload.liveSession.online, true);
  assert.equal(res.payload.liveSession.sessionId, '*7100470A');
  assert.equal(res.payload.liveSession.ip, '10.71.0.113');
  assert.equal(res.payload.liveSession.uptime, '35m44s');
  assert.equal(res.payload.liveSession.bytesOut, 29349298);
  assert.equal(res.payload.liveSession.bytesIn, 5249966);
});

test('Hotspot Subscriber 360 UI includes live session, dynamic usage/quota, quick actions, and payment history', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'hotspot-users-clean.js'), 'utf8');
  for (const token of [
    'freshProfileLiveSession',
    'freshProfileUsageSection',
    'freshProfilePayments',
    'freshProfileKickBtn',
    'freshProfileUnlockMacBtn',
    'Enforce MAC lock',
    '/usage',
    '/disconnect',
    '/unlock-mac'
  ]) {
    assert.ok(js.includes(token), 'hotspot-users-clean.js must contain: ' + token);
  }
  assert.ok(!js.includes('freshProfileRenewBtn'), 'hotspot-users-clean.js must not include removed freshProfileRenewBtn');
});
