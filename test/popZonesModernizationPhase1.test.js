'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const tenantContext = require('../services/tenantContext');
const { TENANT_SCOPED_TABLES } = require('../services/tenantSqlScope');
const zoneController = require('../controllers/zoneController');
const popController = require('../controllers/popController');
const reportController = require('../controllers/reportController');
const broadcastController = require('../controllers/broadcastController');
const customerController = require('../controllers/customerController');
const resellerPortalController = require('../controllers/resellerPortalController');
const resellerAuthController = require('../controllers/resellerAuthController');
const resellerFinanceService = require('../services/resellerFinanceService');
const resellerHotspotCatalogService = require('../services/resellerHotspotCatalogService');
const glService = require('../services/glService');
const { requireCustomerOwnership } = require('../middleware/tenantScope');

function resMock() {
  return {
    statusCode: 200,
    headers: {},
    payload: null,
    set(k, v) { this.headers[k] = v; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; }
  };
}

const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

// =============================================================================
// PART 1: Zones / Areas, Modern POP Management & Strict Per-POP Overview
// =============================================================================

test('Part 1: zones table is registered in TENANT_SCOPED_TABLES and migration/schema/init exist', () => {
  assert.ok(TENANT_SCOPED_TABLES.has('zones'), 'zones must be tenant-scoped');
  const migration = read('db/migrations/20261218_zones_and_pop_modernization.sql');
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public\.zones/i);
  assert.match(migration, /uq_zones_tenant_lower_name/i);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS pop_type/i);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS olt_id/i);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS zone_id/i);
  assert.match(migration, /ALTER COLUMN ip_pool DROP NOT NULL/i);
  assert.match(migration, /ALTER COLUMN hotspot_server SET DEFAULT 'all'/i);
  const init = read('db/init.js');
  assert.ok(init.includes('syncZonesAndPopModernization'));
});

test('Part 1: Zone CRUD enforces tenant isolation, parent POP filter, and blocks hard delete when customers exist', async (t) => {
  const calls = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes('FROM public.zones z')) {
      return { rows: [{ id: 10, tenant_id: 2, pop_id: 5, name: 'Sector 10', code: 'S10', is_active: true, pop_name: 'Uttara POP', customer_count: 3 }] };
    }
    if (sql.includes('SELECT id, name FROM public.pops WHERE id=$1 AND tenant_id=$2')) {
      return { rows: [{ id: 5, name: 'Uttara POP' }] };
    }
    if (sql.startsWith('INSERT INTO public.zones')) {
      return { rows: [{ id: 11, tenant_id: 2, pop_id: 5, name: 'Sector 11', code: 'S11', notes: null, is_active: true }] };
    }
    if (sql.includes('SELECT id, name, is_active FROM public.zones WHERE id=$1 AND tenant_id=$2')) {
      return { rows: [{ id: 10, name: 'Sector 10', is_active: true }] };
    }
    if (sql.includes('SELECT COUNT(*)::int AS n FROM public.customers WHERE zone_id=$1 AND tenant_id=$2')) {
      return { rows: [{ n: 3 }] };
    }
    if (sql.startsWith('UPDATE public.zones SET is_active=FALSE')) {
      return { rows: [{ id: 10, name: 'Sector 10', is_active: false }] };
    }
    return { rows: [] };
  });

  // Fail-closed when tenant context is missing
  const resNoTenant = resMock();
  await zoneController.list({ query: {}, auth: { role: 'admin' } }, resNoTenant);
  assert.equal(resNoTenant.statusCode, 400);

  // List with pop_id filter under tenant 2
  const resList = resMock();
  await tenantContext.run(2, () => zoneController.list({ tenantId: 2, query: { pop_id: '5' }, auth: { role: 'admin' } }, resList));
  assert.equal(resList.statusCode, 200);
  assert.equal(resList.payload.zones.length, 1);
  assert.ok(calls.some(c => c.sql.includes('z.tenant_id=$1') && c.sql.includes('z.pop_id=$2') && c.params[0] === 2 && c.params[1] === 5));

  // Create zone under tenant 2
  const resCreate = resMock();
  await tenantContext.run(2, () => zoneController.create({ tenantId: 2, body: { name: 'Sector 11', pop_id: 5, code: 'S11' }, auth: { role: 'admin' } }, resCreate));
  assert.equal(resCreate.statusCode, 201);
  assert.equal(resCreate.payload.zone.name, 'Sector 11');

  // Hard delete blocked (409 ZONE_IN_USE) when customers exist
  const resDeleteBlocked = resMock();
  await tenantContext.run(2, () => zoneController.remove({ tenantId: 2, params: { id: '10' }, query: {}, body: {}, auth: { role: 'admin' } }, resDeleteBlocked));
  assert.equal(resDeleteBlocked.statusCode, 409);
  assert.equal(resDeleteBlocked.payload.code, 'ZONE_IN_USE');

  // Archive fallback succeeds cleanly when ?archive=1 is passed
  const resArchive = resMock();
  await tenantContext.run(2, () => zoneController.remove({ tenantId: 2, params: { id: '10' }, query: { archive: '1' }, body: {}, auth: { role: 'admin' } }, resArchive));
  assert.equal(resArchive.statusCode, 200);
  assert.equal(resArchive.payload.archived, true);
});

