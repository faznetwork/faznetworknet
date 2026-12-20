'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const db = require('../db');
const controller = require('../controllers/zoneController');

const root = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(root, p), 'utf8');
const target = { zone_id: 5, zone_name: 'Town', sub_zone_id: 8, sub_zone_name: 'North', pop_id: 12 };
const req = body => ({ tenantId: 7, params: { id: '5', subZoneId: '8' }, body });
const res = () => ({ statusCode: 200, status(n) { this.statusCode = n; return this; }, json(data) { this.body = data; return this; } });

test('both dedicated assignment routes are admin-only; missing tenant/invalid ids fail closed', async () => {
  const routes = read('routes/zoneRoutes.js');
  assert.match(routes, /router\.get\('\/:id\/sub-zones\/:subZoneId\/assignable-customers', requireRole\(\['super_admin', 'tenant_admin', 'admin'\]\)/);
  assert.match(routes, /router\.post\('\/:id\/sub-zones\/:subZoneId\/customers', requireRole\(\['super_admin', 'tenant_admin', 'admin'\]\)/);
  for (const handler of [controller.subZoneAssignableCustomers, controller.assignSubZoneCustomers]) {
    const response = res();
    await handler({ params: { id: '5', subZoneId: '8' } }, response);
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.code, 'TENANT_CONTEXT_REQUIRED');
  }
  for (const customer_ids of [[], null, [true], [1.2], ['-1'], Array(501).fill(1)]) {
    const response = res();
    await controller.assignSubZoneCustomers(req({ customer_ids }), response);
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.code, 'INVALID_CUSTOMER_IDS');
  }
});

test('picker query requires active target in tenant and eligible customers in same POP/zone', async t => {
  const calls = [];
  t.mock.method(db, 'query', async (sql, params) => {
    calls.push({ sql, params });
    return { rows: calls.length === 1 ? [target] : [{ id: 10 }] };
  });
  const response = res();
  await controller.subZoneAssignableCustomers(req(), response);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body.customers, [{ id: 10 }]);
  assert.deepEqual(calls[0].params, [7, 5, 8]);
  assert.match(calls[0].sql, /sz\.tenant_id=z\.tenant_id/);
  assert.match(calls[0].sql, /z\.is_active=TRUE AND sz\.is_active=TRUE/);
  assert.deepEqual(calls[1].params, [7, 5, 12]);
  assert.match(calls[1].sql, /c\.tenant_id=\$1/);
  assert.match(calls[1].sql, /c\.zone_id=\$2 OR c\.zone_id IS NULL/);
  assert.match(calls[1].sql, /c\.sub_zone_id IS NULL/);
  assert.match(calls[1].sql, /c\.pop_id IS NOT DISTINCT FROM \$3::integer/);
});

test('atomic assignment updates selected customers only, no POP or billing fields', async t => {
  const calls = [];
  t.mock.method(db, 'withTransaction', fn => fn({ query: async (sql, params) => {
    calls.push({ sql, params });
    return { rows: calls.length === 1 ? [target] : [{ id: 10 }, { id: 11 }] };
  } }));
  const response = res();
  await controller.assignSubZoneCustomers(req({ customer_ids: [10, '11', 10] }), response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.assigned_count, 2);
  assert.match(calls[0].sql, /FOR UPDATE OF z, sz/);
  assert.match(calls[1].sql, /FOR UPDATE OF c/);
  assert.deepEqual(calls[1].params, [7, 5, 12, 8, [10, 11]]);
  assert.match(calls[2].sql, /SET zone_id=\$1, area_zone=\$2, sub_zone_id=\$3, sub_zone=\$4, updated_at=NOW\(\)/);
  assert.match(calls[2].sql, /WHERE tenant_id=\$5 AND id=ANY\(\$6::bigint\[\]\)/);
  assert.deepEqual(calls[2].params, [5, 'Town', 8, 'North', 7, [10, 11]]);
});

