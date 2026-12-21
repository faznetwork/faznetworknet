const db=require("../db");
const mikrotikService=require("../services/mikrotikService");
const ipdrService=require("../services/ipdrService");
const { acquireJobLease }=require("../services/jobLeaseService");

let running=false;
function dhakaDate(){
  const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(new Date());
  const get=k=>parts.find(p=>p.type===k)?.value||"";
  return get("year")+"-"+get("month")+"-"+get("day");
}
const USAGE_COLLECTOR_LOCK_KEY=20261203;
const USAGE_COLLECTOR_LEASE_TTL_MS=180000;
async function collectCustomerUsage(){
  if(running)return {skipped:true};
  running=true;
  let sampled=0,failed=0,skippedNoInterface=0;
  let lease=null;
  try{
    // One collector at a time across instances (local PM2 + Render share one
    // DB + router). Uses an atomic TTL lease row in `job_leases` instead of a
    // session-level pg_try_advisory_lock(), because Supavisor transaction mode
    // (port 6543) orphans session advisory locks across pooled backends.
    try{
      lease=await acquireJobLease(db,USAGE_COLLECTOR_LOCK_KEY,{jobName:"customer_usage_collector",ttlMs:USAGE_COLLECTOR_LEASE_TTL_MS});
      if(!lease.acquired){console.log("[USAGE RECORD] Skipped: another collector holds the lease.");return {skipped:true,reason:"lock-held"};}
    }catch(lockError){console.warn("[USAGE RECORD] Lease unavailable ("+lockError.message+"); skipping tick.");return {skipped:true,reason:"lease-unavailable"};}
    const customers=await db.query("SELECT id,username,NOW()::text AS pass_started FROM customers WHERE COALESCE(username,'')<> '' AND LOWER(COALESCE(status,'')) NOT IN ('left') ORDER BY id");
    const date=dhakaDate();
    const ipdrSnapshot=[];
    // Shared per-customer sample logic for both the bulk snapshot path and
    // the legacy per-customer fallback. `prev` is the previous counters row
    // (or undefined); delta/baseline/session-change semantics are identical.
    const processCustomer=async(customer,live,prevOrLoader)=>{
      ipdrSnapshot.push({
        username:customer.username,
        customerId:customer.id,
        framedIp:live.ip||null,
        callingStationId:live.mac||null,
        routerSessionId:live.sessionId||null,
        rxBytes:live.downloadBytes??live.bytesOut??0,
        txBytes:live.uploadBytes??live.bytesIn??0
      });
      // Interface row not found: byte counters are unknown (null), never
      // 0. Skipping keeps the previous baseline intact so the next good
      // sample diffs against it. Storing 0 would make the next sample
      // add the whole session counter as one day's usage.
      if(live.downloadBytes==null||live.uploadBytes==null){skippedNoInterface++;console.warn("[USAGE RECORD] No interface counters for "+customer.username+"; sample skipped.");return;}
      const prev=typeof prevOrLoader==="function"?await prevOrLoader():prevOrLoader;
      const download=Math.max(0,Math.trunc(Number(live.downloadBytes??live.bytesOut)||0));
      const upload=Math.max(0,Math.trunc(Number(live.uploadBytes??live.bytesIn)||0));
      // On the first sample establish a baseline. Counter resets/session changes start a new baseline.
      let downloadDelta=0,uploadDelta=0;
      if(prev){
        downloadDelta=download>=Number(prev.download_bytes)?download-Number(prev.download_bytes):download;
        uploadDelta=upload>=Number(prev.upload_bytes)?upload-Number(prev.upload_bytes):upload;
        if(prev.session_id&&live.sessionId&&prev.session_id!==live.sessionId){downloadDelta=download;uploadDelta=upload;}
      }
      // Compare-and-swap the exact baseline read before this sample. Concurrent
      // collectors cannot both advance it, even when a lease expires mid-pass.
      const applied=await db.withTransaction(async client=>{
        const saved=await client.query(
          `INSERT INTO customer_usage_counters(customer_id,username,interface_name,download_bytes,upload_bytes,session_id,sampled_at) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()) ON CONFLICT(customer_id) DO UPDATE SET username=EXCLUDED.username,interface_name=EXCLUDED.interface_name,download_bytes=EXCLUDED.download_bytes,upload_bytes=EXCLUDED.upload_bytes,session_id=EXCLUDED.session_id,sampled_at=clock_timestamp()
           WHERE $7::boolean AND customer_usage_counters.tenant_id=EXCLUDED.tenant_id
             AND customer_usage_counters.sampled_at=$8::timestamptz
             AND customer_usage_counters.sampled_at <= $12::timestamptz
             AND customer_usage_counters.download_bytes=$9 AND customer_usage_counters.upload_bytes=$10
             AND customer_usage_counters.session_id IS NOT DISTINCT FROM $11`,
          [customer.id,customer.username,live.interface||null,download,upload,live.sessionId||null,Boolean(prev),prev?.sample_version,prev?.download_bytes,prev?.upload_bytes,prev?.session_id,customer.pass_started]
        );
        if(saved.rowCount!==1)return false;
        if(downloadDelta||uploadDelta){
          const daily=await client.query(
            "INSERT INTO customer_usage_daily(customer_id,usage_date,download_bytes,upload_bytes,updated_at) VALUES($1,$2::date,$3,$4,NOW()) ON CONFLICT(customer_id,usage_date) DO UPDATE SET download_bytes=customer_usage_daily.download_bytes+EXCLUDED.download_bytes,upload_bytes=customer_usage_daily.upload_bytes+EXCLUDED.upload_bytes,updated_at=NOW() WHERE customer_usage_daily.tenant_id=EXCLUDED.tenant_id",
            [customer.id,date,downloadDelta,uploadDelta]
          );
          if(daily.rowCount===0)throw new Error("Usage aggregate was not updated.");
        }else{
          await client.query("INSERT INTO customer_usage_daily(customer_id,usage_date) VALUES($1,$2::date) ON CONFLICT(customer_id,usage_date) DO NOTHING",[customer.id,date]);
        }
        return true;
      });
      if(!applied)return;
      sampled++;
    };
    // Bulk path: one router snapshot + one previous-counters query for the
    // whole pass, instead of full /ppp/active/print + /interface/print +
    // monitor-traffic and a counters SELECT per customer every 5 minutes.
    // Any failure before the first write falls back to the legacy
    // per-customer path so a router where bulk reads fail never regresses.
    let snapshot=null,prevByCustomer=null;
    try{
      if(typeof mikrotikService.getPppoeUsageSnapshot!=="function")throw new Error("getPppoeUsageSnapshot unavailable");
      const raw=await mikrotikService.getPppoeUsageSnapshot();
      snapshot=new Map();
      const entries=raw instanceof Map?raw.entries():(Array.isArray(raw)?raw.map(row=>[String(row?.username||"").toLowerCase(),row]):null);
      if(!entries)throw new Error("usage snapshot returned an unexpected shape");
      for(const [key,row] of entries){if(row&&key)snapshot.set(String(key).toLowerCase(),row);}
      const onlineIds=customers.rows.filter(c=>snapshot.has(String(c.username).toLowerCase())).map(c=>c.id);
      prevByCustomer=new Map();
      if(onlineIds.length){
        const prevResult=await db.query("SELECT customer_id,download_bytes,upload_bytes,session_id,interface_name,sampled_at::text AS sample_version FROM customer_usage_counters WHERE customer_id = ANY($1)",[onlineIds]);
        for(const row of prevResult.rows)prevByCustomer.set(row.customer_id,row);
      }
    }catch(snapshotError){
      console.warn("[USAGE RECORD] Bulk usage snapshot unavailable ("+snapshotError.message+"); falling back to per-customer sampling.");
      snapshot=null;prevByCustomer=null;
    }
    if(snapshot){
      for(const customer of customers.rows){
        const live=snapshot.get(String(customer.username).toLowerCase());
        if(!live||!live.online)continue;
        try{await processCustomer(customer,live,prevByCustomer.get(customer.id));}
        catch(error){failed++;console.warn("[USAGE RECORD] Failed for "+customer.username+": "+error.message);}
      }
    }else{
      for(const customer of customers.rows){
        try{
          const live=await mikrotikService.getPppoeLiveTraffic(customer.username);
          if(!live.online)continue;
          await processCustomer(customer,live,async()=>{
            const prevResult=await db.query("SELECT download_bytes,upload_bytes,session_id,interface_name,sampled_at::text AS sample_version FROM customer_usage_counters WHERE customer_id=$1",[customer.id]);
            return prevResult.rows[0];
          });
        }catch(error){failed++;console.warn("[USAGE RECORD] Failed for "+customer.username+": "+error.message);}
      }
    }
    if(customers.rows.length){
      try{
        await ipdrService.syncSessionSnapshot({serviceType:"pppoe",sessions:ipdrSnapshot});
      }catch(ipdrErr){
        console.warn("[IPDR PPPoE] Session snapshot sync failed (non-blocking):",ipdrErr.message);
      }
    }
    // FUP evaluation runs on its own schedule (jobs/fupEvaluator.js,
    // own advisory lock) — NOT inside this pass. Riding the collector
    // lock meant only the lock-winning instance ever evaluated, so auto
    // FUP silently never fired on the instance that kept losing.
    const fup=null;
    if(sampled||failed)console.log("[USAGE RECORD] Sampled="+sampled+" failed="+failed+" skippedNoInterface="+skippedNoInterface+" date="+date);
    return {sampled,failed,skippedNoInterface,fup};
  }catch(error){console.error("[USAGE RECORD] Collector failed:",error.message);return {sampled,failed:failed+1,error:error.message};}
  finally{
    running=false;
    if(lease&&typeof lease.release==="function")await lease.release();
  }
}

function startUsageCollector(){
  const tenantContext=require("../services/tenantContext");
  const runAll=()=>tenantContext.forEachActiveTenant(()=>collectCustomerUsage());
  runAll().catch(e=>console.error("[USAGE RECORD] Initial sample failed:",e.message));
  return setInterval(()=>runAll().catch(e=>console.error("[USAGE RECORD] Scheduled sample failed:",e.message)),5*60*1000);
}
module.exports={collectCustomerUsage,startUsageCollector,USAGE_COLLECTOR_LOCK_KEY};