test('Part 1: GET /api/pops returns ALL tenant POPs (Own, Unassigned, Reseller) and excludes soft-deleted resellers', async (t) => {
  const calls = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    calls.push({ sql, params });
    if (sql.includes('to_regclass')) return { rows: [{ available: true }] };
    return {
      rows: [
        { id: 1, name: 'FAZ Main (Direct)', pop_type: 'own', reseller_id: null, customer_count: 10 },
        { id: 2, name: 'Uttara Own POP', pop_type: 'own', reseller_id: null, customer_count: 5 },
        { id: 3, name: 'Mirpur Reseller POP', pop_type: 'reseller', reseller_id: 9, customer_count: 8 }
      ]
    };
  });

  const res = resMock();
  await popController.list({ auth: { role: 'super_admin' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.pops.length, 3);
  const sql = calls[1].sql;
  assert.match(sql, /\(p\.reseller_id IS NULL OR r\.id IS NOT NULL\)/);
  assert.doesNotMatch(sql, /p\.name='FAZ Main \(Direct\)'/);
});

test('Part 1: GET /api/pops/:id/overview scopes customers strictly to that POP and tenant', async (t) => {
  const queries = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    queries.push({ sql, params });
    if (sql.includes('FROM public.pops p')) {
      return { rows: [{ id: 7, name: 'Uttara POP', pop_type: 'own', status: 'active', olt_name: 'OLT-1' }] };
    }
    if (sql.includes('FROM public.zones z')) {
      return { rows: [{ id: 21, pop_id: 7, name: 'Sector 10', is_active: true, customer_count: 2 }] };
    }
    if (sql.includes('FROM public.customers c')) {
      return {
        rows: [
          { id: 101, full_name: 'Alice', username: 'alice01', pop_id: 7, zone_id: 21, zone_name: 'Sector 10', is_online: true, billing_status: 'paid', expiration_date: '2099-12-31' },
          { id: 102, full_name: 'Bob', username: 'bob01', pop_id: 7, zone_id: 21, zone_name: 'Sector 10', is_online: false, billing_status: 'expired', expiration_date: '2020-01-01' }
        ]
      };
    }
    return { rows: [] };
  });

  const res = resMock();
  await tenantContext.run(3, () => popController.overview({ tenantId: 3, params: { id: '7' }, auth: { role: 'tenant_admin' } }, res));
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.pop.id, 7);
  assert.equal(res.payload.customers.length, 2);
  assert.equal(res.payload.stats.total_customers, 2);
  assert.equal(res.payload.stats.online_count, 1);
  assert.equal(res.payload.stats.expired_count, 1);
  const custQuery = queries.find(q => q.sql.includes('FROM public.customers c'));
  assert.ok(custQuery, 'must query customers');
  assert.match(custQuery.sql, /WHERE c\.pop_id=\$1 AND c\.tenant_id=\$2/);
  assert.deepEqual(custQuery.params, [7, 3]);
});

