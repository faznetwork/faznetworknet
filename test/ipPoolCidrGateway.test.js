'use strict';
// Regression: CIDR auto-fill set Pool Range to network+1..broadcast-1,
// including the gateway .1. Gateway = network+1, pool = network+2..
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function recorder() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

function loadController(rel, fixture) {
  const file = path.join(root, rel);
  const original = Module._load;
  const f = fixture || {};
  const calls = { db: [], createPool: [], updatePool: [], routerWrites: [] };
  const db = { async query(sql, params) {
    calls.db.push({ sql: String(sql), params });
    if (/SELECT id,name,ranges,local_address,subnet,device_name,next_pool,auto_assign_static_ip FROM ip_pools WHERE tenant_id/i.test(sql)) return { rows: f.savedPools || [] };
    if (/UPDATE router_devices/i.test(sql)) return { rowCount: 1 };
    if (/INSERT INTO ip_pools/i.test(sql)) return { rowCount: 1, rows: [] };
    if (/UPDATE ip_pools/i.test(sql)) return { rowCount: (f.savedPools || []).length ? 1 : 0, rows: [] };
    if (/pppoe_live_sessions/i.test(sql)) return { rows: f.liveSessions || [] };
    if (/FROM pppoe_users/i.test(sql)) return { rows: f.existingStatics || [] };
    if (/SELECT local_address FROM ip_pools/i.test(sql)) return { rows: f.gatewayRow ? [f.gatewayRow] : [] };
    if (/UPDATE (pppoe_users|customers)/i.test(sql)) return { rowCount: 1, rows: [] };
    return { rows: [] };
  } };
  const mikrotik = {
    async getIpPools() { return f.livePools || []; },
    async getUsedIpPools() { return []; },
    async getRouterIdentity() { return 'RB4011'; },
    async createIpPool(data) { calls.createPool.push(data); return data; },
    async updateIpPool(id, data) { calls.updatePool.push({ id, data }); return { id, ...data }; },
    async deleteIpPool(name) { return { name }; },
  };
  delete require.cache[file];
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === file && request === '../db') return db;
    if (parent && parent.filename === file && request === '../services/mikrotikService') return mikrotik;
    return original.call(this, request, parent, isMain);
  };
  try { return { controller: require(file), calls }; }
  finally { Module._load = original; }
}

function frontendCidrInfo() {
  const src = read('public/js/admin-app.js');
  const start = src.indexOf('function ipv4Number(value){');
  const end = src.indexOf('function autoFillIpPoolFromSubnet(){');
  assert.ok(start > -1 && end > start, 'cidr helpers present');
  return new Function(src.slice(start, end) + '; return cidrInfo;')();
}

test('frontend CIDR auto-fill: /24 gateway .1, range .2-.254 (capacity 253)', () => {
  const cidrInfo = frontendCidrInfo();
  assert.deepEqual(cidrInfo('10.50.0.0/24'), { local: '10.50.0.1', range: '10.50.0.2-10.50.0.254' });
  const [a, b] = cidrInfo('10.50.0.0/24').range.split('-').map((ip) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0));
  assert.equal(b - a + 1, 253);
});

test('frontend CIDR auto-fill: /23, /29, /30 and safe /31 + /32', () => {
  const cidrInfo = frontendCidrInfo();
  assert.deepEqual(cidrInfo('10.50.0.0/23'), { local: '10.50.0.1', range: '10.50.0.2-10.50.1.254' });
  assert.deepEqual(cidrInfo('10.50.0.0/29'), { local: '10.50.0.1', range: '10.50.0.2-10.50.0.6' });
  assert.deepEqual(cidrInfo('10.50.0.0/30'), { local: '10.50.0.1', range: '10.50.0.2-10.50.0.2' });
  assert.deepEqual(cidrInfo('192.168.40.2/31'), { local: '', range: '' });
  assert.deepEqual(cidrInfo('10.50.0.5/32'), { local: '', range: '' });
});

