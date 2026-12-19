'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const mikrotikService = require('../services/mikrotikService');
const customerController = require('../controllers/customerController');
const resellerPortalController = require('../controllers/resellerPortalController');
const resellerFinanceService = require('../services/resellerFinanceService');
const allowedPackagesService = require('../services/resellerAllowedPackagesService');

const root = path.join(__dirname, '..');

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

test('POP Management UI is simplified for Reseller POPs (no Company Own, no #fprPopType, no IP Pools, no Commission inputs, no stale pppoePoolSelect)', () => {
  const ui = fs.readFileSync(path.join(root, 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  assert.doesNotMatch(ui, /Company Own \(Direct\)/);
  assert.doesNotMatch(ui, /id="fprPopType"/);
  assert.doesNotMatch(ui, /id="fprPppoeIpPool"/);
  assert.doesNotMatch(ui, /id="fprHotspotIpPool"/);
  assert.doesNotMatch(ui, /id="fprPopCommType"/);
  assert.doesNotMatch(ui, /id="fprPopCommRate"/);
  assert.doesNotMatch(ui, /\bpppoePoolSelect\b/);
  assert.doesNotMatch(ui, /id="fprPopAreaZone"/);
  assert.doesNotMatch(ui, /Own POPs/);
  assert.doesNotMatch(ui, /data-action="filter-pop-type"/);
  assert.match(ui, /id="fprPopReseller"/);
  assert.match(ui, /Assigned POP/);
  assert.match(ui, /Network &amp; Hardware<\/span>/);
  assert.doesNotMatch(ui, /Advanced Network &amp; Hardware <span[^>]*>\(Optional\)<\/span>/);
});

test('getCustomerRouterService routes to pop.router_id or customer.router_id when set and falls back to default when NULL', async (t) => {
  const routerQueries = [];
  const runtimeCalls = [];
  const runtimeSpecific = { tag: 'router-17' };
  const runtimeDefault = { tag: 'router-default' };

  t.mock.method(db, 'query', async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('SELECT router_id FROM public.pops WHERE id=$1')) {
      return { rows: [{ router_id: 17 }] };
    }
    if (s.includes('FROM router_devices')) {
      routerQueries.push({ sql: s, params });
      if (params[0] === '17') {
        return { rows: [{ id: 17, host: '10.0.0.17', api_type: 'native_api', api_port: 8728, username: 'admin', password_encrypted: 'enc', is_active: true }] };
      }
      return { rows: [{ id: 1, host: '10.0.0.1', api_type: 'native_api', api_port: 8728, username: 'admin', password_encrypted: 'enc', is_active: true }] };
    }
    return { rows: [] };
  });

  t.mock.method(mikrotikService.runtimePool, 'getRuntime', (router) => {
    runtimeCalls.push(router?.id ?? null);
    return router?.id === 17 ? runtimeSpecific : runtimeDefault;
  });

  // 1. Direct customer.router_id
  const r1 = await customerController.getCustomerRouterService({ router_id: 17 });
  assert.equal(r1, runtimeSpecific);

  // 2. Resolved from pop.router_id when customer.router_id is null
  const r2 = await customerController.getCustomerRouterService({ router_id: null, pop_id: 4 });
  assert.equal(r2, runtimeSpecific);

  // 3. Falls back to default active router when router_id is NULL
  const r3 = await customerController.getCustomerRouterService(null);
  assert.equal(r3, runtimeDefault);

  assert.deepEqual(runtimeCalls, [17, 17, 1]);
  assert.ok(routerQueries.some(q => q.params[0] === '17'));
});

test('resellerPortalController.renewCustomer passes explicit tenant_id in transactions INSERT and routes MikroTik calls to pop_router_id', async (t) => {
  const txQueries = [];
  const runtimeCalls = [];
  const updatedSecrets = [];
  const kickedUsers = [];

  t.mock.method(db, 'query', async (sql, params = []) => {
    const s = String(sql);
    if (s.includes('FROM router_devices')) {
      return { rows: [{ id: Number(params[0] || 17), host: '10.0.0.17', api_type: 'native_api', api_port: 8728, username: 'admin', password_encrypted: 'enc', is_active: true }] };
    }
    return { rows: [] };
  });

  t.mock.method(db, 'withTransaction', async (fn) => {
    return fn({
      query: async (sql, params = []) => {
        const s = String(sql);
        txQueries.push({ sql: s, params });
        if (s.includes('FROM customers c') && s.includes('p.router_id AS pop_router_id')) {
          return {
            rows: [{
              id: 55, tenant_id: 9, full_name: 'Reseller User', username: 'res55',
              password: 'pw', phone: '01711111111', package_name: '20 Mbps', profile: '20M',
              monthly_bill: 800, expiration_date: '2026-12-01', billing_cycle: 'monthly',
              billing_duration_days: null, router_id: null, status: 'expired',
              provisioning_status: 'provisioned', pop_id: 4, pop_router_id: 17,
              charge: 800, router_profile: '20M', caller_id: null
            }]
          };
        }
        return { rows: [] };
      }
    });
  });

  t.mock.method(resellerFinanceService, 'findCustomerCharge', async () => null);
  t.mock.method(allowedPackagesService, 'resolveResellerPppoePackagePricing', async () => ({ allowed: true, wholesalePrice: 500 }));
  t.mock.method(resellerFinanceService, 'prepareCustomerCharge', async () => ({ billingMode: 'prepaid' }));
  t.mock.method(resellerFinanceService, 'postCustomerCharge', async () => ({ billingMode: 'prepaid', ledgerEntryId: '99' }));
  t.mock.method(mikrotikService.runtimePool, 'getRuntime', (router) => {
    runtimeCalls.push(router?.id ?? null);
    return {
      updateSecret: async (username, data) => { updatedSecrets.push({ username, data }); },
      kickActiveUser: async (username) => { kickedUsers.push(username); return { kicked: true }; }
    };
  });

  const req = {
    params: { id: '55' },
    tenantId: 9,
    auth: { resellerId: 3 },
    tenantScope: { resellerId: 3, popIds: [4] },
    headers: { 'idempotency-key': 'idem-55-1' },
    get(name) { return this.headers[String(name).toLowerCase()]; }
  };
  const res = mockRes();

  await resellerPortalController.renewCustomer(req, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  const txInsert = txQueries.find(q => q.sql.includes('INSERT INTO transactions('));
  assert.ok(txInsert, 'must insert into transactions');
  assert.match(txInsert.sql, /INSERT INTO transactions\(tenant_id,channel,trx_id/);
  assert.equal(txInsert.params[0], 9, 'must pass explicit tenant_id');
  assert.deepEqual(runtimeCalls, [17]);
  assert.equal(updatedSecrets.length, 1);
  assert.equal(updatedSecrets[0].data.profile, '20M');
  assert.deepEqual(kickedUsers, ['res55']);
});

test('billing expiration coalesces BIGINT POP and TEXT customer router IDs as text', () => {
  const cron = fs.readFileSync(path.join(root, 'jobs', 'billingCron.js'), 'utf8');
  assert.match(cron, /COALESCE\(p\.router_id::text,\s*NULLIF\(BTRIM\(customers\.router_id::text\),\s*''\)\) AS target_router_id/);
  assert.match(cron, /LEFT JOIN public\.pops p ON p\.id=customers\.pop_id AND p\.tenant_id=customers\.tenant_id/);
  assert.match(cron, /WHERE customers\.tenant_id=\$2 AND customers\.expiration_date/);
});
