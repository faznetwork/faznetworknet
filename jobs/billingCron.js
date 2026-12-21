const db=require("../db");
const {parseTargetRouterId}=require("../utils/targetRouterId");
const mikrotikService=require("../services/mikrotikService");
const {logAuditAction}=require("../utils/auditLogger");
const churnService=require("../services/churnService");
const {acquireJobLease}=require("../services/jobLeaseService");

const EXPIRED_PROFILE="EXPIRED-PROFILE";
const BILLING_EXPIRY_LOCK_KEY=20261213;
const EXPIRY_WARNING_LOCK_KEY=20261217;
const BILLING_LEASE_TTL_MS=300000;

async function withBillingLock(lockKey,label,fn,jobName){
  let lease=null;
  try{
    try{
      lease=await acquireJobLease(db,lockKey,{jobName:jobName||("billing:"+lockKey),ttlMs:BILLING_LEASE_TTL_MS});
      if(!lease.acquired){
        console.log("["+label+"] Skipped: another instance holds the lease.");
        return {skipped:true,reason:"lock-held"};
      }
    }catch(lockErr){
      console.warn("["+label+"] Lease unavailable ("+lockErr.message+"); skipping tick.");
      return {skipped:true,reason:"lease-unavailable"};
    }
    return await fn();
  }finally{
    if(lease&&typeof lease.release==="function")await lease.release();
  }
}
let expiryWarningInterval=null;
const WARNING_RETRY_MINUTES=[15,30,60,180,360,360,360];


