"use strict";
const db=require("../db");
const crypto=require("node:crypto");
const settingsService=require("../services/appSettings");
const smsService=require("../services/smsService");
const whatsappService=require("../services/whatsappService");

const activeWorkers=new Set();
let recoveryTimer=null;
const MAX_RECIPIENTS=5000;
const MIN_DELAY_MS=1500;
const MAX_DELAY_MS=3000;

function normalizePhone(value){
 let digits=String(value||"").replace(/\D/g,"");
 if(digits.startsWith("00880"))digits=digits.slice(2);
 if(digits.startsWith("01")&&digits.length===11)digits="88"+digits;
 if(digits.startsWith("1")&&digits.length===10)digits="880"+digits;
 return /^8801[3-9]\d{8}$/.test(digits)?digits:"";
}
function dedupeRecipients(rows){
 const seen=new Set(),out=[];
 for(const row of rows||[]){
  const phone=normalizePhone(row.phone);
  if(!phone||seen.has(phone))continue;
  seen.add(phone);
  out.push({...row,customer_id:row.customer_id==null?null:Number(row.customer_id),phone,name:String(row.name||row.username||phone).trim().slice(0,200),username:String(row.username||"").slice(0,120),package:String(row.package||"").slice(0,160),expiry_date:String(row.expiry_date||"").slice(0,40),amount:row.amount==null?null:Number(row.amount)});
 }
 return out;
}
function renderBroadcastMessage(template,recipient,companyName=""){
 return smsService.renderTemplate(template,{
  company_name:require("../services/tenantBrand").fallbackCompanyName(companyName),
  name:recipient.name||recipient.username||recipient.phone,
  username:recipient.username||"",
  package:recipient.package||"",
  amount:recipient.amount==null?"":recipient.amount,
  expiry_date:recipient.expiry_date||""
 });
}
function randomDelayMs(random=Math.random){return MIN_DELAY_MS+Math.floor(random()*(MAX_DELAY_MS-MIN_DELAY_MS+1));}
function delay(ms){return new Promise(resolve=>setTimeout(resolve,ms));}

