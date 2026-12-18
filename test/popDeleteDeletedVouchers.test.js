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

test('db/init.js idempotently migrates reseller_voucher_batches.pop_id to nullable ON DELETE SET NULL', () => {
  const initJs = fs.readFileSync(path.join(root, 'db', 'init.js'), 'utf8');
  assert.match(initJs, /ALTER TABLE public\.reseller_voucher_batches ALTER COLUMN pop_id DROP NOT NULL/);
  assert.match(initJs, /reseller_voucher_batches_pop_fk/);
  assert.match(initJs, /FOREIGN KEY \(pop_id\) REFERENCES public\.pops\(id\) ON DELETE SET NULL/);
});

test('DELETE /api/pops/:id succeeds when all linked vouchers are status=deleted, detaches batches with pop_id=NULL, and preserves history', async (t) => {
  const txQueries = [];
  t.mock.method(db, 'withTransaction', async (fn) => {
    return fn({
      query: async (sql, params = []) => {
        const s = String(sql);
        txQueries.push({ sql: s, params });
        if (s.includes('FROM public.pops WHERE id=$1 AND tenant_id=$2 FOR UPDATE')) {
          return { rows: [{ id: 4, name: 'Test POP', reseller_id: 9, tenant_id: 2 }] };
        }
        if (s.includes('FROM public.reseller_voucher_batches b') && s.includes("COALESCE(v.status, '') <> 'deleted'")) {
          return { rows: [{ n: 0 }] };
        }
        if (s.startsWith('UPDATE customers SET pop_id = NULL')) {
          return { rows: [] };
        }
        if (s.includes("to_regclass('public.pop_hotspot_bindings')")) {
          return { rows: [{ available: true }] };
        }
        if (s.includes("to_regclass('public.pop_hotspot_packages')")) {
          return { rows: [{ available: true }] };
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
    auth: { role: 'admin', username: 'admin' },
    headers: {},
    ip: '127.0.0.1'
  }, res);

  assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
  assert.equal(res.payload.success, true);

  const detach = txQueries.find(q => q.sql.includes('UPDATE public.reseller_voucher_batches SET pop_id = NULL WHERE pop_id = $1'));
  assert.ok(detach, 'must detach reseller_voucher_batches with pop_id = NULL');
  assert.deepEqual(detach.params, [4]);

  const popDelete = txQueries.find(q => q.sql.includes('DELETE FROM public.pops WHERE id=$1 AND tenant_id=$2'));
  assert.ok(popDelete, 'must delete the POP after detaching batches');
  assert.deepEqual(popDelete.params, [4, 2]);

  assert.equal(txQueries.some(q => /DELETE FROM\s+(public\.)?(hotspot_vouchers|reseller_voucher_batches|reseller_voucher_issuance_items|reseller_ledger_entries)/i.test(q.sql)), false, 'must never hard-delete voucher, batch, or ledger history');
});

test('DELETE /api/pops/:id returns 409 when any linked voucher is non-deleted', async (t) => {
  const txQueries = [];
  t.mock.method(db, 'withTransaction', async (fn) => {
    return fn({
      query: async (sql, params = []) => {
        const s = String(sql);
        txQueries.push({ sql: s, params });
        if (s.includes('FROM public.pops WHERE id=$1 AND tenant_id=$2 FOR UPDATE')) {
          return { rows: [{ id: 4, name: 'Test POP', reseller_id: 9, tenant_id: 2 }] };
        }
        if (s.includes('FROM public.reseller_voucher_batches b') && s.includes("COALESCE(v.status, '') <> 'deleted'")) {
          return { rows: [{ n: 3 }] };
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
    auth: { role: 'admin', username: 'admin' },
    headers: {},
    ip: '127.0.0.1'
  }, res);

  assert.equal(res.statusCode, 409);
  assert.equal(res.payload.code, 'POP_DELETE_BLOCKED_ACTIVE_VOUCHERS');
  assert.match(res.payload.message, /still has active or unused vouchers/i);
  assert.equal(txQueries.some(q => q.sql.includes('DELETE FROM public.pops')), false);
});

test('pop-reseller-admin.js clears previous [data-fpr-action-alert] before inserting action error banner', () => {
  const ui = fs.readFileSync(path.join(root, 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  assert.match(ui, /section\.querySelectorAll\('\[data-fpr-action-alert\]'\)\.forEach/);
  assert.match(ui, /<div data-fpr-action-alert="1">/);
});

test('remove(): tenant check inside try, zones detach guarded without catch-poisoning tx', () => {
  const src = fs.readFileSync(path.join(root, 'controllers', 'popController.js'), 'utf8');
  const removeSrc = src.slice(src.indexOf('async function remove'));
  assert.ok(removeSrc.indexOf('try {') < removeSrc.indexOf('requireTenantId(req)'), 'requireTenantId must be inside try');
  assert.match(removeSrc, /to_regclass\('public\.zones'\)/);
  assert.doesNotMatch(removeSrc, /UPDATE public\.zones SET pop_id = NULL WHERE pop_id = \$1', \[id\]\)\.catch/);
});
