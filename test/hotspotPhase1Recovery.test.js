"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const gl = require("../services/glService");
const {recordHotspotVoucherSale} = require("../services/hotspotSaleRecorder");
const {reconcileUnrecordedHotspotSales} = require("../jobs/hotspotExpirationCleanup");
const {createHotspotRenewalReconciliation} = require("../jobs/hotspotRenewalReconciliation");
const {syncHotspotProfileScripts} = require("../jobs/hotspotProfileScriptSync");
const logger = {log(){}, warn(){}, error(){}};

test("GL failure rolls back the payment, voucher link and voucher update", async t => {
  const db = require("../db");
  const events = [];
  const client = {release(){events.push("release");}, async query(sql){
    if (["BEGIN","COMMIT","ROLLBACK"].includes(sql)) events.push(sql);
    if (sql.includes("UNION ALL")) return {rows:[]};
    if (sql.startsWith("INSERT INTO transactions")) events.push("sale");
    if (sql.startsWith("INSERT INTO hotspot_voucher_payments")) events.push("link");
    if (sql.startsWith("UPDATE hotspot_vouchers")) events.push("voucher");
    if (sql==="journal") events.push("GL");
    return {rows:[{id:21}]};
  }};
  t.mock.method(gl,"postEntry",async (query,entry)=>{
    await query("journal");
    assert.equal(entry.tenantId,2);
    throw new Error("journal failed");
  });
  const run = require("node:vm").runInNewContext(
    "("+db.withTransaction.toString()+")",
    {getPool:()=>({connect:async()=>client}),applyTenantScope:s=>s, dbConnected:true}
  );
  await assert.rejects(run(c=>recordHotspotVoucherSale(c.query.bind(c),{
    tenantId:2, voucherId:11, saleType:"scratch_card", price:20
  })),/journal failed/);
  assert.deepEqual(events,["BEGIN","sale","link","voucher","GL","ROLLBACK","release"]);
});

test("linked payment missing GL is repaired without a new payment",async t=>{
  const journals=[];
  const db={
    async query(sql){
      if(!sql.includes("JOIN transactions")) return {rows:[]};
      assert.match(sql,/NOT EXISTS .*gl_journal_entries/);
      assert.match(sql,/t.tenant_id=hp.tenant_id/);
      return {rows:[{tenant_id:2,trx_id:"X",amount:20,channel:"cash",sale_date:"2026-11-05"}]};
    },
    withTransaction:fn=>fn({query:async()=>42})
  };
  t.mock.method(gl,"postEntry",async (q,e)=>{journals.push([await q(),e.sourceId,e.entryDate,e.tenantId]);return {entryId:5};});
  await reconcileUnrecordedHotspotSales(db,logger);
  assert.deepEqual(journals,[[42,"trx:X","2026-11-05",2]]);
});

test("router already applied before crash, DB failure remains retryable past attempt five",async ()=>{
  const payload={mac:"AA:BB:CC:DD:EE:01",profile:"Day",voucherId:22,expiryDate:"2026-12-25"};
  const op={id:"a",payload,router_applied:false};
  let writes=0,retries=0,finalized=0;
  const db={
    async query(sql){
      if(sql.includes("router_applied=true")) op.router_applied=true;
      else if(sql.includes("next_attempt_at")&&!sql.includes("'failed'")) retries++;
      return {rows:[op]};
    },
    withTransaction:fn=>fn({async query(sql){
      assert.doesNotMatch(sql,/attempts<5/);
      return {rows:[op]};
    }})
  };
  const router={getHotspotUser:async()=>({username:payload.mac,macAddress:payload.mac,profile:"Day",comment:"Exp: 2026-12-25 23:59:59"})};
  const operations={applyRouterRenewal:async()=>{writes++;},finalizeRenewal:async()=>{if(!finalized++)throw new Error("offline");}};
  const job=createHotspotRenewalReconciliation({db,router,operations,logger});
  assert.equal((await job.runOnce()).failed,1);
  assert.equal(retries,1);
  assert.equal((await job.runOnce()).reconciled,1);
  assert.equal(writes,0);
});

for(const mode of ["partial","readback"]) test("preserve schedulers on "+mode+" failure",async()=>{
  let cleanup=0;
  const router={
    getHotspotProfiles:async()=>["A","B"].map(name=>({name,sessionTimeout:"1d"})),
    async updateHotspotProfile({name}){if(mode==="partial"&&name==="B")throw new Error("offline");},
    async cleanupHotspotExpirationSchedulers(){cleanup++;}
  };
  const result=await syncHotspotProfileScripts({db:{query:async()=>({rows:[]})},mikrotikService:router,logger});
  assert.ok(result.failed>0);
  assert.equal(cleanup,0);
});

test("collector aborts before sampling when lease acquisition throws",async t=>{
  const lease=require("../services/jobLeaseService");
  const db=require("../db");
  t.mock.method(lease,"acquireJobLease",async()=>{throw new Error("lease unavailable");});
  const query=t.mock.method(db,"query",async()=>{throw new Error("unexpected sampling");});
  const {collectHotspotUsage}=require("../jobs/hotspotUsageCollector");
  assert.deepEqual(await collectHotspotUsage(),{skipped:true,reason:"lease-unavailable"});
  assert.equal(query.mock.callCount(),0);
});
