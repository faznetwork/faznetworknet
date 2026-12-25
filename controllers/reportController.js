const db = require("../db");
const glService=require("../services/glService");
const glTenantId=(req)=>{const id=Number(req?.tenantId||req?.tenant?.id||require("../services/tenantContext").getCurrentTenantId());if(!(id>=1))throw new Error("tenant_id is required");return id;};
const clearGlCache=()=>{try{require("./glController").clearCache();}catch(_){}};
const {ALLOWED_CATEGORIES,normalizeSalesCategory,transactionCategorySql}=require("../services/hotspotSalesCategory");
const METHODS = new Set(["all","cash","bkash","nagad","rocket","upay","bank"]);
const SERVICES = new Set(["all","pppoe","hotspot"]);
const clean=(v,max=200)=>String(v??"").trim().slice(0,max);
const dateOrNull=v=>/^\d{4}-\d{2}-\d{2}$/.test(String(v||""))?String(v):null;
const toIsoDateDhaka=(v)=>{if(!v)return null;if(v instanceof Date)return Number.isNaN(v.getTime())?null:new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit"}).format(v);const s=String(v).trim();if(/^\d{4}-\d{2}-\d{2}/.test(s))return s.slice(0,10);const d=new Date(s);return Number.isNaN(d.getTime())?null:new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit"}).format(d);};
const money=v=>Number(v||0);
const EXPIRED_PROFILE_SENTINELS="('','expired','expired_profile','expired-profile')";
const IS_HOTSPOT_SQL="(hp.transaction_id IS NOT NULL OR COALESCE(t.claim_flow,'') IN ('hotspot','manual_hotspot') OR LOWER(COALESCE(t.service_type,''))='hotspot')";
const COLLECTION_JOINS_SQL=
 "LEFT JOIN LATERAL (SELECT c.full_name,c.package_name,c.pop_id,c.zone_id FROM customers c WHERE c.tenant_id=t.tenant_id AND LOWER(c.username)=LOWER(t.matched_username) ORDER BY c.id DESC LIMIT 1) c ON TRUE "+
 "LEFT JOIN LATERAL (SELECT hp.transaction_id,hp.voucher_id,hp.profile,hp.amount FROM hotspot_voucher_payments hp WHERE hp.transaction_id=t.id AND hp.tenant_id=t.tenant_id LIMIT 1) hp ON TRUE "+
 "LEFT JOIN LATERAL (SELECT v.profile,v.zone_id FROM hotspot_vouchers v WHERE v.tenant_id=t.tenant_id AND (v.id=hp.voucher_id OR v.transaction_id=t.id) AND LOWER(TRIM(COALESCE(v.profile,''))) NOT IN "+EXPIRED_PROFILE_SENTINELS+" ORDER BY CASE WHEN v.id=hp.voucher_id THEN 0 ELSE 1 END,v.id DESC LIMIT 1) hv ON TRUE";
const RESOLVED_HOTSPOT_PROFILE_SQL=
 "CASE WHEN NULLIF(TRIM(hp.profile),'') IS NOT NULL AND LOWER(TRIM(hp.profile)) NOT IN "+EXPIRED_PROFILE_SENTINELS+" THEN TRIM(hp.profile) "+
 "WHEN NULLIF(TRIM(hv.profile),'') IS NOT NULL THEN TRIM(hv.profile) ELSE NULL END";
const RESOLVED_PURPOSE_SQL=
 "CASE WHEN "+IS_HOTSPOT_SQL+" THEN CASE WHEN ("+RESOLVED_HOTSPOT_PROFILE_SQL+") IS NOT NULL THEN 'Hotspot: '||("+RESOLVED_HOTSPOT_PROFILE_SQL+") ELSE 'Hotspot' END "+
 "ELSE COALESCE(NULLIF(TRIM(c.package_name),''),'PPPoE Subscription') END";
const VERIFIED_REVENUE_WHERE=[
 "t.tenant_id=$1",
 "LOWER(t.status) IN ('processed','paid')",
 "t.matched_username IS NOT NULL",
 "t.amount > 0",
 "COALESCE(t.claim_flow,'') <> 'wallet'",
 "COALESCE(t.trx_id,'') NOT LIKE 'WALLET-%'"
];

function buildCollectionQueries({tenantId,from=null,to=null,method="all",category="all",service="all",popId=null,zoneId=null}={}){
 const tid=Number(tenantId);
 if(!(tid>=1))throw new Error("tenant_id is required");
 const categorySql=transactionCategorySql("t");
 const params=[tid];
 const where=[...VERIFIED_REVENUE_WHERE];
 if(from){params.push(from);where.push("t.created_at >= ($"+params.length+"::date)::timestamp AT TIME ZONE 'Asia/Dhaka'");}
 if(to){params.push(to);where.push("t.created_at < (($"+params.length+"::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'Asia/Dhaka')");}
 if(method&&method!=="all"){params.push(method);where.push("LOWER(t.channel) = $"+params.length);}
 if(category&&category!=="all"){params.push(category);where.push("("+categorySql+") = $"+params.length);}
 if(service==="hotspot"){where.push(IS_HOTSPOT_SQL);}
 else if(service==="pppoe"){where.push("NOT "+IS_HOTSPOT_SQL);}
 if(String(popId).toLowerCase()==="direct"){where.push("(c.pop_id IS NULL OR c.pop_id IN (SELECT id FROM public.pops WHERE reseller_id IS NULL AND name='FAZ Main (Direct)' AND tenant_id=c.tenant_id))");}
 else if(Number.isSafeInteger(Number(popId))&&Number(popId)>0){params.push(Number(popId));where.push("c.pop_id = $"+params.length);}
 if(Number.isSafeInteger(Number(zoneId))&&Number(zoneId)>0){params.push(Number(zoneId));where.push("COALESCE(c.zone_id, hv.zone_id) = $"+params.length);}
 const filter=where.join(" AND ");
 const fromClause="FROM transactions t "+COLLECTION_JOINS_SQL+" WHERE "+filter;
 return {
  params,
  rowsSql:"SELECT t.id,t.created_at,t.matched_username,t.sender_phone,t.amount,t.channel,t.trx_id,("+categorySql+") AS subscriber_type,"+
   "CASE WHEN "+IS_HOTSPOT_SQL+" THEN 'hotspot' ELSE 'pppoe' END AS service_group,"+
   "COALESCE(c.full_name,t.matched_username,t.sender_phone,'Hotspot / walk-in') AS customer_name,"+
   RESOLVED_PURPOSE_SQL+" AS purpose "+fromClause+" ORDER BY t.created_at DESC,t.id DESC",
  summarySql:"SELECT COALESCE(SUM(t.amount),0)::numeric(14,2) AS total,"+
   "COALESCE(SUM(t.amount) FILTER(WHERE LOWER(t.channel) IN ('cash','manual','scratch')),0)::numeric(14,2) AS cash,"+
   "COALESCE(SUM(t.amount) FILTER(WHERE LOWER(t.channel) ~ 'bank|pgw|card'),0)::numeric(14,2) AS bank,"+
   "COALESCE(SUM(t.amount) FILTER(WHERE LOWER(t.channel) NOT IN ('cash','manual','scratch') AND NOT (LOWER(t.channel) ~ 'bank|pgw|card')),0)::numeric(14,2) AS mfs,"+
   "COALESCE(SUM(t.amount) FILTER(WHERE NOT "+IS_HOTSPOT_SQL+"),0)::numeric(14,2) AS pppoe_total,"+
   "COALESCE(SUM(t.amount) FILTER(WHERE "+IS_HOTSPOT_SQL+"),0)::numeric(14,2) AS hotspot_total,"+
   "COUNT(*)::int AS count,"+
   "COUNT(*) FILTER(WHERE NOT "+IS_HOTSPOT_SQL+")::int AS pppoe_count,"+
   "COUNT(*) FILTER(WHERE "+IS_HOTSPOT_SQL+")::int AS hotspot_count "+fromClause,
  breakdownSql:"SELECT CASE WHEN "+IS_HOTSPOT_SQL+" THEN 'hotspot' ELSE 'pppoe' END AS service_group,"+
   RESOLVED_PURPOSE_SQL+" AS package_name,"+
   "COUNT(*)::int AS count,"+
   "COALESCE(SUM(t.amount),0)::numeric(14,2) AS total "+fromClause+
   " GROUP BY 1,2 ORDER BY total DESC,count DESC,package_name ASC"
 };
}

