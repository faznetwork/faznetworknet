'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');
const read=rel=>fs.readFileSync(path.join(__dirname,'..',rel),'utf8');

test('no includeSystem and no FAZ Main string in any frontend surface',()=>{
  for(const rel of ['public/js/admin-app.js','public/js/pop-reseller-admin.js','views/admin.ejs']){
    const src=read(rel);
    assert.doesNotMatch(src,/includeSystem/,rel);
    assert.doesNotMatch(src,/FAZ Main \(Direct\)/,rel);
  }
  assert.match(read('public/js/admin-app.js'),/Direct \(No POP\)/);
  assert.match(read('public/js/admin-app.js'),/value="direct">Direct Only/);
  assert.match(read('public/js/pop-reseller-admin.js'),/Direct \(No POP\)/);
  assert.match(read('public/js/pop-reseller-admin.js'),/value="direct">Direct Only/);
});

test('POP list and options always exclude the internal direct row',()=>{
  const src=read('controllers/popController.js');
  assert.doesNotMatch(src,/includeSystem/);
  assert.match(src,/NOT \(p\.reseller_id IS NULL AND p\.name='FAZ Main \(Direct\)'\)/);
  assert.match(src,/AND NOT \(p\.reseller_id IS NULL AND p\.name = 'FAZ Main \(Direct\)'\)/);
  assert.match(read('controllers/reportController.js'),/NOT \(p\.reseller_id IS NULL AND p\.name='FAZ Main \(Direct\)'\)/);
});

test('direct customer and zone save pop_id NULL, never auto-assign legacy row',()=>{
  const customer=read('controllers/customerController.js');
  assert.doesNotMatch(customer,/Canonical active POP/);
  assert.match(customer,/customer\.popId = selectedPop \? selectedPop\.id : null/);
  const zone=read('controllers/zoneController.js');
  assert.doesNotMatch(zone,/ZONE_POP_REQUIRED/);
  assert.doesNotMatch(read('services/customerImportService.js'),/directPop/);
});

test('Direct Only filter matches NULL and legacy direct rows everywhere',()=>{
  for(const rel of ['controllers/customerController.js','controllers/zoneController.js','controllers/reportController.js','controllers/broadcastController.js']){
    const src=read(rel);
    assert.match(src,/pop_id IS NULL OR .*FAZ Main \(Direct\)/,rel);
    assert.match(src,/'direct'|"direct"/,rel);
  }
});

test('pop_name normalized to Direct for null and legacy rows',()=>{
  for(const rel of ['controllers/customerController.js','controllers/zoneController.js','controllers/reportController.js']){
    assert.match(read(rel),/THEN 'Direct' ELSE/,rel);
  }
});

test('boot migration clears legacy direct references and never re-seeds',()=>{
  const init=read('db/init.js');
  assert.doesNotMatch(init,/INSERT INTO pops \(tenant_id, name[^\n]*\n\s*SELECT t\.id, 'FAZ Main/);
  assert.match(init,/SET pop_id=NULL/);
  assert.match(init,/DELETE FROM public\.pops p WHERE p\.reseller_id IS NULL AND p\.name='FAZ Main \(Direct\)'/);
  assert.match(init,/NOT EXISTS \(SELECT 1 FROM public\.customers c WHERE c\.pop_id=p\.id\)/);
  assert.doesNotMatch(read('services/saasTenantService.js'),/INSERT INTO pops/);
});

test('direct customer API normalizes pop_id null and UI selects Direct',()=>{
  const customer=read('controllers/customerController.js');
  assert.match(customer,/customer\.pop_id = null; customer\.pop_name = 'Direct'/);
  assert.match(customer,/THEN NULL ELSE c\.pop_id END AS pop_id/);
  const ui=read('public/js/admin-app.js');
  assert.doesNotMatch(ui,/Current assignment|Current Customer POP/);
  assert.match(ui,/Direct \(No POP\)/);
});

test('POP delete schema columns match real migration definitions',()=>{
  const remove=read('controllers/popController.js');
  // Real columns verified against local DB information_schema 2026-12-18:
  // batches(id,pop_id,tenant_id), items(batch_id,voucher_id), vouchers(id,status)
  assert.match(remove,/i\.batch_id = b\.id/);
  assert.match(remove,/v\.id = i\.voucher_id/);
  assert.match(remove,/UPDATE public\.reseller_voucher_batches SET pop_id = NULL WHERE pop_id = \$1/);
  assert.doesNotMatch(remove,/hotspot_voucher_id/);
  const init=read('db/init.js');
  assert.match(init,/DECLARE fk RECORD/);
  assert.match(init,/a\.attname IN \('pop_id', 'binding_id', 'package_id'\)/);
  assert.match(init,/DROP CONSTRAINT %I/);
  assert.match(remove,/error\.code \|\| ''/);
});
