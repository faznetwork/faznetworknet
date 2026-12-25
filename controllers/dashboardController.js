const db=require("../db"),mikrotik=require("../services/mikrotikService"),prober=require("../services/routerStatusProber"),tenantContext=require("../services/tenantContext");const statsCache=new Map(),statsComposing=new Map();const safe=(f,d)=>Promise.resolve().then(f).catch(e=>{console.warn("[Dashboard Stats]",e.message||e);return d;}),n=v=>Number.isFinite(Number(v))?Number(v):0;
async function collectDbPart(isStaff=false){
  const querySafe=(label,sql,params,fallback)=>safe(async()=>{
    try{return await db.query(sql,params);}
    catch(error){throw new Error(label+": "+(error?.message||error));}
  },fallback);

  // Isolate each source so an unrelated/retired telemetry query cannot zero
  // otherwise healthy subscriber or billing metrics.
  const emptyToday={rows:[{amount:0,count:0}]};
  const emptyMtd={rows:[{amount:0}]};
  const emptyRecent={rows:[]};
  const [customerResult,todayResult,mtdResult,expiringResult,recentResult]=await Promise.all([
    querySafe("Customer count query","SELECT username FROM customers WHERE status NOT IN ('left','inactive','expired','suspended') AND expiration_date IS NOT NULL AND expiration_date::date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date",[],null),
    isStaff?Promise.resolve(emptyToday):querySafe("Today's payment totals query","SELECT COALESCE(SUM(amount),0) AS amount,COUNT(*)::int AS count FROM transactions WHERE created_at >= ((NOW() AT TIME ZONE 'Asia/Dhaka')::date::timestamp AT TIME ZONE 'Asia/Dhaka') AND created_at < (((NOW() AT TIME ZONE 'Asia/Dhaka')::date+1)::timestamp AT TIME ZONE 'Asia/Dhaka') AND LOWER(status) IN ('processed','paid')",[],emptyToday),
    isStaff?Promise.resolve(emptyMtd):querySafe("Month-to-date payment totals query","SELECT COALESCE(SUM(amount),0) AS amount FROM transactions WHERE created_at >= (date_trunc('month',NOW() AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka') AND LOWER(status) IN ('processed','paid')",[],emptyMtd),
    querySafe("Expiring customer query","SELECT c.id,c.full_name,c.username,c.phone,c.package_name,c.monthly_bill,c.expiration_date,GREATEST(0,EXTRACT(EPOCH FROM ((c.expiration_date::timestamp AT TIME ZONE 'Asia/Dhaka')-clock.now_at))/3600) AS hours_remaining FROM customers c CROSS JOIN (SELECT NOW() AS now_at) clock WHERE c.status NOT IN ('left','inactive') AND (c.expiration_date::timestamp AT TIME ZONE 'Asia/Dhaka')>clock.now_at AND (c.expiration_date::timestamp AT TIME ZONE 'Asia/Dhaka')<=clock.now_at+INTERVAL '48 hours' ORDER BY c.expiration_date,c.full_name LIMIT 50",[],{rows:[]}),
    isStaff?Promise.resolve(emptyRecent):querySafe("Recent payment query","SELECT trx_id,channel,amount,status,created_at FROM transactions WHERE LOWER(status) IN ('processed','paid') ORDER BY created_at DESC LIMIT 5",[],emptyRecent)
  ]);
  return {customerResult,todayResult,mtdResult,expiringResult,recentResult};
}

