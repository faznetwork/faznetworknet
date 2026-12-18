'use strict';
// Regression: Edit Plan -> Enable FUP data cap -> Save & Sync failed live
// with "there is no unique or exclusion constraint matching the ON CONFLICT
// specification". Root cause: the multi-tenant startup migration
// (db/init.js syncMultiTenantUniqueConstraints) dropped the single-column
// packages_plan_name_key unique and replaced it with
// uq_packages_tenant_plan_name (tenant_id, plan_name), but the package
// upserts still arbitrated on ON CONFLICT (plan_name).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function recorder() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function loadController() {
  const file = path.join(root, 'controllers/packageController.js');
  const original = Module._load;
  const queries = [];
  const db = {
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      if (String(sql).includes('INSERT INTO packages')) {
        return { rows: [{ id: 7, plan_name: '45 Mbps', fup_enabled: true }] };
      }
      return { rows: [] };
    },
  };
  const mikrotik = {
    async getIpPools() { return []; },
    async fetchExistingProfiles() { return []; },
    async createProfile(data) { return { id: '*1', name: data.name }; },
    async updateProfile(id, data) { return { id, name: data.name }; },
    async createIpPool(data) { return data; },
    async ensureFupProfile(data) { return { name: data.name }; },
  };
  delete require.cache[file];
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === file && request === '../db') return db;
    if (parent && parent.filename === file && request === '../services/mikrotikService') return mikrotik;
    return original.call(this, request, parent, isMain);
  };
  try {
    return { controller: require(file), queries };
  } finally {
    Module._load = original;
  }
}

test('package create with FUP enabled inserts with explicit tenant_id (no upsert duplicate)', async () => {
  const { controller, queries } = loadController();
  const res = recorder();
  await controller.savePlan(
    {
      tenantId: 1,
      body: {
        id: null,
        planName: '45 Mbps',
        price: 500,
        durationMonths: 1,
        rateLimit: '45M/45M',
        fupEnabled: true,
        fupCapGb: 300,
        fupRateLimit: '2M/2M',
        fupActionMode: 'throttle',
      },
    },
    res
  );
  assert.equal(res.body.success, true, JSON.stringify(res.body));
  const insert = queries.find((q) => q.sql.includes('INSERT INTO packages'));
  assert.ok(insert, 'expected a packages INSERT');
  assert.match(insert.sql, /INSERT INTO packages\(tenant_id,plan_name/);
  assert.doesNotMatch(insert.sql, /ON CONFLICT/);
  assert.equal(insert.params[16], 1); // tenant_id
  // FUP fields ride along in the same insert.
  assert.match(insert.sql, /fup_enabled/);
  assert.match(insert.sql, /fup_cap_bytes/);
  assert.equal(insert.params[9], true); // fup_enabled
  assert.equal(insert.params[10], 300 * 1024 ** 3); // fup_cap_bytes
});

test('tenant SQL scoping injects tenant_id and keeps the arbiter target', () => {
  const { scopeSqlForTenant } = require(path.join(root, 'services/tenantSqlScope.js'));
  const sql =
    'INSERT INTO packages(plan_name,price) VALUES($1,$2) ' +
    'ON CONFLICT(tenant_id,plan_name) DO UPDATE SET price=EXCLUDED.price RETURNING *';
  const scoped = scopeSqlForTenant(sql, 3);
  assert.match(scoped, /INSERT INTO packages\(tenant_id, plan_name,price\) VALUES\(3, \$1,\$2\)/);
  assert.match(scoped, /ON CONFLICT\(tenant_id,plan_name\)/);
});

test('no stale single-column packages arbiter remains; migration guarantees the index', () => {
  const controller = read('controllers/packageController.js');
  assert.doesNotMatch(controller, /ON CONFLICT\s*\(\s*plan_name\s*\)/);
  assert.equal((controller.match(/ON CONFLICT\(tenant_id,plan_name\)/g) || []).length, 1); // sync-from-MikroTik import only

  const init = read('db/init.js');
  // Dedupe exact (tenant_id, plan_name) rows, repointing FK references,
  // before creating the exact non-partial unique index the upserts need.
  assert.match(init, /PARTITION BY tenant_id, plan_name/);
  assert.match(init, /UPDATE package_change_requests SET current_package_id = dup\.keeper_id/);
  assert.match(init, /UPDATE connection_requests SET package_id = dup\.keeper_id/);
  assert.match(init, /DELETE FROM packages WHERE id = dup\.id/);
  assert.match(
    init,
    /CREATE UNIQUE INDEX IF NOT EXISTS uq_packages_tenant_plan_name ON packages \(tenant_id, plan_name\)/
  );
  const dedupeAt = init.indexOf('PARTITION BY tenant_id, plan_name');
  const indexAt = init.indexOf('uq_packages_tenant_plan_name ON packages');
  assert.ok(dedupeAt > -1 && indexAt > dedupeAt, 'dedupe must run before index creation');
});
