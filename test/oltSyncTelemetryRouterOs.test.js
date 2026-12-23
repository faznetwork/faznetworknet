'use strict';

// POST /api/olt/sync-telemetry must accept the exact payload the live
// RouterOS script faz-olt-telemetry-v2 sends. On 2026-12-09 the script
// walked the OLT and reached the endpoint (auth passed) but got
// Status 400, Bad Request. The endpoint's own field checks cannot 400
// on this payload — "" powers, string dBm, "unknown" status and
// "EPON0/1:2" ids all normalise per-row — so the 400 came from the body
// layer: Express never parsed the RouterOS body as JSON (wrong or
// missing JSON Content-Type), and syncTelemetry then saw no oltId.
// These tests call the handler directly with a stubbed DB (same pattern
// as test/oltCustomer360Telemetry.test.js) and reproduce the live
// payload shapes: a raw Buffer body (what a lenient route parser
// delivers), a plain string body, and a form-mangled body.

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const mikrotikService = require('../services/mikrotikService');
const oltController = require('../controllers/oltController');

const TOKEN = 'test-collector-token';
const savedToken = process.env.OLT_COLLECTOR_TOKEN;
process.env.OLT_COLLECTOR_TOKEN = TOKEN;

const DEVICE_ROW = { id: 7, tenantId: 1, name: 'V-SOL-V1601E04-DP' };

// One reading exactly as faz-olt-telemetry-v2 builds it.
function routerOsReading(overrides = {}) {
  return {
    onuId: 'EPON0/1:2',
    onuMac: '4C:46:D1:B8:6A:56',
    ponPort: 'EPON0/1',
    status: 'unknown',
    rxPowerDbm: '-20.50',
    txPowerDbm: '1.20',
    sourceAgent: 'RouterOS-SNMP-VSOL',
    raw: { snmpIndex: '1.2', statusRaw: '1', ponRaw: '1', onuIdRaw: '2', rxRaw: '-2050', txRaw: '120' },
    ...overrides
  };
}

function routerOsBody(readings, oltId = 'V-SOL-V1601E04-DP') {
  return { oltId, readings };
}

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function syncReq(body, token = TOKEN, tenantId) {
  return { body, headers: { authorization: 'Bearer ' + token }, ip: '127.0.0.1', ...(tenantId ? { tenantId } : {}) };
}

// DB stub: resolve the OLT by name (case-insensitive), by serial, or by
// numeric id; accept the inventory upserts; no customers (so the
// auto-match cache step matches nothing). Captures upsert params so the
// tests can assert "" powers became NULL.
function installDbStub(t, inserts) {
  t.mock.method(db, 'query', async (sql, params = []) => {
    if (sql.includes('INSERT INTO olt_onu_inventory')) {
      inserts.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('lower(name)=lower($1)')) {
      return { rows: String(params[0] || '').toLowerCase() === 'v-sol-v1601e04-dp' ? [DEVICE_ROW] : [] };
    }
    if (sql.includes('serial_number=$1')) {
      return { rows: params[0] === 'V2510310625' ? [DEVICE_ROW] : [] };
    }
    if (sql.includes("WHERE id=$1 AND device_type='olt'")) {
      return { rows: params[0] === 7 ? [DEVICE_ROW] : [] };
    }
    if (sql.includes('WHERE tenant_id=$1 AND ($2::text IS NULL')) return { rows: [] };
    return { rows: [] };
  });
  t.mock.method(mikrotikService, 'getActiveSessionsSafe', async () => ({ sessions: [] }));
}

test('raw Buffer body (RouterOS fetch) is accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const body = Buffer.from(JSON.stringify(routerOsBody([
    routerOsReading(),
    routerOsReading({ onuId: 'EPON0/1:3', onuMac: '4C:46:D1:B8:6A:57', rxPowerDbm: '', txPowerDbm: '' }),
    routerOsReading({ onuId: 'EPON0/2:1', onuMac: '4C:46:D1:B8:6A:58', rxPowerDbm: -20, txPowerDbm: 2 })
  ])), 'utf8');
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(body), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.processed, 3);
  assert.equal(res.payload.skipped, 0);
  assert.equal(res.payload.oltDeviceId, 7);
});

