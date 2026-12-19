'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const zoneController = require('../controllers/zoneController');
const resellerPortalController = require('../controllers/resellerPortalController');

function mkRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  };
}

test('zoneController.list and resellerPortalController.listZones include tenant-scoped sub_zones', async () => {
  const origQuery = db.query;
  db.query = async (sql, params) => {
    if (/FROM public\.zones z/i.test(sql)) {
      return { rows: [{ id: 10, tenant_id: 2, pop_id: 3, name: 'Atwari', is_active: true, customer_count: 2 }] };
    }
    if (/FROM public\.sub_zones sz/i.test(sql)) {
      assert.equal(params[0], 2);
      return {
        rows: [
          { id: 101, zone_id: 10, name: 'Uttarpara', is_active: true, customer_count: 1 },
          { id: 102, zone_id: 10, name: 'Collegepara', is_active: true, customer_count: 1 }
        ]
      };
    }
    return { rows: [] };
  };
  try {
    const res = mkRes();
    await zoneController.list({ tenantId: 2, query: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.zones[0].sub_zones.length, 2);
    assert.deepEqual(res.body.zones[0].sub_zones.map(s => s.name), ['Uttarpara', 'Collegepara']);

    const rRes = mkRes();
    await resellerPortalController.listZones({
      tenantId: 2,
      auth: { role: 'reseller', resellerId: 4 },
      tenantScope: { popIds: [3] },
      query: {}
    }, rRes);
    assert.equal(rRes.statusCode, 200);
    assert.equal(rRes.body.zones[0].sub_zones.length, 2);
  } finally {
    db.query = origQuery;
  }
});

test('sub-zone CRUD enforces tenant_id isolation, syncs rename, and nullifies customer sub_zone_id on delete', async () => {
  const origQuery = db.query;
  const origWithTx = db.withTransaction;
  const txCalls = [];
  db.withTransaction = async (fn) => fn({
    query: async (sql, params) => {
      txCalls.push({ sql, params });
      if (/UPDATE public\.sub_zones SET/i.test(sql)) {
        return { rows: [{ id: 101, zone_id: 10, name: 'Bazarpara', is_active: true }] };
      }
      return { rows: [] };
    }
  });
  db.query = async (sql, params) => {
    if (/SELECT id FROM public\.zones WHERE id=\$1 AND tenant_id=\$2/i.test(sql)) {
      return Number(params[1]) === 2 ? { rows: [{ id: 10 }] } : { rows: [] };
    }
    if (/INSERT INTO public\.sub_zones/i.test(sql)) {
      return { rows: [{ id: 103, zone_id: 10, name: params[2], is_active: true }] };
    }
    if (/SELECT id, zone_id, name, is_active FROM public\.sub_zones/i.test(sql)) {
      return Number(params[2]) === 2 ? { rows: [{ id: 101, zone_id: 10, name: 'Uttarpara', is_active: true }] } : { rows: [] };
    }
    if (/SELECT id, name FROM public\.sub_zones/i.test(sql)) {
      return Number(params[2]) === 2 ? { rows: [{ id: 101, name: 'Uttarpara' }] } : { rows: [] };
    }
    return { rows: [] };
  };

  try {
    const noTenant = mkRes();
    await zoneController.createSubZone({ params: { id: '10' }, body: { name: 'NewPara' } }, noTenant);
    assert.equal(noTenant.statusCode, 400);

    const crossTenant = mkRes();
    await zoneController.createSubZone({ tenantId: 1, params: { id: '10' }, body: { name: 'NewPara' } }, crossTenant);
    assert.equal(crossTenant.statusCode, 404);

    const created = mkRes();
    await zoneController.createSubZone({ tenantId: 2, params: { id: '10' }, body: { name: 'Bazarpara' } }, created);
    assert.equal(created.statusCode, 201);
    assert.equal(created.body.sub_zone.name, 'Bazarpara');

    const renamed = mkRes();
    await zoneController.updateSubZone({ tenantId: 2, params: { id: '10', subZoneId: '101' }, body: { name: 'Bazarpara' } }, renamed);
    assert.equal(renamed.statusCode, 200);
    assert.ok(txCalls.some(c => /UPDATE public\.customers SET sub_zone=\$1/i.test(c.sql)));

    txCalls.length = 0;
    const deleted = mkRes();
    await zoneController.removeSubZone({ tenantId: 2, params: { id: '10', subZoneId: '101' } }, deleted);
    assert.equal(deleted.statusCode, 200);
    assert.ok(txCalls.some(c => /UPDATE public\.customers SET sub_zone_id=NULL/i.test(c.sql)));
    assert.ok(txCalls.some(c => /DELETE FROM public\.sub_zones/i.test(c.sql)));
  } finally {
    db.query = origQuery;
    db.withTransaction = origWithTx;
  }
});

test('cascading Zone -> Sub-Zone UI controls are wired across admin, customer 360, reseller, and ONT views', () => {
  const adminEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8');
  const profileEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'customer-profile.ejs'), 'utf8');
  const resellerEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'reseller-customers.ejs'), 'utf8');
  const adminApp = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin-app.js'), 'utf8');
  const popAdmin = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  const resellerJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'reseller-customers.js'), 'utf8');

  assert.ok(adminEjs.includes('<select class="form-select" id="subZone">'));
  assert.ok(adminEjs.includes('<select id="cpSubZone" class="form-select">'));
  assert.ok(profileEjs.includes('<select name="sub_zone_id" id="eSubZone" class="form-select">'));
  assert.ok(resellerEjs.includes('id="newCustomerSubZone"'));
  assert.ok(adminApp.includes('function renderSubZoneSelectOptions('));
  assert.ok(adminApp.includes('id="ontFilterSubZone"'));
  assert.ok(popAdmin.includes('data-action="toggle-add-sub-zone"'));
  assert.ok(popAdmin.includes('data-action="save-sub-zone"'));
  assert.ok(popAdmin.includes('data-action="delete-sub-zone"'));
  assert.ok(resellerJs.includes('renderSubZoneOptions'));
});
