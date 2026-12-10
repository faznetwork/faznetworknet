const db = require("../db");
const {ALLOWED_CATEGORIES,normalizeSalesCategory,transactionCategorySql}=require("../services/hotspotSalesCategory");
const METHODS = new Set(["all","cash","bkash","nagad","rocket","upay"]);
const clean=(v,max=200)=>String(v??"").trim().slice(0,max);
const dateOrNull=v=>/^\d{4}-\d{2}-\d{2}$/.test(String(v||""))?String(v):null;
const money=v=>Number(v||0);
async function collection(req,res){try{
 const from=dateOrNull(req.query.from),to=dateOrNull(req.query.to);
 const method=METHODS.has(clean(req.query.method).toLowerCase())?clean(req.query.method).toLowerCase():"all";
 const category=normalizeSalesCategory(req.query.category||"all");
 if(!ALLOWED_CATEGORIES.includes(category))return res.status(400).json({success:false,message:"Invalid sales category."});
 const categorySql=transactionCategorySql("t");
 const params=[],where=["t.status IN ('processed','PAID')"];
 if(from){params.push(from);where.push("t.created_at >= $"+params.length+"::date");}
 if(to){params.push(to);where.push("t.created_at < ($"+params.length+"::date + INTERVAL '1 day')");}
 if(method!=="all"){params.push(method);where.push("LOWER(t.channel) = $"+params.length);}
 if(category!=="all"){params.push(category);where.push("("+categorySql+") = $"+params.length);}
 const filter=where.join(" AND ");
 const [rows,summary]=await Promise.all([
  db.query("SELECT t.created_at,t.matched_username,t.sender_phone,t.amount,t.channel,t.trx_id,("+categorySql+") AS subscriber_type,COALESCE(c.full_name,t.matched_username,t.sender_phone,'Hotspot / walk-in') customer_name,COALESCE(c.package_name,CASE WHEN v.profile IS NOT NULL THEN 'Hotspot: '||v.profile ELSE 'Payment' END) purpose FROM transactions t LEFT JOIN customers c ON LOWER(c.username)=LOWER(t.matched_username) LEFT JOIN hotspot_vouchers v ON LOWER(v.username)=LOWER(t.matched_username) WHERE "+filter+" ORDER BY t.created_at DESC,t.id DESC LIMIT 2000",params),
  db.query("SELECT COALESCE(SUM(t.amount),0)::numeric(14,2) total,COALESCE(SUM(t.amount) FILTER(WHERE LOWER(t.channel)='cash'),0)::numeric(14,2) cash,COALESCE(SUM(t.amount) FILTER(WHERE LOWER(t.channel)<>'cash'),0)::numeric(14,2) mfs,COUNT(*)::int count FROM transactions t WHERE "+filter,params)
 ]);
 res.json({success:true,filters:{from,to,method,category},summary:summary.rows[0],rows:rows.rows});
 }catch(e){console.error("[Reports:collection]",e);res.status(500).json({success:false,message:"Unable to load collection report."})}}
async function due(req,res){try{
 const status=["overdue","expired","all"].includes(clean(req.query.status).toLowerCase())?clean(req.query.status).toLowerCase():"all",params=[];
 const where=["c.status NOT IN ('left','inactive')","(c.expiration_date<CURRENT_DATE OR c.expiration_date IS NULL OR LOWER(COALESCE(c.billing_status,'')) IN ('overdue','expired','unpaid'))"];
 if(req.query.package){params.push(clean(req.query.package));where.push(`c.package_name=$${params.length}`)}
 if(status==="expired")where.push("(c.expiration_date<CURRENT_DATE OR LOWER(COALESCE(c.billing_status,''))='expired')");
 if(status==="overdue")where.push("(LOWER(COALESCE(c.billing_status,'')) IN ('overdue','unpaid') OR c.expiration_date<CURRENT_DATE)");
 const [result,summary,packages]=await Promise.all([
 db.query(`SELECT c.id,c.full_name,c.username,c.phone,c.package_name,c.monthly_bill,c.expiration_date,GREATEST(0,CURRENT_DATE-COALESCE(c.expiration_date,CURRENT_DATE))::int days_overdue,c.billing_status FROM customers c WHERE ${where.join(" AND ")} ORDER BY c.expiration_date ASC NULLS FIRST,c.full_name ASC LIMIT 3000`,params),
 db.query(`SELECT COALESCE(SUM(c.monthly_bill),0)::numeric(14,2) outstanding,COUNT(*)::int subscribers FROM customers c WHERE ${where.join(" AND ")}`,params),
 db.query("SELECT DISTINCT package_name FROM customers WHERE package_name IS NOT NULL ORDER BY package_name")]);
 res.json({success:true,summary:summary.rows[0],packages:packages.rows.map(r=>r.package_name),rows:result.rows});
 }catch(e){console.error("[Reports:due]",e);res.status(500).json({success:false,message:"Unable to load due summary."})}}
