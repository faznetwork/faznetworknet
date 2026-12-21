"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const db=require("../db");
const mikrotik=require("../services/mikrotikService");
const billingCron=require("../jobs/billingCron");

function setup(t,{customer,routers,requested=[]}){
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
  mikrotik.getMikroTikService=async id=>{requested.push(id);return routers[String(id)];};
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
  const result=await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());
  assert.equal(result.failed,0);
  assert.equal(result.reconciled_from_drift,1);
  assert.deepEqual(calls,[['toggle','drift-user'],['change','drift-user','EXPIRED-PROFILE'],['kick','drift-user']]);
});

test('already-expired live secret EXPIRED-PROFILE -> skipped zero writes',async t=>{
  const calls=[];
  const seen=setup(t,{customer:{...base},routers:{1:routerSvc([{name:'drift-user',profile:'EXPIRED-PROFILE',disabled:false}],calls)}});
  const result=await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());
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
  const result=await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());
  assert.equal(result.failed,0);
  assert.equal(result.router_unresolved,0);
  assert.deepEqual(calls.map(c=>c[0]),['toggle','change','kick']);
});

test('billing_expiry_override already expired skipped without router writes',async t=>{
  const calls=[];
  setup(t,{customer:{...base,billing_expiry_override:true},routers:{1:routerSvc([{name:'drift-user',profile:'45 Mbps',disabled:false}],calls)}});
  const result=await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());
  assert.equal(result.skipped_override,1);
  assert.deepEqual(calls,[]);
});

test('changeSecretProfile read-back mismatch throws; no || 1 in billingCron',()=>{
  const mt=fs.readFileSync(path.join(__dirname,'..','services','mikrotikService.js'),'utf8');
  assert.match(mt,/profile read-back mismatch/);
  const cron=fs.readFileSync(path.join(__dirname,'..','jobs','billingCron.js'),'utf8');
  assert.doesNotMatch(cron,/tenant_id\|\|1/);
});

test('static-IP expired: remote-address saved to DB, cleared, quarantined, kicked',async t=>{
  const calls=[];
  const svc=routerSvc([{name:'drift-user',profile:'45 Mbps',disabled:false,remoteAddress:'10.20.0.45'}],calls);
  svc.setSecretRemoteAddress=async(u,ip)=>{calls.push(['remote',u,ip]);};
  const seen=setup(t,{customer:{...base,static_ip:''},routers:{1:svc}});
  const result=await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());
  assert.equal(result.failed,0);
  assert.equal(seen.some(q=>q.sql.includes('SET static_ip=$1')&&q.params[0]==='10.20.0.45'),true);
  assert.deepEqual(calls,[['remote','drift-user',''],['toggle','drift-user'],['change','drift-user','EXPIRED-PROFILE'],['kick','drift-user']]);
});

test('EXPIRED-PROFILE but remote-address remains -> drift cleared + kicked',async t=>{
  const calls=[];
  const svc=routerSvc([{name:'drift-user',profile:'EXPIRED-PROFILE',disabled:false,remoteAddress:'10.20.0.45'}],calls);
  svc.setSecretRemoteAddress=async(u,ip)=>{calls.push(['remote',u,ip]);};
  setup(t,{customer:{...base,static_ip:'10.20.0.45'},routers:{1:svc}});
  const result=await require("../services/tenantContext").runWithTenant(1,()=>billingCron.runBillingExpiration());
  assert.equal(result.failed,0);
  assert.equal(result.already_quarantined,0);
  assert.deepEqual(calls.map(c=>c[0]),['remote','toggle','change','kick']);
});

test('renewal restores saved static IP remote-address',async t=>{
  const renewalService=require('../services/renewalService');
  const calls=[];
  t.mock.method(db,'query',async()=>({rows:[{static_ip:'10.20.0.45'}]}));
  const svc={updateSecret:async()=>{calls.push('update');},setSecretRemoteAddress:async(u,ip)=>{calls.push(['remote',u,ip]);},kickActiveUser:async()=>{calls.push('kick');}};
  await renewalService.applyRouterRenewal(svc,'drift-user',{password:'x',profile:'45 Mbps',comment:'EXP'});
  assert.deepEqual(calls,['update',['remote','drift-user','10.20.0.45'],'kick']);
});

test('reconcile-expired route is admin-mounted and returns structured counts',()=>{
  const server=fs.readFileSync(path.join(__dirname,'..','server.js'),'utf8');
  assert.match(server,/\/api\/billing.*super_admin.*admin.*billingRoutes/);
  const route=fs.readFileSync(path.join(__dirname,'..','routes','billingRoutes.js'),'utf8');
  assert.match(route,/reconcile-expired/);
  assert.doesNotMatch(route,/\|\|\s*1/);
  const app=fs.readFileSync(path.join(__dirname,'..','public','js','admin-app.js'),'utf8');
  assert.doesNotMatch(app,/Sync Expired Now/);
});