async function collection(req,res){try{
 const from=dateOrNull(req.query.from),to=dateOrNull(req.query.to);
 const method=METHODS.has(clean(req.query.method).toLowerCase())?clean(req.query.method).toLowerCase():"all";
 const service=SERVICES.has(clean(req.query.service).toLowerCase())?clean(req.query.service).toLowerCase():"all";
 const category=normalizeSalesCategory(req.query.category||"all");
 if(!ALLOWED_CATEGORIES.includes(category))return res.status(400).json({success:false,message:"Invalid sales category."});
 const popIdRaw=req.query.pop_id??req.query.popId,zoneIdRaw=req.query.zone_id??req.query.zoneId;
 const popId=String(popIdRaw||'').toLowerCase()==='direct'?'direct':(Number.isSafeInteger(Number(popIdRaw))&&Number(popIdRaw)>0?Number(popIdRaw):null);
 const zoneId=Number.isSafeInteger(Number(zoneIdRaw))&&Number(zoneIdRaw)>0?Number(zoneIdRaw):null;
 const q=buildCollectionQueries({tenantId:glTenantId(req),from,to,method,category,service,popId,zoneId});
 const [rows,summary,breakdown]=await Promise.all([
  db.query(q.rowsSql,q.params),
  db.query(q.summarySql,q.params),
  db.query(q.breakdownSql,q.params)
 ]);
 res.json({success:true,filters:{from,to,method,category,service,pop_id:popId,zone_id:zoneId},summary:summary.rows[0],packageBreakdown:breakdown.rows,rows:rows.rows});
 }catch(e){console.error("[Reports:collection]",e);res.status(500).json({success:false,message:"Unable to load collection report."})}}
async function due(req,res){try{
 const status=["overdue","expired","all"].includes(clean(req.query.status).toLowerCase())?clean(req.query.status).toLowerCase():"all",params=[glTenantId(req)];
 const where=["c.tenant_id=$1","c.status NOT IN ('left','inactive')","(c.expiration_date<=(NOW() AT TIME ZONE 'Asia/Dhaka')::date OR LOWER(COALESCE(c.billing_status,'')) IN ('overdue','expired','unpaid'))"];
 if(req.query.package){params.push(clean(req.query.package));where.push(`c.package_name=$${params.length}`)}
 const popIdRaw=req.query.pop_id??req.query.popId,zoneIdRaw=req.query.zone_id??req.query.zoneId;
 if(String(popIdRaw||"").toLowerCase()==="direct"){where.push("(c.pop_id IS NULL OR c.pop_id IN (SELECT id FROM public.pops WHERE reseller_id IS NULL AND name='FAZ Main (Direct)' AND tenant_id=c.tenant_id))");}
 else if(Number.isSafeInteger(Number(popIdRaw))&&Number(popIdRaw)>0){params.push(Number(popIdRaw));where.push(`c.pop_id=$${params.length}`);}
 if(Number.isSafeInteger(Number(zoneIdRaw))&&Number(zoneIdRaw)>0){params.push(Number(zoneIdRaw));where.push(`c.zone_id=$${params.length}`);}
 if(status==="expired")where.push("(c.expiration_date<=(NOW() AT TIME ZONE 'Asia/Dhaka')::date OR LOWER(COALESCE(c.billing_status,''))='expired')");
 if(status==="overdue")where.push("(LOWER(COALESCE(c.billing_status,'')) IN ('overdue','unpaid') OR c.expiration_date<=(NOW() AT TIME ZONE 'Asia/Dhaka')::date)");
 const [result,summary,packages]=await Promise.all([
 db.query(`SELECT c.id,c.full_name,c.username,c.phone,c.package_name,c.monthly_bill,c.pop_id,c.zone_id,CASE WHEN p.reseller_id IS NULL AND p.name='FAZ Main (Direct)' THEN 'Direct' ELSE p.name END AS pop_name,z.name AS zone_name,to_char(c.expiration_date,'YYYY-MM-DD') AS expiration_date,GREATEST(0,(NOW() AT TIME ZONE 'Asia/Dhaka')::date-COALESCE(c.expiration_date,(NOW() AT TIME ZONE 'Asia/Dhaka')::date))::int days_overdue,CASE WHEN c.expiration_date IS NOT NULL AND c.expiration_date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date THEN 0 ELSE GREATEST(0, CEIL(GREATEST(1,((NOW() AT TIME ZONE 'Asia/Dhaka')::date-COALESCE(c.expiration_date,(NOW() AT TIME ZONE 'Asia/Dhaka')::date))::numeric)/30)*COALESCE(c.monthly_bill,0) - COALESCE((SELECT SUM(t.amount) FROM transactions t WHERE t.tenant_id=c.tenant_id AND LOWER(t.matched_username)=LOWER(c.username) AND LOWER(t.status) IN ('processed','paid') AND COALESCE(t.claim_flow,'') <> 'wallet' AND COALESCE(t.trx_id,'') NOT LIKE 'WALLET-%' AND c.expiration_date IS NOT NULL AND t.created_at>=(c.expiration_date::timestamp AT TIME ZONE 'Asia/Dhaka')),0)) END::numeric(14,2) due_amount,c.billing_status FROM customers c LEFT JOIN public.pops p ON p.id=c.pop_id LEFT JOIN public.zones z ON z.id=c.zone_id WHERE ${where.join(" AND ")} ORDER BY c.expiration_date ASC NULLS LAST,c.full_name ASC`,params),
 db.query(`SELECT COALESCE(SUM(CASE WHEN c.expiration_date IS NOT NULL AND c.expiration_date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date THEN 0 ELSE GREATEST(0, CEIL(GREATEST(1,((NOW() AT TIME ZONE 'Asia/Dhaka')::date-COALESCE(c.expiration_date,(NOW() AT TIME ZONE 'Asia/Dhaka')::date))::numeric)/30)*COALESCE(c.monthly_bill,0) - COALESCE((SELECT SUM(t.amount) FROM transactions t WHERE t.tenant_id=c.tenant_id AND LOWER(t.matched_username)=LOWER(c.username) AND LOWER(t.status) IN ('processed','paid') AND COALESCE(t.claim_flow,'') <> 'wallet' AND COALESCE(t.trx_id,'') NOT LIKE 'WALLET-%' AND c.expiration_date IS NOT NULL AND t.created_at>=(c.expiration_date::timestamp AT TIME ZONE 'Asia/Dhaka')),0)) END),0)::numeric(14,2) outstanding,COUNT(*)::int subscribers FROM customers c WHERE ${where.join(" AND ")}`,params),
 db.query("SELECT DISTINCT package_name FROM customers WHERE tenant_id=$1 AND package_name IS NOT NULL ORDER BY package_name",[glTenantId(req)])]);
 res.json({success:true,summary:summary.rows[0],packages:packages.rows.map(r=>r.package_name),rows:result.rows});
 }catch(e){console.error("[Reports:due]",e);res.status(500).json({success:false,message:"Unable to load due summary."})}}
async function hotspot(req,res){try{
 const from=dateOrNull(req.query.from),to=dateOrNull(req.query.to);
 const category=normalizeSalesCategory(req.query.category||req.query.sale_type||"all");
 if(!ALLOWED_CATEGORIES.includes(category))return res.status(400).json({success:false,message:"Invalid Hotspot sales category."});
 const categorySql=transactionCategorySql("t");
 const params=[glTenantId(req)],where=[...VERIFIED_REVENUE_WHERE];
 if(from){params.push(from);where.push("t.created_at >= ($"+params.length+"::date)::timestamp AT TIME ZONE 'Asia/Dhaka'");}
 if(to){params.push(to);where.push("t.created_at < (($"+params.length+"::date + INTERVAL '1 day')::timestamp AT TIME ZONE 'Asia/Dhaka')");}
 if(category!=="all"){params.push(category);where.push("("+categorySql+") = $"+params.length);}
 where.push(IS_HOTSPOT_SQL);
 const filter=where.join(" AND ");
 const hotspotJoins=
  "LEFT JOIN LATERAL (SELECT hp.transaction_id,hp.voucher_id,hp.profile,hp.amount FROM hotspot_voucher_payments hp WHERE hp.transaction_id=t.id AND hp.tenant_id=t.tenant_id LIMIT 1) hp ON TRUE "+
  "LEFT JOIN LATERAL (SELECT v.profile FROM hotspot_vouchers v WHERE v.tenant_id=t.tenant_id AND (v.id=hp.voucher_id OR v.transaction_id=t.id) AND LOWER(TRIM(COALESCE(v.profile,''))) NOT IN "+EXPIRED_PROFILE_SENTINELS+" ORDER BY CASE WHEN v.id=hp.voucher_id THEN 0 ELSE 1 END,v.id DESC LIMIT 1) hv ON TRUE";
 const profileExpr="COALESCE("+RESOLVED_HOTSPOT_PROFILE_SQL+",'Hotspot')";
 const [profiles,transactions,summary]=await Promise.all([
  db.query("SELECT "+profileExpr+" AS profile_name,COALESCE(MAX(hp.amount),0)::numeric(14,2) AS price,COUNT(DISTINCT t.id)::int AS quantity,COALESCE(SUM(t.amount),0)::numeric(14,2) AS revenue FROM transactions t "+hotspotJoins+" WHERE "+filter+" GROUP BY 1 ORDER BY revenue DESC,quantity DESC",params),
  db.query("SELECT t.sender_phone,"+profileExpr+" AS profile,t.trx_id,t.created_at,t.amount,"+categorySql+" AS subscriber_type,COALESCE(t.sale_type,'other') AS sale_type,t.channel FROM transactions t "+hotspotJoins+" WHERE "+filter+" ORDER BY t.created_at DESC,t.id DESC",params),
  db.query("SELECT COALESCE(SUM(t.amount),0)::numeric(14,2) AS earnings,COUNT(*)::int AS sales,COUNT(DISTINCT t.matched_username) FILTER(WHERE t.matched_username IS NOT NULL)::int AS users,COUNT(*) FILTER(WHERE ("+categorySql+")='mfs')::int AS online_mfs_sales,COUNT(*) FILTER(WHERE ("+categorySql+")='scratch_voucher')::int AS scratch_card_sales,COUNT(*) FILTER(WHERE ("+categorySql+")='admin_voucher')::int AS admin_manual_sales FROM transactions t "+hotspotJoins+" WHERE "+filter,params)
 ]);
 res.json({success:true,filters:{from,to,category,sale_type:category},summary:summary.rows[0],profiles:profiles.rows,transactions:transactions.rows});
 }catch(e){console.error("[Reports:hotspot]",e);res.status(500).json({success:false,message:"Unable to load hotspot revenue."})}}
