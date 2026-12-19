'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
function recorder(){return{statusCode:200,body:null,status(c){this.statusCode=c;return this;},json(b){this.body=b;return this;}};}
function load(rel, handler){
  const file=path.join(root,rel); const original=Module._load; const calls=[];
  const db={async query(sql,params){calls.push({sql:String(sql),params});return handler(String(sql),params);},
    async withTransaction(fn){return fn({query:db.query});}};
  delete require.cache[file];
  Module._load=function(req,parent,isMain){
    if(parent&&parent.filename===file&&req==='../db')return db;
    return original.call(this,req,parent,isMain);
  };
  try{return{controller:require(file),calls};}finally{Module._load=original;}
}

test('overview uses real schema columns management_ip and address', async () => {
  const src=read('controllers/popController.js');
  assert.doesNotMatch(src,/olt\.ip_address|s\.ip_address/);
  assert.match(src,/host\(olt\.management_ip\) AS olt_ip/);
  assert.match(src,/s\.address AS session_ip/);
  // schema-column regression: columns referenced must exist in schema.sql
  const schema=read('db/schema.sql');
  assert.match(schema,/management_ip INET/);
  assert.match(schema,/CREATE TABLE IF NOT EXISTS pppoe_live_sessions \([\s\S]{0,200}address VARCHAR\(64\)/);
  const {controller,calls}=load('controllers/popController.js',(sql)=>{
    if(/FROM public\.pops p/.test(sql))return{rows:[{id:1,name:'FAZ Main (Direct)'}]};
    if(/FROM public\.zones/.test(sql))return{rows:[]};
    return{rows:[{id:9,username:'u1',status:'active',billing_status:'unpaid',expiration_date:'2999-01-01',is_online:true}]};
  });
  const res=recorder();
  await controller.overview({tenantId:1,params:{id:'1'},auth:{role:'admin'}},res);
  assert.equal(res.statusCode,200,JSON.stringify(res.body));
  assert.equal(res.body.stats.expired_count,0,'unpaid but not expired date must not count expired');
  assert.ok(calls.some(c=>/received_at >= NOW\(\) - INTERVAL '3 minutes'/.test(c.sql)));
});

test('list counts: active total, 3-min online, genuine expired only', async () => {
  const {controller,calls}=load('controllers/popController.js',(sql)=>{
    if(/to_regclass/.test(sql))return{rows:[{available:true}]};
    return{rows:[]};
  });
  const res=recorder();
  await controller.list({auth:{role:'admin'}},res);
  const sql=calls.map(c=>c.sql).join('\n');
  assert.match(sql,/NOT IN \('inactive','left','deleted','archived'\)/);
  assert.match(sql,/s\.received_at >= NOW\(\) - INTERVAL '3 minutes'/);
  assert.match(sql,/expiration_date < \(NOW\(\) AT TIME ZONE 'Asia\/Dhaka'\)::date/);
  assert.doesNotMatch(sql,/billing_status,''\)\) IN \('expired','overdue','unpaid'\)/);
});

test('boot orphan cleanup preserves own POPs', () => {
  const src=read('db/init.js');
  assert.match(src,/COALESCE\(NULLIF\(pop_type,''\),'own'\) <> 'own'/);
});

test('devices list honors ?type=olt', async () => {
  const {controller,calls}=load('controllers/devicesController.js',()=>({rows:[]}));
  const res=recorder();
  const tenantContext = require('../services/tenantContext');
  await tenantContext.runWithTenant(1, () => controller.list({ tenantId: 1, query: { type: 'olt' } }, res));
  assert.match(calls[0].sql, /WHERE tenant_id=\$1 AND device_type=\$2/);
  assert.deepEqual(calls[0].params, [1, 'olt']);
  const bad = recorder();
  await tenantContext.runWithTenant(1, () => controller.list({ tenantId: 1, query: { type: 'bogus' } }, bad));
  assert.equal(bad.statusCode,400);
});

test('POP create requires MikroTik + OLT devices for tenant', async () => {
  const {controller}=load('controllers/popController.js',(sql)=>{
    if(/router_devices/.test(sql))return{rows:[{id:2}]};
    if(/network_devices/.test(sql))return{rows:[]};
    return{rows:[]};
  });
  const missing=recorder();
  await controller.create({tenantId:1,body:{name:'P1'}},missing);
  assert.equal(missing.statusCode,400);
  assert.match(missing.body.message,/MikroTik Device is required/);
  const badOlt=recorder();
  await controller.create({tenantId:1,body:{name:'P1',router_device_id:2,olt_id:5}},badOlt);
  assert.equal(badOlt.statusCode,400);
  assert.match(badOlt.body.message,/OLT Device was not found/);
  const noTenant=recorder();
  await controller.create({body:{name:'P1',router_id:2,olt_id:5}},noTenant);
  assert.equal(noTenant.statusCode,400);
  assert.match(noTenant.body.message,/tenant context/i);
});