function normalizeLeftFilters(filters={}){
 const days=[30,60,90].includes(Number(filters.leftDays))?Number(filters.leftDays):90;
 const popId=Number(filters.popId||filters.pop_id)>0?Number(filters.popId||filters.pop_id):null;
 const zoneId=Number(filters.zoneId||filters.zone_id)>0?Number(filters.zoneId||filters.zone_id):null;
 const pkg=String(filters.package||"").trim().slice(0,120)||null;
 let cooldownDays=filters.cooldownDays===undefined||filters.cooldownDays===null||filters.cooldownDays===""?14:Number(filters.cooldownDays);
 if(!Number.isFinite(cooldownDays)||cooldownDays<0)cooldownDays=14;
 cooldownDays=Math.min(365,Math.floor(cooldownDays));
 return {leftDays:days,popId,zoneId,package:pkg,cooldownDays};
}
async function queryAudience(group,filters={},queryFn){
 const run=queryFn||db.query.bind(db);
 const expiredOnly=group==="expired_due";
 const popRaw=filters.popId||filters.pop_id;
 const popId=String(popRaw||'').toLowerCase()==='direct'?'direct':(Number(popRaw)>0?Number(popRaw):null);
 const zoneId=Number(filters.zoneId||filters.zone_id)>0?Number(filters.zoneId||filters.zone_id):null;
 const pppoeSql="SELECT id AS customer_id, 'pppoe' AS user_type, COALESCE(NULLIF(BTRIM(full_name),''),username) AS name, username, package_name AS package, phone, COALESCE(expiration_date::text,'') AS expiry_date, monthly_bill AS amount FROM customers WHERE phone IS NOT NULL AND BTRIM(phone)<>''";
 const hotspotSql="SELECT NULL::bigint AS customer_id, 'hotspot' AS user_type, COALESCE(NULLIF(BTRIM(phone),''),username) AS name, username, profile AS package, phone, COALESCE(expires_at::date::text,'') AS expiry_date, price AS amount FROM hotspot_vouchers WHERE phone IS NOT NULL AND BTRIM(phone)<>''";
 const expiry=" AND (LOWER(COALESCE(status,'')) IN ('expired','inactive','left','suspended','due','unpaid') OR expiration_date <= (NOW() AT TIME ZONE 'Asia/Dhaka')::date)";
 const hotspotExpiry=" AND (LOWER(COALESCE(status,'')) IN ('expired','inactive','due','unpaid') OR expires_at <= NOW())";
 const buildPppoeQuery=(extra="")=>{
  const params=[];let sql=pppoeSql+extra;
  if(popId==="direct"){sql+=" AND (pop_id IS NULL OR pop_id IN (SELECT id FROM public.pops WHERE reseller_id IS NULL AND name='FAZ Main (Direct)' AND tenant_id=customers.tenant_id))";}
  else if(popId){params.push(popId);sql+=" AND pop_id=$"+params.length;}
  if(zoneId){params.push(zoneId);sql+=" AND zone_id=$"+params.length;}
  return params.length?run(sql,params):run(sql);
 };
 const buildHotspotQuery=(extra="")=>{
  const params=[];let sql=hotspotSql+extra;
  if(zoneId){params.push(zoneId);sql+=" AND zone_id=$"+params.length;}
  return params.length?run(sql,params):run(sql);
 };
 let queries=[];
 if(group==="left"||group.startsWith("left_")){
  const f=normalizeLeftFilters({...filters,leftDays:filters.leftDays||Number(group.split("_")[1])||90});
  const params=[f.leftDays];let sql=pppoeSql+" AND LOWER(COALESCE(status,''))='left' AND left_at IS NOT NULL AND left_at>=NOW()-($1::int||' days')::interval";
  if(filters.tenantId){params.push(Number(filters.tenantId));sql+=" AND tenant_id=$"+params.length;}
  if(f.popId){params.push(f.popId);sql+=" AND pop_id=$"+params.length;}
  if(f.zoneId){params.push(f.zoneId);sql+=" AND zone_id=$"+params.length;}
  if(f.package){params.push(f.package);sql+=" AND package_name=$"+params.length;}
  if(f.cooldownDays>0){params.push(f.cooldownDays);sql+=" AND NOT EXISTS (SELECT 1 FROM broadcast_recipients r WHERE r.customer_id=customers.id AND r.created_at>=NOW()-($"+params.length+"::int||' days')::interval)";}
  queries=[run(sql,params)];
 }
 else if(group==="pppoe")queries=[buildPppoeQuery()];
 else if(group==="hotspot")queries=[buildHotspotQuery()];
 else if(expiredOnly)queries=popId?[buildPppoeQuery(expiry)]:[buildPppoeQuery(expiry),buildHotspotQuery(hotspotExpiry)];
 else queries=popId?[buildPppoeQuery()]:[buildPppoeQuery(),buildHotspotQuery()];
 const results=await Promise.all(queries);
 return dedupeRecipients(results.flatMap(result=>result.rows||[]));
}
function normalizeAudience(value){
 const group=String(value||"all").trim().toLowerCase();
 const aliases={"all_customers":"all","pppoe_only":"pppoe","hotspot_only":"hotspot","expired_due_users":"expired_due"};
 const normalized=aliases[group]||group;
 if(!["all","pppoe","hotspot","expired_due","left","left_30","left_60","left_90"].includes(normalized))throw new Error("Choose a supported audience group.");
 return normalized;
}
function normalizeChannels(value){
 const channels=[...new Set((Array.isArray(value)?value:[]).map(x=>String(x||"").trim().toLowerCase()))].filter(x=>["whatsapp","sms"].includes(x));
 if(!channels.length)throw new Error("Select at least one delivery channel.");
 return channels;
}
function fail(res,error,status=400){
 const message=String(error?.message||"Broadcast operation failed.");
 return res.status(status).json({success:false,message,error:message});
}
async function audienceCount(req,res){
 try{
  const group=normalizeAudience(req.query.group||"all"),recipients=await queryAudience(group,{leftDays:req.query.leftDays,popId:req.query.popId||req.query.pop_id,zoneId:req.query.zoneId||req.query.zone_id,package:req.query.package,cooldownDays:req.query.cooldownDays,tenantId:req.tenantId||req.tenant?.id});
  return res.set("Cache-Control","no-store").json({success:true,group,count:recipients.length});
 }catch(error){return fail(res,error,400);}
}
async function runBroadcast(id){
 const key=String(id);
 if(activeWorkers.has(key))return;
 activeWorkers.add(key);
 const workerToken=crypto.randomUUID();
 try{
  const lease=await db.query("UPDATE broadcast_logs SET status='running',started_at=COALESCE(started_at,NOW()),worker_token=$2,worker_lease_until=NOW()+INTERVAL '2 minutes',updated_at=NOW() WHERE id=$1 AND status IN ('queued','running') AND (worker_token IS NULL OR worker_lease_until IS NULL OR worker_lease_until<NOW()) RETURNING id",[id,workerToken]);
  if(!lease.rows?.length)return;
  const settings=await settingsService.getAllSettings();
  while(true){
   const heartbeat=await db.query("UPDATE broadcast_logs SET worker_lease_until=NOW()+INTERVAL '2 minutes',updated_at=NOW() WHERE id=$1 AND worker_token=$2 RETURNING id",[id,workerToken]);
   if(!heartbeat.rows?.length)break;
   const claimed=await db.query(
    "UPDATE broadcast_recipients SET status='sending',updated_at=NOW() WHERE id=(SELECT id FROM broadcast_recipients WHERE broadcast_id=$1 AND status='queued' ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) AND EXISTS(SELECT 1 FROM broadcast_logs WHERE id=$1 AND worker_token=$2) RETURNING *",
    [id,workerToken]
   );
   const recipient=claimed.rows?.[0];
   if(!recipient)break;
   const channels=String((await db.query("SELECT channel FROM broadcast_logs WHERE id=$1",[id])).rows?.[0]?.channel||"").split(",").filter(Boolean);
   const variables={company_name:require("../services/tenantBrand").fallbackCompanyName(settings.company_name),name:recipient.recipient_name||recipient.username||recipient.phone,username:recipient.username||"",package:recipient.package_name||"",amount:recipient.amount==null?"":recipient.amount,expiry_date:recipient.expiry_date||""};
   const message=smsService.renderTemplate((await db.query("SELECT message FROM broadcast_logs WHERE id=$1",[id])).rows?.[0]?.message||"",variables);
   const results={};const errors=[];
   for(const channel of channels){
    try{
     let result;
     if(channel==="whatsapp")result=await whatsappService.sendMessage({to:recipient.phone,message,event:"broadcast"});
     else if(channel==="sms")result=await smsService.sendSms({to:recipient.phone,message,event:"broadcast",variables,settings});
     else throw new Error("Unsupported broadcast channel.");
     if(result?.success===false)throw new Error("Provider reported unsuccessful delivery.");
     results[channel]={success:true,skipped:Boolean(result?.skipped),reason:result?.reason||undefined};
    }catch(error){results[channel]={success:false,error:String(error?.message||error).slice(0,300)};errors.push(channel+": "+String(error?.message||error).slice(0,180));}
   }
   const success=errors.length===0;
   await db.query("UPDATE broadcast_recipients SET status=$2,results=$3::jsonb,error=$4,updated_at=NOW() WHERE id=$1",[recipient.id,success?"sent":"failed",JSON.stringify(results),errors.length?errors.join("; ").slice(0,1000):null]);
   await db.query("UPDATE broadcast_logs SET success_count=success_count+$2,failed_count=failed_count+$3,updated_at=NOW() WHERE id=$1",[id,success?1:0,success?0:1]);
   const pending=await db.query("SELECT COUNT(*)::int AS count FROM broadcast_recipients WHERE broadcast_id=$1 AND status='queued'",[id]);
   if(Number(pending.rows?.[0]?.count||0)>0)await delay(randomDelayMs());
  }
  const remaining=await db.query("SELECT COUNT(*)::int AS count FROM broadcast_recipients WHERE broadcast_id=$1 AND status IN ('queued','sending')",[id]);
  await db.query("UPDATE broadcast_logs SET status=CASE WHEN $3=0 THEN 'completed' ELSE 'failed' END,completed_at=CASE WHEN $3=0 THEN NOW() ELSE completed_at END,worker_token=NULL,worker_lease_until=NULL,updated_at=NOW() WHERE id=$1 AND worker_token=$2",[id,workerToken,Number(remaining.rows?.[0]?.count||0)]);
 }catch(error){
  console.error("[Broadcast] Worker failed for job "+id+":",error.message);
  await db.query("UPDATE broadcast_logs SET status='failed',worker_token=NULL,worker_lease_until=NULL,updated_at=NOW() WHERE id=$1 AND worker_token=$2",[id,workerToken]).catch(()=>{});
 }finally{activeWorkers.delete(key);}
}
async function create(req,res){
 try{
  const body=req.body||{};
  const title=String(body.title||"").trim().slice(0,200);
  const message=String(body.message||"");
  const audience=normalizeAudience(body.audience);
  const channels=normalizeChannels(body.channels);
  if(!title)throw new Error("Enter a broadcast title.");
  if(!message.trim())throw new Error("Enter a broadcast message.");
  if(message.length>4000)throw new Error("Message must be 4,000 characters or fewer.");
  const settings=await settingsService.getAllSettings();
  for(const channel of channels){
   if(!settingsService.bool(settings["notification_channel_"+channel+"_enabled"]))throw new Error(channel.toUpperCase()+" is disabled in General Settings → Notification Hub.");
   if(channel==="sms"&&String(settings.sms_provider_mode||settings.sms_gateway_mode||"disabled")==="disabled")throw new Error("Configure and enable an SMS engine before broadcasting.");
  }
  const recipients=await queryAudience(audience,{leftDays:body.leftDays,popId:body.popId||body.pop_id,zoneId:body.zoneId||body.zone_id,package:body.package,cooldownDays:body.cooldownDays,tenantId:req.tenantId||req.tenant?.id});
  if(!recipients.length)throw new Error("No valid, unique phone numbers were found for this audience.");
  if(recipients.length>MAX_RECIPIENTS)throw new Error("This broadcast exceeds the safety limit of "+MAX_RECIPIENTS+" recipients. Narrow the audience and try again.");
  const tenantContext=require("../services/tenantContext");
  const tenantId=tenantContext.parseValidTenantId(req.tenantId??req.tenant?.id??tenantContext.getCurrentTenantId());
  if(!tenantId)throw new Error("Valid tenant context is required.");
  const job=await db.withTransaction(async client=>{
   const inserted=await client.query("INSERT INTO broadcast_logs(tenant_id,title,channel,audience,message,total_recipients,status) VALUES($1,$2,$3,$4,$5,$6,'queued') RETURNING id,title,channel,audience,total_recipients,status,created_at",[tenantId,title,channels.join(","),audience,message,recipients.length]);
   const id=inserted.rows[0].id;
   for(let offset=0;offset<recipients.length;offset+=100){
    const batch=recipients.slice(offset,offset+100),values=[],params=[];
    for(const row of batch){
     const start=params.length+1;
     values.push("($"+start+",$"+(start+1)+",$"+(start+2)+",$"+(start+3)+",$"+(start+4)+",$"+(start+5)+",$"+(start+6)+",$"+(start+7)+",$"+(start+8)+",$"+(start+9)+")");
     params.push(tenantId,id,row.customer_id||null,row.user_type||"pppoe",row.name,row.username,row.phone,row.package,row.expiry_date,row.amount);
    }
    await client.query("INSERT INTO broadcast_recipients(tenant_id,broadcast_id,customer_id,user_type,recipient_name,username,phone,package_name,expiry_date,amount) VALUES "+values.join(","),params);
   }
   return inserted.rows[0];
  });
  Promise.resolve().then(()=>runBroadcast(job.id));
  return res.status(202).set("Cache-Control","no-store").json({success:true,message:"Broadcast queued. Delivery will proceed with a randomized 1.5–3 second pause between recipients.",broadcast:job});
 }catch(error){return fail(res,error,400);}
}
async function progress(req,res){
 try{
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<1)throw new Error("Invalid broadcast ID.");
  const result=await db.query("SELECT id,title,channel,audience,total_recipients,success_count,failed_count,status,created_at,started_at,completed_at FROM broadcast_logs WHERE id=$1",[id]);
  const job=result.rows?.[0];if(!job)return fail(res,new Error("Broadcast not found."),404);
  const recipients=await db.query("SELECT id,recipient_name,username,phone,status,results,error,updated_at FROM broadcast_recipients WHERE broadcast_id=$1 ORDER BY id DESC LIMIT 30",[id]);
  return res.set("Cache-Control","no-store").json({success:true,broadcast:{...job,sent_count:Number(job.success_count||0),progress:job.total_recipients?Math.round((Number(job.success_count||0)+Number(job.failed_count||0))*100/Number(job.total_recipients)):100},recipients:recipients.rows||[]});
 }catch(error){return fail(res,error,400);}
}
async function history(req,res){
 try{const result=await db.query("SELECT id,title,channel,audience,total_recipients,success_count,failed_count,status,created_at,completed_at FROM broadcast_logs ORDER BY id DESC LIMIT 25");return res.set("Cache-Control","no-store").json({success:true,broadcasts:result.rows||[]});}
 catch(error){return fail(res,error,503);}
}
async function resumePendingBroadcasts(){
 const tenantContext=require("../services/tenantContext");
 try{
  const {rows,pendingCount}=await tenantContext.runUnscoped(async()=>{
   await db.query("UPDATE broadcast_recipients SET status='queued',updated_at=NOW() WHERE status='sending' AND broadcast_id IN (SELECT id FROM broadcast_logs WHERE status IN ('queued','running') AND (worker_token IS NULL OR worker_lease_until IS NULL OR worker_lease_until<NOW()))");
   await db.query("UPDATE broadcast_logs SET worker_token=NULL,worker_lease_until=NULL WHERE status IN ('queued','running') AND (worker_lease_until IS NULL OR worker_lease_until<NOW())");
   const result=await db.query("SELECT id,tenant_id FROM broadcast_logs WHERE status IN ('queued','running') AND (worker_token IS NULL OR worker_lease_until IS NULL OR worker_lease_until<NOW()) ORDER BY id");
   const pending=await db.query("SELECT COUNT(*)::int AS count FROM broadcast_logs WHERE status IN ('queued','running')");
   return {rows:result.rows||[],pendingCount:Number(pending.rows?.[0]?.count||0)};
  });
  for(const row of rows){
   const tid=tenantContext.parseValidTenantId(row.tenant_id);
   if(!tid)continue;
   Promise.resolve().then(()=>tenantContext.runWithTenant({tenantId:tid,isRoot:tid===1},()=>runBroadcast(row.id)));
  }
  if(rows.length)console.info("[Broadcast] Resumed "+rows.length+" queued broadcast job(s).");
  if(pendingCount>0&&!recoveryTimer){recoveryTimer=setTimeout(()=>{recoveryTimer=null;resumePendingBroadcasts();},30000);if(typeof recoveryTimer.unref==="function")recoveryTimer.unref();}
 }catch(error){console.warn("[Broadcast] Pending-job recovery skipped:",error.message);}
}
module.exports={audienceCount,create,progress,history,resumePendingBroadcasts,queryAudience,normalizeAudience,normalizeLeftFilters,normalizePhone,dedupeRecipients,renderBroadcastMessage,randomDelayMs,MIN_DELAY_MS,MAX_DELAY_MS,MAX_RECIPIENTS};