test('empty-string powers are stored as NULL, good rows still accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(routerOsBody([
    routerOsReading(),
    routerOsReading({ onuId: 'EPON0/1:3', onuMac: '4C:46:D1:B8:6A:57', rxPowerDbm: '', txPowerDbm: '' })
  ])), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.processed, 2);
  assert.equal(res.payload.skipped, 0);
  // INSERT params: [deviceId, onuId, ponPort, onuMac, onuSerial, status,
  // rxPowerDbm, txPowerDbm, learnedMacs, observedAt]
  const emptyPowerRow = inserts.find((p) => p[1] === 'EPON0/1:3');
  assert.ok(emptyPowerRow, 'the empty-power reading must be upserted');
  assert.equal(emptyPowerRow[6], null);
  assert.equal(emptyPowerRow[7], null);
  const goodRow = inserts.find((p) => p[1] === 'EPON0/1:2');
  assert.equal(goodRow[6], -20.5);
  assert.equal(goodRow[7], 1.2);
});

test('string body (text content-type) is accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(JSON.stringify(routerOsBody([routerOsReading()]))), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.processed, 1);
});

test('form-mangled body (JSON text as a single key) is accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  const body = { [JSON.stringify(routerOsBody([routerOsReading()]))]: '' };
  await oltController.syncTelemetry(syncReq(body), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.processed, 1);
});

test('raw control byte in the JSON is sanitised, batch still accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  // A raw NUL byte inside a string value (as binary SNMP octet-string
  // bytes can produce) makes strict JSON.parse throw. The endpoint must
  // sanitise and accept the batch instead of failing it with 400.
  const text = '{"oltId":"V-SOL-V1601E04-DP","readings":[{"onuId":"EPON0/1:2","onuMac":"4C:46:D1:B8:6A:56","ponPort":"EPON0/1","status":"unknown","rxPowerDbm":"-20.50","txPowerDbm":"","sourceAgent":"RouterOS-SNMP-VSOL","raw":{"snmpIndex":"1.2","statusRaw":"a\0b","ponRaw":"1","onuIdRaw":"2","rxRaw":"-2050","txRaw":""}}]}';
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(Buffer.from(text, 'utf8')), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.processed, 1);
});

test('oltId matches by serial number', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(routerOsBody([routerOsReading()], 'V2510310625')), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.oltDeviceId, 7);
  assert.equal(res.payload.processed, 1);
});

test('oltId matches by numeric id', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(routerOsBody([routerOsReading()], '7')), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.oltDeviceId, 7);
});

test('unrecoverable JSON still returns 400, not 503', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(Buffer.from('{not json', 'utf8')), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.payload.message, /Invalid JSON body/);
});

test('missing oltId / non-array readings still 400', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const missingId = mockRes();
  await oltController.syncTelemetry(syncReq({}), missingId);
  assert.equal(missingId.statusCode, 400);
  assert.match(missingId.payload.message, /oltId is required/);
  const badReadings = mockRes();
  await oltController.syncTelemetry(syncReq({ oltId: 'V-SOL-V1601E04-DP', readings: 'nope' }), badReadings);
  assert.equal(badReadings.statusCode, 400);
  assert.match(badReadings.payload.message, /readings must be an array/);
});

test('auth is still enforced', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const wrongToken = mockRes();
  await oltController.syncTelemetry(syncReq(routerOsBody([routerOsReading()]), 'wrong-token'), wrongToken);
  assert.equal(wrongToken.statusCode, 401);
  process.env.OLT_COLLECTOR_TOKEN = '';
  try {
    const unconfigured = mockRes();
    await oltController.syncTelemetry(syncReq(routerOsBody([routerOsReading()])), unconfigured);
    assert.equal(unconfigured.statusCode, 503);
  } finally {
    process.env.OLT_COLLECTOR_TOKEN = TOKEN;
  }
});

test('unknown oltId still 404', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(routerOsBody([routerOsReading()], 'NO-SUCH-OLT')), res);
  assert.equal(res.statusCode, 404);
});

