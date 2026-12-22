"use strict";

const db=require("../db");
const renewalOperations=require("../services/hotspotRenewalOperationService");

// RouterOS resets counters on recharge. Never replay an already installed
// absolute expiry, and never overwrite a newer expiry with an older request.
async function ensureRenewal(payload, router, operations) {
 const {comment,expiryDate}=renewalOperations.routerExpiryFields(payload);
 const target=comment==="FAZ|DATA_ONLY" || /^Exp: [0-9-]{10} [0-9:]{8}$/.test(comment)
   ? comment : expiryDate ? "Exp: "+expiryDate+" 23:59:59" : "";
 if(!target || !payload.mac) throw new Error("Missing absolute renewal target");
 const mac=String(payload.mac).toUpperCase();
 const matches=user=>user && !user.disabled && user.profile===payload.profile &&
   user.username?.toUpperCase()===mac && user.macAddress?.toUpperCase()===mac &&
   Number(user.limitBytesTotal||0)===Number(payload.limitBytesTotal||0) && user.comment===target;
 const current=await router.getHotspotUser(mac,mac);
 if(matches(current)) return;
 if(current?.comment?.startsWith("Exp: ") && target.startsWith("Exp: ") && current.comment>target)
   throw new Error("Router already has a newer expiry");
 await operations.applyRouterRenewal(payload,router);
 if(!matches(await router.getHotspotUser(mac,mac))) throw new Error("Router renewal verification pending");
}

function createHotspotRenewalReconciliation(deps={}){
 const database=deps.db||db,operations=deps.operations||renewalOperations,logger=deps.logger||console;
 let running=false;
 async function runOnce(){
  if(running)return {skipped:true};
  running=true;
  let reconciled=0,failed=0;
  try{
   const due=await database.withTransaction(async client=>{
    const selected=await client.query("SELECT id,payload,router_applied FROM hotspot_renewal_operations WHERE status='pending' AND next_attempt_at<=NOW() ORDER BY created_at,id LIMIT 10 FOR UPDATE SKIP LOCKED");
    for(const row of selected.rows||[])await client.query("UPDATE hotspot_renewal_operations SET next_attempt_at=NOW()+INTERVAL '5 minutes',updated_at=NOW() WHERE id=$1::uuid",[row.id]);
    return selected.rows||[];
   });
   for(const operation of due){
    try{
     if(!operation.router_applied){
      const router=deps.router || await require("../services/mikrotikService").getMikroTikService(operation.payload.routerId);
      await ensureRenewal(operation.payload,router,operations);
      const marked=await database.query("UPDATE hotspot_renewal_operations SET router_applied=true,attempts=attempts+1,last_error=NULL,updated_at=NOW() WHERE id=$1::uuid AND status='pending' RETURNING id",[operation.id]);
      if(!marked.rows?.length)throw new Error("RouterOS renewal was applied but its reconciliation record could not be marked.");
     }
     await database.withTransaction(async client=>{
      await client.query("SELECT id FROM hotspot_vouchers WHERE id=$1 FOR UPDATE",[operation.payload.voucherId]);
      await operations.finalizeRenewal(client,operation.id,operation.payload);
     });
     reconciled++;
    }catch(error){
     failed++;
     const message=String(error?.message||error).slice(0,1000);
     await database.query(
       "UPDATE hotspot_renewal_operations SET attempts=attempts+1,last_error=$2,updated_at=NOW(),"+
       "next_attempt_at=NOW()+LEAST(30,5*(attempts+1))*INTERVAL '1 minute' WHERE id=$1::uuid AND status='pending'",
       [operation.id,message]
     ).catch(dbError=>logger.error("[HOTSPOT RENEWAL RECONCILIATION] Retry scheduling failed:",dbError.code));
     logger.warn("[HOTSPOT RENEWAL RECONCILIATION] Renewal failed for operation "+operation.id+": "+message);
    }
   }
   return {checked:due.length,reconciled,failed};
  }finally{running=false;}
 }
 function start(intervalMs=30000){
  const tenantContext=require("../services/tenantContext");
  const runAll=()=>tenantContext.forEachActiveTenant(()=>runOnce());
  // Idle backoff: a pass that finds no due renewal in any tenant doubles
  // the wait (30s -> 60s -> 120s cap) instead of querying every 30s
  // forever; any work found resets to the base interval. The 2-minute
  // cap bounds how long a newly-due renewal can wait for pickup.
  const maxIdleMs=Math.max(intervalMs,120000);
  let idleStreak=0,timer=null,stopped=false;
  const schedule=delay=>{timer=setTimeout(tick,delay);if(timer.unref)timer.unref();};
  async function tick(){
   let worked=false;
   try{
    const results=await runAll();
    worked=(results||[]).some(r=>r&&r.ok&&r.value&&((r.value.checked||0)>0||(r.value.reconciled||0)>0||(r.value.failed||0)>0));
   }catch(error){logger.error("[HOTSPOT RENEWAL RECONCILIATION] Scheduled scan failed:",error.message);}
   if(stopped)return;
   idleStreak=worked?0:Math.min(idleStreak+1,10);
   schedule(Math.min(maxIdleMs,intervalMs*(2**idleStreak)));
  }
  tick();
  // Timer-like handle so existing callers can stop the loop.
  return {unref(){if(timer&&timer.unref)timer.unref();return this;},close(){stopped=true;if(timer)clearTimeout(timer);}};
 }
 return {runOnce,start};
}
const job=createHotspotRenewalReconciliation();
module.exports={...job,createHotspotRenewalReconciliation};
