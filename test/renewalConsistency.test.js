'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const renewal=require('../services/renewalService');
const tenants=require('../services/tenantContext');
const pgw=require('../services/pgwProvisioning');

test('H-02 charged retry survives refresh with insufficient balance and clears after completion',async()=>{
  const source=fs.readFileSync('views/customer-dashboard.ejs','utf8');
  const code=source.slice(source.indexOf(' const pendingWalletKeys='),source.indexOf(' async function load(){'));
  const storage=new Map(),keys=[];
  const sessionStorage={getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)};
  async function click(disabled){
    const button={disabled,dataset:{planPrice:100},addEventListener(_,fn){this.click=fn;}};
    const fetch=async(_,options)=>{
      keys.push(options.headers['Idempotency-Key']);
      const success=keys.length>1;
      return {ok:success,json:async()=>({success,charged:true})};
    };
    vm.runInNewContext(code+';bindWalletRenewal(button,"customer-plan")',{
      button,sessionStorage,fetch,window:{confirm:()=>true},$:()=>({}),money:String,date:String,load(){},setTimeout(){}
    });
    assert.equal(button.disabled,false);
    await button.click();
    return button.textContent;
  }
  assert.match(await click(false),/Retry/);
  assert.equal(storage.size,1);
  await click(true);
  assert.equal(storage.size,0);
  assert.ok(keys[0]);
  assert.equal(keys[0],keys[1]);
});

test('H-04 Dhaka midnight, month clamp, future expiration and custom durations',()=>{
  const now=new Date('2028-01-30T18:01:00Z');
  for(const [billing_cycle,expected] of [['monthly','2028-02-29'],['15_days','2028-02-15'],['30_days','2028-03-01'],['custom_days','2028-02-07']]){
    assert.equal(renewal.cycleExpiry(null,{billing_cycle,custom_billing_days:7},now),expected);
  }
  assert.equal(renewal.cycleExpiry('2028-02-15',{billing_cycle:'custom_days',billing_duration_days:7},now),'2028-02-22');
});

test('M-01 address failure is distinct from kick failure',async()=>{
  const router={async updateSecret(){},async setSecretRemoteAddress(){throw Error('address');},async kickActiveUser(){throw Error('kick');}};
  await assert.rejects(renewal.applyRouterRenewal(router,'a',{staticIp:'192.0.2.2'}),{stage:'staticIp',stages:{profile:true,staticIp:false,kick:false}});
  await assert.rejects(renewal.applyRouterRenewal(router,'a',{staticIp:null}),{stage:'kick'});
});

test('M-02 failed immediate sync retains pending token until tenant retry succeeds',async()=>{
  const row={tenant_id:9,id:42,username:'a',profile:'HOME',expiration_date:'2030-01-01',pending_pgw_sync:'payment'};
  let pending=true;
  const database={async query(sql,args){
    assert.equal(args[0],9);
    if(sql.startsWith('SELECT id'))return {rows:pending?[row]:[]};
    if(sql.includes('RETURNING'))return {rows:[row]};
    assert.deepEqual(args,[9,42,'payment']);
    pending=false;
  }};
  let attempts=0;
  const router={async updateSecret(){if(++attempts===1)throw Error('offline');},async kickActiveUser(){}};
  await assert.rejects(pgw.retry(database,router),{code:'TENANT_CONTEXT_REQUIRED'});
  await tenants.runWithTenant(9,async()=>{
    await assert.rejects(pgw.provision(row,database,router),/offline/);
    assert.ok(pending);
    await pgw.retry(database,router);
    await pgw.retry(database,router);
    assert.equal(pending,false);
    assert.equal(attempts,2);
  });
});

test('M-03 inactive assignments use the total for zone archival',()=>{
  const js=fs.readFileSync('public/js/pop-reseller-admin.js','utf8');
  const expression=js.match(/data-count="' \+ (Number\(z.total_customer_count .*?\)) \+ '" title="Delete Zone"/)[1];
  assert.equal(vm.runInNewContext(expression,{z:{total_customer_count:3},count:0}),3);
  assert.match(js, /\?archive=1/);
  assert.match(js, /\?unlink=1/);
  assert.match(fs.readFileSync('controllers/zoneController.js','utf8'),/COUNT\(DISTINCT c.id\)::int AS total_customer_count/);
});

test('PGW payment and provisioning retry both coalesce POP and direct router IDs as text',()=>{
  const payment=fs.readFileSync('controllers/pgwController.js','utf8');
  const retry=fs.readFileSync('services/pgwProvisioning.js','utf8');
  assert.match(payment,/COALESCE\(r\.router_id::text,\s*NULLIF\(BTRIM\(c\.router_id::text\),\s*''\)\) AS target_router_id/);
  assert.match(retry,/COALESCE\(\(SELECT p\.router_id::text FROM public\.pops p WHERE p\.id=customers\.pop_id AND p\.tenant_id=\$1\),\s*NULLIF\(BTRIM\(customers\.router_id::text\),\s*''\)\) AS target_router_id/);
});