async function hotspot(req,res){try{
 const from=dateOrNull(req.query.from),to=dateOrNull(req.query.to);
 const category=normalizeSalesCategory(req.query.category||req.query.sale_type||"all");
 if(!ALLOWED_CATEGORIES.includes(category))return res.status(400).json({success:false,message:"Invalid Hotspot sales category."});
 const categorySql=transactionCategorySql("t");
 const params=[],where=["t.status IN ('processed','PAID')"];
 if(from){params.push(from);where.push("t.created_at >= $"+params.length+"::date");}
 if(to){params.push(to);where.push("t.created_at < ($"+params.length+"::date + INTERVAL '1 day')");}
 if(category!=="all"){params.push(category);where.push("("+categorySql+") = $"+params.length);}
 const filter=where.join(" AND ");
 const [profiles,transactions,summary]=await Promise.all([
  db.query("SELECT COALESCE(hp.profile,v.profile,'Unknown package') profile_name,COALESCE(SUM(hp.amount),0)::numeric(14,2) price,COUNT(*)::int quantity,COALESCE(SUM(hp.amount),0)::numeric(14,2) revenue FROM transactions t LEFT JOIN hotspot_voucher_payments hp ON hp.transaction_id=t.id LEFT JOIN hotspot_vouchers v ON v.id=hp.voucher_id WHERE "+filter+" AND (hp.transaction_id IS NOT NULL OR t.claim_flow IN ('hotspot','manual_hotspot') OR t.matched_username IS NULL) GROUP BY COALESCE(hp.profile,v.profile,'Unknown package') ORDER BY revenue DESC,quantity DESC",params),
  db.query("SELECT t.sender_phone,COALESCE(hp.profile,v.profile,'Hotspot') profile,t.trx_id,t.created_at,t.amount,"+categorySql+" AS subscriber_type,COALESCE(t.sale_type,'other') sale_type,t.channel FROM transactions t LEFT JOIN hotspot_voucher_payments hp ON hp.transaction_id=t.id LEFT JOIN hotspot_vouchers v ON v.id=hp.voucher_id WHERE "+filter+" AND (hp.transaction_id IS NOT NULL OR t.claim_flow IN ('hotspot','manual_hotspot') OR t.matched_username IS NULL) ORDER BY t.created_at DESC,t.id DESC LIMIT 1000",params),
  db.query("SELECT COALESCE(SUM(t.amount),0)::numeric(14,2) earnings,COUNT(*)::int sales,COUNT(DISTINCT t.matched_username) FILTER(WHERE t.matched_username IS NOT NULL)::int users,COUNT(*) FILTER(WHERE ("+categorySql+")='mfs')::int online_mfs_sales,COUNT(*) FILTER(WHERE ("+categorySql+")='scratch_voucher')::int scratch_card_sales,COUNT(*) FILTER(WHERE ("+categorySql+")='admin_voucher')::int admin_manual_sales FROM transactions t WHERE "+filter+" AND (EXISTS (SELECT 1 FROM hotspot_voucher_payments hp WHERE hp.transaction_id=t.id) OR t.claim_flow IN ('hotspot','manual_hotspot') OR t.matched_username IS NULL)",params)
 ]);
 res.json({success:true,filters:{from,to,category,sale_type:category},summary:summary.rows[0],profiles:profiles.rows,transactions:transactions.rows});
 }catch(e){console.error("[Reports:hotspot]",e);res.status(500).json({success:false,message:"Unable to load hotspot revenue."})}}