test('Part 1: Shared-router Hotspot binding allows null ip_pool and defaults hotspot_server to all', async (t) => {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql.startsWith('INSERT INTO public.pops')) return { rows: [{ id: 44 }] };
      if (sql.startsWith('SELECT p.id,p.reseller_id')) return { rows: [{ id: 44, name: 'Shared HS POP', hotspot_enabled: true, hotspot_server: 'all', hotspot_ip_pool: null }] };
      return { rows: [] };
    }
  };
  t.mock.method(db, 'withTransaction', async cb => cb(client));
  t.mock.method(db, 'query', async (sql) => {
    if (String(sql).includes('router_devices') || String(sql).includes('network_devices')) return { rows: [{ id: 1 }] };
    return { rows: [] };
  });
  const res = resMock();
  await popController.create({ tenantId: 1, body: { name: 'Shared HS POP', hotspot_enabled: true, router_id: 2, olt_id: 3 } }, res);
  assert.equal(res.statusCode, 201);
  const upsert = calls.find(c => c.sql.includes('INSERT INTO public.pop_hotspot_bindings'));
  assert.ok(upsert);
  assert.equal(upsert.values[2], 'all');
  assert.equal(upsert.values[5], null);

  // Catalog marks POP issuanceReady=true even when ip_pool is null
  t.mock.method(db, 'withTransaction', async cb => cb({
    async query(sql) {
      if (sql.includes('FROM public.reseller_billing_accounts')) return { rows: [{ id: 1, billing_mode: 'prepaid', wallet_balance: '100', receivable_balance: '0', credit_limit: '0', currency: 'BDT', account_status: 'active' }] };
      if (sql.includes('FROM public.pops p')) return { rows: [{ id: 44, name: 'Shared HS POP', status: 'active', reseller_id: 5 }] };
      if (sql.includes('FROM public.pop_hotspot_bindings')) return { rows: [{ id: 1, pop_id: 44, status: 'active', ip_pool: null }] };
      if (sql.includes('FROM public.pop_hotspot_packages')) return { rows: [] };
      return { rows: [] };
    }
  }));
  const catalog = await resellerHotspotCatalogService.getCatalog(5);
  assert.equal(catalog.pops[0].issuanceReady, true);
  assert.equal(catalog.pops[0].readinessReason, null);
});

test('Part 1: Collection report and Broadcast audience filter cleanly by popId and zoneId', async () => {
  const q = reportController.buildCollectionQueries({ tenantId: 1, popId: 7, zoneId: 12 });
  assert.match(q.rowsSql, /c\.pop_id = \$2/);
  assert.match(q.rowsSql, /COALESCE\(c\.zone_id, hv\.zone_id\) = \$3/);
  assert.deepEqual(q.params, [1, 7, 12]);

  const executed = [];
  await broadcastController.queryAudience('pppoe', { popId: 7, zoneId: 12 }, async (sql, params) => {
    executed.push({ sql, params });
    return { rows: [] };
  });
  assert.equal(executed.length, 1);
  assert.match(executed[0].sql, /AND pop_id=\$1/);
  assert.match(executed[0].sql, /AND zone_id=\$2/);
  assert.deepEqual(executed[0].params, [7, 12]);
});

test('Part 1: Modern POP & Zone UI removes legacy dark KPIs/16-col table/window.prompt/console.log and uses lazy advanced loading', () => {
  const ui = read('public/js/pop-reseller-admin.js');
  assert.ok(!ui.includes('window.prompt('), 'zero window.prompt() allowed');
  assert.ok(!ui.includes('console.log('), 'zero production console.log banners allowed');
  assert.ok(!ui.includes('min-width:1440px'), 'old 16-col horizontal scroll table must be removed');
  assert.ok(!ui.includes('fpr-metric--issued'), 'old 11 dark KPI cards must be removed');
  assert.ok(ui.includes('fpr-kpis'), '4 compact modern KPI cards present');
  assert.ok(ui.includes('POP Management'), 'POP Management heading present');
  assert.ok(ui.includes('Zones &amp; Areas'), 'standalone Zones & Areas present');
  assert.ok(ui.includes('Reseller POP'), 'Reseller pill present');
  assert.ok(ui.includes('fprPopAdvancedCollapse'), 'Network & Hardware section present');
  assert.ok(ui.includes('collapse show mt-2'), 'Network & Hardware is expanded by default');
  assert.ok(ui.includes('fprPopDetailDrawer'), 'POP detail drawer present');
  assert.ok(ui.includes('FazDirtySave.attach') && ui.includes('FazDirtySave.runAction'), 'FazDirtySave wired');

  const adminEjs = read('views/admin.ejs');
  const shellOpen = read('views/partials/admin-shell-open.ejs');
  assert.ok(adminEjs.includes('POP Management'), 'sidebar updated in admin.ejs');
  assert.ok(shellOpen.includes('POP Management'), 'sidebar parity in admin-shell-open.ejs');
  assert.ok(adminEjs.includes('id="customerZoneSelect"') && adminEjs.includes('id="customerQuickAddZoneBtn"'));
  assert.ok(adminEjs.includes('id="broadcastZoneFilter"'));
});

