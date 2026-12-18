'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const zoneController = require('../controllers/zoneController');

const root = path.join(__dirname, '..');

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

test('GET /api/zones/assignable-customers is registered and fail-closed on missing tenant_id', async () => {
  const routes = fs.readFileSync(path.join(root, 'routes', 'zoneRoutes.js'), 'utf8');
  assert.match(routes, /router\.get\('\/assignable-customers'/);

  const resNoTenant = mockRes();
  await zoneController.assignableCustomers({ query: {}, auth: { role: 'admin' } }, resNoTenant);
  assert.equal(resNoTenant.statusCode, 400);
  assert.equal(resNoTenant.payload.code, 'TENANT_CONTEXT_REQUIRED');
});

test('assignableCustomers returns tenant-scoped active customers', async (t) => {
  const calls = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    calls.push({ sql: String(sql), params });
    return {
      rows: [
        { id: 10, name: 'Alice', username: '10010', phone: '01711111111', zone_id: 5, zone_name: 'Sector 10', pop_id: null },
        { id: 11, name: 'Bob', username: '10011', phone: '01722222222', zone_id: null, zone_name: null, pop_id: null }
      ]
    };
  });

  const res = mockRes();
  await zoneController.assignableCustomers({ tenantId: 3, query: { zone_id: '5' }, auth: { role: 'admin' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.customers.length, 2);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /WHERE c\.tenant_id = \$1/);
  assert.deepEqual(calls[0].params, [3, 5]);
});

test('creating a zone with customer_ids bulk-assigns zone_id and area_zone inside a transaction (tenant-scoped)', async (t) => {
  const txCalls = [];
  t.mock.method(db, 'withTransaction', async (fn) => {
    return fn({
      query: async (sql, params = []) => {
        const s = String(sql);
        txCalls.push({ sql: s, params });
        if (s.startsWith('INSERT INTO public.zones')) {
          return { rows: [{ id: 25, tenant_id: 4, pop_id: null, name: 'Uttara Sec 10', code: null, notes: null, is_active: true }] };
        }
        if (s.includes('SELECT id FROM public.customers WHERE id = ANY')) {
          return { rows: [{ id: 101 }, { id: 102 }] };
        }
        return { rows: [] };
      }
    });
  });

  const res = mockRes();
  await zoneController.create({
    tenantId: 4,
    auth: { role: 'admin' },
    body: { name: 'Uttara Sec 10', customer_ids: [101, 102, 101] }
  }, res);

  assert.equal(res.statusCode, 201, JSON.stringify(res.payload));
  assert.equal(res.payload.zone.id, 25);
  assert.equal(res.payload.zone.customer_count, 2);

  const checkCall = txCalls.find(c => c.sql.includes('SELECT id FROM public.customers'));
  assert.ok(checkCall, 'must validate customers in tenant');
  assert.deepEqual(checkCall.params, [[101, 102], 4]);

  const bulkUpdate = txCalls.find(c => c.sql.includes('UPDATE public.customers'));
  assert.ok(bulkUpdate, 'must bulk-update customers');
  assert.match(bulkUpdate.sql, /SET zone_id = \$1, area_zone = \$2/);
  assert.deepEqual(bulkUpdate.params, [25, 'Uttara Sec 10', 4, [101, 102]]);
});

