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
