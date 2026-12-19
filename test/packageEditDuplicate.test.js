'use strict';
// Regression: editing a package created a duplicate package/profile.
// Root cause: normalizePlanId used /^\\d+$/ (doubled backslash in a regex
// literal), which never matches digits, so every edit arrived at savePlan
// with planId=null and took the INSERT + /ppp/profile/add path. Renaming
// (or plan_name != profile_name) left the old row/profile behind as a
// duplicate; same-name edits only looked fine via the upsert.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const root = path.resolve(__dirname, '..');

function recorder() {
  return { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

function loadController(fixture) {
  const file = path.join(root, 'controllers/packageController.js');
  const original = Module._load;
  const f = fixture || {};
  const calls = { db: [], createProfile: [], updateProfile: [] };
  const db = { async query(sql, params) {
    calls.db.push({ sql: String(sql), params });
    if (/SELECT \* FROM packages WHERE id=/i.test(sql)) return { rows: f.existing ? [f.existing] : [] };
    if (/SELECT id,plan_name,profile_name FROM packages/i.test(sql)) return { rows: f.conflict ? [f.conflict] : [] };
    if (/UPDATE packages/i.test(sql)) return { rows: [{ id: f.existing?.id || 40, plan_name: params[0] }] };
    if (/INSERT INTO packages/i.test(sql)) return { rows: [{ id: 99, plan_name: params[0] }] };
    return { rows: [] };
  } };
  const mikrotik = {
    async getIpPools() { return [{ id: '*1', name: '100 Mbps', ranges: '10.20.0.2-10.20.0.254', nextPool: 'none' }]; },
    async fetchExistingProfiles() { return f.liveProfiles || []; },
    async createProfile(data) { calls.createProfile.push(data); return { name: data.name }; },
    async updateProfile(id, data) { calls.updateProfile.push({ id, data }); return { id, name: data.name }; },
    async createIpPool(data) { return data; },
    async ensureFupProfile(data) { return { name: data.name }; },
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

const EXISTING = { id: 40, tenant_id: 1, plan_name: '45 Mbps', profile_name: '45 Mbps', pool_name: '100 Mbps', price: 500 };
const LIVE = [{ id: '*10', name: '45 Mbps', remoteAddress: '100 Mbps', raw: { 'remote-address': '100 Mbps' } }];
const body = (over) => ({ id: '40', planName: '45 Mbps', price: '600', durationMonths: '1', rateLimit: '45M/45M', localAddress: '10.20.0.1', remoteAddress: '100 Mbps', dnsServer: '', changeTcpMss: 'default', ...(over || {}) });

test('normalizePlanId accepts numeric ids and rejects junk', () => {
  const { controller } = loadController({});
  assert.equal(controller.normalizePlanId('40'), 40);
  assert.equal(controller.normalizePlanId(40), 40);
  assert.equal(controller.normalizePlanId(''), null);
  assert.equal(controller.normalizePlanId('undefined'), null);
  assert.equal(controller.normalizePlanId('40x'), null);
  assert.equal(controller.normalizePlanId(null), null);
});

test('editing an existing package updates the same DB row and MikroTik profile', async () => {
  const { controller, calls } = loadController({ existing: EXISTING, liveProfiles: LIVE });
  const res = recorder();
  await controller.savePlan({ tenantId: 1, body: body() }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  const update = calls.db.find((q) => /UPDATE packages/i.test(q.sql));
  assert.ok(update, 'expected UPDATE packages');
  assert.match(update.sql, /WHERE id=\$17::bigint AND tenant_id=\$18/);
  assert.deepEqual(update.params.slice(-2), [40, 1]);
  assert.equal(calls.db.some((q) => /INSERT INTO packages/i.test(q.sql)), false, 'no duplicate row');
  assert.deepEqual(calls.updateProfile.map((c) => c.id), ['*10'], 'updates existing profile by .id');
  assert.equal(calls.createProfile.length, 0, 'no /ppp/profile/add duplicate');
});

test('renaming a package renames the same row/profile instead of duplicating', async () => {
  const { controller, calls } = loadController({ existing: EXISTING, liveProfiles: LIVE });
  const res = recorder();
  await controller.savePlan({ tenantId: 1, body: body({ planName: '50 Mbps' }) }, res);
  assert.equal(res.body.success, true, JSON.stringify(res.body));
  assert.equal(calls.db.some((q) => /UPDATE packages/i.test(q.sql)), true);
  assert.equal(calls.db.some((q) => /INSERT INTO packages/i.test(q.sql)), false);
  assert.deepEqual(calls.updateProfile.map((c) => [c.id, c.data.name]), [['*10', '50 Mbps']]);
  assert.equal(calls.createProfile.length, 0);
});

test('creating a brand-new package still inserts and adds one profile', async () => {
  const { controller, calls } = loadController({ existing: null, liveProfiles: LIVE });
  const res = recorder();
  await controller.savePlan({ tenantId: 1, body: body({ id: null, planName: '80 Mbps', price: '800' }) }, res);
  assert.equal(res.body.success, true, JSON.stringify(res.body));
  const insert = calls.db.find((q) => /INSERT INTO packages/i.test(q.sql));
  assert.ok(insert, 'expected INSERT packages');
  assert.match(insert.sql, /INSERT INTO packages\(tenant_id,plan_name/);
  assert.equal(insert.params[16], 1);
  assert.deepEqual(calls.createProfile.map((c) => c.name), ['80 Mbps']);
  assert.equal(calls.updateProfile.length, 0);
});

test('creating a duplicate name is refused before any router/DB write', async () => {
  const { controller, calls } = loadController({ existing: null, liveProfiles: LIVE, conflict: EXISTING });
  const res = recorder();
  await controller.savePlan({ tenantId: 1, body: body({ id: null }) }, res);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /already exists/);
  assert.equal(calls.createProfile.length, 0);
  assert.equal(calls.updateProfile.length, 0);
  assert.equal(calls.db.some((q) => /INSERT INTO packages|UPDATE packages/i.test(q.sql)), false);
});

test('renaming onto another existing MikroTik profile is refused', async () => {
  const live = [...LIVE, { id: '*11', name: '50 Mbps', remoteAddress: '100 Mbps', raw: {} }];
  const { controller, calls } = loadController({ existing: EXISTING, liveProfiles: live });
  const res = recorder();
  await controller.savePlan({ tenantId: 1, body: body({ planName: '50 Mbps' }) }, res);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /already exists/);
  assert.equal(calls.updateProfile.length, 0);
  assert.equal(calls.createProfile.length, 0);
  assert.equal(calls.db.some((q) => /INSERT INTO packages|UPDATE packages/i.test(q.sql)), false);
});

test('fail-closed tenant_id: no tenant context means no write at all', async () => {
  const { controller, calls } = loadController({ existing: EXISTING, liveProfiles: LIVE });
  const res = recorder();
  await controller.savePlan({ body: body() }, res);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.message, /tenant_id is required/);
  assert.equal(calls.db.length, 0);
  assert.equal(calls.createProfile.length + calls.updateProfile.length, 0);
});

test('frontend edit binding: id fallback, double-submit guard, modal reset, cache buster', () => {
  const adminJs = fs.readFileSync(path.join(root, 'public/js/admin-app.js'), 'utf8');
  const adminEjs = fs.readFileSync(path.join(root, 'views/admin.ejs'), 'utf8');
  assert.ok(adminJs.includes('currentPackageEdit?.id'), 'edit state id fallback');
  assert.ok(adminJs.includes('planSaveInFlight'), 'save in-flight lock');
  assert.ok(adminJs.includes("form.id === 'planForm' && document.getElementById('planSaveBtn')?.dataset?.fazDirtySave"), 'no double submit vs FazDirtySave');
  assert.ok(adminJs.includes("el.addEventListener('hidden.bs.modal'"), 'editing state reset on modal close');
  assert.ok(adminEjs.includes('admin-app.js?v=no-sync-expired-btn-20261219'), 'cache buster bumped');
});