// RouterOS :serialize renders an array as a JSON object with numeric keys
// ({"0": {...}, "1": {...}}) instead of a JSON array. The live script
// builds readings exactly this way ([:toarray ""] + append), so the
// endpoint must accept the numeric-keyed object form. On 2026-12-09 the
// manual run still 400'd AFTER PR #326 was proven live on Render, and
// 'readings must be an array.' is the only remaining 400 that fits.
test('readings as a numeric-keyed object is accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  const readings = {
    0: routerOsReading(),
    1: routerOsReading({ onuId: 'EPON0/1:3', onuMac: '4C:46:D1:B8:6A:57', rxPowerDbm: '', txPowerDbm: '' }),
    10: routerOsReading({ onuId: 'EPON0/2:1', onuMac: '4C:46:D1:B8:6A:58', rxPowerDbm: -20, txPowerDbm: 2 })
  };
  await oltController.syncTelemetry(syncReq({ oltId: 'V-SOL-V1601E04-DP', readings }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.processed, 3);
  assert.equal(res.payload.skipped, 0);
  assert.equal(res.payload.oltDeviceId, 7);
  // Values are processed in numeric key order (0, 1, 10 — not
  // lexicographic, which would put "10" before "1").
  assert.deepEqual(inserts.map((p) => p[1]), ['EPON0/1:2', 'EPON0/1:3', 'EPON0/2:1']);
  const emptyPowerRow = inserts.find((p) => p[1] === 'EPON0/1:3');
  assert.equal(emptyPowerRow[6], null);
  assert.equal(emptyPowerRow[7], null);
  const goodRow = inserts.find((p) => p[1] === 'EPON0/1:2');
  assert.equal(goodRow[6], -20.5);
  assert.equal(goodRow[7], 1.2);
  const numericRow = inserts.find((p) => p[1] === 'EPON0/2:1');
  assert.equal(numericRow[6], -20);
  assert.equal(numericRow[7], 2);
});

test('readings as a single-entry numeric-keyed object is accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq({ oltId: 'V-SOL-V1601E04-DP', readings: { 0: routerOsReading() } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.processed, 1);
});

test('readings as a non-numeric-keyed object still returns 400', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq({ oltId: 'V-SOL-V1601E04-DP', readings: { a: routerOsReading() } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.payload.message, /readings must be an array/);
});

// The script sends the ONU MAC exactly as the SNMP walk returns it — a
// raw octet string, never converted to colon-hex (faz-olt-telemetry-v2:
// :local mac ($item->"value") goes straight into "onuMac"). A raw
// double-quote (0x22) or backslash (0x5C) byte inside that value breaks
// JSON.parse, and PR #326's control-byte retry covers neither byte. PR
// #327 merged and deployed live (b41112c, Dec 9 17:10 Dhaka) yet the
// manual run at 17:12 still 400'd, so the body itself must be
// unparseable. The endpoint must repair those bytes inside string
// values — the bad MAC then fails per-row, never the whole batch — and
// log the exact 400 cause with a body preview so the next run shows
// what the router actually sent.
test('raw double-quote byte inside onuMac is repaired, good rows still accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  // A raw " byte in the middle of the MAC value, as a binary SNMP
  // octet string can produce. Strict JSON.parse throws on it.
  const text = '{"oltId":"V-SOL-V1601E04-DP","readings":[{"onuId":"EPON0/1:2","onuMac":"4C:46"D1:B8:6A:56","ponPort":"EPON0/1","status":"unknown","rxPowerDbm":"-20.50","txPowerDbm":"","sourceAgent":"RouterOS-SNMP-VSOL","raw":{"snmpIndex":"1.2","statusRaw":"1","ponRaw":"1","onuIdRaw":"2","rxRaw":"-2050","txRaw":""}},{"onuId":"EPON0/1:3","onuMac":"4C:46:D1:B8:6A:57","ponPort":"EPON0/1","status":"unknown","rxPowerDbm":"-21.00","txPowerDbm":"","sourceAgent":"RouterOS-SNMP-VSOL","raw":{"snmpIndex":"1.3","statusRaw":"1","ponRaw":"1","onuIdRaw":"3","rxRaw":"-2100","txRaw":""}}]}';
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(Buffer.from(text, 'utf8')), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.processed, 1);
  assert.equal(res.payload.skipped, 1);
  assert.deepEqual(inserts.map((p) => p[1]), ['EPON0/1:3']);
});