test('editing a zone with customer_ids unassigns unchecked customers and assigns checked customers', async (t) => {
  const txCalls = [];
  t.mock.method(db, 'query', async (sql) => {
    if (String(sql).startsWith('SELECT * FROM public.zones WHERE id=$1 AND tenant_id=$2')) {
      return { rows: [{ id: 25, tenant_id: 4, pop_id: null, name: 'Old Zone', code: null, notes: null, is_active: true }] };
    }
    return { rows: [] };
  });
  t.mock.method(db, 'withTransaction', async (fn) => {
    return fn({
      query: async (sql, params = []) => {
        const s = String(sql);
        txCalls.push({ sql: s, params });
        if (s.startsWith('UPDATE public.zones')) {
          return { rows: [{ id: 25, tenant_id: 4, pop_id: null, name: 'New Zone', code: null, notes: null, is_active: true }] };
        }
        if (s.includes('SELECT id FROM public.customers WHERE id = ANY')) {
          return { rows: [{ id: 102 }, { id: 103 }] };
        }
        return { rows: [] };
      }
    });
  });

  const res = mockRes();
  await zoneController.update({
    tenantId: 4,
    params: { id: '25' },
    auth: { role: 'admin' },
    body: { name: 'New Zone', customer_ids: [102, 103] }
  }, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  const unassign = txCalls.find(c => c.sql.includes('SET zone_id = NULL, area_zone = NULL'));
  assert.ok(unassign, 'must unassign unchecked customers');
  assert.deepEqual(unassign.params, [4, 25, [102, 103]]);

  const assign = txCalls.find(c => c.sql.includes('SET zone_id = $1, area_zone = $2'));
  assert.ok(assign, 'must assign checked customers');
  assert.deepEqual(assign.params, [25, 'New Zone', 4, [102, 103]]);
});

test('omitting customer_ids on zone update does NOT wipe existing customer assignments', async (t) => {
  const queryCalls = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    const s = String(sql);
    queryCalls.push({ sql: s, params });
    if (s.startsWith('SELECT * FROM public.zones WHERE id=$1 AND tenant_id=$2')) {
      return { rows: [{ id: 25, tenant_id: 4, pop_id: null, name: 'Old Zone', code: null, notes: null, is_active: true }] };
    }
    if (s.startsWith('UPDATE public.zones')) {
      return { rows: [{ id: 25, tenant_id: 4, pop_id: null, name: 'Renamed Zone', code: null, notes: null, is_active: true }] };
    }
    return { rows: [] };
  });

  const res = mockRes();
  await zoneController.update({
    tenantId: 4,
    params: { id: '25' },
    auth: { role: 'admin' },
    body: { name: 'Renamed Zone' }
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(queryCalls.some(c => c.sql.includes('UPDATE public.customers')), false, 'must not touch customers when customer_ids is omitted');
});

test('fail-closed tenant_id rejects assigning another tenant customer on create and update', async (t) => {
  t.mock.method(db, 'query', async (sql) => {
    if (String(sql).startsWith('SELECT * FROM public.zones WHERE id=$1 AND tenant_id=$2')) {
      return { rows: [{ id: 25, tenant_id: 4, pop_id: null, name: 'Zone A', code: null, notes: null, is_active: true }] };
    }
    return { rows: [] };
  });
  const updates = [];
  t.mock.method(db, 'withTransaction', async (fn) => {
    return fn({
      query: async (sql, params = []) => {
        const s = String(sql);
        if (s.startsWith('INSERT INTO public.zones')) return { rows: [{ id: 26, tenant_id: 4, name: 'Zone B' }] };
        if (s.startsWith('UPDATE public.zones')) return { rows: [{ id: 25, tenant_id: 4, name: 'Zone A' }] };
        if (s.includes('SELECT id FROM public.customers WHERE id = ANY')) {
          // Only 1 of 2 IDs belongs to tenant 4
          return { rows: [{ id: 101 }] };
        }
        if (s.includes('UPDATE public.customers')) updates.push({ s, params });
        return { rows: [] };
      }
    });
  });

  const resCreate = mockRes();
  await zoneController.create({ tenantId: 4, auth: { role: 'admin' }, body: { name: 'Zone B', customer_ids: [101, 999] } }, resCreate);
  assert.equal(resCreate.statusCode, 400);
  assert.equal(resCreate.payload.code, 'INVALID_CUSTOMER_IDS');

  const resUpdate = mockRes();
  await zoneController.update({ tenantId: 4, params: { id: '25' }, auth: { role: 'admin' }, body: { name: 'Zone A', customer_ids: [101, 999] } }, resUpdate);
  assert.equal(resUpdate.statusCode, 400);
  assert.equal(resUpdate.payload.code, 'INVALID_CUSTOMER_IDS');
  assert.equal(updates.length, 0, 'no customer rows updated when cross-tenant ID is present');
});

test('Zones & Areas modal UI exposes Select Customers section with search, filters, shortcuts, and customer_ids submit', () => {
  const ui = fs.readFileSync(path.join(root, 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  assert.match(ui, /id="fprZoneCustomersSection"/);
  assert.match(ui, /id="fprZoneCustomerSearch"/);
  assert.match(ui, /data-zone-cust-filter="all"/);
  assert.match(ui, /data-zone-cust-filter="unassigned"/);
  assert.match(ui, /data-zone-cust-filter="selected"/);
  assert.match(ui, /id="fprZoneCustomerSelectAllBtn"/);
  assert.match(ui, /id="fprZoneCustomerClearBtn"/);
  assert.match(ui, /id="fprZoneCustomerCountBadge"/);
  assert.match(ui, /\/zones\/assignable-customers/);
  assert.match(ui, /payload\.customer_ids/);
});