test('PPPoE server never overwrites pool; hint resets; OLT filter camelCase', () => {
  const src=read('public/js/pop-reseller-admin.js');
  assert.doesNotMatch(src,/ensureSelectOption\(pppoePoolSelect, match\.suggestedPool/);
  assert.match(src,/pppoe_ip_pool: null/);
  assert.match(src,/ifaceHintReset/);
  assert.match(src,/d\.deviceType \|\| d\.device_type/);
  assert.match(src,/d\.managementIp \|\| d\.ip_address/);
  assert.match(src,/padding:20px/);
  assert.match(src,/fpr-select-label/);
  assert.doesNotMatch(src,/<label class="form-label" for="fprPopOlt">/);
});

test('Zones & Areas standalone + sub_zone/fiber_box + single customer zone dropdown', () => {
  const admin=read('views/admin.ejs'), shell=read('views/partials/admin-shell-open.ejs');
  for(const s of [admin,shell]){
    assert.match(s,/\/admin\/network\/zones-areas/);
    assert.match(s,/Zones &amp; Areas/);
    assert.match(s,/POP Management/);
  }
  assert.doesNotMatch(admin,/id="areaZone"|id="cpAreaZone"/);
  assert.match(admin,/id="customerZoneSelect"/);
  assert.match(admin,/id="cpZoneSelect"/);
  assert.match(admin,/id="subZone"/);
  const schema=read('db/schema.sql'), init=read('db/init.js');
  assert.match(schema,/zones ADD COLUMN IF NOT EXISTS sub_zone/);
  assert.match(schema,/zones ADD COLUMN IF NOT EXISTS fiber_box/);
  assert.match(schema,/customers ADD COLUMN IF NOT EXISTS sub_zone/);
  assert.match(init,/public\.zones ADD COLUMN IF NOT EXISTS sub_zone/);
  const zone=read('controllers/zoneController.js');
  assert.doesNotMatch(zone,/ZONE_POP_REQUIRED/);
  assert.match(zone,/total_due/);
  assert.match(zone,/online_count/);
  const popUi=read('public/js/pop-reseller-admin.js');
  assert.match(popUi,/loadZonesAreas/);
  assert.match(popUi,/zone_id=' \+ escapeHtml\(z\.id\)/);
  const app=read('public/js/admin-app.js');
  assert.match(app,/'pop-management': 'POP Management'/);
  assert.match(app,/'zones-areas': 'Zones & Areas'/);
  const early=read('public/js/admin-app-early.js');
  assert.match(early,/window\.setPageTitleSafe = function/);
  assert.match(early,/getElementById\('pageTitle'\)/);
});

test('zone create POP optional (Direct) and stores sub_zone/fiber_box', async () => {
  const {controller,calls}=load('controllers/zoneController.js',(sql)=>{
    if(/FROM public\.pops/.test(sql))return{rows:[{id:3,name:'POP'}]};
    if(/INSERT INTO public\.zones/.test(sql))return{rows:[{id:7,pop_id:3,name:'Z',sub_zone:'S',fiber_box:'TJ-1'}]};
    return{rows:[]};
  });
  const noPop=recorder();
  await controller.create({tenantId:1,auth:{role:'admin'},body:{name:'Z'}},noPop);
  assert.equal(noPop.statusCode,201); // Direct zone: pop_id NULL
  const ok=recorder();
  await controller.create({tenantId:1,auth:{role:'admin'},body:{name:'Z',pop_id:3,sub_zone:'S',fiber_box:'TJ-1'}},ok);
  assert.equal(ok.statusCode,201,JSON.stringify(ok.body));
  assert.ok(calls.some(c=>/sub_zone, fiber_box/.test(c.sql)));
});

test('FAZ Main (Direct) hidden from POP list always', async () => {
  const {controller,calls}=load('controllers/popController.js',(sql)=>{
    if(/to_regclass/.test(sql))return{rows:[{available:true}]};
    return{rows:[{id:2,name:'Real POP',online_count:0,customer_usernames:['u1']}]};
  });
  const res=recorder();
  await controller.list({auth:{role:'admin'},query:{}},res);
  assert.match(calls.map(c=>c.sql).join('\n'),/AND NOT \(p\.reseller_id IS NULL AND p\.name = 'FAZ Main \(Direct\)'\)/);
  assert.equal(res.body.pops[0].customer_usernames,undefined);
  const ui=read('public/js/pop-reseller-admin.js');
  assert.doesNotMatch(ui,/includeSystem/);
});

test('online counts use prober live sessions with stored fallback', () => {
  const helper=read('services/liveOnlineUsernames.js');
  assert.match(helper,/getRouterStatusSnapshot/);
  assert.match(helper,/state === 'online'/);
  const {countLiveOnline}=require('../services/liveOnlineUsernames');
  assert.equal(countLiveOnline(['nobody']),null,'no live snapshot in tests -> fallback');
  for(const rel of ['controllers/popController.js','controllers/zoneController.js']){
    const src=read(rel);
    assert.match(src,/countLiveOnline\(row\.customer_usernames\)/);
    assert.match(src,/customer_usernames/);
  }
  assert.match(read('controllers/popController.js'),/liveOnlineUsernameSet\(\)/);
});

test('header title survives i18n data-key reapply', () => {
  const early=read('public/js/admin-app-early.js');
  assert.match(early,/el\.removeAttribute\('data-key'\)/);
  assert.match(early,/el\.innerText = title/);
});