async function runExpiryWarnings(){
  const db= require("../db");
  const appSettings=require("../services/appSettings");
  try{
    const settings=await appSettings.getAllSettings();
    const companyName=String(settings.company_name||"").trim();
    const dueDateSql="(NOW() AT TIME ZONE 'Asia/Dhaka')::date + 2";
    const [pppoe,hotspot]=await Promise.all([
      db.query("SELECT id,username,full_name,email,package_name,profile,monthly_bill,monthly_bill AS amount,phone,expiration_date,billing_status FROM customers WHERE expiration_date="+dueDateSql+" AND phone IS NOT NULL AND BTRIM(phone)<>'' AND LOWER(COALESCE(status,'')) NOT IN ('expired','inactive','left','suspended') ORDER BY expiration_date,username"),
      db.query("SELECT username,phone,price AS amount,(expires_at AT TIME ZONE 'Asia/Dhaka')::date AS expiration_date FROM hotspot_vouchers WHERE expires_at IS NOT NULL AND (expires_at AT TIME ZONE 'Asia/Dhaka')::date="+dueDateSql+" AND phone IS NOT NULL AND BTRIM(phone)<>'' AND LOWER(COALESCE(status,'')) IN ('active','unused','pending_claim') ORDER BY expires_at,username")
    ]);
    let checked=0,sent=0;
    const dispatch=require("../services/notificationDispatcher").dispatchNow;
    for(const [userType,rows] of [["pppoe",pppoe.rows||[]],["hotspot",hotspot.rows||[]]]){
      for(const customer of rows){
        checked++;
        const username=String(customer.username||"").trim();if(!username||!customer.phone)continue;
        const expiry=String(customer.expiration_date||"").slice(0,10);
        const eventKey="expiry_warning:"+userType+":"+username.toLowerCase()+":"+expiry;
        const claim=await db.query(`INSERT INTO sms_notification_log(event_key,event_type,username,phone,status,attempt_count,next_attempt_at,lease_until,sms_status,whatsapp_status)
          VALUES($1,'expiry_warning',$2,$3,'pending',1,NULL,NOW()+INTERVAL '2 minutes','pending','pending')
          ON CONFLICT(tenant_id,event_key) DO UPDATE SET status='pending',phone=EXCLUDED.phone,
            attempt_count=sms_notification_log.attempt_count+1,next_attempt_at=NULL,
            lease_until=NOW()+INTERVAL '2 minutes'
          WHERE sms_notification_log.status='pending'
            AND sms_notification_log.attempt_count<8
            AND COALESCE(sms_notification_log.next_attempt_at,'-infinity'::timestamptz)<=NOW()
            AND COALESCE(sms_notification_log.lease_until,'-infinity'::timestamptz)<=NOW()
          RETURNING event_key,attempt_count,sms_status,whatsapp_status`,[eventKey,username,customer.phone]);
        if(!claim.rows.length)continue;
        const claimed=claim.rows[0];
        const channels=['sms','whatsapp'].filter(channel=>['pending','failed'].includes(String(claimed[channel+'_status']||'pending')));
        let dispatchedOutcomes=null;
        try{
          let warningMessage="Reminder from "+companyName+": your internet service expires in 2 days. Please renew on time to avoid service interruption.";
          if(userType==="pppoe"&&customer.id){const pdfNotify=await require("../services/invoicePdfNotification").sendInvoicePdfNotification({customer,transaction:null,event:"expiry_warning",req:null});warningMessage+=require("../services/invoicePdfNotification").pdfLinkSuffix(pdfNotify);}
          const result=await dispatch({userType,event:"expiry_warning",to:customer.phone,username,message:warningMessage,channels,variables:{name:customer.full_name||username,username,amount:customer.amount,expiry_date:expiry}});
          const outcomes=Object.fromEntries((result.results||[]).map(item=>[item.channel,item.status||'failed']));
          dispatchedOutcomes=outcomes;
          const smsStatus=outcomes.sms||claimed.sms_status||'pending',whatsappStatus=outcomes.whatsapp||claimed.whatsapp_status||'pending';
          const retryNeeded=[smsStatus,whatsappStatus].some(status=>['pending','failed'].includes(status));
          const exhausted=Number(claimed.attempt_count)>=8&&retryNeeded;
          const terminal=!retryNeeded||exhausted;
          const backoff=WARNING_RETRY_MINUTES[Math.min(Math.max(0,Number(claimed.attempt_count)-1),WARNING_RETRY_MINUTES.length-1)];
          await db.query(`UPDATE sms_notification_log SET sms_status=$2::varchar,whatsapp_status=$3::varchar,
            status=$4::varchar,sent_at=CASE WHEN $4::varchar='sent' THEN COALESCE(sent_at,NOW()) ELSE sent_at END,
            next_attempt_at=CASE WHEN $4::varchar='pending' THEN NOW()+make_interval(mins=>$5::int) ELSE NULL END,
            lease_until=NULL WHERE event_key=$1`,[eventKey,smsStatus,whatsappStatus,exhausted?'failed':terminal?(smsStatus==='sent'||whatsappStatus==='sent'?'sent':'complete'):'pending',backoff]);
          if(smsStatus==='sent'||whatsappStatus==='sent')sent++;
        }catch(error){
          const smsStatus=dispatchedOutcomes?.sms||(['sent','skipped'].includes(claimed.sms_status)?claimed.sms_status:'failed');
          const whatsappStatus=dispatchedOutcomes?.whatsapp||(['sent','skipped'].includes(claimed.whatsapp_status)?claimed.whatsapp_status:'failed');
          const retryNeeded=[smsStatus,whatsappStatus].some(status=>['pending','failed'].includes(status));
          const exhausted=Number(claimed.attempt_count)>=8&&retryNeeded;
          const finalStatus=exhausted?'failed':retryNeeded?'pending':(smsStatus==='sent'||whatsappStatus==='sent'?'sent':'complete');
          const backoff=WARNING_RETRY_MINUTES[Math.min(Math.max(0,Number(claimed.attempt_count)-1),WARNING_RETRY_MINUTES.length-1)];
          await db.query(`UPDATE sms_notification_log SET sms_status=$2::varchar,whatsapp_status=$3::varchar,
            status=$4::varchar,next_attempt_at=CASE WHEN $4::varchar='pending' THEN NOW()+make_interval(mins=>$5::int) ELSE NULL END,
            lease_until=NULL WHERE event_key=$1`,[eventKey,smsStatus,whatsappStatus,finalStatus,backoff]).catch(()=>{});
          console.warn("[Notification Hub] Expiry warning failed for "+username+":",error.message);
        }
      }
    }
    return {checked,sent};
  }catch(error){
    console.warn("[Notification Hub] Expiry warning scan skipped:",error.message);
    return {checked:0,sent:0};
  }
}
// Opt-in auto-renew from wallet, run at the TOP of the per-customer expiry
// loop (before any router mutation). Returns true when the customer was
// renewed (or charged with the renewal standing) so the caller skips the
// expiry for that customer; false when the normal expiry path should run.
// The charge itself is atomic + idempotent inside renewWithWallet
// (advisory lock + FOR UPDATE + idempotency key), so a customer can never
// be double-charged by two cron runs.
async function tryWalletAutoRenew(customer){
  const companyName=await require("../services/tenantBrand").getTenantCompanyName();
  const expiryDate=require("../services/renewalService").normalizeDate(customer.expiration_date);
  const paymentController=require("../controllers/paymentController");
  let pkg=null;
  try{pkg=await paymentController.getCustomerPackage(customer.username);}catch(_){pkg=null;}
  const price=Number((pkg&&pkg.price)||customer.monthly_bill||0);
  const balance=Number(customer.wallet_balance||0);
  if(!Number.isFinite(price)||price<=0){
    console.log("[BILLING EXPIRATION] Auto-renew skipped for "+customer.username+": no plan price.");
    return false;
  }
  if(balance<price){
    console.log("[BILLING EXPIRATION] Auto-renew skipped for "+customer.username+": wallet ৳"+balance.toFixed(2)+" below plan fee ৳"+price.toFixed(2)+".");
    return false;
  }
  const walletService=require("../services/customerWalletService");
  let result;
  try{
    result=await walletService.renewWithWallet({customerId:customer.id,idempotencyKey:"auto-renew:"+customer.id+":"+expiryDate,createdBy:"billing-cron:auto-renew"});
  }catch(error){
    if(error&&error.code==="ROUTER_PROVISIONING_PENDING"&&error.charged===true){
      // The charge stands and the DB renewal is done — never expire a
      // paying customer, and never re-charge on the next run.
      console.warn("[BILLING EXPIRATION] Auto-renew charged but router provisioning is pending for "+customer.username+"; customer stays renewed, expiry skipped.");
      await logAuditAction({customerId:customer.id,adminId:"billing-cron",action:"AUTO_RENEW",details:{message:"Auto-renewed from wallet; router provisioning pending",username:customer.username,amount:price,newExpiration:error.newExpiration||null,balanceAfter:error.balanceAfter||null,routerPending:true},ipAddress:null});
      await require("../services/invoicePdfNotification").sendInvoicePdfNotification({customer,transaction:null,event:"renewal",req:null});
      return true;
    }
    if(error&&(error.code==="INSUFFICIENT_BALANCE"||error.code==="NO_PLAN_PRICE"||error.code==="WALLET_NOT_FOUND")){
      console.log("[BILLING EXPIRATION] Auto-renew did not charge "+customer.username+": "+(error.message||error.code)+". Expiring normally.");
      return false;
    }
    console.error("[BILLING EXPIRATION] Auto-renew failed for "+customer.username+":",error&&error.message||error);
    return false;
  }
  // Success: WhatsApp confirmation (best-effort; a delivery failure never
  // undoes the renewal) + audit.
  const whatsappService=require("../services/whatsappService");
  const pdfNotify=await require("../services/invoicePdfNotification").sendInvoicePdfNotification({customer,transaction:null,event:"renewal",req:null});
  const pdfSuffix=require("../services/invoicePdfNotification").pdfLinkSuffix(pdfNotify);
  const message=companyName+": Your "+(result.planName||customer.package_name||"plan")+" plan was auto-renewed from your wallet. Amount charged: ৳"+Number(result.price||price).toFixed(2)+". New expiry: "+String(result.newExpiration||"").slice(0,10)+". Wallet balance: ৳"+Number(result.balanceAfter||0).toFixed(2)+". Thank you!"+pdfSuffix;
  try{
    await whatsappService.sendMessage({to:customer.phone,message,event:"wallet_auto_renew",userType:"pppoe"});
  }catch(waError){
    console.warn("[BILLING EXPIRATION] Auto-renew WhatsApp confirmation failed for "+customer.username+":",waError&&waError.message||waError);
  }
  await logAuditAction({customerId:customer.id,adminId:"billing-cron",action:"AUTO_RENEW",details:{message:"Auto-renewed from wallet",username:customer.username,amount:Number(result.price||price),planName:result.planName||customer.package_name||null,newExpiration:result.newExpiration||null,balanceAfter:result.balanceAfter||null,replayed:result.replayed||false},ipAddress:null});
  console.log("[BILLING EXPIRATION] Auto-renewed "+customer.username+" from wallet to "+String(result.newExpiration||"").slice(0,10)+".");
  return true;
}