test('raw backslash byte inside onuMac is repaired, good rows still accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  // A raw \ byte followed by 'D': "\D" is not a valid JSON escape, so
  // strict JSON.parse throws on it.
  const text = '{"oltId":"V-SOL-V1601E04-DP","readings":[{"onuId":"EPON0/1:2","onuMac":"4C:46\\D1:B8:6A:56","ponPort":"EPON0/1","status":"unknown","rxPowerDbm":"-20.50","txPowerDbm":"","sourceAgent":"RouterOS-SNMP-VSOL","raw":{"snmpIndex":"1.2","statusRaw":"1","ponRaw":"1","onuIdRaw":"2","rxRaw":"-2050","txRaw":""}},{"onuId":"EPON0/1:3","onuMac":"4C:46:D1:B8:6A:57","ponPort":"EPON0/1","status":"unknown","rxPowerDbm":"-21.00","txPowerDbm":"","sourceAgent":"RouterOS-SNMP-VSOL","raw":{"snmpIndex":"1.3","statusRaw":"1","ponRaw":"1","onuIdRaw":"3","rxRaw":"-2100","txRaw":""}}]}';
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(Buffer.from(text, 'utf8')), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.processed, 1);
  assert.equal(res.payload.skipped, 1);
  assert.deepEqual(inserts.map((p) => p[1]), ['EPON0/1:3']);
});

test('sanitizeCollectorJson leaves valid JSON unchanged', async () => {
  const text = JSON.stringify(routerOsBody([routerOsReading()]));
  assert.equal(oltController.sanitizeCollectorJson(text), text);
  assert.equal(oltController.sanitizeCollectorJson('{"a":"x\\"y"}'), '{"a":"x\\"y"}');
});

test('parseCollectorBody reports whether the body needed repair', async () => {
  const good = oltController.parseCollectorBody(JSON.stringify(routerOsBody([routerOsReading()])));
  assert.equal(good.repaired, false);
  assert.equal(good.body.oltId, 'V-SOL-V1601E04-DP');
  const withControl = oltController.parseCollectorBody(Buffer.from('{"oltId":"V-SOL-V1601E04-DP","readings":[],"x":"a\0b"}', 'utf8'));
  assert.equal(withControl.repaired, true);
  assert.equal(withControl.body.oltId, 'V-SOL-V1601E04-DP');
  assert.throws(() => oltController.parseCollectorBody(Buffer.from('{not json', 'utf8')));
});

// PR #328's logging finally showed the live body (Render log, Dec 9
// 17:37 and 17:40 Dhaka): the 400 was 'readings must be an array.',
// NOT 'Invalid JSON body.' — the JSON parses fine and no repair was
// needed. The walk found exactly ONE ONU, and RouterOS :serialize sent
// that single reading as a BARE OBJECT, not an array and not a
// numeric-keyed object:
// {"oltId":"V-SOL-V1601E04-DP","readings":{"onuId":"EPON0/29:28",
// "onuMac":"a0:94:6a:0a:5c:8e",...}} — so normalizeReadings rejected
// it. A single reading object must be accepted as a one-element batch.
test('readings as a single reading object (exact live payload) is accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const body = {
    oltId: 'V-SOL-V1601E04-DP',
    readings: {
      onuId: 'EPON0/29:28',
      onuMac: 'a0:94:6a:0a:5c:8e',
      ponPort: 'EPON0/29',
      raw: { onuIdRaw: '28', ponRaw: '29', rxRaw: null, snmpIndex: '28', statusRaw: '1', txRaw: null },
      rxPowerDbm: '',
      sourceAgent: 'RouterOS-SNMP-VSOL',
      status: 'unknown',
      txPowerDbm: ''
    }
  };
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(body), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.processed, 1);
  assert.equal(res.payload.skipped, 0);
  assert.equal(res.payload.oltDeviceId, 7);
  assert.deepEqual(inserts.map((p) => p[1]), ['EPON0/29:28']);
  assert.equal(inserts[0][6], null);
  assert.equal(inserts[0][7], null);
});