// =============================================================================
// PART 2: All 4 Proven GL / Accounting Bug Fixes
// =============================================================================

test('Part 2 GL Fix #1 & #2 & #3: glService entries post exact balanced DR/CR for reseller PPPoE create/renewal and postpaid settlement', () => {
  // Postpaid receivable settlement must CR 1100 Accounts Receivable (NOT 2300)
  const settle = glService.resellerReceivableSettlementEntry({ tenantId: 1, sourceId: 'reseller-ledger:99', amount: 5000, channel: 'bank' });
  assert.deepEqual(settle.lines, [
    { code: '1020', debitCents: 500000 },
    { code: '1100', creditCents: 500000 }
  ]);
  assert.equal(settle.sourceType, 'reseller_settlement');

  // Prepaid PPPoE reseller charge: DR 2300 / CR 4000
  const prepaid = glService.resellerPppoeChargeEntry({ tenantId: 1, sourceId: 'reseller-customer-initial:12', amount: 1000, billingMode: 'prepaid' });
  assert.deepEqual(prepaid.lines, [
    { code: '2300', debitCents: 100000 },
    { code: '4000', creditCents: 100000 }
  ]);

  // Postpaid PPPoE reseller charge: DR 1100 / CR 4000
  const postpaid = glService.resellerPppoeChargeEntry({ tenantId: 1, sourceId: 'trx:CASH-RESELLER-k1', amount: 1000, billingMode: 'postpaid' });
  assert.deepEqual(postpaid.lines, [
    { code: '1100', debitCents: 100000 },
    { code: '4000', creditCents: 100000 }
  ]);

  // Verify customerController createCustomer never calls gl.paymentEntry({ channel: "cash" }) for resellers
  const customerSrc = read('controllers/customerController.js');
  assert.ok(customerSrc.includes('if (isReseller && Number(creation.resellerWholesaleCharge || 0) > 0 && createTenantId)'));
  assert.ok(customerSrc.includes('gl.resellerPppoeChargeEntry'));
  assert.ok(customerSrc.includes('else if (!isReseller && String(customer.billingStatus || "").toLowerCase() === "paid"'));

  // Verify resellerFinanceService.receivableSettlement uses resellerReceivableSettlementEntry
  const financeSrc = read('services/resellerFinanceService.js');
  const settleIdx = financeSrc.indexOf('async function receivableSettlement');
  const creditIdx = financeSrc.indexOf('async function updateCreditLimit', settleIdx);
  assert.match(financeSrc.slice(settleIdx, creditIdx), /return postStandalone\(input, 'postpaid'\)/);
  assert.ok(financeSrc.includes("mode === 'prepaid' ? gl.resellerTopupEntry : gl.resellerReceivableSettlementEntry"));
  assert.ok(!financeSrc.slice(settleIdx, creditIdx).includes('gl.resellerTopupEntry'));
});

test('Part 2 GL Fix #2 & #4: Reseller PPPoE renewal selects c.tenant_id, uses postpaid DR 1100, and resets fup_baseline_bytes', () => {
  const portalSrc = read('controllers/resellerPortalController.js');
  const renewStart = portalSrc.indexOf('async function renewCustomer');
  const renewEnd = portalSrc.indexOf('async function liveSession', renewStart);
  const renewBlock = portalSrc.slice(renewStart, renewEnd);
  assert.ok(renewBlock.includes('SELECT c.id,c.tenant_id,'), 'renewal query must select c.tenant_id');
  assert.ok(renewBlock.includes('gl.resellerPppoeChargeEntry'), 'renewal must dispatch prepaid 2300 / postpaid 1100 via resellerPppoeChargeEntry');
  assert.ok(renewBlock.includes('fup_baseline_bytes=0,fup_baseline_cycle_start=NULL'), 'renewal must reset FUP baseline columns');
});

// =============================================================================
// PART 3: All 4 Isolation & Privacy Leak Fixes
// =============================================================================