async function runBillingExpiration(){
  const tenantId=require("../services/tenantContext").requireTenantId();
  const startedAt=Date.now();
  const companyName=await require("../services/tenantBrand").getTenantCompanyName();
  try{
    await runExpiryWarnings();
    // Single fixed expiry policy: quarantine only. The grace period is the
    // only configurable part: expiry is acted on once
    // expiration_date <= (Dhaka today - graceDays). With grace 0, a customer
    // whose expiry date is today is expired at 00:00 Asia/Dhaka today.
    const policyRows=await db.query("SELECT key,value FROM app_settings WHERE key='grace_period_days'");
    const policy=Object.fromEntries((policyRows.rows||[]).map(row=>[row.key,row.value]));
    const graceDays=Math.max(0,Math.min(7,Number.parseInt(policy.grace_period_days||"0",10)||0));
    // Expiration dates are Bangladesh calendar dates. An explicit migration
    // override allows billing to be marked expired without changing live service.
    // Select ALL past-grace customers including already-expired ones: the
    // pppoe_users mirror is never trusted alone, live router state decides.
    const q=await db.query(
      "SELECT customers.id,customers.tenant_id,customers.username,customers.full_name,customers.package_name,customers.phone,customers.expiration_date,customers.status,customers.billing_expiry_override,customers.wallet_balance,customers.wallet_auto_renew,customers.monthly_bill,customers.email,customers.profile,customers.billing_status,customers.static_ip,COALESCE(p.router_id::text, NULLIF(BTRIM(customers.router_id::text), '')) AS target_router_id,u.profile AS mirror_profile FROM customers LEFT JOIN public.pops p ON p.id=customers.pop_id AND p.tenant_id=customers.tenant_id LEFT JOIN pppoe_users u ON LOWER(u.username)=LOWER(customers.username) AND u.tenant_id=customers.tenant_id WHERE customers.tenant_id=$2 AND customers.expiration_date IS NOT NULL AND customers.expiration_date <= (NOW() AT TIME ZONE 'Asia/Dhaka')::date - $1::int AND LOWER(COALESCE(customers.status,'')) NOT IN ('suspended','inactive','left') ORDER BY customers.expiration_date ASC,customers.id ASC",
      [graceDays,tenantId]
    );
    if(!q.rows.length){
      console.log("[BILLING EXPIRATION] No overdue customers found.");
      return {grace_period_days:graceDays,checked:0,expired:0,quarantined:0,reconciled_from_drift:0,already_quarantined:0,skipped_grace:0,skipped_override:0,router_unresolved:0,secret_not_found:0,failed:0,issues:[]};
    }

    const ensuredRouters=new Set();
    // Per-router bulk secret snapshot, once per run (no N+1).
    const routerSnapshots=new Map();
    try{
      const routerRows=await db.query("SELECT id FROM router_devices WHERE is_active=TRUE AND api_type='native_api' ORDER BY id ASC");
      for(const row of (routerRows.rows||[])){
        const rid=parseTargetRouterId(row.id);
        if(rid===null)continue;
        try{
          const svc=await mikrotikService.getMikroTikService(rid);
          const secrets=await svc.fetchExistingSecrets();
          const index=new Map();
          for(const secret of (Array.isArray(secrets)?secrets:[])){
            index.set(String(secret.name||"").trim().toLowerCase(),secret);
          }
          routerSnapshots.set(rid,{svc,index});
        }catch(snapshotError){
          console.error("[BILLING EXPIRATION] Router "+rid+" secret snapshot failed:",snapshotError.message);
          routerSnapshots.set(rid,{svc:null,index:null,error:snapshotError});
        }
      }
    }catch(routerListError){
      console.error("[BILLING EXPIRATION] Active router list failed:",routerListError.message);
    }
    let expired=0,quarantined=0,failed=0,renewed=0,reconciledFromDrift=0,skippedOverride=0,routerUnresolved=0,alreadyQuarantined=0,secretNotFound=0;
    const issues=[];
    const addIssue=(customer,reason,liveSecret)=>{if(issues.length<50)issues.push({username:customer.username,expiration_date:String(customer.expiration_date||"").slice(0,10),status:customer.status,reason,live_profile:liveSecret?String(liveSecret.profile||""):null,live_remote_address:liveSecret?String(liveSecret.remoteAddress||liveSecret["remote-address"]||""):null});};
    for(const customer of q.rows){
      try{
        // Opt-in auto-renew from wallet: if the customer opted in and the
        // wallet covers the plan fee, renew with the wallet instead of
        // expiring the line. This runs BEFORE any router mutation.
        if(customer.wallet_auto_renew===true){
          if(await tryWalletAutoRenew(customer)){renewed++;continue;}
        }
        const overridden=customer.billing_expiry_override===true;
        const alreadyExpired=String(customer.status||"").trim().toLowerCase()==="expired";
        if(overridden){
          skippedOverride++;
          addIssue(customer,"billing_expiry_override",null);
          if(alreadyExpired)continue;
        }
        const eligible=`id=$1 AND tenant_id=$2 AND expiration_date IS NOT NULL
          AND expiration_date <= (NOW() AT TIME ZONE 'Asia/Dhaka')::date - $3::int
          AND LOWER(status) NOT IN ('suspended','inactive','left')
          AND billing_expiry_override IS ${overridden?'TRUE':'NOT TRUE'}`;
        const bindings=[customer.id,tenantId,graceDays];
        // Live-router reconciliation: resolve router + live secret.
        const targetId=overridden?null:parseTargetRouterId(customer.target_router_id);
        let resolvedRouterSvc=null;
        let liveSecret=null;
        let snapshotKnown=false;
        if(!overridden&&routerSnapshots.size){
          const usernameKey=String(customer.username||"").trim().toLowerCase();
          if(routerSnapshots.has(targetId)){
            const snap=routerSnapshots.get(targetId);
            if(snap.index){snapshotKnown=true;resolvedRouterSvc=snap.svc;liveSecret=snap.index.get(usernameKey)||null;}
          }else if(targetId===null){
            const matches=[...routerSnapshots.entries()].filter(([,snap])=>snap.index&&snap.index.has(usernameKey));
            if(matches.length===1){
              snapshotKnown=true;resolvedRouterSvc=matches[0][1].svc;liveSecret=matches[0][1].index.get(usernameKey);
            }else if(matches.length===0&&routerSnapshots.size===1){
              const snap=[...routerSnapshots.values()][0];
              if(snap.index){snapshotKnown=true;resolvedRouterSvc=snap.svc;liveSecret=null;}
            }else{
              routerUnresolved++;
              addIssue(customer,"router_unresolved",null);
              console.error("[BILLING EXPIRATION] router_unresolved for "+customer.username+": secret found on "+matches.length+" active routers, no target router_id.");
              continue;
            }
          }
          if(snapshotKnown&&!liveSecret){
            secretNotFound++;
            addIssue(customer,"secret_not_found",null);
            console.error("[BILLING EXPIRATION] secret_not_found for "+customer.username+": no live PPPoE secret on resolved router.");
            continue;
          }
          if(snapshotKnown&&liveSecret){
            const liveProfile=String(liveSecret.profile||"").trim().toLowerCase();
            const liveDisabled=liveSecret.disabled===true||String(liveSecret.disabled).trim().toLowerCase()==="true";
            const liveRemote=String(liveSecret.remoteAddress||liveSecret["remote-address"]||"").trim();
            const hasStaticRemote=liveRemote!==""&&liveRemote!=="0.0.0.0";
            if(liveProfile===EXPIRED_PROFILE.toLowerCase()&&!liveDisabled&&!hasStaticRemote){
              const mirrorProfile=String(customer.mirror_profile||"").trim().toLowerCase();
              if(alreadyExpired&&mirrorProfile===EXPIRED_PROFILE.toLowerCase()){alreadyQuarantined++;continue;}
              if(alreadyExpired){
                const repaired=await db.withTransaction(async client=>{
                  const stillDue=await client.query(`SELECT id FROM customers WHERE ${eligible} FOR UPDATE`,bindings);
                  if(!stillDue.rows.length)return false;
                  await client.query("UPDATE pppoe_users SET profile=$1,status='expired',disabled=FALSE,billing_status='unpaid',synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($2)",[EXPIRED_PROFILE,customer.username]);
                  return true;
                });
                if(!repaired)continue;
                reconciledFromDrift++;
                continue;
              }
            }else if(alreadyExpired){
              reconciledFromDrift++;
            }
          }
        }
        let disconnected=false,quarantineRouter,savedRemote;
        const notificationDispatcher=require("../services/notificationDispatcher");
        const expiryDate=String(customer.expiration_date||"").slice(0,10);
        let notificationPayload;
        try{
          const committed=await db.withTransaction(async client=>{
            // Renewals lock this same customer before touching the secret.
            // Do not wait on a payment or act on a stale candidate.
            const fresh=await client.query(
              `SELECT id FROM customers WHERE ${eligible} AND username=$4 FOR UPDATE SKIP LOCKED`,
              [...bindings,customer.username]);
            if(!(fresh.rowCount ?? fresh.rows.length))return false;
            if(!overridden){
              const routerSvc=resolvedRouterSvc ?? (targetId===null
                ? mikrotikService : await mikrotikService.getMikroTikService(targetId));
              const routerKey=targetId ?? "default";
              if(!ensuredRouters.has(routerKey)&&typeof routerSvc.ensureExpiredProfile==="function"){
                await routerSvc.ensureExpiredProfile();
                ensuredRouters.add(routerKey);
              }
              // Quarantine only: the secret stays enabled and MAC binding intact
              // while the expired profile limits the line. Secrets are never
              // disabled here (disabled secrets flood MikroTik logs with
              // repeated authentication failures).
              const liveRemoteAddress=liveSecret?String(liveSecret.remoteAddress||liveSecret["remote-address"]||"").trim():"";
              if(liveRemoteAddress&&liveRemoteAddress!=="0.0.0.0"){
                if(!String(customer.static_ip||"").trim()){
                  await client.query("UPDATE customers SET static_ip=$1,updated_at=NOW() WHERE id=$2 AND tenant_id=$3 AND (static_ip IS NULL OR BTRIM(static_ip)='')",[liveRemoteAddress,customer.id,tenantId]);
                }
                quarantineRouter=routerSvc;
                savedRemote=liveRemoteAddress;
                await routerSvc.setSecretRemoteAddress(customer.username,"");
              }
              quarantineRouter=routerSvc;
              await routerSvc.toggleSecret(customer.username,false);
              await routerSvc.changeSecretProfile(customer.username,EXPIRED_PROFILE);
              // Do not mark billing expiry complete when RouterOS session removal fails.
              // A confirmed empty active-session list is also a successful disconnect outcome.
              const result=await routerSvc.kickActiveUser(customer.username);
              if(result?.kicked===true){
                disconnected=true;
              }else if(result?.count===0 && /already offline|no active pppoe session/i.test(String(result?.message||""))){
                disconnected=false;
              }else{
                throw new Error("RouterOS did not confirm active PPPoE session removal.");
              }
            }
            const changed=await client.query(
              `UPDATE customers SET status='expired',billing_status='unpaid',updated_at=NOW() WHERE ${eligible}`,bindings);
            if(changed.rowCount!==1)throw new Error("Expiry eligibility changed during quarantine.");
            const pdfNotify=await require("../services/invoicePdfNotification").sendInvoicePdfNotification({customer,transaction:null,event:"pppoe_expired",req:null});
            const pdfSuffix=require("../services/invoicePdfNotification").pdfLinkSuffix(pdfNotify);
            notificationPayload={userType:"pppoe",event:"pppoe_expired",customer,to:customer.phone,username:customer.username,message:"প্রিয় {name}, আপনার "+companyName+" সংযোগের মেয়াদ আজ শেষ হয়েছে এবং সংযোগটি সাময়িকভাবে বন্ধ রয়েছে। সংযোগটি পুনরায় চালু করতে রিচার্জ করুন। ধন্যবাদ।"+pdfSuffix,variables:{name:customer.full_name||customer.username,username:customer.username,package:customer.package_name||"",expiry_date:expiryDate,email_idempotency_key:"pppoe-expired:"+String(customer.id)+":"+expiryDate}};
            await churnService.recordStatusHistory(client.query.bind(client),{
              tenantId:customer.tenant_id,customerId:customer.id,username:customer.username,
              oldStatus:customer.status,newStatus:"expired",reason:"billing_expiry",changedBy:"billing-cron"
            });
            if(overridden){
              // Persist the billing state only; preserve profile, disabled flag and
              // active session for an explicitly overridden migration customer.
              await client.query(
                "UPDATE pppoe_users SET status='expired',billing_status='unpaid',synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($1)",
                [customer.username]
              );
            }else{
              // Quarantine only: profile switches to EXPIRED-PROFILE, the
              // secret stays enabled (disabled=FALSE).
              await client.query(
                "UPDATE pppoe_users SET profile=$1,status='expired',disabled=FALSE,billing_status='unpaid',synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($2)",
                [EXPIRED_PROFILE,customer.username]
              );
            }
            if(!overridden&&!alreadyExpired&&customer.phone){
              const emailResult=await notificationDispatcher.dispatchNow({...notificationPayload,channels:["email"],emailClient:client});
              if(!emailResult.success)throw new Error("Billing expiration was not committed because transactional email enqueue failed: "+JSON.stringify(emailResult.results||[]));
            }
            return true;
          });
          if(!committed)continue;
        }catch(error){
          // A database rollback cannot undo RouterOS. Re-read under lock so
          // compensation uses the current active package, including a renewal.
          if(quarantineRouter){
            try{
              await db.withTransaction(async client=>{
                const {rows}=await client.query(
                  "SELECT username,profile,static_ip,fup_throttled,fup_active_profile FROM customers WHERE id=$1 AND tenant_id=$2 AND status='active' AND username=$3 FOR UPDATE",
                  [customer.id,tenantId,customer.username]);
                const active=rows[0];
                if(!active)return;
                const profile=active.fup_throttled&&active.fup_active_profile||active.profile;
                const address=active.static_ip||savedRemote;
                const failures=[];
                for(const restore of [
                  ()=>quarantineRouter.changeSecretProfile(active.username,profile),
                  ()=>address&&quarantineRouter.setSecretRemoteAddress(active.username,address),
                  ()=>quarantineRouter.kickActiveUser(active.username)
                ]){
                  try{await restore();}catch(err){failures.push(err.message);}
                }
                if(failures.length)throw new Error(failures.join(", "));
              });
            }catch(restoreError){
              throw new Error(error.message+"; router restore failed: "+restoreError.message);
            }
          }
          throw error;
        }
        if(!overridden)quarantined++;
        if(!overridden&&!alreadyExpired&&customer.phone){
          notificationDispatcher.dispatchNotification({...notificationPayload,excludeChannels:["email"]});
        }

        await logAuditAction({
          customerId:customer.id,
          adminId:"billing-cron",
          action:"AUTO_EXPIRE",
          details:{
            message:overridden
              ?"Billing marked expired under explicit migration override; live PPPoE service unchanged"
              :"Auto-expired: Moved to EXPIRED-PROFILE (1k/1k) due to unpaid bill",
            username:customer.username,
            expirationDate:customer.expiration_date,
            expiredProfile:overridden?null:EXPIRED_PROFILE,
            expiryAction:overridden?"migration_override":"quarantine",
            gracePeriodDays:graceDays,
            migrationOverride:overridden,
            sessionDisconnected:disconnected
          },
          ipAddress:null
        });
        expired++;
      }catch(error){
        failed++;
        addIssue(customer,error.message,null);
        console.error("[BILLING EXPIRATION] Failed for "+customer.username+":",error.message);
      }
    }

    let skippedGrace=0;
    try{
      const graceCount=await db.query("SELECT COUNT(*)::int AS count FROM customers WHERE LOWER(COALESCE(status,''))='expired' AND expiration_date IS NOT NULL AND expiration_date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date - $1::int",[graceDays]);
      skippedGrace=Number(graceCount.rows?.[0]?.count||0);
    }catch(graceError){console.error("[BILLING EXPIRATION] skipped_grace count failed:",graceError.message);}
    console.log("[BILLING EXPIRATION] Completed. checked="+q.rows.length+" quarantined="+quarantined+" reconciled_from_drift="+reconciledFromDrift+" skipped_override="+skippedOverride+" router_unresolved="+routerUnresolved+" renewed="+renewed+" failed="+failed+" durationMs="+(Date.now()-startedAt));
    return {grace_period_days:graceDays,checked:q.rows.length,expired,quarantined,reconciled_from_drift:reconciledFromDrift,already_quarantined:alreadyQuarantined,skipped_grace:skippedGrace,skipped_override:skippedOverride,router_unresolved:routerUnresolved,secret_not_found:secretNotFound,renewed,failed,issues};
  }catch(error){
    console.error("[BILLING EXPIRATION] Worker failed:",error.message);
    return {checked:0,expired:0,failed:1,error:error.message};
  }
}