test('foreign, archived, or moved customer in a batch rejects all writes, invalid sub-zone fails before selection', async t => {
  let validTarget = true, writes = 0;
  t.mock.method(db, 'withTransaction', fn => fn({ query: async sql => {
    if (/UPDATE public.customers/.test(sql)) { writes++; return { rows: [] }; }
    return { rows: /FROM public.zones/.test(sql) ? (validTarget ? [target] : []) : [{ id: 10 }] };
  } }));
  let response = res();
  await controller.assignSubZoneCustomers(req({ customer_ids: [10, 99] }), response);
  assert.equal(response.statusCode, 409);
  assert.equal(writes, 0);
  validTarget = false;
  response = res();
  await controller.assignSubZoneCustomers(req({ customer_ids: [10] }), response);
  assert.equal(response.statusCode, 404);
  assert.equal(writes, 0);
});

test('both views expose exact sub-zone actions, bulk POST is explicit, add link scope is restored', () => {
  const list = read('public/js/pop-reseller-admin.js'), canvas = read('public/js/zone-canvas.js');
  const app = read('public/js/admin-app.js'), ejs = read('views/admin.ejs');
  for (const ui of [list, canvas]) {
    assert.match(ui, /data-action="assign-sub-zone-customers"/);
    assert.match(ui, /\/admin\/customers\/add/);
    assert.match(ui, /\/admin\/customers\/all/);
    assert.match(ui, /sub_zone_id=/);
    assert.match(ui, /Assign Customers/);
    assert.match(ui, /Add New Customer/);
    assert.match(ui, /View Customers/);
  }
  assert.match(list, /form\.addEventListener\('submit', async event =>/);
  assert.match(list, /base \+ '\/customers', \{ method: 'POST', body: \{ customer_ids: Array\.from\(selected\) \}/);
  assert.match(app, /replace && url === '\/admin\/customers\/add' && customerAddCoverageScope\(\)/);
  assert.match(app, /form\.dataset\.coveragePrefill !== 'ready'/);
  assert.ok(ejs.indexOf('id="customerZoneSelect"') < ejs.indexOf('id="subZone"'));
  assert.ok(ejs.indexOf('id="subZone"') < ejs.indexOf('id="fullName"'));
  assert.equal((ejs.match(/id="subZone"/g) || []).length, 1);
});

test('prefill uses the requested active parent/child pair and fails closed on wrong or unavailable area', async () => {
  const app = read('public/js/admin-app.js');
  const source = app.slice(app.indexOf('function customerAddCoverageScope()'), app.indexOf('async function showAddCustomerForm() {', app.indexOf('function customerAddCoverageScope()')));
  const els = {
    customerAddCoverageNotice: {}, customerPopSelect: { value: '' },
    customerZoneSelect: { value: '' }, subZone: { value: '' }
  };
  const ctx = {
    URLSearchParams, window: { location: { pathname: '/admin/customers/add', search: '?zone_id=5&sub_zone_id=8' } },
    document: { getElementById: id => els[id] }, isCustomerAdmin: true,
    ensureCustomerZoneOptions: async () => [{ id: 5, name: 'Town', pop_id: 12, sub_zones: [{ id: 8, name: 'North' }] }],
    loadCustomerPopOptions: async pop => { els.customerPopSelect.value = pop; return true; },
    renderCustomerZoneOptions: (zone, pop, sub) => { els.customerZoneSelect.value = zone; els.subZone.value = sub; },
    bindCustomerZoneCascade: () => {}
  };
  vm.createContext(ctx);
  vm.runInContext(source + '\nthis.prefill = prefillAddCustomerCoverage; this.scope = customerAddCoverageScope;', ctx);
  const form = { dataset: {} };
  await ctx.prefill(ctx.scope(), form, 0);
  assert.equal(form.dataset.coveragePrefill, 'ready');
  assert.equal(els.customerPopSelect.value, '12');
  assert.equal(els.customerZoneSelect.value, '5');
  assert.equal(els.subZone.value, '8');
  ctx.window.location.search = '?zone_id=5&sub_zone_id=9';
  await ctx.prefill(ctx.scope(), form, 0);
  assert.equal(form.dataset.coveragePrefill, 'failed');
  assert.match(els.customerAddCoverageNotice.textContent, /no longer available/);
});
