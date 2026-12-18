'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const popController = require('../controllers/popController');

const root = path.join(__dirname, '..');

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

test('Create/Edit POP modal removes #fprPopVlan and separates PPPoE & Hotspot into independent service cards', () => {
  const ui = fs.readFileSync(path.join(root, 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  assert.doesNotMatch(ui, /id="fprPopVlan"/);
  assert.match(ui, /id="fprPppoeServiceCard"/);
  assert.match(ui, /id="fprHotspotServiceCard"/);
  assert.match(ui, /id="fprPppoeServiceBody"/);
  assert.match(ui, /id="fprHotspotServiceBody"/);
  assert.match(ui, /id="fprPppoeIfaceHint"/);
  assert.match(ui, /id="fprHotspotIfaceHint"/);
  assert.match(ui, /const syncPppoeServiceCard = function/);
  assert.match(ui, /const syncHotspotServiceCard = function/);
  assert.match(ui, /vlan_id: null/);
});

test('popController.remove dynamically detaches nullable FK references on public.pops and supports audit_logs with tenant_id', async (t) => {
  const txQueries = [];
  t.mock.method(db, 'withTransaction', async (fn) => {
    return fn({
      query: async (sql, params = []) => {
        const s = String(sql);
        txQueries.push({ sql: s, params });
        if (s.includes('FROM public.pops WHERE id=$1 AND tenant_id=$2 FOR UPDATE')) {
          return { rows: [{ id: 4, name: 'POP 4', reseller_id: 9, tenant_id: 2 }] };
        }
        if (s.includes('FROM public.reseller_voucher_batches b') && s.includes("COALESCE(v.status, '') <> 'deleted'")) {
          return { rows: [{ n: 0 }] };
        }
        if (s.includes("to_regclass('public.zones')")) return { rows: [{ available: true }] };
        if (s.includes("to_regclass('public.pop_hotspot_bindings')")) return { rows: [{ available: true }] };
        if (s.includes("to_regclass('public.pop_hotspot_packages')")) return { rows: [{ available: true }] };
        if (s.includes('FROM pg_constraint c') && s.includes("c.confrelid = 'public.pops'::regclass")) {
          return {
            rows: [
              { table_name: 'public.connection_requests', column_name: 'pop_id', is_not_null: false },
              { table_name: 'public.customers', column_name: 'pop_id', is_not_null: false }
            ]
          };
        }
        return { rows: [] };
      }
    });
  });

  const res = mockRes();
  await popController.remove({
    params: { id: '4' },
    tenantId: 2,
    session: { adminUser: 'admin' },
    auth: { role: 'super_admin', username: 'admin' },
    headers: {},
    ip: '127.0.0.1'
  }, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  const detachBindingIdx = txQueries.findIndex(q => q.sql.includes('UPDATE public.reseller_voucher_batches SET binding_id = NULL'));
  const deleteBindingIdx = txQueries.findIndex(q => q.sql.includes('DELETE FROM public.pop_hotspot_bindings WHERE pop_id=$1'));
  const detachPkgIdx = txQueries.findIndex(q => q.sql.includes('UPDATE public.reseller_voucher_batches SET package_id = NULL'));
  const deletePkgIdx = txQueries.findIndex(q => q.sql.includes('DELETE FROM public.pop_hotspot_packages WHERE pop_id=$1'));
  assert.ok(detachBindingIdx >= 0 && deleteBindingIdx > detachBindingIdx, 'must detach binding_id before deleting pop_hotspot_bindings');
  assert.ok(detachPkgIdx >= 0 && deletePkgIdx > detachPkgIdx, 'must detach package_id before deleting pop_hotspot_packages');
  assert.ok(txQueries.some(q => q.sql.includes('UPDATE public.connection_requests SET pop_id = NULL WHERE pop_id = $1') && q.params[0] === 4));
  assert.ok(txQueries.some(q => q.sql.includes('INSERT INTO audit_logs (tenant_id, customer_id, admin_id, action, details, ip_address)') && q.params[0] === 2));

  const initJs = fs.readFileSync(path.join(root, 'db', 'init.js'), 'utf8');
  assert.match(initJs, /ALTER TABLE public\.reseller_voucher_batches ALTER COLUMN binding_id DROP NOT NULL/);
  assert.match(initJs, /ALTER TABLE public\.reseller_voucher_batches ALTER COLUMN package_id DROP NOT NULL/);
  assert.match(initJs, /reseller_voucher_batches_binding_fk/);
  assert.match(initJs, /reseller_voucher_batches_package_fk/);
});

test('popController.fail includes safe pgCode/table/constraint diagnostics on 503 for super_admin only', async (t) => {
  t.mock.method(db, 'withTransaction', async () => {
    const err = new Error('foreign key violation');
    err.code = '23503';
    err.table = 'some_table';
    err.constraint = 'some_table_pop_id_fkey';
    throw err;
  });

  const superRes = mockRes();
  await popController.remove({
    params: { id: '4' },
    tenantId: 2,
    auth: { role: 'super_admin', username: 'admin' },
    headers: {},
    ip: '127.0.0.1'
  }, superRes);

  assert.equal(superRes.statusCode, 503);
  assert.equal(superRes.payload.pgCode, '23503');
  assert.equal(superRes.payload.table, 'some_table');
  assert.equal(superRes.payload.constraint, 'some_table_pop_id_fkey');

  const adminRes = mockRes();
  await popController.remove({
    params: { id: '4' },
    tenantId: 2,
    auth: { role: 'admin', username: 'admin' },
    headers: {},
    ip: '127.0.0.1'
  }, adminRes);

  assert.equal(adminRes.statusCode, 503);
  assert.equal(adminRes.payload.pgCode, undefined);
  assert.equal(adminRes.payload.table, undefined);
  assert.equal(adminRes.payload.constraint, undefined);
});
