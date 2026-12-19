"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const db=require("../db");
const mikrotik=require("../services/mikrotikService");
const billingCron=require("../jobs/billingCron");

function setup(t,{customer,routers}){
  const seen=[];
  t.mock.method(db,'query',async(sql,params=[])=>{
    seen.push({sql:String(sql),params});
    if(String(sql).includes("key='grace_period_days'"))return {rows:[{key:'grace_period_days',value:'0'}]};
    if(String(sql).includes('FROM router_devices'))return {rows:Object.keys(routers).map(id=>({id:Number(id)}))};
    if(String(sql).includes('FROM customers')&&String(sql).includes('expiration_date IS NOT NULL'))return {rows:[customer]};
    return {rows:[],rowCount:1};
  });
  t.mock.method(db,'withTransaction',async cb=>cb({query:async(sql,params=[])=>{seen.push({sql:String(sql),params});return {rows:[],rowCount:1};}}));
  const original=mikrotik.getMikroTikService;
  mikrotik.getMikroTikService=async id=>routers[String(id)];
  t.after(()=>{mikrotik.getMikroTikService=original;});
  return seen;
}
function routerSvc(secrets,calls){
  return {
    fetchExistingSecrets:async()=>secrets,
    ensureExpiredProfile:async()=>{},
    toggleSecret:async u=>{calls.push(['toggle',u]);},
    changeSecretProfile:async(u,p)=>{calls.push(['change',u,p]);},
    kickActiveUser:async u=>{calls.push(['kick',u]);return {kicked:true,count:1};}
  };
}
const base={id:1,tenant_id:1,username:'drift-user',full_name:'Drift',package_name:'45 Mbps',phone:null,expiration_date:'2026-01-01',status:'expired',billing_expiry_override:false,wallet_auto_renew:false,mirror_profile:'EXPIRED-PROFILE',target_router_id:1};

test('already-expired mirror EXPIRED but live secret normal -> re-quarantined + kicked',async t=>{
  const calls=[];
  setup(t,{customer:{...base},routers:{1:routerSvc([{name:'drift-user',profile:'45 Mbps',disabled:false}],calls)}});
  const result=await billingCron.runBillingExpiration();
  assert.equal(result.failed,0);
  assert.equal(result.reconciled_from_drift,1);
  assert.deepEqual(calls,[['toggle','drift-user'],['change','drift-user','EXPIRED-PROFILE'],['kick','drift-user']]);
});

test('already-expired live secret EXPIRED-PROFILE -> skipped zero writes',async t=>{
  const calls=[];
  const seen=setup(t,{customer:{...base},routers:{1:routerSvc([{name:'drift-user',profile:'EXPIRED-PROFILE',disabled:false}],calls)}});
  const result=await billingCron.runBillingExpiration();
  assert.equal(result.failed,0);
  assert.deepEqual(calls,[]);
  assert.equal(seen.some(q=>q.sql.includes("SET status='expired'")),false);
});

test('direct customer no router_id matched across 2 routers',async t=>{
  const calls=[];
  setup(t,{customer:{...base,status:'active',mirror_profile:'45 Mbps',target_router_id:null},routers:{
    1:routerSvc([{name:'someone-else',profile:'45 Mbps',disabled:false}],[]),
    2:routerSvc([{name:'drift-user',profile:'45 Mbps',disabled:false}],calls)
  }});
  const result=await billingCron.runBillingExpiration();
  assert.equal(result.failed,0);
  assert.equal(result.router_unresolved,0);
  assert.deepEqual(calls.map(c=>c[0]),['toggle','change','kick']);
});

test('billing_expiry_override already expired skipped without router writes',async t=>{
  const calls=[];
  setup(t,{customer:{...base,billing_expiry_override:true},routers:{1:routerSvc([{name:'drift-user',profile:'45 Mbps',disabled:false}],calls)}});
  const result=await billingCron.runBillingExpiration();
  assert.equal(result.skipped_override,1);
  assert.deepEqual(calls,[]);
});

test('changeSecretProfile read-back mismatch throws; no || 1 in billingCron',()=>{
  const mt=fs.readFileSync(path.join(__dirname,'..','services','mikrotikService.js'),'utf8');
  assert.match(mt,/profile read-back mismatch/);
  const cron=fs.readFileSync(path.join(__dirname,'..','jobs','billingCron.js'),'utf8');
  assert.doesNotMatch(cron,/tenant_id\|\|1/);
});