function buildStatsPayload(snapshot,dbPart,iface,isStaff=false){
  const {customerResult,todayResult,mtdResult,expiringResult,recentResult}=dbPart;
  // Router data only counts while the background prober says the router is
  // online. A stale last-known-good snapshot is never presented as live:
  // while Checking or Offline the router fields stay empty and the
  // subscriber list is reported unavailable, never "0 online".
  const routerData=snapshot&&snapshot.state==="online"?snapshot.data:null;
  const resources=routerData?routerData.resources:null;
  const identity=routerData?routerData.identity:null;
  const interfaces=Array.isArray(routerData?routerData.interfaces:null)?routerData.interfaces:[];
  const activeSessionResult=Array.isArray(routerData?routerData.sessions:null)?routerData.sessions:null;

  const customerRows=Array.isArray(customerResult?.rows)?customerResult.rows:null;
  const sessions=Array.isArray(activeSessionResult)?activeSessionResult:[];
  const customersAvailable=Array.isArray(customerRows);
  const sessionsAvailable=Array.isArray(activeSessionResult);
  const customerNames=new Set((customerRows||[]).map(row=>String(row?.username||"").trim().toLowerCase()).filter(Boolean));
  const onlineNames=new Set(sessions.map(session=>String(session?.username||session?.name||"").trim().toLowerCase()).filter(username=>username&&customerNames.has(username)));
  const total=customerNames.size;
  const online=onlineNames.size;
  const subscribersAvailable=customersAvailable&&sessionsAvailable;

  const ifs=Array.isArray(interfaces)?interfaces:[];
  const names=iface==="aggregate"
    ?ifs.filter(x=>x.running&&!x.disabled&&/^(ether|sfp|sfp-sfpplus|sfpplus|lte)/i.test(x.name)&&!/pppoe|loopback/i.test(x.name)).slice(0,8).map(x=>x.name)
    :[iface];
  let rx=0,tx=0,available=false;
  for(const name of names){
    const traffic=routerData&&routerData.trafficByInterface?routerData.trafficByInterface[name]:null;
    if(traffic){rx+=n(traffic.rxBitsPerSecond);tx+=n(traffic.txBitsPerSecond);available=true;}
  }

  const res=resources;
  return{
    success:true,
    generatedAt:new Date().toISOString(),
    routerStatus:{state:snapshot?snapshot.state:"checking",lastSeenAt:snapshot?snapshot.lastSeenAt:null,ageMs:snapshot?snapshot.ageMs:null},
    subscribers:{
      total,
      online,
      offline:Math.max(0,total-online),
      availability:subscribersAvailable&&total>0?online/total*100:0,
      available:subscribersAvailable
    },
    traffic:{interface:iface,rxMbps:Number((rx/1e6).toFixed(3)),txMbps:Number((tx/1e6).toFixed(3)),available,transferredTodayLabel:"Router byte counters unavailable"},
    router:{online:snapshot?snapshot.online:null,model:snapshot&&snapshot.state==="unconfigured"?"No router configured":(res?.boardName||res?.platform||identity?.model||"RouterOS device"),uptime:snapshot&&snapshot.state==="unconfigured"?"Not configured":(res?.uptime||"unavailable"),cpuLoad:res?n(res.cpuLoad):null,memoryUsagePercent:res?n(res.memoryUsagePercent):null},
    billing:isStaff?{todayAmount:null,todayTransactions:null,mtdAmount:null,redacted:true}:{todayAmount:n(todayResult?.rows?.[0]?.amount),todayTransactions:n(todayResult?.rows?.[0]?.count),mtdAmount:n(mtdResult?.rows?.[0]?.amount)},
    // OLT/ONU telemetry was retired; preserve the response shape for existing UI consumers.
    fiber:{total:0,online:0,warnings:0,lowSignalCount:0,activePonPorts:0,totalPonPorts:4,oltOnline:false,lastSeen:null,oltId:null,oltName:"V-SOL V1600D4",oltAddress:null,urgent:[]},
    expiring:(expiringResult?.rows||[]).map(x=>({id:x.id,fullName:x.full_name,username:x.username,phone:x.phone,packageName:x.package_name,price:n(x.monthly_bill),expirationDate:x.expiration_date?String(x.expiration_date).slice(0,10):null,hoursRemaining:n(x.hours_remaining)})),
    recentPayments:isStaff?[]:(recentResult?.rows||[])
  };
}

function fallbackPayload(snapshot,iface){
  return{
    success:true,
    generatedAt:new Date().toISOString(),
    routerStatus:{state:snapshot?snapshot.state:"checking",lastSeenAt:snapshot?snapshot.lastSeenAt:null,ageMs:snapshot?snapshot.ageMs:null},
    subscribers:{total:0,online:0,offline:0,availability:0,available:false},
    traffic:{interface:iface,rxMbps:0,txMbps:0,available:false,transferredTodayLabel:"Router byte counters unavailable"},
    router:{online:snapshot?snapshot.online:null,model:"RouterOS device",uptime:"unavailable",cpuLoad:null,memoryUsagePercent:null},
    billing:{todayAmount:0,todayTransactions:0,mtdAmount:0},
    fiber:{total:0,online:0,warnings:0,lowSignalCount:0,activePonPorts:0,totalPonPorts:4,oltOnline:false,lastSeen:null,oltId:null,oltName:"V-SOL V1600D4",oltAddress:null,urgent:[]},
    expiring:[],recentPayments:[]
  };
}