async function expenses(req,res){try{
 const tid=glTenantId(req);
 const from=dateOrNull(req.query?.from),to=dateOrNull(req.query?.to),category=clean(req.query?.category,80);
 const rowParams=[tid],rowWhere=["tenant_id=$1"];
 if(from){rowParams.push(from);rowWhere.push("date >= $"+rowParams.length+"::date");}
 if(to){rowParams.push(to);rowWhere.push("date <= $"+rowParams.length+"::date");}
 if(category&&category.toLowerCase()!=="all"){rowParams.push(category);rowWhere.push("LOWER(category)=LOWER($"+rowParams.length+")");}
 const [rows,summary,collection]=await Promise.all([
 db.query("SELECT id,title,category,amount,COALESCE(vat_amount_cents,0)::bigint AS vat_amount_cents,COALESCE(channel,'cash') AS channel,date,notes,created_at,created_by FROM expenses WHERE "+rowWhere.join(" AND ")+" ORDER BY date DESC,id DESC",rowParams),
 db.query("SELECT COALESCE(SUM(amount) FILTER(WHERE date>=date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka'))::date AND date<(date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka'))+INTERVAL '1 month')::date),0)::numeric(14,2) month_expense,COALESCE(SUM(amount),0)::numeric(14,2) all_expenses FROM expenses WHERE tenant_id=$1",[tid]),
 db.query("SELECT COALESCE(SUM(amount),0)::numeric(14,2) total FROM transactions WHERE tenant_id=$1 AND LOWER(status) IN ('processed','paid') AND matched_username IS NOT NULL AND amount > 0 AND COALESCE(claim_flow,'') <> 'wallet' AND COALESCE(trx_id,'') NOT LIKE 'WALLET-%' AND created_at>=date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka'))::timestamp AT TIME ZONE 'Asia/Dhaka' AND created_at<(date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka'))+INTERVAL '1 month')::timestamp AT TIME ZONE 'Asia/Dhaka'",[tid])]);
 res.json({success:true,filters:{from,to,category:category||"all"},rows:rows.rows,summary:{...summary.rows[0],month_collection:collection.rows[0].total,net_profit:Number((money(collection.rows[0].total)-money(summary.rows[0].month_expense)).toFixed(2))}});
 }catch(e){console.error("[Reports:expenses]",e);res.status(500).json({success:false,message:"Unable to load expense sheet."})}}
function expenseError(status,message){
 return Object.assign(new Error(message),{status,expense:true});
}
async function mutateExpense(req,res,action){
 try{
  const tid=Number(req.tenantId||req.tenant?.id||require("../services/tenantContext").requireTenantId());
  if(!Number.isSafeInteger(tid)||tid<1) throw expenseError(403,"Missing tenant.");
  const by=clean(req.session?.adminUser||req.user?.username||req.session?.userId||"admin",100);
  const id=Number(req.params?.id);
  if(action!=="create"&&(!Number.isSafeInteger(id)||id<1)) throw expenseError(400,"Invalid expense ID.");
  const body=req.body||{};
  const title=clean(body.title,160),category=clean(body.category,80),amount=Number(body.amount);
  const date=dateOrNull(body.date),notes=clean(body.notes,2000),channel=clean(body.channel||"cash",20).toLowerCase();
  const vatCents=Math.max(0,Math.round(Number(body.vatAmount||0)*100));
  if(action!=="delete"&&(!title||!category||!Number.isFinite(amount)||amount<=0||!date))
   throw expenseError(400,"Title, category, positive amount and valid date are required.");

  const result=await db.withTransaction(async client=>{
   const q=client.query.bind(client);
   let originalDate;
   if(action!=="create"){
    const cur=await q("SELECT date, to_char(date,'YYYY-MM-DD') AS date_iso FROM expenses WHERE id=$1 AND tenant_id=$2 FOR UPDATE",[id,tid]);
    if(!cur.rowCount) throw expenseError(404,"Expense not found.");
    originalDate=cur.rows[0].date_iso||toIsoDateDhaka(cur.rows[0].date);
   }
   // Keep period closure from racing either side of a date change.
   await q("LOCK TABLE gl_closed_periods IN SHARE MODE");
   for(const d of new Set([originalDate,action==="delete"?null:date])){
    if(d&&await glService.isPeriodClosed(q,tid,glService.periodKeyOf(d)))
     throw expenseError(409,"That accounting period is closed.");
   }
   let r;
   if(action==="create") r=await q("INSERT INTO expenses(title,category,amount,date,notes,created_by,vat_amount_cents,channel,tenant_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",[title,category,amount,date,notes||null,by,vatCents,channel,tid]);
   else if(action==="update") r=await q("UPDATE expenses SET title=$1,category=$2,amount=$3,date=$4,notes=$5,vat_amount_cents=$6,channel=$7 WHERE id=$8 AND tenant_id=$9 RETURNING *",[title,category,amount,date,notes||null,vatCents,channel,id,tid]);
   else r=await q("DELETE FROM expenses WHERE id=$1 AND tenant_id=$2 RETURNING *",[id,tid]);
   if(!r.rowCount) throw expenseError(404,"Expense not found.");
   const row=r.rows[0],base="expense:"+row.id;
   let sourceId=base;
   if(originalDate){
    const old=await q(`SELECT id FROM gl_journal_entries
      WHERE tenant_id=$1 AND source_type='expense' AND (source_id=$2 OR source_id LIKE $3)
      ORDER BY id DESC LIMIT 1 FOR UPDATE`,[tid,base,base+":%"]);
    if(!old.rowCount) throw expenseError(409,"Expense journal missing. Reconcile before changing this expense.");
    const reversal=await glService.reverseEntry(q,tid,old.rows[0].id,{postedBy:by,entryDate:originalDate});
    if(!reversal.posted) throw expenseError(409,"Expense journal already reversed.");
    sourceId=base+":"+require("node:crypto").randomUUID();
   }
   if(action==="delete"){
    const snapshot={...row,date:originalDate,description:row.notes||row.title,actor:by};
    const audit=await q("INSERT INTO audit_logs(tenant_id,admin_id,action,details,ip_address) VALUES($1,$2,'expense_delete',$3,$4)",
     [tid,by,JSON.stringify(snapshot),req.ip||null]);
    if(!audit.rowCount) throw new Error("Expense audit failed");
    return {success:true,id};
   }
   const post=await glService.postEntry(q,glService.expenseEntry({tenantId:tid,sourceId,amount:row.amount,category,entryDate:date,memo:title,postedBy:by,vatCents,channel}));
   if(!post.posted) throw expenseError(409,"Expense journal already exists.");
   return {success:true,expense:row};
  });
  clearGlCache();
  return res.status(action==="create"?201:200).json(result);
 }catch(e){
  if(e.expense||String(e.code).startsWith("GL_")) return res.status(e.status||409).json({success:false,message:e.message});
  console.error("[Expense]",action,e.code||"transaction failed");
  return res.status(500).json({success:false,message:"Unable to "+action+" expense."});
 }
}
const addExpense=(req,res)=>mutateExpense(req,res,"create");
const updateExpense=(req,res)=>mutateExpense(req,res,"update");
const deleteExpense=(req,res)=>mutateExpense(req,res,"delete");

async function ipdr(req,res){
 try{
  const ipdrService=require("../services/ipdrService");
  const appSettings=require("../services/appSettings");
  const tenantId=glTenantId(req);
  const [result,brand]=await Promise.all([
   ipdrService.searchIpdrLogs(req.query||{},{maxLimit:500,tenantId}),
   appSettings.getBrandSettings().catch(()=>({company_name:"",btrc_license_number:""}))
  ]);
  return res.json({
   success:true,
   meta:{companyName:brand.company_name||"",btrcLicense:brand.btrc_license_number||""},
   ...result
  });
 }catch(e){console.error("[Reports:ipdr]",e);return res.status(500).json({success:false,message:"Unable to load IPDR session logs."});}
}