// Live bug (2026-12-09): the OLT card showed "0 online" even though the
// OLT has online ONUs, because faz-olt-telemetry-v2 sends status "unknown"
// and the real SNMP status in raw.statusRaw. The VSOL EPON mapping
// (services/olt/vsol.js statusValue: "1" = online, "2" = offline,
// "3" = los) applies when the reading status is unknown. An explicit
// reading status is authoritative and is not overridden by statusRaw.
test('statusRaw is mapped to online/offline/los when reading status is unknown', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(routerOsBody([
    routerOsReading({ onuId: 'EPON0/1:1', onuMac: '4C:46:D1:B8:6A:51', status: 'unknown', raw: { statusRaw: '1' } }),
    routerOsReading({ onuId: 'EPON0/1:2', onuMac: '4C:46:D1:B8:6A:52', status: 'unknown', raw: { statusRaw: '2' } }),
    routerOsReading({ onuId: 'EPON0/1:3', onuMac: '4C:46:D1:B8:6A:53', status: 'unknown', raw: { statusRaw: '3' } }),
    routerOsReading({ onuId: 'EPON0/1:4', onuMac: '4C:46:D1:B8:6A:54', status: 'unknown', raw: { statusRaw: '9' } }),
    routerOsReading({ onuId: 'EPON0/1:5', onuMac: '4C:46:D1:B8:6A:55', status: 'online', raw: { statusRaw: '2' } })
  ])), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.processed, 5);
  assert.deepEqual(inserts.map((p) => p[5]), ['online', 'offline', 'los', 'unknown', 'online']);
});

// A successful collector push proves the device is reachable through the
// RouterOS collector. The device row must record last_seen_at and the
// last-test status must become ok, clearing the stale "OLT probe timed
// out after 8000ms." error on the OLT card.
test('a successful push records last_seen_at and clears the stale test error on the device', async (t) => {
  const calls = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes('INSERT INTO olt_onu_inventory')) return { rows: [], rowCount: 1 };
    if (sql.includes("lower(name)=lower($1)")) return { rows: [DEVICE_ROW] };
    if (sql.includes('WHERE tenant_id=$1 AND ($2::text IS NULL')) return { rows: [] };
    return { rows: [] };
  });
  t.mock.method(mikrotikService, 'getActiveSessionsSafe', async () => ({ sessions: [] }));
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(routerOsBody([routerOsReading()])), res);
  assert.equal(res.statusCode, 200);
  const seen = calls.find((c) => c.sql.includes('UPDATE network_devices SET last_seen_at'));
  assert.ok(seen, 'must record last_seen_at on the device');
  assert.equal(seen.params[0], 7);
  assert.ok(seen.params[1] instanceof Date);
  assert.ok(seen.params[1].getTime() <= Date.now());
  const lastTest = calls.find((c) => c.sql.includes('UPDATE network_devices SET last_test_at'));
  assert.ok(lastTest, 'must record the last test result on the device');
  assert.equal(lastTest.params[1], 'ok');
  assert.equal(lastTest.params[2], 'Connected via RouterOS collector push');
});

// The EXACT bytes the live script sent at 18:12 on 2026-12-09 (Render log:
// len=297), delivered as a raw Buffer — the shape RouterOS :fetch actually
// posts (a bare single reading object, not an array, not a numeric-keyed
// object). Must be 200 OK with processed 1. If this ever 400s, the
// handler's 400 log now names the rejected field and its shape.
test('exact live RouterOS bytes (297-char body) as a raw Buffer is accepted with 200', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const body = Buffer.from('{"oltId":"V-SOL-V1601E04-DP","readings":{"onuId":"EPON0/29:28","onuMac":"a0:94:6a:0a:5c:8e","ponPort":"EPON0/29","raw":{"onuIdRaw":"28","ponRaw":"29","rxRaw":null,"snmpIndex":"28","statusRaw":"1","txRaw":null},"rxPowerDbm":"","sourceAgent":"RouterOS-SNMP-VSOL","status":"unknown","txPowerDbm":""}}', 'utf8');
  assert.equal(body.length, 297, 'the test body must be byte-identical to the logged live body');
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(body), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.processed, 1);
  assert.equal(res.payload.skipped, 0);
  assert.equal(res.payload.oltDeviceId, 7);
  assert.deepEqual(inserts.map((p) => p[1]), ['EPON0/29:28']);
  assert.equal(inserts[0][6], null);
  assert.equal(inserts[0][7], null);
});