// The router portion of this response comes from the background prober's
// in-memory cache (services/routerStatusProber.js), never from a fresh
// probe: a slow datacenter-to-router path must never make a healthy
// router look Offline. The database portion is still read fresh on every
// uncached poll, and the composed payload is cached for 5 s like before.
exports.stats=async(req,res)=>{
  res.set("Cache-Control","private, max-age=2, stale-while-revalidate=5");
  const iface=String(req.query.interface||"aggregate").trim().slice(0,100)||"aggregate";
  const isStaff=String(req?.user?.role||"").trim().toLowerCase()==="staff";
  const tenantId=tenantContext.requireTenantId();
  const cacheKey=`${tenantId}:${iface}:${isStaff?"staff":"admin"}`;
  const cached=statsCache.get(cacheKey);
  if(cached&&Date.now()-cached.at<5000)return res.json(cached.payload);
  // Bound the cache: interface names are caller-supplied, so drop expired
  // entries instead of letting distinct keys accumulate forever.
  if(statsCache.size>64)for(const[k,v]of statsCache)if(Date.now()-v.at>=5000)statsCache.delete(k);
  let inflight=statsComposing.get(cacheKey);
  if(!inflight){
    inflight=(async()=>{
      try{
        const snapshot=prober.getRouterStatusSnapshot();
        const dbPart=await collectDbPart(isStaff);
        const payload=buildStatsPayload(snapshot,dbPart,iface,isStaff);
        statsCache.set(cacheKey,{payload,at:Date.now()});
        return payload;
      }catch(error){
        console.error("[Dashboard Stats]",error.message||error);
        return fallbackPayload(prober.getRouterStatusSnapshot(),iface);
      }finally{statsComposing.delete(cacheKey);}
    })();
    statsComposing.set(cacheKey,inflight);
  }
  return res.json(await inflight);
};

