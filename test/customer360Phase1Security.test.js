'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const db = require('../db');
const { requestTenantId } = require('../utils/customerIdentity');
const { runWithTenant, runUnscoped } = require('../services/tenantContext');
const { requireCustomerOwnership } = require('../middleware/tenantScope');
const security = require('../controllers/adminSecurityController');
const olt = require('../controllers/oltController');
const oltAdapter = require('../services/olt');
const customer = require('../controllers/customerController');
const source = fs.readFileSync(require.resolve('../views/customer-profile.ejs'),'utf8');
const admin = fs.readFileSync(require.resolve('../public/js/admin-app.js'),'utf8');
const response = () => ({code:200,status(n){this.code=n;return this;},json(body){this.body=body;return this;}});

test('supplied invalid customer_id cannot broaden the tenant ticket query', async t => {
  const query=t.mock.method(db,'query',async(sql,params)=>{
    assert.match(sql,/t\.tenant_id=\$1/);assert.match(sql,/t\.customer_id=\$2/);
    assert.deepEqual(params,[7,42]);return {rows:[{id:1,customer_id:42}]};
  });
  for(const invalid of ['alice','',0,-1,'1e2','1.5','9007199254740993',['42'],null]){
    const res=response();await security.listTickets({tenantId:7,query:{category:'customer',customer_id:invalid},session:{}},res);
    assert.equal(res.code,400);
  }
  assert.equal(query.mock.callCount(),0);
  const res=response();await security.listTickets({tenantId:7,query:{category:'customer',customer_id:'42'},session:{}},res);
  assert.equal(res.code,200);assert.equal(query.mock.callCount(),1);
});

test('canonical numeric paths select the database ID; explicit legacy username selects the username', async t => {
  const rows=[{id:42,username:'99',pop_id:null},{id:99,username:'42',pop_id:null}];
  t.mock.method(db,'query',async(sql,[key,pops,tenant])=>{
    assert.match(sql,/tenant_id=\$3/);assert.equal(tenant,7);
    const exactUsername=!sql.includes('id::text=$1 OR');
    assert.ok(exactUsername||sql.includes("id::text=$1 OR $1 !~ '^[0-9]+$'"));
    return {rows:rows.filter(r=>exactUsername?r.username===key:String(r.id)===key)};
  });
  for(const byUsername of [false,true]){
    const req={tenantId:7,params:{id:'42'},query:byUsername?{by:'username'}:{},originalUrl:'/admin/customers/42',tenantScope:{global:true}};
    let passed=false;await requireCustomerOwnership(req,response(),()=>{passed=true;});
    assert.equal(passed,true);assert.equal(req.tenantCustomer.id,byUsername?99:42);
  }
});

test('tenant context and financial mutations fail closed before any query', async t => {
  const query=t.mock.method(db,'query',async()=>{throw Error('unexpected DB query');});
  for(const req of [{},{tenantId:0},{tenantId:'bad'},{tenantId:7,session:{tenantId:8}}]){
    assert.throws(()=>requestTenantId(req),/tenant context/i);
    const res=response();await customer.setStaticIp({...req,params:{id:'42'},body:{ip:'192.0.2.10'}},res);
    assert.ok([400,403].includes(res.code));
  }
  assert.equal(runWithTenant(7,()=>requestTenantId({tenantId:7})),7);
  assert.throws(()=>runUnscoped(()=>requestTenantId({tenantId:7})),/tenant context/i);
  assert.equal(query.mock.callCount(),0);
});

test('staff refresh is cache-only and an unrelated ONU on the same PON cannot supply telemetry',async t=>{
  const poll=t.mock.method(oltAdapter,'pollDevice',async()=>{throw Error('hardware forbidden');});
  const q=t.mock.method(db,'query',async(sql,params)=>{
    assert.doesNotMatch(sql,/\b(INSERT|UPDATE|DELETE)\b/i);
    if(sql.includes('FROM customers WHERE')){assert.match(sql,/tenant_id=\$3/);return {rows:[{id:42,onuMac:'AA:BB:CC:DD:EE:01',sourceDeviceId:11,oltPonPort:'PON1',rxPowerDbm:-17,observedAt:new Date()}]};}
    if(sql.includes('FROM olt_onu_inventory')){
      assert.match(sql,/tenant_id=\$1 AND olt_device_id=\$2/);assert.match(sql,/onu_mac=\$3/);assert.doesNotMatch(sql,/WHERE.*pon_port=\$/);
      assert.deepEqual(params.slice(0,2),[7,11]);return {rows:[]};
    }
    return {rows:[]};
  });
  const res=response();await olt.customerTelemetry({tenantId:7,auth:{role:'staff'},params:{id:'42'},query:{refresh:'1'}},res);
  assert.equal(res.code,200);assert.equal(res.body.mappingVerified,false);assert.equal(res.body.rxPowerDbm,null);assert.equal(res.body.txPowerDbm,null);assert.equal(res.body.observedAt,null);assert.equal(poll.mock.callCount(),0);assert.ok(q.mock.callCount()>0);
});

test('admin capability parity, honest rates and hidden polling', ()=>{
  const roleExpression=source.match(/const isCustomerAdmin=([^;]+);/)[1];
  for(const actorRole of ['tenant_admin','admin','super_admin'])assert.equal(vm.runInNewContext(roleExpression,{actorRole}),true);
  assert.equal(vm.runInNewContext(roleExpression,{actorRole:'staff'}),false);
  const rate=vm.runInNewContext('('+source.match(/function trafficRate\(value\)\{[^}]+\}/)[0]+')');
  assert.equal(rate(null),'Rate unavailable');assert.equal(rate('25 Mbps'),'25 Mbps');
  assert.match(source,/if\(livePollBusy\|\|document.hidden\)return/);
  assert.match(source,/setInterval\(\(\)=>\{if\(!document.hidden\)loadLiveSession\(\);\},30000\)/);
  assert.match(admin,/hubLiveBusy\|\|document.hidden/);
  assert.match(admin,/setInterval\(refreshHubLive,30000\)/);
});

test('wallet replay uses the same key and a successful write is not retried when refresh fails',async()=>{
  const elements={walletAmount:{value:'25'},walletNote:{value:'test'},walletAdjustStatus:{},walletCreditBtn:{},walletDebitBtn:{}};
  const keys=[];let attempt=0;
  const context=vm.createContext({$:id=>elements[id],id:42,walletPending:null,walletBusy:false,window:{},state:{},renderWallet(){},toast(){},mergeCustomerState(){},
    api:async(url,opts)=>{if(url.endsWith('/adjust')){keys.push(opts.headers['Idempotency-Key']);if(++attempt===1)throw Error('timeout');return {balance:25};}throw Error('refresh failed');}});
  const fn=source.split('\n').find(line=>line.startsWith('async function adjustWallet('));
  vm.runInContext(fn,context);
  await context.adjustWallet('admin_credit');
  await context.adjustWallet('admin_credit');
  assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);
  assert.equal(context.walletPending,null);
  assert.match(elements.walletAdjustStatus.textContent,/Adjustment saved, refresh failed/);
  assert.equal(elements.walletAmount.value,'');
});
