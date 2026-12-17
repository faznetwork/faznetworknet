"use strict";
const db=require("../db");
const tenantContext=require("../services/tenantContext");
const RETENTION_DAYS=60;
const BATCH_SIZE=1000;
const DAY_MS=24*60*60*1000;
let running=false;
async function deleteInBatches(table){
 if(!["sms_delivery_logs","email_outbox"].includes(table))throw new Error("Unsupported notification retention table.");
 let deleted=0;
 for(;;){
  const eligibility=table==="sms_delivery_logs"?"created_at < NOW() - ($1::int * INTERVAL '1 day')":"created_at < NOW() - ($1::int * INTERVAL '1 day') AND status IN ('sent','failed')";
  const sql="DELETE FROM "+table+" WHERE id IN (SELECT id FROM "+table+" WHERE "+eligibility+" ORDER BY created_at,id LIMIT "+BATCH_SIZE+") RETURNING id";
  const result=await db.query(sql,[RETENTION_DAYS]);
  const count=Number(result.rowCount||0);deleted+=count;
  if(count<BATCH_SIZE)break;
 }
 return deleted;
}
async function runNotificationHistoryCleanup(){
 if(running){console.warn("[NOTIFICATION RETENTION] Previous cleanup is still running; this run is skipped.");return {skipped:true};}
 running=true;
 try{
  let historyDeleted=0;
  let terminalEmailJobsDeleted=0;
  const perTenantIpdr=[];
  const tenantResults=await tenantContext.forEachActiveTenant(async()=>{
   historyDeleted+=await deleteInBatches("sms_delivery_logs");
   terminalEmailJobsDeleted+=await deleteInBatches("email_outbox");
   try{
    // IPDR retention is per-tenant: each tenant's own ipdr_retention_days
    // governs its BTRC logs, and the cleanup runs inside that tenant's
    // scope so one tenant's policy never deletes another tenant's rows.
    perTenantIpdr.push(await require("../services/ipdrService").cleanupExpiredIpdrLogs());
   }catch(ipdrErr){
    console.warn("[IPDR RETENTION] Cleanup skipped:",String(ipdrErr&&ipdrErr.message||ipdrErr));
   }
  });
  const failedTenants=(tenantResults||[]).filter(r=>r&&!r.ok);
  if(failedTenants.length){
   throw new Error(failedTenants.map(r=>"tenant "+r.tenantId+": "+r.error).join("; "));
  }
  const ipdrCleanup={retentionDays:perTenantIpdr[0]?.retentionDays??180,deleted:perTenantIpdr.reduce((sum,row)=>sum+(row.deleted||0),0)};
  const summary={retentionDays:RETENTION_DAYS,historyDeleted,terminalEmailJobsDeleted,ipdrDeleted:ipdrCleanup.deleted,ipdrRetentionDays:ipdrCleanup.retentionDays,pendingAndProcessingEmailJobsPreserved:true};
  console.info("[NOTIFICATION RETENTION] Cleanup completed.",JSON.stringify(summary));
  return summary;
 }catch(error){console.error("[NOTIFICATION RETENTION] Cleanup failed:",String(error&&error.message||error));throw error;}
 finally{running=false;}
}
function startNotificationHistoryCleanup(){
 runNotificationHistoryCleanup().catch(error=>console.error("[NOTIFICATION RETENTION] Initial run failed:",error.message));
 return setInterval(()=>runNotificationHistoryCleanup().catch(error=>console.error("[NOTIFICATION RETENTION] Scheduled run failed:",error.message)),DAY_MS);
}
module.exports={RETENTION_DAYS,BATCH_SIZE,runNotificationHistoryCleanup,startNotificationHistoryCleanup,deleteInBatches};