exports.businessOverview=async(req,res)=>{
  res.set("Cache-Control","private, max-age=30, stale-while-revalidate=60");
  const isStaff=String(req?.user?.role||"").trim().toLowerCase()==="staff";
  try{
    // Never use the default tenant for an unscoped customer aggregate.
    const tenantId = tenantContext.getTenantStore() ? tenantContext.requireTenantId() : null;
    const [financial,customers,hotspot,infrastructure,operations]=await Promise.all([
      isStaff?Promise.resolve({rows:[{}]}):db.query(`WITH clock AS (SELECT (NOW() AT TIME ZONE 'Asia/Dhaka')::date AS today),
        paid AS (SELECT COALESCE(SUM(t.amount),0)::numeric(14,2) AS total_income,
        COALESCE(SUM(t.amount) FILTER (WHERE t.created_at >= ((c.today-6)::timestamp AT TIME ZONE 'Asia/Dhaka') AND t.created_at < ((c.today+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(14,2) AS weekly_income,
        COALESCE(SUM(t.amount) FILTER (WHERE t.created_at >= date_trunc('month',c.today::timestamp) AT TIME ZONE 'Asia/Dhaka' AND t.created_at < ((c.today+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(14,2) AS monthly_income,
        COALESCE(SUM(t.amount) FILTER (WHERE t.created_at >= date_trunc('year',c.today::timestamp) AT TIME ZONE 'Asia/Dhaka' AND t.created_at < ((c.today+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(14,2) AS yearly_income,
        COALESCE(SUM(t.amount) FILTER (WHERE t.created_at >= (c.today::timestamp AT TIME ZONE 'Asia/Dhaka') AND t.created_at < ((c.today+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(14,2) AS today_collection
        FROM transactions t CROSS JOIN clock c WHERE LOWER(t.status) IN ('processed','paid')),
        due AS (SELECT COALESCE(SUM(cu.monthly_bill),0)::numeric(14,2) AS outstanding_due,COUNT(*)::int AS due_accounts FROM customers cu CROSS JOIN clock c WHERE cu.status NOT IN ('left','inactive') AND (cu.expiration_date IS NULL OR cu.expiration_date::date<=c.today))
        SELECT paid.*,due.* FROM paid CROSS JOIN due`),
      db.query(`SELECT COUNT(*)::int AS total_pppoe,
        COUNT(*) FILTER (WHERE status='active')::int AS active_pppoe,
        COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'active'))='active' AND expiration_date::date > clock.today)::int AS active_pppoe_current,
        COUNT(*) FILTER (WHERE expiration_date::date > clock.today + 3)::int AS paid_count,
        COUNT(*) FILTER (WHERE expiration_date IS NULL OR expiration_date::date BETWEEN clock.today + 1 AND clock.today + 3)::int AS due_unpaid_count,
        COUNT(*) FILTER (WHERE expiration_date::date <= clock.today)::int AS expired_count
        FROM customers CROSS JOIN (SELECT (NOW() AT TIME ZONE 'Asia/Dhaka')::date AS today) clock
        WHERE customers.tenant_id = $1 AND LOWER(COALESCE(status, 'active')) NOT IN ('left', 'deleted', 'archived')`,[tenantId]),
      db.query(`SELECT COUNT(DISTINCT COALESCE(NULLIF(mac_address,''),username)) FILTER (WHERE status='active' AND (expires_at IS NULL OR expires_at>NOW()))::int AS active_hotspot,
        COUNT(DISTINCT COALESCE(NULLIF(mac_address,''),username)) FILTER (WHERE LOWER(COALESCE(status,'')) NOT IN ('archived','deleted','unused'))::int AS total_hotspot FROM hotspot_vouchers WHERE LOWER(COALESCE(status,'')) NOT IN ('archived','deleted')`),
      isStaff?db.query(`SELECT (SELECT COUNT(*)::int FROM pops WHERE status='active' AND reseller_id IS NOT NULL) AS active_pops`):db.query(`SELECT (SELECT COUNT(*)::int FROM pops WHERE status='active' AND reseller_id IS NOT NULL) AS active_pops,
        (SELECT COUNT(*)::int FROM resellers WHERE status='active' AND deleted_at IS NULL) AS active_resellers,
        (SELECT COUNT(*)::int FROM hr_employees WHERE status='active') AS active_staff`),
      db.query(`WITH clock AS (SELECT NOW() AS now_at, (NOW() AT TIME ZONE 'Asia/Dhaka')::date AS today)
        SELECT (SELECT COUNT(*)::int FROM customers cu CROSS JOIN clock c WHERE cu.status NOT IN ('left','inactive') AND (cu.expiration_date::timestamp AT TIME ZONE 'Asia/Dhaka')>c.now_at AND (cu.expiration_date::timestamp AT TIME ZONE 'Asia/Dhaka')<=c.now_at+INTERVAL '48 hours') AS expiring_soon,
        (SELECT COUNT(*)::int FROM hotspot_vouchers v CROSS JOIN clock c WHERE v.status='active' AND v.expires_at>c.now_at AND v.expires_at<=c.now_at+INTERVAL '48 hours') AS expiring_hotspot,
        (SELECT COUNT(*)::int FROM support_tickets WHERE status IN ('open','in_progress')) AS open_tickets`)
    ]);
    const f=financial.rows[0]||{},c=customers.rows[0]||{},h=hotspot.rows[0]||{},i=infrastructure.rows[0]||{},o=operations.rows[0]||{};
    return res.json({
      success:true,
      generatedAt:new Date().toISOString(),
      financial:isStaff?{totalIncome:null,weeklyIncome:null,monthlyIncome:null,yearlyIncome:null,todayCollection:null,outstandingDue:null,dueAccounts:null,redacted:true}:{totalIncome:Number(f.total_income||0),weeklyIncome:Number(f.weekly_income||0),monthlyIncome:Number(f.monthly_income||0),yearlyIncome:Number(f.yearly_income||0),todayCollection:Number(f.today_collection||0),outstandingDue:Number(f.outstanding_due||0),dueAccounts:Number(f.due_accounts||0)},
      customerStatus:{
        active:Number(c.active_pppoe_current||0), paid:Number(c.paid_count||0),
        dueUnpaid:Number(c.due_unpaid_count||0), expired:Number(c.expired_count||0)
      },
      customers:{activePppoe:Number(c.active_pppoe_current||0),totalPppoe:Number(c.total_pppoe||0),activeHotspot:Number(h.active_hotspot||0),totalHotspot:Number(h.total_hotspot||0)},
      infrastructure:isStaff?{activePops:Number(i.active_pops||0),activeResellers:null,activeStaff:null}:{activePops:Number(i.active_pops||0),activeResellers:Number(i.active_resellers||0),activeStaff:Number(i.active_staff||0)},
      operations:{expiringSoon:Number(o.expiring_soon||0)+Number(o.expiring_hotspot||0),openTickets:Number(o.open_tickets||0)},
      operationsBreakdown:{expiringPppoe:Number(o.expiring_soon||0),expiringHotspot:Number(o.expiring_hotspot||0)}
    });
  }catch(error){console.error('[Dashboard Business Overview]',error?.message||error);return res.status(503).json({success:false,message:'Business overview is temporarily unavailable.'});}
};