test('H-03 concurrent renewal during quarantine restores profile and address without expiring mirror',async t=>{
  const calls=[];
  const svc=routerSvc([{name:base.username,profile:'HOME'}],calls);
  svc.setSecretRemoteAddress=async(u,ip)=>calls.push(['restore',u,ip]);
  setup(t,{customer:{...base,status:'active'},routers:{1:svc}});
  const query=db.query;
  db.query=async(sql,args)=>sql.includes('SELECT username,profile,static_ip')?
    {rows:[{username:base.username,profile:'NEW',static_ip:'192.0.2.5'}]}:query(sql,args);
  t.after(()=>{db.query=query;});
  let updates=0;
  db.withTransaction=async fn=>fn({query:async(sql,args)=>{
    if(sql.includes("FOR UPDATE SKIP LOCKED")){
      assert.deepEqual(args,[base.id,1,0,base.username]);
      return {rows:[base],rowCount:1};
    }
    if(sql.includes('SELECT username,profile,static_ip')){
      assert.match(sql,/tenant_id=\$2.*FOR UPDATE/);
      return db.query(sql,args);
    }
    updates++;
    assert.match(sql,/tenant_id=\$2.*expiration_date/s);
    assert.match(sql,/billing_expiry_override IS NOT TRUE/);
    assert.deepEqual(args,[base.id,1,0]);
    return {rowCount:0};
  }});
  const result=await require('../services/tenantContext').runWithTenant(1,()=>billingCron.runBillingExpiration());
  assert.equal(updates,1);
  assert.equal(result.expired,0);
  assert.equal(result.quarantined,0);
  assert.deepEqual(calls.slice(-3),[['change',base.username,'NEW'],['restore',base.username,'192.0.2.5'],['kick',base.username]]);
});

test('text target_router_id selects one numeric router even when the same username exists on two routers',async t=>{
  const requested=[],other=[],selected=[];
  const secrets=[{name:base.username,profile:'HOME'}];
  const seen=setup(t,{customer:{...base,tenant_id:7,target_router_id:' 42 '},requested,routers:{
    21:routerSvc(secrets,other),42:routerSvc(secrets,selected)
  }});
  const result=await require('../services/tenantContext').runWithTenant(7,()=>billingCron.runBillingExpiration());
  assert.deepEqual(seen.find(q=>q.sql.includes('AS target_router_id')).params,[0,7]);
  assert.deepEqual(requested,[21,42]);
  assert.equal(result.failed,0);
  assert.equal(result.quarantined,1);
  assert.deepEqual(other,[]);
  assert.deepEqual(selected.map(c=>c[0]),['toggle','change','kick']);
});

test('router IDs keep bigint precision and never partially parse invalid text',()=>{
  const {parseTargetRouterId}=require('../utils/targetRouterId');
  assert.equal(parseTargetRouterId(' 42 '),42);
  assert.equal(parseTargetRouterId('9007199254740993'),'9007199254740993');
  assert.equal(parseTargetRouterId('  '),null);
  assert.equal(parseTargetRouterId(null),null);
  assert.throws(()=>parseTargetRouterId('42x'),TypeError);
});

test('billing fails closed without a tenant or active tenant registry',async()=>{
  const tenants=require('../services/tenantContext');
  await assert.rejects(billingCron.runBillingExpiration(),{code:'TENANT_CONTEXT_REQUIRED'});
  let runs=0;
  const run=()=>{runs++;};
  await tenants.forEachActiveTenant(run,{db:{query:async()=>({rows:[]})}});
  await assert.rejects(tenants.forEachActiveTenant(run,{db:{query:async()=>{
    throw Object.assign(new Error('missing tenant registry'),{code:'42P01'});
  }}}),{code:'42P01'});
  assert.equal(runs,0);
});

test('payment holds customer lock: no quarantine, remote clear or kick', async t=>{
  const calls=[];
  const svc=routerSvc([{name:base.username,profile:'HOME',remoteAddress:'192.0.2.1'}],calls);
  svc.setSecretRemoteAddress=async()=>calls.push('clear');
  setup(t,{customer:{...base,status:'active'},routers:{1:svc}});
  let checked=false;
  db.withTransaction=async callback=>callback({query:async sql=>{
    assert.match(sql,/expiration_date <= .*Asia\/Dhaka.*FOR UPDATE SKIP LOCKED/s);
    checked=true;
    return {rows:[],rowCount:0};
  }});
  const result=await require('../services/tenantContext').runWithTenant(1,()=>billingCron.runBillingExpiration());
  assert.ok(checked);
  assert.equal(result.failed,0);
  assert.equal(result.expired,0);
  assert.deepEqual(calls,[]);
});

test('partial profile failure restores current active profile and saved IP under lock', async t=>{
  const calls=[];
  const svc=routerSvc([{name:base.username,profile:'HOME',remoteAddress:'192.0.2.1'}],calls);
  svc.setSecretRemoteAddress=async(_,ip)=>calls.push(ip);
  svc.changeSecretProfile=async(_,profile)=>{
    calls.push(profile);
    if(profile==='EXPIRED-PROFILE')throw Error('read-back failed');
  };
  setup(t,{customer:{...base,status:'active'},routers:{1:svc}});
  db.withTransaction=async callback=>callback({query:async sql=>{
    if(sql.startsWith('SELECT username,profile,static_ip')){
      assert.match(sql,/FOR UPDATE/);
      return {rows:[{username:base.username,profile:'RESTORED'}]};
    }
    return {rowCount:1};
  }});
  const result=await require('../services/tenantContext').runWithTenant(1,()=>billingCron.runBillingExpiration());
  assert.equal(result.failed,1);
  assert.deepEqual(calls.slice(-3),['RESTORED','192.0.2.1',['kick',base.username]]);
});