function startBillingCron(){
  const tenantContext=require("../services/tenantContext");
  const runAllBilling=()=>withBillingLock(BILLING_EXPIRY_LOCK_KEY,"BILLING EXPIRATION",()=>tenantContext.forEachActiveTenant(()=>runBillingExpiration()),"billing_expiration");
  const retryPgw=()=>tenantContext.forEachActiveTenant(()=>require("../services/pgwProvisioning").retry())
    .then(results=>{for(const r of results||[])if(r&&r.ok===false)console.error("[PGW] Retry failed for tenant "+r.tenantId+":",r.error?.message||r.error);})
    .catch(error=>console.error("[PGW] Retry scan failed:",error.message));
  const sweepOutbox=()=>tenantContext.forEachActiveTenant(async()=>{
    const tid=tenantContext.getCurrentTenantId();
    const outbox=require("../services/notificationOutboxService");
    const whatsappService=require("../services/whatsappService");
    const smsService=require("../services/smsService");
    return outbox.flush({tenantId:tid,send:row=>row.channel==="whatsapp"
      ? whatsappService.sendMessage({to:row.recipient,message:row.message,event:row.event_key,tenantId:tid})
      : smsService.sendSms({to:row.recipient,message:row.message,event:row.event_key})});
  }).then(results=>{for(const r of results||[])if(r&&r.ok===false)console.error("[Notification Outbox] Sweep failed for tenant "+r.tenantId+":",r.error?.message||r.error);})
    .catch(error=>console.error("[Notification Outbox] Sweep failed:",error.message));
  setInterval(sweepOutbox,60000).unref?.();
  retryPgw();
  setInterval(retryPgw, 60000).unref?.();
  const runAllWarnings=()=>withBillingLock(EXPIRY_WARNING_LOCK_KEY,"EXPIRY WARNINGS",()=>tenantContext.forEachActiveTenant(()=>runExpiryWarnings()),"billing_expiry_warnings");
  runAllBilling().catch(error=>console.error("[BILLING EXPIRATION] Initial run failed:",error.message));
  if(expiryWarningInterval)clearInterval(expiryWarningInterval);
  expiryWarningInterval=setInterval(()=>runAllWarnings().catch(error=>console.error("[Notification Hub] Expiry warning retry scan failed:",error.message)),15*60*1000);
  expiryWarningInterval.unref?.();
  // Align the hourly expiry run to the top of the clock hour. Asia/Dhaka is a
  // whole-hour offset from UTC, so a run at the top of the hour also lands at
  // 00:00 Asia/Dhaka — the moment an expiry date becomes the first expired
  // day. Without alignment the run could land up to ~59 minutes late.
  const msPerHour=60*60*1000;
  const delayMs=msPerHour-(Date.now()%msPerHour);
  const timer=setTimeout(()=>{
    runAllBilling().catch(error=>console.error("[BILLING EXPIRATION] Scheduled run failed:",error.message));
    const interval=setInterval(
      ()=>runAllBilling().catch(error=>console.error("[BILLING EXPIRATION] Scheduled run failed:",error.message)),
      msPerHour
    );
    interval.unref?.();
  },delayMs);
  timer.unref?.();
  return timer;
}

module.exports={runBillingExpiration,startBillingCron,runExpiryWarnings,EXPIRED_PROFILE};