async function ipdrExport(req,res){
 try{
  const ipdrService=require("../services/ipdrService");
  const appSettings=require("../services/appSettings");
  const tenantId=glTenantId(req);
  const brand=await appSettings.getBrandSettings().catch(()=>({company_name:"",btrc_license_number:""}));
  const stamp=dhakaTodayIso();
  res.setHeader("Content-Type","text/csv; charset=utf-8");
  res.setHeader("Content-Disposition",`attachment; filename="ipdr-logs-${stamp}.csv"`);
  await ipdrService.streamIpdrCsv(req.query||{},{tenantId,write:(chunk)=>res.write(chunk),meta:{companyName:brand.company_name||"",btrcLicense:brand.btrc_license_number||""}});
  return res.end();
 }catch(e){console.error("[Reports:ipdrExport]",e);return res.status(500).json({success:false,message:"Unable to export IPDR CSV."});}
}

async function computeBtrcSummary(tenantId){
 const tid=tenantId!==undefined&&tenantId!==null?Number(tenantId):Number(require("../services/tenantContext").getCurrentTenantId());
 if(!(tid>=1))throw new Error("tenant_id is required");
 const [pppoeTotals,hotspotTotals,byPackageRes,byAreaRes,ipdrCounts]=await Promise.all([
  db.query(`
   SELECT 'PPPoE' AS service_type,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,''))='active' AND (expiration_date IS NULL OR expiration_date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date))::int AS active,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('expired','suspended') OR expiration_date <= (NOW() AT TIME ZONE 'Asia/Dhaka')::date)::int AS expired,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('inactive','left'))::int AS other
     FROM customers
    WHERE tenant_id=$1
  `,[tid]),
  db.query(`
   SELECT 'Hotspot' AS service_type,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('active','used','online'))::int AS active,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('expired','disabled','suspended'))::int AS expired,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) NOT IN ('active','used','online','expired','disabled','suspended'))::int AS other
     FROM hotspot_vouchers
    WHERE tenant_id=$1 AND LOWER(COALESCE(status,'')) NOT IN ('archived','deleted')
  `,[tid]),
  db.query(`
   SELECT COALESCE(NULLIF(TRIM(c.package_name),''), NULLIF(TRIM(c.profile),''), 'Unassigned') AS package_name,
          MAX(p.rate_limit) AS rate_limit,
          MAX(p.price)::numeric(12,2) AS price,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(c.status,''))='active' AND (c.expiration_date IS NULL OR c.expiration_date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date))::int AS active,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(c.status,'')) IN ('expired','suspended') OR c.expiration_date <= (NOW() AT TIME ZONE 'Asia/Dhaka')::date)::int AS expired
     FROM customers c
     LEFT JOIN packages p ON p.tenant_id=c.tenant_id AND (LOWER(p.plan_name)=LOWER(c.package_name) OR LOWER(p.profile_name)=LOWER(c.profile))
    WHERE c.tenant_id=$1 AND LOWER(COALESCE(c.status,'')) NOT IN ('left')
    GROUP BY 1
    ORDER BY total DESC, package_name ASC
  `,[tid]),
  db.query(`
   SELECT COALESCE(NULLIF(TRIM(area_zone),''), 'Unspecified Area') AS area_zone,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,''))='active' AND (expiration_date IS NULL OR expiration_date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date))::int AS active,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('expired','suspended') OR expiration_date <= (NOW() AT TIME ZONE 'Asia/Dhaka')::date)::int AS expired
     FROM customers
    WHERE tenant_id=$1 AND LOWER(COALESCE(status,'')) NOT IN ('left')
    GROUP BY 1
    ORDER BY total DESC, area_zone ASC
  `,[tid]),
  db.query(`
   SELECT COUNT(*)::int AS total_sessions,
          COUNT(*) FILTER (WHERE status='active')::int AS active_sessions
     FROM ipdr_session_logs
    WHERE tenant_id=$1
  `,[tid]).catch(()=>({rows:[{total_sessions:0,active_sessions:0}]}))
 ]);
 return {
  byService:[...(pppoeTotals.rows||[]),...(hotspotTotals.rows||[])],
  byPackage:byPackageRes.rows||[],
  byArea:byAreaRes.rows||[],
  ipdrStats:ipdrCounts.rows?.[0]||{total_sessions:0,active_sessions:0}
 };
}

async function btrcSummary(req,res){
 try{
  const appSettings=require("../services/appSettings");
  const tenantId=glTenantId(req);
  const [summary,brand]=await Promise.all([
   computeBtrcSummary(tenantId),
   appSettings.getBrandSettings().catch(()=>({company_name:"",btrc_license_number:"",office_address:""}))
  ]);
  return res.json({
   success:true,
   meta:{companyName:brand.company_name||"",btrcLicense:brand.btrc_license_number||"",officeAddress:brand.office_address||"",generatedAt:new Date().toISOString()},
   summary
  });
 }catch(e){console.error("[Reports:btrcSummary]",e);return res.status(500).json({success:false,message:"Unable to load BTRC compliance summary."});}
}

async function btrcSummaryExport(req,res){
 try{
  const ipdrService=require("../services/ipdrService");
  const appSettings=require("../services/appSettings");
  const tenantId=glTenantId(req);
  const [summary,brand]=await Promise.all([
   computeBtrcSummary(tenantId),
   appSettings.getBrandSettings().catch(()=>({company_name:"",btrc_license_number:""}))
  ]);
  const csv=ipdrService.buildBtrcSummaryCsv(summary,{companyName:brand.company_name||"",btrcLicense:brand.btrc_license_number||""});
  const stamp=dhakaTodayIso();
  res.setHeader("Content-Type","text/csv; charset=utf-8");
  res.setHeader("Content-Disposition",`attachment; filename="btrc-summary-${stamp}.csv"`);
  return res.send(csv);
 }catch(e){console.error("[Reports:btrcSummaryExport]",e);return res.status(500).json({success:false,message:"Unable to export BTRC summary CSV."});}
}

function computeCashHandoverSummary({staffUsers=[],cashTxRows=[],auditCashRows=[],handoverRows=[]}={}){
 const byId=new Map();
 const byName=new Map();
 const ensureEntry=(id,name,username,role)=>{
  const key=id?`id:${id}`:`name:${String(username||name||"unattributed").trim().toLowerCase()}`;
  let entry=byId.get(key);
  if(!entry){
   entry={staff_user_id:id||null,staff_name:name||username||"Unattributed Cash",username:username||"",role:role||"staff",cash_collected:0,verified_handed_over:0,pending_verification:0,net_cash_in_hand:0};
   byId.set(key,entry);
  }
  return entry;
 };
 for(const u of staffUsers){
  const entry=ensureEntry(Number(u.id),u.full_name||u.username,u.username,u.role);
  if(u.username)byName.set(String(u.username).trim().toLowerCase(),entry);
  if(u.full_name)byName.set(String(u.full_name).trim().toLowerCase(),entry);
 }
 const seenTrx=new Set();
 let unattributedCash=0;
 for(const tx of cashTxRows){
  const amt=Number(tx.amount||0);
  if(!Number.isFinite(amt)||amt<=0)continue;
  const trxKey=tx.trx_id?String(tx.trx_id).trim().toUpperCase():null;
  const actorKey=String(tx.claimed_by||"").trim().toLowerCase();
  const target=actorKey?byName.get(actorKey):null;
  if(target){
   target.cash_collected+=amt;
   if(trxKey)seenTrx.add(trxKey);
  }else{
   unattributedCash+=amt;
  }
 }
 for(const a of auditCashRows){
  const amt=Number(a.amount||0);
  if(!Number.isFinite(amt)||amt<=0)continue;
  const trxKey=a.trx_id?String(a.trx_id).trim().toUpperCase():null;
  if(trxKey&&seenTrx.has(trxKey))continue;
  const target=(a.admin_id&&byId.get(`id:${Number(a.admin_id)}`))||(a.admin_username&&byName.get(String(a.admin_username).trim().toLowerCase()))||null;
  if(target){
   target.cash_collected+=amt;
   if(trxKey)seenTrx.add(trxKey);
   if(unattributedCash>=amt)unattributedCash=Math.max(0,unattributedCash-amt);
  }
 }
 for(const h of handoverRows){
  const amt=Number(h.amount||0);
  if(!Number.isFinite(amt)||amt<=0)continue;
  const target=(h.staff_user_id&&byId.get(`id:${Number(h.staff_user_id)}`))||byName.get(String(h.staff_name||"").trim().toLowerCase())||ensureEntry(h.staff_user_id?Number(h.staff_user_id):null,h.staff_name,h.staff_name,"staff");
  if(String(h.status||"").toLowerCase()==="verified")target.verified_handed_over+=amt;
  else target.pending_verification+=amt;
 }
 const staffSummary=[...byId.values()].map(e=>({
  ...e,
  cash_collected:Number(e.cash_collected.toFixed(2)),
  verified_handed_over:Number(e.verified_handed_over.toFixed(2)),
  pending_verification:Number(e.pending_verification.toFixed(2)),
  net_cash_in_hand:Number((e.cash_collected-e.verified_handed_over).toFixed(2))
 })).sort((a,b)=>(b.net_cash_in_hand-a.net_cash_in_hand)||(b.cash_collected-a.cash_collected)||a.staff_name.localeCompare(b.staff_name));

 const totals=staffSummary.reduce((acc,r)=>{
  acc.total_collected+=r.cash_collected;
  acc.total_verified+=r.verified_handed_over;
  acc.total_pending+=r.pending_verification;
  acc.total_cash_in_hand+=r.net_cash_in_hand;
  return acc;
 },{total_collected:0,total_verified:0,total_pending:0,total_cash_in_hand:0,unattributed_cash:Number(unattributedCash.toFixed(2))});
 totals.total_collected=Number(totals.total_collected.toFixed(2));
 totals.total_verified=Number(totals.total_verified.toFixed(2));
 totals.total_pending=Number(totals.total_pending.toFixed(2));
 totals.total_cash_in_hand=Number(totals.total_cash_in_hand.toFixed(2));
 return {staffSummary,totals};
}