/**
 * Database-only Hotspot dashboard overview. This handler is intentionally read-only:
 * no RouterOS calls, writes, provisioning, or mutations to live subscriber/payment data.
 */
exports.hotspotOverview=async(req,res)=>{
  const filter=String(req.query?.filter||"").trim().toLowerCase();
  const allowed=["all","today","yesterday","last7days","thismonth","last30days","thisyear"];
  if(filter&&!allowed.includes(filter))return res.status(400).json({success:false,message:"Invalid recharge period filter."});
  const periodSql={
all:"TRUE",
    today:"s.created_at >= (c.today::timestamp AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')",
    yesterday:"s.created_at >= ((c.today - 1)::timestamp AT TIME ZONE 'Asia/Dhaka') AND s.created_at < (c.today::timestamp AT TIME ZONE 'Asia/Dhaka')",
    last7days:"s.created_at >= ((c.today - 6)::timestamp AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')",
    thismonth:"s.created_at >= (date_trunc('month',c.today::timestamp) AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')",
    last30days:"s.created_at >= ((c.today - 29)::timestamp AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')",
    thisyear:"s.created_at >= (date_trunc('year',c.today::timestamp) AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today + 1)::timestamp AT TIME ZONE 'Asia/Dhaka')"
  };
  try{
    const tenantId=tenantContext.getTenantStore() ? tenantContext.requireTenantId() : null;
    const [countsResult,totalsResult,customersResult,rechargesResult,routerUsersResult,activeSessionsResult,archive]=await Promise.all([
      db.query("SELECT username,status,expires_at,mac_address,subscriber_type,profile FROM hotspot_vouchers WHERE tenant_id=$1 AND NULLIF(BTRIM(username),'') IS NOT NULL AND LOWER(COALESCE(status,'')) NOT IN ('archived','deleted')",[tenantId]),
      db.query("WITH clock AS (SELECT (NOW() AT TIME ZONE 'Asia/Dhaka')::date AS today),sales AS (SELECT t.id AS transaction_id,t.amount,t.created_at FROM transactions t WHERE LOWER(t.status) IN ('processed','paid','success') AND (COALESCE(t.claim_flow,'') IN ('hotspot','manual_hotspot') OR LOWER(COALESCE(t.service_type,''))='hotspot' OR EXISTS (SELECT 1 FROM hotspot_voucher_payments hp WHERE hp.transaction_id=t.id) OR EXISTS (SELECT 1 FROM hotspot_vouchers v WHERE v.transaction_id=t.id)) UNION SELECT a.transaction_id,a.amount,a.created_at FROM hotspot_voucher_sales_archive a WHERE LOWER(a.status) IN ('processed','paid','success') AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id=a.transaction_id)) SELECT COALESCE(SUM(s.amount) FILTER (WHERE s.created_at >= (c.today::timestamp AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(12,2) AS today,COALESCE(SUM(s.amount) FILTER (WHERE s.created_at >= ((c.today-1)::timestamp AT TIME ZONE 'Asia/Dhaka') AND s.created_at < (c.today::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(12,2) AS yesterday,COALESCE(SUM(s.amount) FILTER (WHERE s.created_at >= ((c.today-6)::timestamp AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(12,2) AS last7days,COALESCE(SUM(s.amount) FILTER (WHERE s.created_at >= (date_trunc('month',c.today::timestamp) AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(12,2) AS thismonth,COALESCE(SUM(s.amount) FILTER (WHERE s.created_at >= ((c.today-29)::timestamp AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(12,2) AS last30days,COALESCE(SUM(s.amount) FILTER (WHERE s.created_at >= (date_trunc('year',c.today::timestamp) AT TIME ZONE 'Asia/Dhaka') AND s.created_at < ((c.today+1)::timestamp AT TIME ZONE 'Asia/Dhaka')),0)::numeric(12,2) AS thisyear FROM sales s CROSS JOIN clock c"),
      db.query("SELECT username,phone,profile,status,created_at FROM hotspot_vouchers WHERE LOWER(COALESCE(status,'')) NOT IN ('archived','deleted','unused') ORDER BY created_at DESC,id DESC LIMIT 8"),
      filter
        ? db.query("WITH clock AS (SELECT (NOW() AT TIME ZONE 'Asia/Dhaka')::date AS today),sales AS (SELECT t.id AS transaction_id,t.matched_username,COALESCE(NULLIF(TRIM(hp.profile),''),NULLIF(TRIM(hv.profile),''),'Hotspot') AS profile,t.amount,t.channel,t.trx_id,t.created_at FROM transactions t LEFT JOIN LATERAL (SELECT hp.profile,hp.voucher_id FROM hotspot_voucher_payments hp WHERE hp.transaction_id=t.id LIMIT 1) hp ON TRUE LEFT JOIN LATERAL (SELECT v.profile FROM hotspot_vouchers v WHERE v.id=hp.voucher_id OR v.transaction_id=t.id ORDER BY CASE WHEN v.id=hp.voucher_id THEN 0 ELSE 1 END,v.id DESC LIMIT 1) hv ON TRUE WHERE LOWER(t.status) IN ('processed','paid','success') AND (hp.voucher_id IS NOT NULL OR hv.profile IS NOT NULL OR COALESCE(t.claim_flow,'') IN ('hotspot','manual_hotspot') OR LOWER(COALESCE(t.service_type,''))='hotspot') UNION ALL SELECT a.transaction_id,a.matched_username,COALESCE((SELECT v.profile FROM hotspot_vouchers v WHERE LOWER(v.username)=LOWER(a.matched_username) ORDER BY v.id DESC LIMIT 1),'Archived voucher') AS profile,a.amount,a.channel,a.trx_id,a.created_at FROM hotspot_voucher_sales_archive a WHERE LOWER(a.status) IN ('processed','paid','success') AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id=a.transaction_id)) SELECT s.matched_username,s.profile,s.amount,s.channel,s.trx_id,s.created_at FROM sales s CROSS JOIN clock c WHERE "+periodSql[filter]+" ORDER BY s.created_at DESC,s.transaction_id DESC LIMIT 200")
        : db.query("WITH sales AS (SELECT t.id AS transaction_id,t.matched_username,COALESCE(NULLIF(TRIM(hp.profile),''),NULLIF(TRIM(hv.profile),''),'Hotspot') AS profile,t.amount,t.channel,t.trx_id,t.created_at FROM transactions t LEFT JOIN LATERAL (SELECT hp.profile,hp.voucher_id FROM hotspot_voucher_payments hp WHERE hp.transaction_id=t.id LIMIT 1) hp ON TRUE LEFT JOIN LATERAL (SELECT v.profile FROM hotspot_vouchers v WHERE v.id=hp.voucher_id OR v.transaction_id=t.id ORDER BY CASE WHEN v.id=hp.voucher_id THEN 0 ELSE 1 END,v.id DESC LIMIT 1) hv ON TRUE WHERE LOWER(t.status) IN ('processed','paid','success') AND (hp.voucher_id IS NOT NULL OR hv.profile IS NOT NULL OR COALESCE(t.claim_flow,'') IN ('hotspot','manual_hotspot') OR LOWER(COALESCE(t.service_type,''))='hotspot') UNION ALL SELECT a.transaction_id,a.matched_username,COALESCE((SELECT v.profile FROM hotspot_vouchers v WHERE LOWER(v.username)=LOWER(a.matched_username) ORDER BY v.id DESC LIMIT 1),'Archived voucher') AS profile,a.amount,a.channel,a.trx_id,a.created_at FROM hotspot_voucher_sales_archive a WHERE LOWER(a.status) IN ('processed','paid','success') AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id=a.transaction_id)) SELECT matched_username,profile,amount,channel,trx_id,created_at FROM sales ORDER BY created_at DESC,transaction_id DESC LIMIT 8"),
      safe(()=>mikrotik.getHotspotUsers(),[]),
      safe(()=>mikrotik.getActiveHotspotSessions(),null),
      tenantId && !filter
        ? db.query("SELECT COUNT(*)::int AS archived FROM hotspot_vouchers WHERE tenant_id=$1 AND status='archived'",[tenantId])
        : null
    ]);
    const totals=totalsResult.rows?.[0]||{};
    const voucherUsers=countsResult.rows||[];
    const routerAvailable=Array.isArray(activeSessionsResult);
    const activeSessions=routerAvailable?activeSessionsResult:[];
    const now=Date.now();
    const activeSubscribers=new Set();
    const expiredNames=new Set();
    const packages=new Map(), onlineKeys=new Set();
    const live=new Set(activeSessions.flatMap(session=>[session.username,session.user,session.macAddress,session.mac_address])
      .map(v=>String(v||"").trim().toLowerCase()).filter(Boolean));
    let activeVouchers=0;
    let unusedVouchers=0;
    for(const user of voucherUsers){
      const status=String(user.status||'').toLowerCase();
      if(status==='archived'||status==='deleted')continue;
      const username=String(user?.username||'').trim().toLowerCase();
      const mac=String(user?.mac_address||'').trim().toLowerCase();
      const key=mac||username;
      if(!key||username==='default-trial')continue;
      if(status==='unused'){unusedVouchers++;continue;}
      const expiry=user.expires_at?new Date(user.expires_at).getTime():null;
      const isExpired=status==='expired'||(status==='active'&&expiry!==null&&Number.isFinite(expiry)&&expiry<=now);
      if(isExpired){expiredNames.add(key);continue;}
      if(status==='active'){
        activeVouchers++;
        activeSubscribers.add(key);
        if(live.has(username)||live.has(mac))onlineKeys.add(key);
        const label=String(user.profile||'').trim()||'Unassigned';
        packages.set(label,(packages.get(label)||0)+1);
      }
    }
    const activeNames=new Set(activeSessions.map(session=>String(session?.username||'').trim().toLowerCase()).filter(username=>username&&username!=='default-trial'));
    const recentCustomers=customersResult.rows||[],filteredRecharges=rechargesResult.rows||[];
    return res.json({
      success:true,
      generatedAt:new Date().toISOString(),
      routerAvailable,
      voucherSummary:{
        active:activeVouchers, archived:archive?.rows?.[0]?.archived??null,
        online:routerAvailable?onlineKeys.size:null,
        packages:[...packages].map(([label,count])=>({label,count})).sort((a,b)=>b.count-a.count||a.label.localeCompare(b.label))
      },
      counts:{
        totalUsers:activeSubscribers.size,
        activeSubscribers:activeSubscribers.size,
        activeUsers:routerAvailable?activeNames.size:null,
        onlineNow:routerAvailable?activeNames.size:null,
        unusedVouchers,
        expiredUsers:expiredNames.size
      },
      rechargeTotals:{today:Number(totals.today||0),yesterday:Number(totals.yesterday||0),last7days:Number(totals.last7days||0),thismonth:Number(totals.thismonth||0),last30days:Number(totals.last30days||0),thisyear:Number(totals.thisyear||0)},
      recentCustomers,
      recentRecharges:filter?[]:filteredRecharges,
      filter:filter||"recent",
      filteredRecharges
    });
  }catch(error){
    console.error("[Dashboard Hotspot Overview]",error?.message||error);
    return res.status(503).json({success:false,message:"Hotspot dashboard overview is temporarily unavailable."});
  }
};