async function expenses(req,res){try{
 const [rows,summary,collection]=await Promise.all([
 db.query("SELECT id,title,category,amount,date,notes,created_at,created_by FROM expenses ORDER BY date DESC,id DESC LIMIT 3000"),
 db.query("SELECT COALESCE(SUM(amount) FILTER(WHERE date>=date_trunc('month',CURRENT_DATE)::date AND date<(date_trunc('month',CURRENT_DATE)+INTERVAL '1 month')::date),0)::numeric(14,2) month_expense,COALESCE(SUM(amount),0)::numeric(14,2) all_expenses FROM expenses"),
 db.query("SELECT COALESCE(SUM(amount),0)::numeric(14,2) total FROM transactions WHERE status IN ('processed','PAID') AND created_at>=date_trunc('month',CURRENT_DATE)")]);
 res.json({success:true,rows:rows.rows,summary:{...summary.rows[0],month_collection:collection.rows[0].total,net_profit:money(collection.rows[0].total)-money(summary.rows[0].month_expense)}});
 }catch(e){console.error("[Reports:expenses]",e);res.status(500).json({success:false,message:"Unable to load expense sheet."})}}
async function addExpense(req,res){try{
 const title=clean(req.body.title,160),category=clean(req.body.category,80),amount=Number(req.body.amount),date=dateOrNull(req.body.date),notes=clean(req.body.notes,2000),by=clean(req.session?.adminUser||"admin",100);
 if(!title||!category||!Number.isFinite(amount)||amount<=0||!date)return res.status(400).json({success:false,message:"Title, category, positive amount and valid date are required."});
 const r=await db.query("INSERT INTO expenses(title,category,amount,date,notes,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[title,category,amount,date,notes||null,by]);res.status(201).json({success:true,expense:r.rows[0]});
 }catch(e){console.error("[Reports:addExpense]",e);res.status(500).json({success:false,message:"Unable to save expense."})}}
async function updateExpense(req,res){try{
 const id=Number(req.params.id),title=clean(req.body.title,160),category=clean(req.body.category,80),amount=Number(req.body.amount),date=dateOrNull(req.body.date),notes=clean(req.body.notes,2000);
 if(!Number.isSafeInteger(id)||id<1||!title||!category||!Number.isFinite(amount)||amount<=0||!date)return res.status(400).json({success:false,message:"Valid expense fields are required."});
 const r=await db.query("UPDATE expenses SET title=$1,category=$2,amount=$3,date=$4,notes=$5 WHERE id=$6 RETURNING *",[title,category,amount,date,notes||null,id]);
 if(!r.rowCount)return res.status(404).json({success:false,message:"Expense not found."});res.json({success:true,expense:r.rows[0]});
 }catch(e){console.error("[Reports:updateExpense]",e);res.status(500).json({success:false,message:"Unable to update expense."})}}
async function deleteExpense(req,res){try{const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({success:false,message:"Invalid expense ID."});const r=await db.query("DELETE FROM expenses WHERE id=$1 RETURNING id",[id]);if(!r.rowCount)return res.status(404).json({success:false,message:"Expense not found."});res.json({success:true,id})}catch(e){console.error("[Reports:deleteExpense]",e);res.status(500).json({success:false,message:"Unable to delete expense."})}}

async function ipdr(req,res){
 try{
  const ipdrService=require("../services/ipdrService");
  const appSettings=require("../services/appSettings");
  const [result,brand]=await Promise.all([
   ipdrService.searchIpdrLogs(req.query||{},{maxLimit:500}),
   appSettings.getBrandSettings().catch(()=>({company_name:"FAZ NETWORK",btrc_license_number:""}))
  ]);
  return res.json({
   success:true,
   meta:{companyName:brand.company_name||"FAZ NETWORK",btrcLicense:brand.btrc_license_number||""},
   ...result
  });
 }catch(e){console.error("[Reports:ipdr]",e);return res.status(500).json({success:false,message:"Unable to load IPDR session logs."});}
}

async function ipdrExport(req,res){
 try{
  const ipdrService=require("../services/ipdrService");
  const appSettings=require("../services/appSettings");
  const [result,brand]=await Promise.all([
   ipdrService.searchIpdrLogs({...req.query,page:1,limit:20000},{maxLimit:20000}),
   appSettings.getBrandSettings().catch(()=>({company_name:"FAZ NETWORK",btrc_license_number:""}))
  ]);
  const csv=ipdrService.buildIpdrCsv(result.rows,{companyName:brand.company_name||"FAZ NETWORK",btrcLicense:brand.btrc_license_number||""});
  const stamp=new Date().toISOString().slice(0,10);
  res.setHeader("Content-Type","text/csv; charset=utf-8");
  res.setHeader("Content-Disposition",`attachment; filename="ipdr-logs-${stamp}.csv"`);
  return res.send(csv);
 }catch(e){console.error("[Reports:ipdrExport]",e);return res.status(500).json({success:false,message:"Unable to export IPDR CSV."});}
}

async function computeBtrcSummary(){
 const [pppoeTotals,hotspotTotals,byPackageRes,byAreaRes,ipdrCounts]=await Promise.all([
  db.query(`
   SELECT 'PPPoE' AS service_type,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,''))='active' AND (expiration_date IS NULL OR expiration_date >= CURRENT_DATE))::int AS active,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('expired','suspended') OR expiration_date < CURRENT_DATE)::int AS expired,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('inactive','left'))::int AS other
     FROM customers
  `),
  db.query(`
   SELECT 'Hotspot' AS service_type,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('active','used','online'))::int AS active,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('expired','disabled','suspended'))::int AS expired,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) NOT IN ('active','used','online','expired','disabled','suspended'))::int AS other
     FROM hotspot_vouchers
    WHERE LOWER(COALESCE(status,'')) NOT IN ('archived','deleted')
  `),
  db.query(`
   SELECT COALESCE(NULLIF(TRIM(c.package_name),''), NULLIF(TRIM(c.profile),''), 'Unassigned') AS package_name,
          MAX(p.rate_limit) AS rate_limit,
          MAX(p.price)::numeric(12,2) AS price,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(c.status,''))='active' AND (c.expiration_date IS NULL OR c.expiration_date >= CURRENT_DATE))::int AS active,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(c.status,'')) IN ('expired','suspended') OR c.expiration_date < CURRENT_DATE)::int AS expired
     FROM customers c
     LEFT JOIN packages p ON LOWER(p.plan_name)=LOWER(c.package_name) OR LOWER(p.profile_name)=LOWER(c.profile)
    WHERE LOWER(COALESCE(c.status,'')) NOT IN ('left')
    GROUP BY 1
    ORDER BY total DESC, package_name ASC
  `),
  db.query(`
   SELECT COALESCE(NULLIF(TRIM(area_zone),''), 'Unspecified Area') AS area_zone,
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,''))='active' AND (expiration_date IS NULL OR expiration_date >= CURRENT_DATE))::int AS active,
          COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'')) IN ('expired','suspended') OR expiration_date < CURRENT_DATE)::int AS expired
     FROM customers
    WHERE LOWER(COALESCE(status,'')) NOT IN ('left')
    GROUP BY 1
    ORDER BY total DESC, area_zone ASC
  `),
  db.query(`
   SELECT COUNT(*)::int AS total_sessions,
          COUNT(*) FILTER (WHERE status='active')::int AS active_sessions
     FROM ipdr_session_logs
  `).catch(()=>({rows:[{total_sessions:0,active_sessions:0}]}))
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
  const [summary,brand]=await Promise.all([
   computeBtrcSummary(),
   appSettings.getBrandSettings().catch(()=>({company_name:"FAZ NETWORK",btrc_license_number:"",office_address:""}))
  ]);
  return res.json({
   success:true,
   meta:{companyName:brand.company_name||"FAZ NETWORK",btrcLicense:brand.btrc_license_number||"",officeAddress:brand.office_address||"",generatedAt:new Date().toISOString()},
   summary
  });
 }catch(e){console.error("[Reports:btrcSummary]",e);return res.status(500).json({success:false,message:"Unable to load BTRC compliance summary."});}
}

async function btrcSummaryExport(req,res){
 try{
  const ipdrService=require("../services/ipdrService");
  const appSettings=require("../services/appSettings");
  const [summary,brand]=await Promise.all([
   computeBtrcSummary(),
   appSettings.getBrandSettings().catch(()=>({company_name:"FAZ NETWORK",btrc_license_number:""}))
  ]);
  const csv=ipdrService.buildBtrcSummaryCsv(summary,{companyName:brand.company_name||"FAZ NETWORK",btrcLicense:brand.btrc_license_number||""});
  const stamp=new Date().toISOString().slice(0,10);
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
  const [usersRes,cashTxRes,auditRes,handoversRes]=await Promise.all([
   db.query("SELECT id,username,full_name,role FROM admin_users WHERE LOWER(COALESCE(status,'active')) NOT IN ('deleted') ORDER BY full_name ASC, username ASC"),
   db.query("SELECT amount,trx_id,claimed_by FROM transactions WHERE LOWER(COALESCE(channel,''))='cash' AND status IN ('processed','PAID')"),
   db.query(`SELECT a.admin_id, u.username AS admin_username,
                    NULLIF(a.details->>'amount','')::numeric AS amount,
                    a.details->>'trxId' AS trx_id
               FROM audit_logs a
               LEFT JOIN admin_users u ON u.id = a.admin_id
              WHERE a.action IN ('RENEW','PAYMENT','ADD_PAYMENT')
                AND LOWER(COALESCE(a.details->>'method',''))='cash'`).catch(()=>({rows:[]})),
   db.query(`SELECT id,staff_user_id,staff_name,amount,handover_date,payment_method,reference_note,status,verified_by,verified_at,created_by,created_at
               FROM staff_cash_handovers
              ORDER BY created_at DESC, id DESC
              LIMIT 500`)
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
   staffOptions:(usersRes.rows||[]).map(u=>({id:u.id,username:u.username,name:u.full_name||u.username,role:u.role})),
   handovers:handoversRes.rows||[]
  });
 }catch(e){console.error("[Reports:listCashHandovers]",e);return res.status(500).json({success:false,message:"Unable to load staff cash handover ledger."});}
}

async function createCashHandover(req,res){
 try{
  const role=String(req.session?.role||(req.session?.legacySuperAdmin?"super_admin":"staff")).toLowerCase();
  const isStaffOnly=role==="staff";
  const amount=Number(req.body?.amount);
  const handoverDate=dateOrNull(req.body?.handoverDate||req.body?.handover_date)||new Date().toISOString().slice(0,10);
  const methodRaw=clean(req.body?.paymentMethod||req.body?.payment_method||"cash",20).toLowerCase();
  const paymentMethod=["cash","bank","mfs"].includes(methodRaw)?methodRaw:"cash";
  const referenceNote=clean(req.body?.referenceNote||req.body?.reference_note||"",500);
  if(!Number.isFinite(amount)||amount<=0||amount>100000000){
   return res.status(400).json({success:false,message:"Enter a valid handover amount greater than 0."});
  }
  let staffUserId=isStaffOnly?(Number(req.session?.userId)||null):(Number(req.body?.staffUserId||req.body?.staff_user_id)||null);
  let staffName=clean(req.body?.staffName||req.body?.staff_name||"",160);
  if(staffUserId){
   const u=await db.query("SELECT id,username,full_name FROM admin_users WHERE id=$1 LIMIT 1",[staffUserId]);
   if(u.rows?.[0])staffName=u.rows[0].full_name||u.rows[0].username;
   else staffUserId=null;
  }
  if(!staffName)staffName=clean(req.session?.adminUser||"admin",160);
  const createdBy=clean(req.session?.adminUser||"admin",120);
  const ins=await db.query(
   `INSERT INTO staff_cash_handovers(staff_user_id,staff_name,amount,handover_date,payment_method,reference_note,status,created_by,created_at)
    VALUES($1,$2,$3,$4::date,$5,$6,'pending',$7,NOW())
    RETURNING *`,
   [staffUserId,staffName,amount,handoverDate,paymentMethod,referenceNote||null,createdBy]
  );
  return res.status(201).json({success:true,message:"Cash handover recorded (pending verification).",handover:ins.rows[0]});
 }catch(e){console.error("[Reports:createCashHandover]",e);return res.status(500).json({success:false,message:"Unable to record cash handover."});}
}

async function verifyCashHandover(req,res){
 try{
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({success:false,message:"Invalid handover ID."});
  const verifiedBy=clean(req.session?.adminUser||"admin",120);
  const upd=await db.query(
   `UPDATE staff_cash_handovers
       SET status='verified', verified_by=$2, verified_at=NOW()
     WHERE id=$1 AND status='pending'
     RETURNING *`,
   [id,verifiedBy]
  );
  if(!upd.rowCount){
   const exists=await db.query("SELECT id,status FROM staff_cash_handovers WHERE id=$1 LIMIT 1",[id]);
   if(!exists.rowCount)return res.status(404).json({success:false,message:"Cash handover record not found."});
   return res.status(409).json({success:false,message:"This cash handover is already verified."});
  }
  return res.json({success:true,message:"Cash handover verified and settled.",handover:upd.rows[0]});
 }catch(e){console.error("[Reports:verifyCashHandover]",e);return res.status(500).json({success:false,message:"Unable to verify cash handover."});}
}

module.exports={collection,due,hotspot,expenses,addExpense,updateExpense,deleteExpense,ipdr,ipdrExport,btrcSummary,btrcSummaryExport,listCashHandovers,createCashHandover,verifyCashHandover,computeCashHandoverSummary};