async function listCashHandovers(req,res){
 try{
  const tid=glTenantId(req);
  const [usersRes,cashTxRes,auditRes,handoversRes]=await Promise.all([
   db.query("SELECT id,username,email,role FROM admin_users WHERE tenant_id=$1 AND LOWER(COALESCE(status,'active')) NOT IN ('deleted') ORDER BY username ASC, id ASC",[tid]),
   db.query("SELECT amount,trx_id,claimed_by FROM transactions WHERE tenant_id=$1 AND LOWER(COALESCE(channel,''))='cash' AND LOWER(status) IN ('processed','paid') AND matched_username IS NOT NULL AND amount > 0",[tid]),
   db.query(`SELECT a.admin_id, u.username AS admin_username,
                    NULLIF(CASE WHEN a.details ~ '^\s*\{' THEN (a.details::jsonb)->>'amount' END,'')::numeric AS amount,
                    CASE WHEN a.details ~ '^\s*\{' THEN (a.details::jsonb)->>'trxId' END AS trx_id
               FROM audit_logs a
               LEFT JOIN admin_users u ON u.id::text = a.admin_id::text AND u.tenant_id = a.tenant_id
              WHERE a.tenant_id=$1
                AND a.action IN ('RENEW','PAYMENT','ADD_PAYMENT')
                AND LOWER(COALESCE(CASE WHEN a.details ~ '^\s*\{' THEN (a.details::jsonb)->>'method' END,''))='cash'`,[tid]),
   db.query(`SELECT id,staff_user_id,staff_name,amount,handover_date,payment_method,reference_note,status,verified_by,verified_at,created_by,created_at
               FROM staff_cash_handovers
              WHERE tenant_id=$1
              ORDER BY created_at DESC, id DESC
              LIMIT 500`,[tid])
  ]);
  const {staffSummary,totals}=computeCashHandoverSummary({
   staffUsers:usersRes.rows||[],
   cashTxRows:cashTxRes.rows||[],
   auditCashRows:auditRes.rows||[],
   handoverRows:handoversRes.rows||[]
  });
  return res.json({
   success:true,
   totals,
   staffSummary,
   staffOptions:(usersRes.rows||[]).map(u=>({id:u.id,username:u.username,name:u.username||u.email||("Staff #"+u.id),role:u.role})),
   handovers:handoversRes.rows||[]
  });
 }catch(e){console.error("[Reports:listCashHandovers]",e);return res.status(500).json({success:false,message:"Unable to load staff cash handover ledger."});}
}

async function createCashHandover(req,res){
 try{
  const tid=glTenantId(req);
  const role=String(req.session?.role||(req.session?.legacySuperAdmin?"super_admin":"staff")).toLowerCase();
  const isStaffOnly=role==="staff";
  const amount=Number(req.body?.amount);
  const handoverDate=dateOrNull(req.body?.handoverDate||req.body?.handover_date)||dhakaTodayIso();
  const methodRaw=clean(req.body?.paymentMethod||req.body?.payment_method||"cash",20).toLowerCase();
  const paymentMethod=["cash","bank","mfs"].includes(methodRaw)?methodRaw:"cash";
  const referenceNote=clean(req.body?.referenceNote||req.body?.reference_note||"",500);
  if(!Number.isFinite(amount)||amount<=0||amount>100000000){
   return res.status(400).json({success:false,message:"Enter a valid handover amount greater than 0."});
  }
  let staffUserId=isStaffOnly?(Number(req.session?.userId)||null):(Number(req.body?.staffUserId||req.body?.staff_user_id)||null);
  let staffName=clean(req.body?.staffName||req.body?.staff_name||"",160);
  if(staffUserId){
   const u=await db.query("SELECT id,username,email FROM admin_users WHERE id=$1 AND tenant_id=$2 LIMIT 1",[staffUserId,tid]);
   if(u.rows?.[0])staffName=u.rows[0].username||u.rows[0].email;
   else staffUserId=null;
  }
  if(!staffName)staffName=clean(req.session?.adminUser||"admin",160);
  const createdBy=clean(req.session?.adminUser||"admin",120);
  const ins=await db.query(
   `INSERT INTO staff_cash_handovers(tenant_id,staff_user_id,staff_name,amount,handover_date,payment_method,reference_note,status,created_by,created_at)
    VALUES($1,$2,$3,$4,$5::date,$6,$7,'pending',$8,NOW())
    RETURNING *`,
   [tid,staffUserId,staffName,amount,handoverDate,paymentMethod,referenceNote||null,createdBy]
  );
  return res.status(201).json({success:true,message:"Cash handover recorded (pending verification).",handover:ins.rows[0]});
 }catch(e){console.error("[Reports:createCashHandover]",e);return res.status(500).json({success:false,message:"Unable to record cash handover."});}
}

async function verifyCashHandover(req,res){
 try{
  const tid=glTenantId(req);
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({success:false,message:"Invalid handover ID."});
  const verifiedBy=clean(req.session?.adminUser||"admin",120);
  const upd=await db.query(
   `UPDATE staff_cash_handovers
       SET status='verified', verified_by=$2, verified_at=NOW()
     WHERE id=$1 AND tenant_id=$3 AND status='pending'
     RETURNING *`,
   [id,verifiedBy,tid]
  );
  if(!upd.rowCount){
   const exists=await db.query("SELECT id,status FROM staff_cash_handovers WHERE id=$1 AND tenant_id=$2 LIMIT 1",[id,tid]);
   if(!exists.rowCount)return res.status(404).json({success:false,message:"Cash handover record not found."});
   return res.status(409).json({success:false,message:"This cash handover is already verified."});
  }
  return res.json({success:true,message:"Cash handover verified and settled.",handover:upd.rows[0]});
 }catch(e){console.error("[Reports:verifyCashHandover]",e);return res.status(500).json({success:false,message:"Unable to verify cash handover."});}
}

const {getCurrentTenantId}=require("../services/tenantContext");