test('readings as a plain object that is not a reading still returns 400', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq({ oltId: 'V-SOL-V1601E04-DP', readings: { foo: 'bar' } }), res);
  assert.equal(res.statusCode, 400);
  assert.match(res.payload.message, /readings must be an array/);
});

test('audit: one push with multiple readings processes and matches ALL customers', async (t) => {
  const inserts = [];
  const updates = [];
  const customers = [
    { id: 1, username: '10001', fullName: 'Customer One', phone: '01700000001', routerMac: null, onuMac: 'AA:BB:CC:DD:EE:01', onuSerial: null, oltPonPort: null },
    { id: 2, username: '10002', fullName: 'Customer Two', phone: '01700000002', routerMac: 'AA:BB:CC:DD:EE:12', onuMac: null, onuSerial: null, oltPonPort: null },
    { id: 3, username: '10003', fullName: 'Customer Three', phone: '01700000003', routerMac: null, onuMac: null, onuSerial: null, oltPonPort: null }
  ];
  t.mock.method(db, 'query', async (sql, params = []) => {
    if (sql.includes('INSERT INTO olt_onu_inventory')) { inserts.push(params); return { rows: [], rowCount: 1 }; }
    if (sql.includes('lower(name)=lower($1)')) return { rows: [DEVICE_ROW] };
    if (sql.includes('FROM customers')) return { rows: customers };
    if (sql.includes('UPDATE customers AS c SET')) { updates.push(params); return { rows: [], rowCount: 1 }; }
    return { rows: [] };
  });
  t.mock.method(mikrotikService, 'getActiveSessionsSafe', async () => ({ sessions: [] }));

  const body = routerOsBody([
    routerOsReading({ onuId: 'EPON0/1:1', onuMac: 'AA:BB:CC:DD:EE:01', ponPort: 'EPON0/1' }),
    routerOsReading({ onuId: 'EPON0/1:2', onuMac: 'AA:BB:CC:DD:EE:02', ponPort: 'EPON0/1', raw: { snmpIndex: '1.2', clientMacs: ['AA:BB:CC:DD:EE:12'] } }),
    routerOsReading({ onuId: 'EPON0/1:3', onuMac: 'AA:BB:CC:DD:EE:03', ponPort: 'EPON0/1', pppoeUsername: '10003' })
  ]);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(body), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.processed, 3);
  assert.equal(res.payload.skipped, 0);
  assert.equal(res.payload.matched, 3);
  assert.equal(inserts.length, 3);
  assert.equal(updates.length, 3);
  assert.deepEqual(updates.map((u) => u[0]).sort(), [1, 2, 3]);
});

test('a push naming another tenant device is rejected (404) and ingests nothing', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  // The device belongs to tenant 1, but the request resolved to tenant 2
  // (e.g. a tenant-2 collector posting to the root host with a colliding
  // device name). Nothing may be written into tenant 1.
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(routerOsBody([routerOsReading()]), TOKEN, 2), res);
  assert.equal(res.statusCode, 404);
  assert.match(res.payload.message, /OLT device not found/);
  assert.equal(inserts.length, 0, 'no inventory rows may be ingested for a foreign device');
});

test('a push for the requesting tenant own device is accepted', async (t) => {
  const inserts = [];
  installDbStub(t, inserts);
  const res = mockRes();
  await oltController.syncTelemetry(syncReq(routerOsBody([routerOsReading()]), TOKEN, 1), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.processed, 1);
  assert.equal(inserts.length, 1);
});