test('Part 3 Privacy Fix #1: Uniform 404 anti-enumeration in tenantScope and resellerPortalController', async (t) => {
  let queryCount = 0;
  t.mock.method(db, 'query', async () => {
    queryCount++;
    return { rows: [] };
  });

  // tenantScope default (API) returns 404 with only ONE scoped query (no second unscoped lookup)
  const guard = requireCustomerOwnership();
  const res1 = resMock();
  await guard({ tenantId: 1, tenantScope: { global: false, role: 'reseller', resellerId: 5, popIds: [10] }, params: { id: 'foreign_user' } }, res1, () => {});
  assert.equal(res1.statusCode, 404);
  assert.equal(res1.payload.message, 'Customer not found.');
  assert.equal(queryCount, 1, 'must NOT issue a second unscoped existence query');

  // resellerPortalController.getCustomer / paymentHistory / updateCustomerPassword all return 404 with 1 query
  for (const fn of ['getCustomer', 'paymentHistory', 'updateCustomerPassword']) {
    queryCount = 0;
    const res = resMock();
    await resellerPortalController[fn]({
      params: { id: 'foreign_user' },
      body: { new_password: 'NewPassword123!' },
      auth: { role: 'reseller', resellerId: 5 },
      tenantScope: { global: false, role: 'reseller', resellerId: 5, popIds: [10] }
    }, res);
    assert.equal(res.statusCode, 404, fn + ' must return uniform 404');
    assert.equal(queryCount, 1, fn + ' must not issue second unscoped existence query');
  }
});

test('Part 3 Privacy Fix #2: Foreign duplicate phone/username is masked for resellers (no foreign full_name/username leak)', () => {
  const customerSrc = read('controllers/customerController.js');
  assert.ok(customerSrc.includes('isForeignDuplicateForReseller'), 'must detect foreign duplicates for resellers');
  assert.ok(customerSrc.includes('This phone number or username is already registered.'), 'must return generic masked error');
});

test('Part 3 Privacy Fix #3: Reseller OLT list is strictly scoped to OLTs linked to that reseller POPs', async (t) => {
  const calls = [];
  t.mock.method(db, 'query', async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [{ id: 8, name: 'POP-7 OLT' }] };
  });
  const res = resMock();
  await tenantContext.run(2, () => resellerPortalController.oltDevices({ tenantId: 2, auth: { role: 'reseller', resellerId: 9 } }, res));
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.devices.length, 1);
  assert.match(calls[0].sql, /INNER JOIN public\.pops p/i);
  assert.match(calls[0].sql, /olt_id/i);
  assert.match(calls[0].sql, /p\.reseller_id = \$1/i);
  assert.deepEqual(calls[0].params, [9, 2]);
});

test('Part 3 Privacy Fix #4: Auth session hardening (no LOCK TABLE, fail-closed tenantId, preserved session tenantId) & MikroTik comment tag', async () => {
  const authSrc = read('controllers/resellerAuthController.js');
  assert.ok(!authSrc.includes('LOCK TABLE customers'), 'must remove table-wide LOCK TABLE customers');
  assert.ok(!authSrc.includes('req.tenantId || 1'), 'login must not coerce missing tenantId to 1');
  assert.ok(authSrc.includes('preservedTenantId') && authSrc.includes('req.session.tenantId = preservedTenantId'), 'changePassword must preserve session.tenantId');

  // Login fails closed when tenantId is absent
  const resLogin = resMock();
  await resellerAuthController.login({ body: { email: 'a@b.com', password: 'Password123!' } }, resLogin);
  assert.equal(resLogin.statusCode, 400);

  // MikroTik comment preserves EXP-only format by default and appends FAZ|POP|RESELLER tag when metadata is passed
  assert.equal(customerController.buildExpirationComment('John', '01700000000', '2027-05-01', ''), 'EXP: 2027-05-01');
  assert.equal(
    customerController.buildExpirationComment('John', '01700000000', '2027-05-01', '', { popName: 'Mirpur POP', resellerId: 42 }),
    'EXP: 2027-05-01 | FAZ|POP=Mirpur POP|RESELLER=42'
  );
  assert.equal(
    customerController.buildExpirationComment('John', '01700000000', '2027-05-01', '', { popName: 'Uttara Own POP', resellerId: null }),
    'EXP: 2027-05-01 | FAZ|POP=Uttara Own POP'
  );
});