// ---- Usage Analytics (PPPoE customer_usage_daily / Hotspot hotspot_usage_daily) ----
// Daily rows are written by the usage collectors keyed by Asia/Dhaka calendar
// date, so every period below resolves against the Dhaka date, never UTC.
function dhakaTodayIso(now=new Date()){
 const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit"}).formatToParts(now);
 const get=t=>parts.find(p=>p.type===t)?.value||"";
 return `${get("year")}-${get("month")}-${get("day")}`;
}
function addDaysIso(iso,days){
 const d=new Date(iso+"T12:00:00Z");
 d.setUTCDate(d.getUTCDate()+days);
 return d.toISOString().slice(0,10);
}
const USAGE_PERIODS=new Set(["today","yesterday","month","30d","custom"]);
function resolveUsageRange(query={},now=new Date()){
 const period=USAGE_PERIODS.has(clean(query.period).toLowerCase())?clean(query.period).toLowerCase():"today";
 const today=dhakaTodayIso(now);
 if(period==="today")return {period,startDate:today,endDate:today};
 if(period==="yesterday"){const y=addDaysIso(today,-1);return {period,startDate:y,endDate:y};}
 if(period==="month")return {period,startDate:today.slice(0,8)+"01",endDate:today};
 if(period==="30d")return {period,startDate:addDaysIso(today,-29),endDate:today};
 const startDate=dateOrNull(query.startDate),endDate=dateOrNull(query.endDate);
 if(!startDate||!endDate)return {period,error:"Custom period requires valid startDate and endDate (YYYY-MM-DD)."};
 if(startDate>endDate)return {period,error:"startDate must not be after endDate."};
 if(addDaysIso(startDate,366)<endDate)return {period,error:"Custom period must not exceed 366 days."};
 return {period,startDate,endDate};
}
function normalizeUsageQuery(query={},tenantId){
 const type=clean(query.type).toLowerCase()==="hotspot"?"hotspot":"pppoe";
 const range=resolveUsageRange(query);
 const popId=String(query.popId||'').toLowerCase()==='direct'?'direct':(Number.isSafeInteger(Number(query.popId))&&Number(query.popId)>=1?Number(query.popId):null);
 const zoneRaw=query.zone_id??query.zoneId;
 const subZoneRaw=query.sub_zone_id??query.subZoneId;
 const zoneId=Number.isSafeInteger(Number(zoneRaw))&&Number(zoneRaw)>=1?Number(zoneRaw):null;
 const subZoneId=Number.isSafeInteger(Number(subZoneRaw))&&Number(subZoneRaw)>=1?Number(subZoneRaw):null;
 const sort=clean(query.sort).toLowerCase()==="asc"?"asc":"desc";
 const format=clean(query.format).toLowerCase()==="csv"?"csv":"json";
 const pageRaw=Number(query.page);
 const page=Number.isSafeInteger(pageRaw)&&pageRaw>=1?pageRaw:1;
 const limitRaw=Number(query.limit);
 const limit=format==="csv"?10000:(Number.isSafeInteger(limitRaw)&&limitRaw>=1?Math.min(limitRaw,200):50);
 const tid=Number(tenantId);
 if(!Number.isSafeInteger(tid)||tid<1)return {type,error:"tenant_id is required."};
 return {type,...range,today:dhakaTodayIso(),popId,zoneId,subZoneId,search:clean(query.search,120),sort,format,page,limit,tenantId:tid};
}
// One grouped query shape per service. tenant_id is bound explicitly on the
// usage table AND every joined table (customers/vouchers, pops, packages,
// live sessions/counters, POP bindings) so a tenant can never read another
// tenant's usage even if the SQL scope rewriter is bypassed.
function buildUsageAnalyticsQuery(opts,{order="desc",limit=null,offset=0}={}){
 const params=[opts.tenantId,opts.startDate,opts.endDate];
 const dir=order==="asc"?"ASC":"DESC";
 let sql;
 if(opts.type==="hotspot"){
  const where=["u.tenant_id=$1","u.usage_date BETWEEN $2::date AND $3::date"];
  if(opts.popId==="direct"){where.push("hb.pop_id IS NULL");}
  else if(opts.popId){params.push(opts.popId);where.push("hb.pop_id=$"+params.length);}
  if(opts.search){params.push("%"+opts.search.replace(/[%_\\]/g,"\\$&")+"%");where.push("(v.username ILIKE $"+params.length+" OR COALESCE(v.customer_name,'') ILIKE $"+params.length+" OR COALESCE(v.phone,'') ILIKE $"+params.length+")");}
  sql=`SELECT v.id AS voucher_id, v.username, v.customer_name, v.phone, v.profile, v.server, v.mac_address,
        v.status AS account_status, v.expires_at, hb.pop_id, CASE WHEN p.reseller_id IS NULL AND p.name='FAZ Main (Direct)' THEN 'Direct' ELSE p.name END AS pop_name,
        CASE WHEN COALESCE(v.data_limit,'') ~ '^[0-9]+$' THEN v.data_limit::bigint ELSE 0 END AS quota_bytes,
        COALESCE(SUM(u.download_bytes),0)::bigint AS download_bytes,
        COALESCE(SUM(u.upload_bytes),0)::bigint AS upload_bytes,
        COALESCE(SUM(u.download_bytes+u.upload_bytes),0)::bigint AS total_bytes,
        COUNT(DISTINCT u.usage_date)::int AS active_days, MAX(u.usage_date) AS last_usage_date,
        EXISTS (SELECT 1 FROM hotspot_usage_counters uc WHERE uc.voucher_id=v.id AND uc.tenant_id=$1
                  AND uc.active_session_id IS NOT NULL AND uc.sampled_at >= NOW() - INTERVAL '3 minutes') AS is_online
       FROM hotspot_usage_daily u
       JOIN hotspot_vouchers v ON v.id=u.voucher_id AND v.tenant_id=$1
       LEFT JOIN LATERAL (SELECT b.pop_id FROM pop_hotspot_bindings b
                           WHERE b.tenant_id=$1 AND b.hotspot_server=v.server
                           ORDER BY b.pop_id ASC LIMIT 1) hb ON TRUE
       LEFT JOIN pops p ON p.id=hb.pop_id AND p.tenant_id=$1
      WHERE ${where.join(" AND ")}
      GROUP BY v.id, hb.pop_id, p.name, p.reseller_id
      ORDER BY total_bytes ${dir}, v.username ASC`;
 }else{
  const where=["u.tenant_id=$1","u.usage_date BETWEEN $2::date AND $3::date"];
  if(opts.popId==="direct"){where.push("(c.pop_id IS NULL OR c.pop_id IN (SELECT id FROM public.pops WHERE reseller_id IS NULL AND name='FAZ Main (Direct)' AND tenant_id=c.tenant_id))");}
  else if(opts.popId){params.push(opts.popId);where.push("c.pop_id=$"+params.length);}
  if(opts.zoneId){params.push(opts.zoneId);where.push("c.zone_id=$"+params.length);}
  if(opts.subZoneId){params.push(opts.subZoneId);where.push("c.sub_zone_id=$"+params.length);}
  if(opts.search){params.push("%"+opts.search.replace(/[%_\\]/g,"\\$&")+"%");where.push("(c.full_name ILIKE $"+params.length+" OR c.username ILIKE $"+params.length+" OR COALESCE(c.phone,'') ILIKE $"+params.length+")");}
  params.push(opts.today||dhakaTodayIso());
  const todayParam="$"+params.length;
  // Current billing-cycle usage in the SAME query (zero extra egress):
  // cycle_start resolves from the latest qualifying recharge payment
  // (else last_paid_at, else connection_date activation) when it falls
  // inside / just before the expiry-derived window — mirroring
  // customerUsageService.resolveCycleStart so 360 and Analytics agree —
  // and falls back to the expiry-derived start otherwise (stacked
  // cycles, no payment row). The lateral aggregate sums the existing
  // daily table from cycle_start to LEAST(today Dhaka, expiry).
  sql=`SELECT c.id AS customer_id, c.full_name, c.username, c.phone, c.package_name, c.profile,
        c.pop_id, CASE WHEN p.reseller_id IS NULL AND p.name='FAZ Main (Direct)' THEN 'Direct' ELSE p.name END AS pop_name,
        c.zone_id, z.name AS zone_name, c.sub_zone_id, sz.name AS sub_zone_name,
        pkg.plan_name AS package_plan_name, pkg.rate_limit AS package_rate_limit,
        c.status AS account_status, c.fup_throttled, c.fup_cycle_bytes,
        pkg.fup_enabled, pkg.fup_cap_bytes, pkg.fup_rate_limit, pkg.fup_warn_percent,
        cyc.cycle_start_date, cyc.cycle_end_date, cyc.cycle_start_source,
        cycu.cycle_download_bytes, cycu.cycle_upload_bytes, cycu.cycle_total_bytes,
        COALESCE(SUM(u.download_bytes),0)::bigint AS download_bytes,
        COALESCE(SUM(u.upload_bytes),0)::bigint AS upload_bytes,
        COALESCE(SUM(u.download_bytes+u.upload_bytes),0)::bigint AS total_bytes,
        COUNT(DISTINCT u.usage_date)::int AS active_days, MAX(u.usage_date) AS last_usage_date,
        EXISTS (SELECT 1 FROM pppoe_live_sessions s WHERE LOWER(s.username)=LOWER(c.username) AND s.tenant_id=$1
                  AND s.received_at >= NOW() - INTERVAL '3 minutes') AS is_online
       FROM customer_usage_daily u
       JOIN customers c ON c.id=u.customer_id AND c.tenant_id=$1
       LEFT JOIN pops p ON p.id=c.pop_id AND p.tenant_id=$1
       LEFT JOIN zones z ON z.id=c.zone_id AND z.tenant_id=$1
       LEFT JOIN sub_zones sz ON sz.id=c.sub_zone_id AND sz.tenant_id=$1
       LEFT JOIN LATERAL (SELECT pk.plan_name, pk.rate_limit, pk.fup_enabled, pk.fup_cap_bytes, pk.fup_rate_limit, pk.fup_warn_percent FROM packages pk
                           WHERE pk.tenant_id=$1
                             AND (LOWER(pk.plan_name)=LOWER(c.package_name) OR LOWER(pk.profile_name)=LOWER(c.profile))
                           ORDER BY pk.id ASC LIMIT 1) pkg ON TRUE
       LEFT JOIN LATERAL (SELECT (t.created_at AT TIME ZONE 'Asia/Dhaka')::date AS last_payment_date
                            FROM transactions t
                           WHERE t.tenant_id=$1 AND LOWER(t.matched_username)=LOWER(c.username)
                             AND t.status IN ('PAID','processed') AND t.used=TRUE
                             AND COALESCE(t.service_type,'pppoe')='pppoe'
                             AND COALESCE(t.claim_flow,'') NOT IN ('wallet','hotspot','force_hotspot','saas')
                             AND t.amount>0
                           ORDER BY t.created_at DESC LIMIT 1) pay ON TRUE
       LEFT JOIN LATERAL (
         SELECT CASE WHEN cand.candidate_date IS NOT NULL
                      AND cand.candidate_date <= ${todayParam}::date
                      AND cand.candidate_date < cand.expiry_date
                      AND cand.candidate_date >= cand.derived_start - (GREATEST(1, cand.expiry_date - cand.derived_start) / 2)
                     THEN cand.candidate_date ELSE cand.derived_start END AS cycle_start_date,
                LEAST(${todayParam}::date, cand.expiry_date) AS cycle_end_date,
                CASE WHEN cand.candidate_date IS NOT NULL
                      AND cand.candidate_date <= ${todayParam}::date
                      AND cand.candidate_date < cand.expiry_date
                      AND cand.candidate_date >= cand.derived_start - (GREATEST(1, cand.expiry_date - cand.derived_start) / 2)
                     THEN cand.candidate_source ELSE 'derived' END AS cycle_start_source
           FROM (SELECT COALESCE(c.expiration_date, ${todayParam}::date) AS expiry_date,
                        CASE LOWER(COALESCE(c.billing_cycle,'monthly'))
                          WHEN '15_days' THEN COALESCE(c.expiration_date, ${todayParam}::date) - 15
                          WHEN '30_days' THEN COALESCE(c.expiration_date, ${todayParam}::date) - 30
                          WHEN 'custom_days' THEN COALESCE(c.expiration_date, ${todayParam}::date) - COALESCE(NULLIF(c.billing_duration_days,0),30)
                          ELSE (COALESCE(c.expiration_date, ${todayParam}::date) - INTERVAL '1 month')::date
                        END AS derived_start,
                        COALESCE(pay.last_payment_date, (c.last_paid_at AT TIME ZONE 'Asia/Dhaka')::date, c.connection_date) AS candidate_date,
                        CASE WHEN pay.last_payment_date IS NOT NULL OR c.last_paid_at IS NOT NULL THEN 'payment' ELSE 'activation' END AS candidate_source) cand
       ) cyc ON TRUE
       LEFT JOIN LATERAL (SELECT COALESCE(SUM(cu.download_bytes),0)::bigint AS cycle_download_bytes,
                                 COALESCE(SUM(cu.upload_bytes),0)::bigint AS cycle_upload_bytes,
                                 COALESCE(SUM(cu.download_bytes+cu.upload_bytes),0)::bigint AS cycle_total_bytes
                            FROM customer_usage_daily cu
                           WHERE cu.tenant_id=$1 AND cu.customer_id=c.id
                             AND cu.usage_date BETWEEN cyc.cycle_start_date AND cyc.cycle_end_date) cycu ON TRUE
      WHERE ${where.join(" AND ")}
      GROUP BY c.id, p.name, p.reseller_id, z.name, sz.name, pkg.plan_name, pkg.rate_limit, pkg.fup_enabled, pkg.fup_cap_bytes, pkg.fup_rate_limit, pkg.fup_warn_percent,
               cyc.cycle_start_date, cyc.cycle_end_date, cyc.cycle_start_source,
               cycu.cycle_download_bytes, cycu.cycle_upload_bytes, cycu.cycle_total_bytes
      ORDER BY total_bytes ${dir}, c.username ASC`;
 }
 if(limit!==null){params.push(limit);sql+=" LIMIT $"+params.length;params.push(offset);sql+=" OFFSET $"+params.length;}
 return {sql,params};
}
function shapeUsageRow(row,type){
 const num=v=>Number(v||0);
 return {
  ...(type==="hotspot"
   ? {voucher_id:num(row.voucher_id),customer_name:row.customer_name||"",server:row.server||"",mac_address:row.mac_address||"",quota_bytes:num(row.quota_bytes),expires_at:row.expires_at||null}
   : {customer_id:num(row.customer_id),full_name:row.full_name||"",phone:row.phone||"",package_name:row.package_plan_name||row.package_name||"",profile:row.profile||"",zone_id:row.zone_id==null?null:num(row.zone_id),zone_name:row.zone_name||null,sub_zone_id:row.sub_zone_id==null?null:num(row.sub_zone_id),sub_zone_name:row.sub_zone_name||null,package_rate_limit:row.package_rate_limit||null,fup_enabled:row.fup_enabled===true,fup_cap_bytes:row.fup_cap_bytes==null?null:num(row.fup_cap_bytes),fup_cycle_bytes:num(row.fup_cycle_bytes),fup_percent:row.fup_enabled===true&&num(row.fup_cap_bytes)>0?Math.round(num(row.fup_cycle_bytes)/num(row.fup_cap_bytes)*1000)/10:null,fup_rate_limit:row.fup_rate_limit||null,fup_warn_percent:row.fup_warn_percent==null?80:num(row.fup_warn_percent),fup_throttled:row.fup_throttled===true,cycle_start_date:toIsoDateDhaka(row.cycle_start_date),cycle_end_date:toIsoDateDhaka(row.cycle_end_date),cycle_start_source:row.cycle_start_source||null,cycle_download_bytes:num(row.cycle_download_bytes),cycle_upload_bytes:num(row.cycle_upload_bytes),cycle_total_bytes:num(row.cycle_total_bytes),cycle_total_gb:Math.round(num(row.cycle_total_bytes)/(1024**3)*100)/100}),
  username:row.username||"",
  ...(type==="hotspot"?{phone:row.phone||"",profile:row.profile||""}:{}),
  pop_id:row.pop_id==null?null:num(row.pop_id),
  pop_name:row.pop_name||null,
  account_status:row.account_status||"",
  download_bytes:num(row.download_bytes),
  upload_bytes:num(row.upload_bytes),
  total_bytes:num(row.total_bytes),
  active_days:num(row.active_days),
  last_usage_date:toIsoDateDhaka(row.last_usage_date),
  is_online:row.is_online===true
 };
}
function summarizeUsageRows(rows){
 const num=v=>Number(v||0);
 const totalDownload=rows.reduce((a,r)=>a+num(r.download_bytes),0);
 const totalUpload=rows.reduce((a,r)=>a+num(r.upload_bytes),0);
 const top=rows.reduce((best,r)=>(!best||num(r.total_bytes)>num(best.total_bytes)?r:best),null);
 return {
  total_cycle_bytes:rows.reduce((a,r)=>a+num(r.cycle_total_bytes),0),
  total_download_bytes:totalDownload,
  total_upload_bytes:totalUpload,
  total_bytes:totalDownload+totalUpload,
  active_consumers_count:rows.filter(r=>num(r.total_bytes)>0).length,
  top_consumer:top&&num(top.total_bytes)>0?top:null
 };
}
function csvCell(v){
 let s=String(v??"");
 if(/^[\s]*[=+\-@\t\r]/.test(s)&&!/^-\d+(\.\d+)?$/.test(s.trim()))s="'"+s;
 return /[",\n\r]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s;
}
function fmtUsageBytesCsv(v){
 let b=Number(v||0);
 if(!Number.isFinite(b)||b<=0)return "0 MB";
 const units=["B","KB","MB","GB","TB","PB"];
 let u=0;
 while(b>=1024&&u<units.length-1){b/=1024;u++;}
 const t=u<=2?b.toFixed(u===2?1:0):b.toFixed(2);
 return t.replace(/\.0+$/,"")+" "+units[u];
}
function buildUsageCsv(rows,type){
 const head=type==="hotspot"
  ? ["Username","Customer Name","Phone","Profile","Server","POP","Account Status","Download","Upload","Total Used","Download Bytes","Upload Bytes","Total Bytes","Quota Bytes","Active Days","Last Usage Date","Online"]
  : ["Customer ID","Customer Name","Username","Phone","Package","Profile","POP","Zone","Sub-Zone","Account Status","Download","Upload","Total Used","Download Bytes","Upload Bytes","Total Bytes","Billing Cycle Start","Billing Cycle Through","Cycle Download Bytes","Cycle Upload Bytes","Cycle Total Bytes","Cycle Total GB","FUP Used Bytes","FUP Cap Bytes","FUP Percent","FUP Status","Active Days","Last Usage Date","Online"];
 const lines=[head.join(",")];
 for(const r of rows){
  const cells=type==="hotspot"
   ? [r.username,r.customer_name,r.phone,r.profile,r.server,r.pop_name||"",r.account_status||"",fmtUsageBytesCsv(r.download_bytes),fmtUsageBytesCsv(r.upload_bytes),fmtUsageBytesCsv(r.total_bytes),r.download_bytes,r.upload_bytes,r.total_bytes,r.quota_bytes,r.active_days,r.last_usage_date||"",r.is_online?"Online":"Offline"]
   : [r.customer_id,r.full_name,r.username,r.phone,r.package_name,r.profile,r.pop_name||"",r.zone_name||"",r.sub_zone_name||"",r.account_status||"",fmtUsageBytesCsv(r.download_bytes),fmtUsageBytesCsv(r.upload_bytes),fmtUsageBytesCsv(r.total_bytes),r.download_bytes,r.upload_bytes,r.total_bytes,r.cycle_start_date||"",r.cycle_end_date||"",r.cycle_download_bytes??"",r.cycle_upload_bytes??"",r.cycle_total_bytes??"",r.cycle_total_gb??"",r.fup_enabled?r.fup_cycle_bytes:"",r.fup_enabled?r.fup_cap_bytes:"",r.fup_percent==null?"":r.fup_percent,r.fup_throttled?"Throttled (FUP)":(r.fup_enabled?"FUP on":""),r.active_days,r.last_usage_date||"",r.is_online?"Online":"Offline"];
  lines.push(cells.map(csvCell).join(","));
 }
 return lines.join("\r\n")+"\r\n";
}
// POP filter options: Safe Delete POP hard-deletes the row (popController.remove),
// so a deleted POP can never reappear; deactivated POPs (status='inactive', e.g.
// the protected direct POP or batch-blocked POPs) must also stay out of the
// filter, exactly like GET /api/pops/options which requires status='active'.
// Deleting a reseller unassigns and preserves its POPs (reseller_id=NULL,
// customers/history kept) and POP Management hides them via its reseller
// INNER JOIN — so an orphaned POP must stay out of this filter too. Only the
// canonical direct POP and POPs owned by a live (non-deleted) reseller show.
const USAGE_POPS_SQL="SELECT p.id,p.name FROM pops p LEFT JOIN resellers r ON r.id=p.reseller_id AND r.tenant_id=p.tenant_id AND r.deleted_at IS NULL WHERE p.tenant_id=$1 AND p.status='active' AND (p.reseller_id IS NULL OR r.id IS NOT NULL) AND NOT (p.reseller_id IS NULL AND p.name='FAZ Main (Direct)') ORDER BY p.name ASC,p.id ASC";
async function fetchUsagePops(queryFn,tenantId){
 const result=await queryFn(USAGE_POPS_SQL,[tenantId]);
 return (result.rows||[]).map(p=>({id:Number(p.id),name:p.name}));
}
function normalizeUsageMac(value){
 const hex=String(value||"").replace(/[^0-9a-f]/gi,"").toUpperCase();
 return hex.length===12?hex:"";
}
// Live Online resolution mirrors Customer List (PPPoE: mikrotikService
// .getAllActiveSessionsWithStatus, trusted only when liveSync==='ok') and
// Hotspot Voucher Records (getActiveHotspotSessions, matched by username or
// MAC, session must carry an address, expired vouchers never Online).
// When the router is unreachable the DB fallback already on each row
// (pppoe_live_sessions / hotspot_usage_counters, ≤3 minutes) is kept.
function applyLiveOnlineStatus(rowArrays,sessions,type,{liveOk=false,now=Date.now()}={}){
 if(!liveOk)return "fallback";
 const {createActiveSessionMap,normalizeUsername}=require("../utils/activeSessionMatching");
 const byUsername=createActiveSessionMap(sessions);
 const byMac=new Map();
 for(const session of Array.isArray(sessions)?sessions:[]){
  const mac=normalizeUsageMac(session?.macAddress||session?.mac_address||session?.["mac-address"]||session?.callerId||session?.caller_id);
  if(mac&&!byMac.has(mac))byMac.set(mac,session);
 }
 for(const rows of rowArrays){
  for(const row of rows){
   let session=byUsername.get(normalizeUsername(row.username))||null;
   if(!session&&type==="hotspot"){
    const mac=normalizeUsageMac(row.mac_address)||normalizeUsageMac(row.username);
    if(mac)session=byMac.get(mac)||null;
   }
   let online=Boolean(session);
   if(online&&type==="hotspot"){
    const expiry=row.expires_at?new Date(row.expires_at).getTime():NaN;
    const expired=String(row.account_status||"").toLowerCase()==="expired"||(Number.isFinite(expiry)&&expiry<=now);
    online=Boolean(String(session.address||session.ip||"").trim())&&!expired;
   }
   row.is_online=online;
  }
 }
 return "mikrotik-live";
}
async function enrichUsageOnline(rowArrays,type,deps={}){
 const mikrotikService=deps.mikrotikService||require("../services/mikrotikService");
 const timeoutMs=deps.timeoutMs||8000;
 const withTimeout=promise=>Promise.race([
  promise,
  new Promise((_,reject)=>{const t=setTimeout(()=>reject(new Error("Live session lookup timed out")),timeoutMs);if(t.unref)t.unref();})
 ]);
 try{
  if(type==="hotspot"){
   const sessions=await withTimeout(mikrotikService.getActiveHotspotSessions());
   if(!Array.isArray(sessions))throw new Error("Invalid hotspot live-session result");
   return applyLiveOnlineStatus(rowArrays,sessions,type,{liveOk:true});
  }
  const report=await withTimeout(mikrotikService.getAllActiveSessionsWithStatus());
  if(!report||!Array.isArray(report.sessions))throw new Error("Invalid PPPoE live-session result");
  // Same rule as the Customer List: a partial/unreachable gateway must not
  // claim anyone Online from a stale partial list; keep the DB fallback.
  if(report.liveSync!=="ok")return "fallback";
  return applyLiveOnlineStatus(rowArrays,report.sessions,type,{liveOk:true});
 }catch(error){
  console.warn("[Reports:usageAnalytics] Live MikroTik sessions unavailable, using stored session fallback:",error.message);
  return "fallback";
 }
}
async function usageAnalytics(req,res){
 try{
  const opts=normalizeUsageQuery(req.query||{},getCurrentTenantId());
  if(opts.error)return res.status(400).json({success:false,message:opts.error});
  if(opts.format==="csv"){
   const allQuery=buildUsageAnalyticsQuery(opts,{order:opts.sort,limit:opts.limit,offset:0});
   const allRes=await db.query(allQuery.sql,allQuery.params);
   const allRows=(allRes.rows||[]).map(r=>shapeUsageRow(r,opts.type));
   const stamp=opts.startDate===opts.endDate?opts.startDate:opts.startDate+"_to_"+opts.endDate;
   res.setHeader("Content-Type","text/csv; charset=utf-8");
   res.setHeader("Content-Disposition",`attachment; filename="usage-analytics-${opts.type}-${stamp}.csv"`);
   return res.send(buildUsageCsv(allRows,opts.type));
  }
  const pageQuery=buildUsageAnalyticsQuery(opts,{order:opts.sort,limit:opts.limit,offset:(opts.page-1)*opts.limit});
  const allQuery=buildUsageAnalyticsQuery(opts,{order:"desc",limit:10000,offset:0});
  const [pageRes,allRes,pops]=await Promise.all([
   db.query(pageQuery.sql,pageQuery.params),
   db.query(allQuery.sql,allQuery.params),
   fetchUsagePops((sql,params)=>db.query(sql,params),opts.tenantId).catch(()=>[])
  ]);
  const allRows=(allRes.rows||[]).map(r=>shapeUsageRow(r,opts.type));
  const rows=(pageRes.rows||[]).map(r=>shapeUsageRow(r,opts.type));
  const liveStatusSource=await enrichUsageOnline([allRows,rows],opts.type);
  const summary=summarizeUsageRows(allRows);
  return res.json({
   success:true,type:opts.type,period:opts.period,live_status_source:liveStatusSource,
   range:{startDate:opts.startDate,endDate:opts.endDate},
   filters:{popId:opts.popId,zoneId:opts.zoneId,subZoneId:opts.subZoneId,search:opts.search,sort:opts.sort},
   summary,rows,
   pagination:{page:opts.page,limit:opts.limit,total_rows:allRows.length,total_pages:Math.max(1,Math.ceil(allRows.length/opts.limit))},
   pops
  });
 }catch(e){console.error("[Reports:usageAnalytics]",e);return res.status(500).json({success:false,message:"Unable to load usage analytics."});}
}


async function growthChurn(req,res){
 try{
  const churnService=require("../services/churnService");
  const tenantId=glTenantId(req);
  const data=await churnService.getGrowthChurn(db.query.bind(db),tenantId,{months:req.query.months});
  return res.set("Cache-Control","no-store").json({success:true,...data});
 }catch(e){console.error("[Reports:growthChurn]",e);return res.status(500).json({success:false,message:"Unable to load growth / churn report."});}
}

module.exports={growthChurn,collection,due,hotspot,expenses,addExpense,updateExpense,deleteExpense,ipdr,ipdrExport,btrcSummary,btrcSummaryExport,computeBtrcSummary,listCashHandovers,createCashHandover,verifyCashHandover,computeCashHandoverSummary,usageAnalytics,resolveUsageRange,normalizeUsageQuery,buildUsageAnalyticsQuery,shapeUsageRow,summarizeUsageRows,buildUsageCsv,USAGE_POPS_SQL,fetchUsagePops,applyLiveOnlineStatus,enrichUsageOnline,buildCollectionQueries,dhakaTodayIso};