test('backend cidrPoolDefaults mirrors the frontend rule', () => {
  const { controller } = loadController('controllers/ipPoolController.js', {});
  assert.deepEqual(controller.cidrPoolDefaults('10.50.0.0/24'),
    { subnet: '10.50.0.0/24', localAddress: '10.50.0.1', ranges: '10.50.0.2-10.50.0.254', capacity: 253 });
  assert.equal(controller.cidrPoolDefaults('10.50.0.0/23').ranges, '10.50.0.2-10.50.1.254');
  assert.equal(controller.cidrPoolDefaults('10.50.0.0/30').ranges, '10.50.0.2-10.50.0.2');
  assert.equal(controller.cidrPoolDefaults('192.168.40.2/31'), null);
  assert.equal(controller.gatewayInRanges('10.50.0.1', '10.50.0.1-10.50.0.254'), true);
  assert.equal(controller.gatewayInRanges('10.50.0.1', '10.50.0.2-10.50.0.254'), false);
  assert.equal(controller.gatewayInRanges('10.50.0.1', '10.50.0.0/24'), true);
  assert.equal(controller.gatewayInRanges('local-pool', '10.50.0.2-10.50.0.254'), false);
});

test('panel save rejects gateway inside range with 400 before any router write', async () => {
  const { controller, calls } = loadController('controllers/ipPoolController.js', { livePools: [] });
  const res = recorder();
  await controller.saveOrUpdateIpPool({ tenantId: 1, body: {
    name: 'Test Pool', subnet: '10.50.0.0/24', localAddress: '10.50.0.1',
    ranges: '10.50.0.1-10.50.0.254', nextPool: 'none',
  } }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /Gateway 10\.50\.0\.1 is inside the Pool Range/);
  assert.equal(calls.createPool.length + calls.updatePool.length, 0);
});

test('panel save with gateway outside range still saves', async () => {
  const { controller, calls } = loadController('controllers/ipPoolController.js', { livePools: [] });
  const res = recorder();
  await controller.saveOrUpdateIpPool({ tenantId: 1, body: {
    name: 'Test Pool', subnet: '10.50.0.0/24', localAddress: '10.50.0.1',
    ranges: '10.50.0.2-10.50.0.254', nextPool: 'none',
  } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.deepEqual(calls.createPool.map((p) => p.ranges), ['10.50.0.2-10.50.0.254']);
});

test('router sync still imports a legacy pool whose range includes the gateway', async () => {
  const livePools = [{ id: '*9', name: 'Legacy Pool', ranges: '10.50.0.1-10.50.0.254', nextPool: 'none' }];
  const { controller, calls } = loadController('controllers/ipPoolController.js', { livePools, savedPools: [] });
  const res = recorder();
  await controller.syncFromMikrotik({ tenantId: 1 }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.imported, 1);
  assert.deepEqual(res.body.importedNames, ['Legacy Pool']);
  assert.equal(calls.db.some((q) => /INSERT INTO ip_pools/i.test(q.sql)), true);
});

test('static allocator nextUnusedIp always skips the gateway', () => {
  const { controller } = loadController('controllers/customerController.js', {});
  assert.equal(controller.nextUnusedIp('10.50.0.1-10.50.0.254', new Set(), '10.50.0.1'), '10.50.0.2');
  assert.equal(controller.nextUnusedIp('10.50.0.2-10.50.1.254', new Set(['10.50.0.2']), '10.50.0.1'), '10.50.0.3');
  assert.equal(controller.nextUnusedIp('10.50.0.254-10.50.1.2', new Set(['10.50.0.254', '10.50.0.255', '10.50.1.0']), null), '10.50.1.1');
  assert.equal(controller.nextUnusedIp('10.20.0.10-10.20.0.12', new Set(['10.20.0.10'])), '10.20.0.11');
});

test('assignPoolStaticIps never pins the gateway IP', async () => {
  const { controller } = loadController('controllers/customerController.js', {
    liveSessions: [
      { username: 'gw-user', address: '10.50.0.1' },
      { username: 'real-user', address: '10.50.0.2' },
    ],
    existingStatics: [],
  });
  const pinned = [];
  const mt = { async setSecretRemoteAddress(username, ip) { pinned.push([username, ip]); } };
  const result = await controller.assignPoolStaticIps(1, '10.50.0.1-10.50.0.254', mt, '10.50.0.1');
  assert.deepEqual(pinned, [['real-user', '10.50.0.2']]);
  assert.equal(result.pinned, 1);
  assert.equal(result.skipped, 1);
});

test('cache buster bumped for the frontend change', () => {
  assert.ok(read('views/admin.ejs').includes('admin-app.js?v=no-sync-expired-btn-20261219'));
});
