const crypto=require("crypto");
const db=require("../db");
const {brandFilePrefix}=require("../services/tenantBrand");
const rawSms=require("../services/rawSmsInbox");
const mikrotikService=require("../services/mikrotikService");
const renewalService=require("../services/renewalService");
const customerUsageService=require("../services/customerUsageService");
const walletService=require("../services/customerWalletService");
const {normalizeVerificationPhone,hashVerificationCode,hashVerificationToken,safeEqualHex,verificationCodeMessage,consumeVerificationToken,VERIFICATION_CODE_TTL_MS,VERIFICATION_TOKEN_TTL_MS,VERIFICATION_MAX_SENDS_PER_HOUR,VERIFICATION_SEND_COOLDOWN_MS,VERIFICATION_MAX_ATTEMPTS}=require("./customerController");
const {isConsumerPackage}=require("../utils/consumerPackages");
const COOKIE="faz_customer_session",SESSION_SECONDS=43200;
const rootSecret=String(process.env.CUSTOMER_SESSION_SECRET||"").trim();
const secret=()=>rootSecret?crypto.createHmac("sha256",rootSecret).update("faznetwork:customer-self-care:session-v1").digest("hex"):"";
const loginAttempts=new Map();
function withTimeout(promise,label,ms=7000){
 let timer;
 const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(label+" timed out after "+ms+"ms")),ms);});
 return Promise.race([Promise.resolve(promise),timeout]).finally(()=>clearTimeout(timer));
}
function allowLogin(ip){const now=Date.now(),key=String(ip||"unknown"),b=loginAttempts.get(key)||{start:now,count:0};if(now-b.start>60000){b.start=now;b.count=0;}b.count++;loginAttempts.set(key,b);return b.count<=8;}
function sign(v){return crypto.createHmac("sha256",secret()).update(v).digest("base64url");}
function issueToken(p){if(!secret())throw new Error("Customer session signing secret is not configured.");const h=Buffer.from(JSON.stringify({alg:"HS256",typ:"JWT"})).toString("base64url"),b=Buffer.from(JSON.stringify({...p,iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+SESSION_SECONDS})).toString("base64url"),u=h+"."+b;return u+"."+sign(u);}
function readToken(req){const raw=String(req.headers.cookie||"").split(";").map(x=>x.trim()).find(x=>x.startsWith(COOKIE+"="))?.slice(COOKIE.length+1);if(!raw||!secret())return null;try{const t=decodeURIComponent(raw),p=t.split("."),expected=sign(p[0]+"."+p[1]);if(p.length!==3||p[2].length!==expected.length||!crypto.timingSafeEqual(Buffer.from(p[2]),Buffer.from(expected)))return null;const d=JSON.parse(Buffer.from(p[1],"base64url").toString("utf8"));if(!d.sub||!["pppoe","hotspot"].includes(d.type)||Number(d.exp)<=Math.floor(Date.now()/1000))return null;const requestTenantId=Number(req.tenantId||req.tenant?.id||1);const tokenTenantId=d.tenantId==null?1:Number(d.tenantId);if(tokenTenantId!==requestTenantId)return null;return d;}catch(_){return null;}}
function setCookie(res,t){res.setHeader("Set-Cookie",COOKIE+"="+encodeURIComponent(t)+"; Path=/; HttpOnly; SameSite=Lax; Max-Age="+SESSION_SECONDS+(process.env.NODE_ENV==="production"?"; Secure":""));}
function clearCookie(res){res.setHeader("Set-Cookie",COOKIE+"=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"+(process.env.NODE_ENV==="production"?"; Secure":""));}
function clean(v,n=120){return String(v??"").trim().slice(0,n);}
function phone(v){let n=String(v??"").replace(/[^\d]/g,"");if(n.startsWith("880")&&n.length===13)n="0"+n.slice(3);return n;}
function validPhone(v){return /^01\d{9}$/.test(phone(v));}
function normalizeMac(value){const compact=String(value??"").trim().replace(/[:-]/g,"");return /^[0-9a-fA-F]{12}$/.test(compact)?compact.match(/.{2}/g).join(":").toUpperCase():"";}
async function passwordMatches(input,stored){const p=String(input??""),s=String(stored??"");if(!p||!s)return false;if(p===s)return true;if(/^\$2[aby]\$/.test(s)){try{return await require("bcryptjs").compare(p,s)}catch(_){return false}}return false;}
function normalizeExpiryDate(value){if(!value)return "";if(value instanceof Date){if(Number.isNaN(value.getTime()))return "";return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit"}).format(value);}const raw=String(value).trim();if(/^\d{4}-\d{2}-\d{2}/.test(raw))return raw.slice(0,10);const m=raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);if(!m)return "";const day=Number(m[1]),month=Number(m[2]),year=Number(m[3]),d=new Date(Date.UTC(year,month-1,day));return d.getUTCFullYear()===year&&d.getUTCMonth()===month-1&&d.getUTCDate()===day?[String(year),String(month).padStart(2,"0"),String(day).padStart(2,"0")].join("-"):"";}
function daysLeft(v){if(!v)return null;const d=String(v).slice(0,10);if(!/^\d{4}-\d{2}-\d{2}$/.test(d))return null;const t=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());return Math.ceil((Date.parse(d+"T00:00:00Z")-Date.parse(t+"T00:00:00Z"))/86400000);}
function gb(v){return Number((Math.max(0,Number(v)||0)/1073741824).toFixed(2));}
const WALLET_HTTP_STATUS={MIN_TOPUP:400,INVALID_AMOUNT:400,INVALID_TYPE:400,NOTE_REQUIRED:400,INVALID_IDEMPOTENCY_KEY:400,TRX_AMOUNT_MISMATCH:400,NO_PLAN_PRICE:400,TRX_NOT_FOUND:404,TRX_REFERENCE_MISMATCH:403,TRX_ALREADY_USED:409,TRX_NOT_ELIGIBLE:409,INSUFFICIENT_BALANCE:409,ROUTER_PROVISIONING_PENDING:503,WALLET_NOT_FOUND:404,OTP_REQUIRED:401,INVALID_METHOD:400};
function walletErrorResponse(res,e){const status=WALLET_HTTP_STATUS[e?.code]||503;return res.status(status).json({success:false,message:e?.message||"Wallet request could not be completed.",code:e?.code||"WALLET_ERROR"});}
// Resolves the logged-in PPPoE customer row for the wallet/self-care endpoints.
// Identity is always the session subject + tenant_id, never the request body.
async function resolveWalletCustomer(req,res){
 const s=readToken(req);
 if(!s){res.status(401).json({success:false,message:"Please sign in to view your account."});return null;}
 if(s.type!=="pppoe"){res.status(400).json({success:false,message:"This service is for PPPoE subscribers."});return null;}
 const tid=Number(s.tenantId||s.tenant_id||req.tenantId||req.tenant?.id||1);
 const q=await db.query(
  `SELECT c.id,c.tenant_id,c.username,c.phone,c.whatsapp_phone,c.wallet_balance,c.wallet_auto_renew,c.package_name,c.profile,c.monthly_bill,c.router_mac,c.onu_mac,c.router_id,u.caller_id
     FROM customers c
     LEFT JOIN pppoe_users u ON u.tenant_id=c.tenant_id AND LOWER(u.username)=LOWER(c.username)
    WHERE c.tenant_id=$2 AND LOWER(c.username)=LOWER($1)
    LIMIT 1`,
  [s.sub,tid]
 );
 const customer=q.rows[0]||null;
 if(!customer){res.status(404).json({success:false,message:"PPPoE account could not be found."});return null;}
 return {session:s,customer};
}
async function login(req,res){
 if(!allowLogin(req.ip))return res.status(429).json({success:false,message:"Too many login attempts. Wait one minute and try again."});
 if(!rootSecret)return res.status(503).json({success:false,message:"Customer login is not configured yet. Please contact support."});
 try{
  const type=clean(req.body?.type||req.body?.accountType,20).toLowerCase(),identifier=clean(req.body?.identifier||req.body?.username||req.body?.phone,120),password=String(req.body?.password??"");
  if(!["pppoe","hotspot"].includes(type))return res.status(400).json({success:false,message:"Choose PPPoE or Hotspot subscriber login."});
  if(!identifier||!password)return res.status(400).json({success:false,message:"Login details are required."});
  let subject="",name="",mobile="";
  const tenantContext=require("../services/tenantContext");
  const explicitTenantId=tenantContext.parseValidTenantId(req.body?.tenant_id);
  const activeTenantId=explicitTenantId||tenantContext.parseValidTenantId(req.tenantId||req.tenant?.id||tenantContext.getTenantContext()?.tenantId);
  if(!activeTenantId)return res.status(400).json({success:false,message:"Valid tenant context is required."});
  let resolvedTenantId=activeTenantId;
  const useSharedLookup=req.hostMode==="saas_app"&&!explicitTenantId;
  if(type==="hotspot"){
   const p=phone(identifier);if(!validPhone(p)||password!==p)return res.status(401).json({success:false,message:"Enter the registered 11-digit mobile number as the Hotspot self-care password."});
   let rows=[];
   if(useSharedLookup){
    const q=await tenantContext.runUnscoped(()=>db.query("SELECT v.*, COALESCE(t.name,'Default ISP') AS tenant_name FROM hotspot_vouchers v LEFT JOIN tenants t ON t.id=v.tenant_id WHERE REGEXP_REPLACE(COALESCE(v.phone,''),'[^0-9]','','g') IN ($1,'880'||substring($1 from 2)) AND (t.id IS NULL OR t.is_root=TRUE OR t.status IN ('active','trial')) ORDER BY v.id DESC LIMIT 20",[p]));
    rows=q.rows||[];
   }else{
    const q=await db.query("SELECT * FROM hotspot_vouchers WHERE tenant_id=$2 AND REGEXP_REPLACE(COALESCE(phone,''),'[^0-9]','','g') IN ($1,'880'||substring($1 from 2)) ORDER BY id DESC LIMIT 20",[p,resolvedTenantId]);
    rows=q.rows||[];
   }
   const now=Date.now(),eligible=rows.filter(row=>["pending_claim","active","unused"].includes(String(row.status||"").toLowerCase())&&!(row.expires_at&&new Date(row.expires_at).getTime()<=now));
   if(useSharedLookup){
    const distinct=[],seen=new Set();
    for(const r of eligible){const tid=Number(r.tenant_id);if(!seen.has(tid)){seen.add(tid);distinct.push({id:tid,name:r.tenant_name||`Tenant ${tid}`});}}
    if(distinct.length>1)return res.status(409).json({success:false,requires_tenant_selection:true,tenants:distinct,message:"Multiple ISP accounts match this phone number. Please select your ISP."});
   }
   const account=eligible[0]||null;
   if(useSharedLookup&&account)resolvedTenantId=Number(account.tenant_id);
   if(!account||Number(account.tenant_id)!==resolvedTenantId||!(await passwordMatches(p,account.password)))return res.status(401).json({success:false,message:"No pending or active Hotspot account matches this phone number."});
   subject=p;name=p;mobile=p;
  }else{
   const p=phone(identifier);
   let c=null;
   if(useSharedLookup){
    const q=await tenantContext.runUnscoped(()=>db.query("SELECT c.*, COALESCE(t.name,'Default ISP') AS tenant_name FROM customers c LEFT JOIN tenants t ON t.id=c.tenant_id WHERE (LOWER(c.username)=LOWER($1) OR regexp_replace(COALESCE(c.phone, ''), '[^0-9]', '', 'g') IN ($2, '880'||substring($2 from 2))) AND (t.id IS NULL OR t.is_root=TRUE OR t.status IN ('active','trial')) ORDER BY c.tenant_id ASC, c.id ASC",[identifier,p]));
    const rows=q.rows||[],distinct=[],seen=new Set();
    for(const r of rows){const tid=Number(r.tenant_id);if(!seen.has(tid)){seen.add(tid);distinct.push({id:tid,name:r.tenant_name||`Tenant ${tid}`});}}
    if(distinct.length>1)return res.status(409).json({success:false,requires_tenant_selection:true,tenants:distinct,message:"Multiple ISP accounts match this username or phone. Please select your ISP."});
    c=rows[0]||null;
    if(c)resolvedTenantId=Number(c.tenant_id);
   }else{
    const q=resolvedTenantId>1
     ? await db.query("SELECT * FROM customers WHERE tenant_id=$3 AND (LOWER(username)=LOWER($1) OR regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN ($2, '880'||substring($2 from 2))) LIMIT 1",[identifier,p,resolvedTenantId])
     : await db.query("SELECT * FROM customers WHERE tenant_id=1 AND (LOWER(username)=LOWER($1) OR regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN ($2, '880'||substring($2 from 2))) LIMIT 1",[identifier,p]);
    c=q.rows[0]||null;
   }
   const username=c?.username||identifier;
   if(!c||Number(c.tenant_id)!==resolvedTenantId)return res.status(401).json({success:false,message:"Invalid PPPoE username/phone or password."});
   const ures=await tenantContext.runWithTenant(resolvedTenantId,()=>db.query("SELECT * FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[username])),u=ures.rows[0]||null;
   let ok=await passwordMatches(password,c?.password)||await passwordMatches(password,u?.password);
   if(!ok){try{const s=await mikrotikService.getPppoeSecret(username);ok=await passwordMatches(password,s?.password)}catch(_){}}
   if(!ok)return res.status(401).json({success:false,message:"Invalid PPPoE username/phone or password."});
   subject=clean(c?.username||u?.username||username,100);name=clean(c?.full_name||subject,200);mobile=clean(c?.phone||u?.phone,40);
  }
  setCookie(res,issueToken({sub:subject,type,name,phone:mobile,tenantId:resolvedTenantId}));return res.json({success:true,type,redirect:"/customer/dashboard"});
 }catch(e){console.error("[Customer self-care login]",e);return res.status(503).json({success:false,message:"Customer login is temporarily unavailable."});}
}
function logout(req,res){clearCookie(res);return res.json({success:true});}
async function readMfsAccounts(){const keys={bkash:"mfs_bkash_number",nagad:"mfs_nagad_number",rocket:"mfs_rocket_number",upay:"mfs_upay_number"};try{const r=await db.query("SELECT key,value FROM app_settings WHERE key=ANY($1::varchar[])",[Object.values(keys)]);const values=Object.fromEntries((r.rows||[]).map(row=>[row.key,row.value]));return Object.fromEntries(Object.entries(keys).map(([name,key])=>[name,String(values[key]||"")]));}catch(_){return {bkash:"",nagad:"",rocket:"",upay:""};}}
async function profile(req,res){
 res.set("Cache-Control","no-store, private");
 const s=readToken(req);if(!s)return res.status(401).json({success:false,message:"Please sign in to view your account."});
 try{
  if(s.type==="hotspot"){
   const p=phone(s.phone||s.sub);
   const activeTenantId=Number(req.tenantId||req.tenant?.id||1);
   const records=await db.query("SELECT * FROM hotspot_vouchers WHERE tenant_id=$2 AND REGEXP_REPLACE(COALESCE(phone,''),'[^0-9]','','g') IN ($1,'880'||substring($1 from 2)) ORDER BY id DESC LIMIT 20",[p,activeTenantId]);
   const v=(records.rows||[]).find(row=>["pending_claim","active","unused"].includes(String(row.status||"").toLowerCase())&&!(row.expires_at&&new Date(row.expires_at).getTime()<=Date.now()))||null;
   if(!v||Number(v.tenant_id)!==activeTenantId)return res.status(404).json({success:false,message:"Hotspot account could not be found."});
   const routerUsername=normalizeMac(v.mac_address)||normalizeMac(v.username);
   const results=await Promise.allSettled([
     routerUsername?withTimeout(mikrotikService.getHotspotUser(routerUsername),"Hotspot user lookup"):Promise.resolve(null),
     routerUsername?withTimeout(mikrotikService.getHotspotActiveSession(routerUsername),"Hotspot active-session lookup"):Promise.resolve(null),
     db.query("SELECT value FROM app_settings WHERE key='hotspot_profile_metadata' LIMIT 1")
   ]);
   const u=results[0].status==="fulfilled"?results[0].value:null,a=results[1].status==="fulfilled"?results[1].value:null;
   let meta={};try{meta=JSON.parse(results[2].status==="fulfilled"?results[2].value.rows[0]?.value||"{}":"{}")}catch(_){}
   const raw=u?.raw||{},total=Number(u?.limitBytesTotal||raw["limit-bytes-total"]||0),used=Math.max(0,Number(u?.bytesIn||raw["bytes-in"]||0))+Math.max(0,Number(u?.bytesOut||raw["bytes-out"]||0)),profile=clean(u?.profile||v.profile,100),m=meta[profile]||{};
   const paymentAccounts=await readMfsAccounts(),status=String(v.status||"").toLowerCase(),pending=status==="pending_claim"&&!routerUsername;
   return res.json({success:true,customer:{type:"hotspot",name:s.name||p,username:routerUsername||"Pending activation",phone:p,profile,status:pending?"Pending activation":u?.disabled?"Disabled":a?"Online":status==="expired"?"Expired":"Offline",online:Boolean(a),ip:a?.address||null,uptime:a?.uptime||null,limitUptime:u?.limitUptime||raw["limit-uptime"]||v.validity||m.validityValue||null,limitBytesTotal:total,usedBytes:used,remainingBytes:Math.max(0,total-used),limitGb:total?gb(total):null,usedGb:gb(used),remainingGb:total?gb(Math.max(0,total-used)):null,price:Number(v.price||m.price||0),paymentAccounts,payments:[]}});
  }
  const tid=Number(s.tenantId||s.tenant_id||req.tenantId||req.tenant?.id||1);
  const username=s.sub,qr=await db.query("SELECT c.id,c.username,c.full_name,c.phone,c.whatsapp_phone,c.email,c.installation_address,c.area_zone,c.package_name,c.profile,c.monthly_bill,c.wallet_balance,c.phone_verified_at,c.email_verified_at,c.expiration_date,c.billing_status,c.status,c.onu_mac,p.id AS linked_plan_id,p.plan_name AS linked_plan_name,p.profile_name AS linked_profile_name,p.price AS linked_price,p.rate_limit AS linked_rate_limit,p.duration_months AS linked_duration_months FROM customers c LEFT JOIN LATERAL (SELECT p.id,p.plan_name,p.profile_name,p.price,p.rate_limit,p.duration_months FROM packages p WHERE p.tenant_id=c.tenant_id AND (LOWER(p.profile_name)=LOWER(c.profile) OR LOWER(p.plan_name)=LOWER(c.package_name) OR LOWER(p.profile_name)=LOWER(c.package_name)) ORDER BY CASE WHEN LOWER(p.profile_name)=LOWER(c.profile) THEN 0 WHEN LOWER(p.plan_name)=LOWER(c.package_name) THEN 1 ELSE 2 END,p.id ASC LIMIT 1) p ON TRUE WHERE c.tenant_id=$2 AND LOWER(c.username)=LOWER($1) LIMIT 1",[username,tid]),c=qr.rows[0]||null,ur=await db.query("SELECT * FROM pppoe_users WHERE tenant_id=$2 AND LOWER(username)=LOWER($1) LIMIT 1",[username,tid]),u=ur.rows[0]||null;
  if(!c&&!u)return res.status(404).json({success:false,message:"PPPoE account could not be found."});
  const results=await Promise.allSettled([withTimeout(mikrotikService.getActiveSessions(),"PPPoE active-session lookup"),withTimeout(mikrotikService.getPppoeLiveTraffic(username),"PPPoE live-traffic lookup"),db.query("SELECT trx_id,channel,amount,status,created_at,used,matched_username FROM transactions WHERE tenant_id=$2 AND LOWER(TRIM(COALESCE(matched_username,'')))=LOWER($1) AND LOWER(TRIM(status)) IN ('paid','processed','success','completed') AND used=true ORDER BY created_at DESC LIMIT 25",[username,tid]),c?.id?db.query("SELECT 1 FROM customer_identity_media WHERE customer_id=$1 AND slot='photo' LIMIT 1",[c.id]):Promise.resolve({rows:[]})]);
  const sessions=results[0].status==="fulfilled"?results[0].value:[],live=(Array.isArray(sessions)?sessions:[]).find(x=>String(x.username||"").toLowerCase()===username.toLowerCase())||null,traffic=results[1].status==="fulfilled"?results[1].value:null,expiry=normalizeExpiryDate(c?.expiration_date)||normalizeExpiryDate(u?.expiry_date)||null,remaining=daysLeft(expiry),payments=results[2].status==="fulfilled"?results[2].value.rows:[],latestPayment=payments[0]||null,storedBilling=String(c?.billing_status||u?.billing_status||"").trim().toLowerCase(),latestPaymentStatus=String(latestPayment?.status||"").trim().toLowerCase(),billingStatus=["paid","processed","success","completed"].includes(latestPaymentStatus)?"paid":storedBilling||"unpaid";
  const hasPhoto=results[3]&&results[3].status==="fulfilled"&&Array.isArray(results[3].value.rows)&&results[3].value.rows.length>0;
  const status=remaining!==null&&remaining<0?"Expired":(c?.status==="inactive"||u?.disabled?"Suspended":live?"Active":"Offline");
  const paymentAccounts=await readMfsAccounts();return res.json({success:true,customer:{type:"pppoe",name:s.name||c?.full_name||username,username,phone:c?.phone||u?.phone||s.phone||null,status,online:Boolean(live),ip:traffic?.ip||live?.address||null,uptime:traffic?.uptime||live?.uptime||null,profile:clean(c?.profile||u?.profile||c?.linked_profile_name,100),planName:clean(c?.linked_plan_name||c?.package_name||c?.profile||u?.profile,120),packageId:c?.linked_plan_id||null,macLocked:Boolean(u?.caller_id||c?.router_mac),lockedMac:clean(u?.caller_id||c?.router_mac||"",100)||null,liveMac:clean(traffic?.mac||live?.callerId||"",100)||null,onuMac:clean(c?.onu_mac||"",100)||null,rateLimit:clean(c?.linked_rate_limit||"",100),packageDurationMonths:Number(c?.linked_duration_months||0),monthlyFee:Number(c?.monthly_bill??c?.linked_price??0),walletBalance:Number(c?.wallet_balance??0),expiryDate:expiry,remainingDays:remaining,billingStatus:clean(billingStatus,30),photoUrl:hasPhoto?"/api/customer/photo":null,verified:Boolean(c?.phone_verified_at),phoneVerifiedAt:c?.phone_verified_at||null,email:c?.email||null,whatsappPhone:c?.whatsapp_phone||c?.phone||u?.phone||null,address:c?.installation_address||null,areaZone:c?.area_zone||null,downloadMbps:Number(traffic?.txBitsPerSecond||0)/1000000,uploadMbps:Number(traffic?.rxBitsPerSecond||0)/1000000,bytesIn:Number(traffic?.downloadBytes??traffic?.bytesOut??0),bytesOut:Number(traffic?.uploadBytes??traffic?.bytesIn??0),paymentAccounts,payments}});
 }catch(e){console.error("[Customer self-care profile]",e);return res.status(503).json({success:false,message:"Unable to load live account data right now."});}
}
async function renew(req,res){
 res.set("Cache-Control","no-store, private");
 const s=readToken(req);
 if(!s)return res.status(401).json({success:false,message:"Please sign in first."});
 if(s.type!=="pppoe")return res.status(400).json({success:false,message:"This renewal form is for PPPoE subscribers."});
 const trx=clean(req.body?.trxId||req.body?.trx_id,100).toUpperCase();
 if(!trx)return res.status(400).json({success:false,message:"TrxID is required."});
 try{
  const cResult=await db.query("SELECT c.*,p.plan_name AS linked_plan_name,p.profile_name AS linked_profile_name,p.price AS linked_price,p.duration_months FROM customers c LEFT JOIN packages p ON (LOWER(p.profile_name)=LOWER(c.profile) OR LOWER(p.plan_name)=LOWER(c.package_name)) WHERE LOWER(c.username)=LOWER($1) LIMIT 1",[s.sub]);
  const c=cResult.rows[0]||null;
  const uResult=await db.query("SELECT * FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[s.sub]);
  const u=uResult.rows[0]||null;
  if(!c&&!u)return res.status(404).json({success:false,message:"Customer account not found."});
  const expected=Number(c?.monthly_bill??c?.linked_price??0);
  if(!(expected>0))return res.status(400).json({success:false,message:"Your billing amount is not configured. Contact support."});
  // The claimable record is the raw-SMS row. A TrxID that already has a
  // verified transactions row was claimed before.
  const sms=await rawSms.findByTrxId(db.query,trx);
  let tx=null;
  if(sms){
   if(sms.claimed_at)return res.status(409).json({success:false,message:"This transaction has already been used or cannot be verified."});
   tx=sms;
  }else{
   const verified=await db.query("SELECT * FROM transactions WHERE UPPER(TRIM(trx_id))=$1 LIMIT 1",[trx]);
   if(verified.rows.length)return res.status(409).json({success:false,message:"This transaction has already been used or cannot be verified."});
   return res.status(404).json({success:false,message:"Transaction not found. Please wait for payment SMS verification."});
  }
  if(tx.service_type&&String(tx.service_type).toLowerCase()!=="pppoe")return res.status(409).json({success:false,message:"This TrxID belongs to a different service type."});
  const reference=String(tx.reference_user||"").trim().toLowerCase();
  const referenceMatches=Boolean(reference)&&[s.sub,c?.id,u?.id].filter(value=>value!==undefined&&value!==null&&String(value)!=="").some(value=>String(value).trim().toLowerCase()===reference);
  // Phone-alone never links a payment: only an exact reference match
  // (username or numeric customer id) may renew. Anything else stays
  // unclaimed for manual verification by support.
  if(!referenceMatches)return res.status(403).json({success:false,message:"This payment could not be linked to your registered account. Contact support for manual verification."});
  if(Math.round(Number(tx.amount)*100)!==Math.round(expected*100))return res.status(400).json({success:false,message:"Payment amount does not match your bill of ৳"+expected.toFixed(2)+".",expectedAmount:expected,paidAmount:Number(tx.amount)});
  // Use the same atomic claim, package-price validation, RouterOS renewal, DB finalization,
  // and reconciliation path as admin/public PPPoE payment matching.
  req.body={...req.body,trxId:trx,service_type:"pppoe",username:s.sub};
  return require("./paymentController").manualMatch(req,res);
 }catch(error){
  console.error("[Customer self-care renewal]",error?.message||error);
  return res.status(503).json({success:false,message:"Payment verification or renewal could not be completed. Please retry with your transaction ID."});
 }
}
async function getWallet(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const paymentController=require("./paymentController");
  const pkg=await paymentController.getCustomerPackage(customer.username);
  const planPrice=pkg?Number(pkg.price||0):0;
  const balance=Number(customer.wallet_balance||0);
  const history=await walletService.getHistory(customer.id,50);
  return res.json({success:true,wallet:{balance,currency:"BDT",planPrice,planName:pkg?(clean(pkg.plan_name||"",120)||null):null,canRenew:planPrice>0&&balance>=planPrice,autoRenew:customer.wallet_auto_renew===true},history});
 }catch(e){console.error("[Customer self-care wallet]",e);return res.status(503).json({success:false,message:"Unable to load your wallet right now."});}
}

// Opt-in auto-renew from wallet. The logged-in customer toggles their own
// preference only; the hourly expiry cron reads it before expiring a line.
async function setWalletAutoRenew(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const enabled=req.body&&req.body.enabled;
  if(typeof enabled!=="boolean")return res.status(400).json({success:false,message:"enabled must be true or false."});
  await db.query("UPDATE customers SET wallet_auto_renew=$1,updated_at=NOW() WHERE id=$2",[enabled,customer.id]);
  return res.json({success:true,autoRenew:enabled,message:enabled?"Auto-renew from wallet is ON. Your plan will renew from your wallet balance when it expires, if it covers the plan fee.":"Auto-renew from wallet is OFF."});
 }catch(e){console.error("[Customer self-care wallet auto-renew]",e);return res.status(503).json({success:false,message:"Auto-renew could not be updated right now."});}
}

// Customer-facing support tickets: the 5 issue categories a PPPoE subscriber
// can report from Self-Care. The ticket title is the category label so the
// admin list reads plainly; the category value is what the admin filter uses.
const CUSTOMER_TICKET_CATEGORIES={
 red_light_los:"Red Light (LOS)",
 slow_speed:"Slow Speed",
 no_internet:"No Internet",
 router_wifi_setup:"Router / Wi-Fi Setup",
 billing_other:"Billing / Other"
};
async function createSupportTicket(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const category=String(req.body?.category||"").trim().toLowerCase();
  if(!Object.prototype.hasOwnProperty.call(CUSTOMER_TICKET_CATEGORIES,category))return res.status(400).json({success:false,message:"Choose a valid issue category."});
  const description=String(req.body?.description||"").trim();
  if(!description)return res.status(400).json({success:false,message:"Describe the issue so support can help."});
  if(description.length>2000)return res.status(400).json({success:false,message:"Description must be 2000 characters or less."});
  const inserted=await db.query("INSERT INTO support_tickets (tenant_id,customer_id,customer_username,title,description,category,status,created_by) VALUES ($1,$2,$3,$4,$5,$6,'open',$7) RETURNING id,category,status,created_at",[customer.tenant_id,customer.id,customer.username,CUSTOMER_TICKET_CATEGORIES[category],description,category,customer.username]);
  return res.status(201).json({success:true,ticket:inserted.rows[0]});
 }catch(e){console.error("[Customer self-care support ticket]",e);return res.status(503).json({success:false,message:"Your ticket could not be submitted right now."});}
}
async function listSupportTickets(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const result=await db.query("SELECT id,category,description,status,admin_note,created_at,updated_at FROM support_tickets WHERE customer_id=$1 AND tenant_id=$2 ORDER BY created_at DESC LIMIT 50",[customer.id,customer.tenant_id]);
  return res.json({success:true,tickets:result.rows});
 }catch(e){console.error("[Customer self-care support tickets]",e);return res.status(503).json({success:false,message:"Your tickets could not be loaded right now."});}
}

// Package change requests (manual admin approval ONLY). Submitting a
// request never changes the package, profile, monthly bill, or MikroTik
// state — an admin approves it (running the existing package-change
// sequence) or rejects it with a reason.
async function listPackages(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const result=await db.query("SELECT id,plan_name,profile_name,price,rate_limit,duration_months FROM packages WHERE tenant_id=$1 ORDER BY price ASC",[customer.tenant_id]);
  // Consumer plans only: the packages table also holds internal/system
  // MikroTik PPP profiles (default, vpn, default-encryption,
  // EXPIRED-PROFILE, some priced ৳0) which must never be offered to a
  // Self-Care customer. isConsumerPackage is the single source of truth
  // (utils/consumerPackages.js); the dashboard picker applies the same
  // rule client-side as defence in depth.
  return res.json({success:true,packages:result.rows.filter(isConsumerPackage).map(p=>({id:p.id,name:p.plan_name,profileName:p.profile_name,price:Number(p.price||0),rateLimit:p.rate_limit||"",durationMonths:Number(p.duration_months||1)}))});
 }catch(e){console.error("[Customer self-care packages]",e);return res.status(503).json({success:false,message:"Packages could not be loaded right now."});}
}
async function createPackageChangeRequest(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const requestedPackageId=Number(String(req.body?.requestedPackageId||req.body?.requested_package_id||"").trim());
  if(!Number.isSafeInteger(requestedPackageId)||requestedPackageId<=0)return res.status(400).json({success:false,message:"Choose a package to request."});
  const note=String(req.body?.note||"").trim();
  if(note.length>500)return res.status(400).json({success:false,message:"Note must be 500 characters or less."});
  const planResult=await db.query("SELECT id,plan_name,profile_name,price,rate_limit,duration_months FROM packages WHERE id=$1 AND tenant_id=$2 LIMIT 1",[requestedPackageId,customer.tenant_id]);
  const plan=planResult.rows[0]||null;
  if(!plan)return res.status(404).json({success:false,message:"Package not found."});
  // Consumer plans only: reject a request targeting a ৳0 / system or
  // internal profile (default, vpn, default-encryption, EXPIRED-PROFILE)
  // with 400 — such a package must never be requested, even by id.
  if(!isConsumerPackage(plan))return res.status(400).json({success:false,message:"That package is not available for a package change request."});
  // Same-as-current: resolve the customer's current package the same way
  // profile() does (profile first, then package_name).
  const currentResult=await db.query("SELECT p.id FROM packages p WHERE p.tenant_id=$3 AND (LOWER(p.profile_name)=LOWER($1) OR LOWER(p.plan_name)=LOWER($2) OR LOWER(p.profile_name)=LOWER($2)) ORDER BY CASE WHEN LOWER(p.profile_name)=LOWER($1) THEN 0 WHEN LOWER(p.plan_name)=LOWER($2) THEN 1 ELSE 2 END,p.id ASC LIMIT 1",[customer.profile||"",customer.package_name||"",customer.tenant_id]);
  const currentPackageId=currentResult.rows[0]?.id||null;
  if(currentPackageId&&Number(currentPackageId)===requestedPackageId)return res.status(400).json({success:false,message:"You are already on this plan."});
  const pending=await db.query("SELECT id FROM package_change_requests WHERE customer_id=$1 AND status='pending' LIMIT 1",[customer.id]);
  if(pending.rows.length)return res.status(409).json({success:false,code:"DUPLICATE_PENDING_REQUEST",message:"You already have a pending package change request. Wait for the admin to review it."});
  let inserted;
  try{
   inserted=await db.query("INSERT INTO package_change_requests (customer_id,current_package_id,requested_package_id,note,status) VALUES ($1,$2,$3,$4,'pending') RETURNING id,customer_id,current_package_id,requested_package_id,note,status,created_at",[customer.id,currentPackageId,requestedPackageId,note||null]);
  }catch(insertError){
   if(insertError&&insertError.code==="23505")return res.status(409).json({success:false,code:"DUPLICATE_PENDING_REQUEST",message:"You already have a pending package change request. Wait for the admin to review it."});
   throw insertError;
  }
  return res.status(201).json({success:true,request:inserted.rows[0]});
 }catch(e){console.error("[Customer self-care package change request]",e);return res.status(503).json({success:false,message:"Your package change request could not be submitted right now."});}
}
async function listPackageChangeRequests(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const result=await db.query("SELECT r.id,r.customer_id,r.current_package_id,r.requested_package_id,r.note,r.status,r.admin_note,r.reviewed_at,r.created_at,r.updated_at,cp.plan_name AS current_plan_name,cp.price AS current_price,rp.plan_name AS requested_plan_name,rp.price AS requested_price,rp.rate_limit AS requested_rate_limit FROM package_change_requests r LEFT JOIN packages cp ON cp.id=r.current_package_id LEFT JOIN packages rp ON rp.id=r.requested_package_id WHERE r.customer_id=$1 ORDER BY r.created_at DESC LIMIT 50",[customer.id]);
  return res.json({success:true,requests:result.rows});
 }catch(e){console.error("[Customer self-care package change requests]",e);return res.status(503).json({success:false,message:"Your package change requests could not be loaded right now."});}
}

// MAC reset / router change requests (WhatsApp OTP verified). The customer
// must verify a single-use OTP (channel "mac_reset") before submitting;
// the token is consumed server-side against their own WhatsApp number.
async function createMacResetRequest(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const token=String(req.body?.verificationToken||req.body?.verification_token||"").trim();
  const target=normalizeVerificationPhone(customer.whatsapp_phone||customer.phone);
  const otpOk=token&&target?await consumeVerificationToken(db,{channel:"mac_reset",target,token,customerId:customer.id}):false;
  if(!otpOk)return res.status(401).json({success:false,code:"OTP_REQUIRED",message:"Verify your WhatsApp number first. Send the code and enter it before requesting a MAC reset."});
  const note=String(req.body?.note||"").trim();
  if(note.length>500)return res.status(400).json({success:false,message:"Note must be 500 characters or less."});
  const pending=await db.query("SELECT id FROM mac_reset_requests WHERE customer_id=$1 AND status='pending' LIMIT 1",[customer.id]);
  if(pending.rows.length)return res.status(409).json({success:false,code:"DUPLICATE_PENDING_REQUEST",message:"You already have a pending MAC reset request. Wait for the admin to review it."});
  let inserted;
  try{
   inserted=await db.query("INSERT INTO mac_reset_requests (customer_id,tenant_id,note,status) VALUES ($1,$3,$2,'pending') RETURNING id,customer_id,note,status,created_at",[customer.id,note||null,customer.tenant_id]);
  }catch(insertError){
   if(insertError&&insertError.code==="23505")return res.status(409).json({success:false,code:"DUPLICATE_PENDING_REQUEST",message:"You already have a pending MAC reset request. Wait for the admin to review it."});
   throw insertError;
  }
  return res.status(201).json({success:true,request:inserted.rows[0]});
 }catch(e){console.error("[Customer self-care MAC reset request]",e);return res.status(503).json({success:false,message:"Your MAC reset request could not be submitted right now."});}
}
async function listMacResetRequests(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const result=await db.query("SELECT id,customer_id,note,status,admin_note,reviewed_at,created_at,updated_at FROM mac_reset_requests WHERE customer_id=$1 AND tenant_id=$2 ORDER BY created_at DESC LIMIT 50",[customer.id,customer.tenant_id]);
  return res.json({success:true,requests:result.rows});
 }catch(e){console.error("[Customer self-care MAC reset requests]",e);return res.status(503).json({success:false,message:"Your MAC reset requests could not be loaded right now."});}
}

// OTP send for a Self-Care flow, parameterised by channel. The wallet
// top-up uses channel "whatsapp"; the MAC reset uses channel "mac_reset"
// so a wallet OTP token can never unlock a MAC reset and vice versa (the
// code hash, the row lookup and the token consume are all channel-bound).
// Same mechanics in both flows: 3 sends/hour + 60s cooldown per number,
// 6-digit code, 10-minute expiry, 5 attempts, single-use 30-minute token.
// The code is bound to the LOGGED-IN customer: the row carries
// customer_id and the target is always the customer's own WhatsApp number
// (whatsapp_phone, falling back to phone) — never a client-supplied target.
async function sendCustomerOtp(req,res,channel){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const target=normalizeVerificationPhone(customer.whatsapp_phone||customer.phone);
  if(!target)return res.status(400).json({success:false,message:"No valid WhatsApp number is saved on your account. Contact support to update it."});
  const waStatus=await require("../services/whatsappService").getStatusSnapshot();
  if(!waStatus.connected)return res.status(503).json({success:false,code:"WHATSAPP_UNAVAILABLE",message:"WhatsApp is temporarily unavailable. Please try again in a few minutes."});
  const hourAgo=new Date(Date.now()-60*60*1000);
  const sends=await db.query("SELECT created_at FROM customer_verifications WHERE channel=$1 AND target=$2 AND created_at>$3 ORDER BY created_at DESC",[channel,target,hourAgo]);
  if(sends.rows.length>=VERIFICATION_MAX_SENDS_PER_HOUR){
   const oldest=sends.rows[sends.rows.length-1];
   const retryAfterSeconds=Math.max(1,Math.ceil((new Date(oldest.created_at).getTime()+60*60*1000-Date.now())/1000));
   return res.status(429).json({success:false,code:"VERIFICATION_RATE_LIMITED",retryAfterSeconds,message:"Too many codes sent. Wait a while and try again."});
  }
  const last=sends.rows[0];
  if(last&&Date.now()-new Date(last.created_at).getTime()<VERIFICATION_SEND_COOLDOWN_MS){
   const waitSeconds=Math.ceil((VERIFICATION_SEND_COOLDOWN_MS-(Date.now()-new Date(last.created_at).getTime()))/1000);
   return res.status(429).json({success:false,code:"VERIFICATION_RATE_LIMITED",retryAfterSeconds:waitSeconds,message:"Wait "+waitSeconds+" seconds before requesting another code."});
  }
  const code=String(crypto.randomInt(100000,1000000));
  const codeHash=hashVerificationCode(channel,target,code);
  const expiresAt=new Date(Date.now()+VERIFICATION_CODE_TTL_MS);
  const companyName=await require("../services/tenantBrand").getTenantCompanyName();
  await db.query("UPDATE customer_verifications SET consumed_at=NOW() WHERE channel=$1 AND target=$2 AND consumed_at IS NULL",[channel,target]);
  const inserted=await db.query("INSERT INTO customer_verifications (channel, target, customer_id, code_hash, expires_at) VALUES ($1,$2,$3,$4,$5) RETURNING id",[channel,target,customer.id,codeHash,expiresAt]);
  const rowId=inserted.rows[0]?.id;
  try{
   // sendMessage returns {skipped:true} (not a throw) when this tenant has
   // not linked WhatsApp — treat it exactly like a failed send so the code
   // is consumed and the caller is told it was not sent.
   const sent=await require("../services/whatsappService").sendMessage({to:target,message:verificationCodeMessage(code,companyName),event:"customer_verification",sensitive:true});
   if(!sent||sent.success===false)throw new Error((sent&&sent.reason)||"WhatsApp is not linked. Connect WhatsApp first.");
  }catch(sendError){
   if(rowId)await db.query("UPDATE customer_verifications SET consumed_at=NOW() WHERE id=$1",[rowId]);
   console.error("[Customer self-care OTP send:"+channel+"]",sendError);
   const sendMessageText=String(sendError?.message||"");
   let whatsappDown=/not linked/i.test(sendMessageText);
   if(!whatsappDown){try{const waStatusAfter=await require("../services/whatsappService").getStatusSnapshot();whatsappDown=!waStatusAfter.connected;}catch(_){}}
   if(whatsappDown)return res.status(503).json({success:false,code:"WHATSAPP_UNAVAILABLE",message:"WhatsApp is temporarily unavailable. Please try again in a few minutes."});
   return res.status(503).json({success:false,code:"VERIFICATION_SEND_FAILED",message:sendError.message||"The verification code could not be sent. Try again."});
  }
  return res.json({success:true,message:"Verification code sent to your WhatsApp.",retryAfterSeconds:VERIFICATION_SEND_COOLDOWN_MS/1000});
 }catch(e){console.error("[Customer self-care OTP send:"+channel+"]",e);return res.status(503).json({success:false,message:"Verification code could not be sent right now."});}
}
async function verifyCustomerOtp(req,res,channel){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const code=String(req.body?.code||"").trim();
  if(!/^\d{6}$/.test(code))return res.status(400).json({success:false,message:"Enter the 6-digit verification code."});
  const target=normalizeVerificationPhone(customer.whatsapp_phone||customer.phone);
  if(!target)return res.status(400).json({success:false,message:"Invalid or expired code."});
  const found=await db.query("SELECT id, code_hash, attempts, expires_at FROM customer_verifications WHERE channel=$1 AND target=$2 AND customer_id=$3 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",[channel,target,customer.id]);
  const row=found.rows[0]||null;
  if(!row)return res.status(400).json({success:false,message:"Invalid or expired code."});
  if(Number(row.attempts)>=VERIFICATION_MAX_ATTEMPTS){
   await db.query("UPDATE customer_verifications SET consumed_at=NOW() WHERE id=$1",[row.id]);
   return res.status(400).json({success:false,message:"Too many wrong attempts. Request a new code."});
  }
  if(new Date(row.expires_at).getTime()<=Date.now())return res.status(400).json({success:false,message:"Invalid or expired code."});
  if(!safeEqualHex(hashVerificationCode(channel,target,code),row.code_hash)){
   const attempts=Number(row.attempts)+1;
   await db.query("UPDATE customer_verifications SET attempts=$1, consumed_at=CASE WHEN $1>=$2 THEN NOW() ELSE consumed_at END WHERE id=$3",[attempts,VERIFICATION_MAX_ATTEMPTS,row.id]);
   return res.status(400).json({success:false,attemptsRemaining:Math.max(0,VERIFICATION_MAX_ATTEMPTS-attempts),message:attempts>=VERIFICATION_MAX_ATTEMPTS?"Too many wrong attempts. Request a new code.":"Invalid code. Try again."});
  }
  const token=crypto.randomBytes(32).toString("hex");
  await db.query("UPDATE customer_verifications SET consumed_at=NOW(), verification_token_hash=$1, token_expires_at=$2 WHERE id=$3",[hashVerificationToken(token),new Date(Date.now()+VERIFICATION_TOKEN_TTL_MS),row.id]);
  return res.json({success:true,verificationToken:token,expiresInSeconds:VERIFICATION_TOKEN_TTL_MS/1000});
 }catch(e){console.error("[Customer self-care OTP verify:"+channel+"]",e);return res.status(503).json({success:false,message:"Verification could not be completed right now."});}
}
// Wallet top-up OTP (channel "whatsapp") and MAC reset OTP (channel
// "mac_reset") share the send/verify flow above; only the channel differs.
async function sendWalletOtp(req,res){return sendCustomerOtp(req,res,"whatsapp");}
async function verifyWalletOtp(req,res){return verifyCustomerOtp(req,res,"whatsapp");}
async function sendMacResetOtp(req,res){return sendCustomerOtp(req,res,"mac_reset");}
async function verifyMacResetOtp(req,res){return verifyCustomerOtp(req,res,"mac_reset");}
async function topupWallet(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const trxId=clean(req.body?.trxId||req.body?.trx_id,100);
  const rawAmount=req.body?.amount;
  if(!trxId||rawAmount===undefined||rawAmount===null||String(rawAmount).trim()==="")return res.status(400).json({success:false,message:"TrxID and amount are required."});
  // method = MFS provider (bkash/nagad); channel = payment kind
  // (send_money/cash_in). Backward compat: a method of 'send_money' or
  // 'cash_in' with no channel is the channel; no channel + bkash/nagad
  // method defaults to the old Send Money-only behaviour.
  const rawMethod=String(req.body?.method||"").trim().toLowerCase();
  const rawChannel=String(req.body?.channel||"").trim().toLowerCase();
  let method=null,channel=null;
  if(rawChannel==="send_money"||rawChannel==="cash_in"){
   channel=rawChannel;
   method=(rawMethod==="bkash"||rawMethod==="nagad")?rawMethod:null;
  }else if(rawMethod==="send_money"||rawMethod==="cash_in"){
   channel=rawMethod;
  }else{
   channel="send_money";
   method=(rawMethod==="bkash"||rawMethod==="nagad")?rawMethod:null;
  }
  if(rawMethod&&!["bkash","nagad","send_money","cash_in"].includes(rawMethod))return res.status(400).json({success:false,code:"INVALID_METHOD",message:"Payment method must be bKash or Nagad."});
  if(rawChannel&&rawChannel!=="send_money"&&rawChannel!=="cash_in")return res.status(400).json({success:false,code:"INVALID_METHOD",message:"Payment channel must be Send Money or Cash In."});
  // OTP gate (BOTH channels): the token is consumed server-side against the
  // logged-in customer's own WhatsApp number + customer id. A missing,
  // expired, already-used or wrong-customer token never reaches the wallet.
  const token=String(req.body?.verificationToken||req.body?.verification_token||"").trim();
  const target=normalizeVerificationPhone(customer.whatsapp_phone||customer.phone);
  const otpOk=token&&target?await consumeVerificationToken(db,{channel:"whatsapp",target,token,customerId:customer.id}):false;
  if(!otpOk)return res.status(401).json({success:false,code:"OTP_REQUIRED",message:"Verify your WhatsApp number first. Send the code and enter it before topping up."});
  if(channel==="cash_in"){
   const result=await walletService.topupWithCashIn({customerId:customer.id,trxId,amount:Number(rawAmount),method,createdBy:"self-care:"+customer.username});
   if(result.pending)return res.json({success:true,pending:true,requestId:result.requestId,trxId:result.trxId,amount:result.amount,method:result.method,channel:result.channel,message:"We received your TrxID. Your payment has not arrived in our SMS logs yet, so it is pending admin approval. Your wallet will be credited after approval — no action needed from you."});
   return res.json({success:true,pending:false,replayed:result.replayed,balance:result.balanceAfter,amount:result.amount,ledgerId:result.ledgerId,message:result.replayed?"This TrxID was already credited to your wallet.":"Wallet topped up by ৳"+Number(result.amount).toFixed(2)+". New balance: ৳"+Number(result.balanceAfter).toFixed(2)+"."});
  }
  const result=await walletService.topupWithTrx({customerId:customer.id,trxId,amount:Number(rawAmount),createdBy:"self-care:"+customer.username});
  return res.json({success:true,pending:false,replayed:result.replayed,balance:result.balanceAfter,amount:result.amount,ledgerId:result.ledgerId,message:result.replayed?"This TrxID was already credited to your wallet.":"Wallet topped up by ৳"+Number(result.amount).toFixed(2)+". New balance: ৳"+Number(result.balanceAfter).toFixed(2)+"."});
 }catch(e){console.error("[Customer self-care wallet top-up]",e);return walletErrorResponse(res,e);}
}
async function renewWallet(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const suppliedKey=String(req.headers["idempotency-key"]||req.body?.idempotencyKey||req.body?.idempotency_key||"").trim();
  const idempotencyKey=suppliedKey||crypto.randomUUID();
  const result=await walletService.renewWithWallet({customerId:customer.id,idempotencyKey,createdBy:"self-care:"+customer.username});
  return res.json({success:true,replayed:result.replayed,newExpiration:result.newExpiration,balance:result.balanceAfter,price:result.price,planName:result.planName});
 }catch(e){
  console.error("[Customer self-care wallet renewal]",e);
  if(e?.code==="ROUTER_PROVISIONING_PENDING")return res.status(503).json({success:false,code:"RENEWAL_PROVISIONING_PENDING",charged:true,stage:e.stage,newExpiration:e.newExpiration||null,balance:e.balanceAfter??null,message:"Wallet charged and renewal recorded. Router provisioning is pending; retry this request to finish without charging again."});
  if (["INSUFFICIENT_BALANCE","NO_PLAN_PRICE","WALLET_NOT_FOUND","INVALID_IDEMPOTENCY_KEY"].includes(e.code)) return res.status(WALLET_HTTP_STATUS[e.code] ?? 400).json({success:false,charged:false,message:e.message,code:e.code});
  return walletErrorResponse(res,e);
 }
}
async function usage(req,res){
 res.set("Cache-Control","no-store, private");
 const s=readToken(req);if(!s)return res.status(401).json({success:false,message:"Please sign in to view your account."});
 if(s.type!=="pppoe")return res.status(400).json({success:false,message:"Usage history is available for PPPoE subscribers."});
 try{
  const tid=Number(s.tenantId||s.tenant_id||req.tenantId||req.tenant?.id||1);
  const q=await db.query("SELECT c.id,c.username,c.expiration_date,c.billing_cycle,c.billing_duration_days,c.connection_date,c.last_paid_at,pay.last_payment_date,c.fup_throttled,c.fup_throttled_at,c.fup_cycle_bytes,c.fup_override_mode,c.fup_custom_cap_bytes,c.fup_custom_rate_limit,c.fup_custom_throttle_profile,c.fup_custom_reset_mode,c.fup_custom_action_mode,c.fup_manual_forced,pkg.fup_enabled,pkg.fup_cap_bytes,pkg.fup_rate_limit,pkg.fup_reset_mode,pkg.fup_warn_percent,pkg.fup_action_mode FROM customers c LEFT JOIN LATERAL (SELECT pk.fup_enabled,pk.fup_cap_bytes,pk.fup_rate_limit,pk.fup_throttle_profile,pk.fup_reset_mode,pk.fup_warn_percent,pk.fup_action_mode FROM packages pk WHERE pk.tenant_id=c.tenant_id AND (LOWER(pk.plan_name)=LOWER(c.package_name) OR LOWER(pk.profile_name)=LOWER(c.profile)) ORDER BY pk.id ASC LIMIT 1) pkg ON TRUE LEFT JOIN LATERAL (SELECT (t.created_at AT TIME ZONE 'Asia/Dhaka')::date AS last_payment_date FROM transactions t WHERE t.tenant_id=c.tenant_id AND LOWER(t.matched_username)=LOWER(c.username) AND t.status IN ('PAID','processed') AND t.used=TRUE AND COALESCE(t.service_type,'pppoe')='pppoe' AND COALESCE(t.claim_flow,'') NOT IN ('wallet','hotspot','force_hotspot','saas') AND t.amount>0 ORDER BY t.created_at DESC LIMIT 1) pay ON TRUE WHERE c.tenant_id=$2 AND LOWER(c.username)=LOWER($1) LIMIT 1",[s.sub,tid]);
  const customer=q.rows[0];
  if(!customer)return res.status(404).json({success:false,message:"PPPoE account could not be found."});
  // Same shared usage service as the admin 360 endpoint: one cycle
  // definition, one date handling, one aggregation.
  const data=await customerUsageService.getCustomerUsage(db.query,customer);
  // FUP data cap, throttle state and rate limit are internal only. The
  // subscriber sees usage history, never the silent speed policy.
  delete data.fup;
  return res.json({success:true,...data});
 }catch(e){console.error("[Customer self-care usage]",e);return res.status(503).json({success:false,message:"Unable to load usage history right now."});}
}
// Serves the LOGGED-IN customer's own identity photo (slot 'photo') from
// PostgreSQL. Same cookie session as profile(); never serves another
// customer's photo. 404 when the customer has no photo saved.
async function photo(req,res){
 const s=readToken(req);
 if(!s)return res.status(401).json({success:false,message:"Please sign in to view your account."});
 if(s.type!=="pppoe")return res.status(404).json({success:false,message:"No photo saved for this account."});
 try{
  const tid=Number(s.tenantId||s.tenant_id||req.tenantId||req.tenant?.id||1);
  const q=await db.query("SELECT id FROM customers WHERE tenant_id=$2 AND LOWER(username)=LOWER($1) LIMIT 1",[s.sub,tid]);
  const customer=q.rows[0]||null;
  if(!customer)return res.status(404).json({success:false,message:"No photo saved for this account."});
  const media=await db.query("SELECT mime, data, size_bytes FROM customer_identity_media WHERE customer_id=$1 AND slot='photo' LIMIT 1",[customer.id]);
  const row=media.rows[0]||null;
  if(!row||!row.data)return res.status(404).json({success:false,message:"No photo saved for this account."});
  const body=Buffer.isBuffer(row.data)?row.data:Buffer.from(row.data);
  res.setHeader("Content-Type",String(row.mime||"application/octet-stream"));
  res.setHeader("Content-Length",String(row.size_bytes||body.length));
  res.setHeader("Cache-Control","no-store, private");
  res.setHeader("Content-Disposition","inline");
  return res.send(body);
 }catch(e){console.error("[Customer self-care photo]",e);return res.status(503).json({success:false,message:"Unable to load your photo right now."});}
}
async function getReferrals(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const referralService=require("../services/referralService");
  const summary=await referralService.getCustomerReferralSummary(customer.id);
  return res.json({success:true,referral:summary});
 }catch(e){console.error("[Customer self-care referrals]",e);return res.status(503).json({success:false,message:"Unable to load referral details right now."});}
}
async function downloadInvoicePdf(req,res){
 res.set("Cache-Control","no-store, private");
 const resolved=await resolveWalletCustomer(req,res);
 if(!resolved)return;
 try{
  const {loadCustomerForInvoice,loadLatestQualifyingPayment}=require("./customerController");
  const customer=await loadCustomerForInvoice(resolved.customer.id);
  if(!customer)return res.status(404).json({success:false,message:"PPPoE account could not be found."});
  const pdfBranding=require("../services/pdfBranding");
  const invoicePdfService=require("../services/invoicePdfService");
  // Always brand from the customer's own tenant record/settings.
  const {brand,settings,tenantId:docTenantId}=await pdfBranding.resolveDocumentBrand({customer,tenantId:req.tenantId});
  const payment=await loadLatestQualifyingPayment(customer.username,docTenantId);
  const pdfBuffer=await invoicePdfService.generateInvoicePdfBuffer({customer,payment,brand,settings,tenantId:docTenantId});
  const safeUser=String(customer.username||customer.id).replace(/[^a-zA-Z0-9._-]+/g,"_");
  const stamp=new Date().toISOString().slice(0,7);
  res.setHeader("Content-Type","application/pdf");
  res.setHeader("Content-Disposition",`attachment; filename="${brandFilePrefix(brand,docTenantId)}-Invoice-${safeUser}-${stamp}.pdf"`);
  res.setHeader("Cache-Control","no-store");
  return res.send(pdfBuffer);
 }catch(e){console.error("[Customer self-care invoice PDF]",e);return res.status(500).json({success:false,message:"Unable to generate PDF invoice."});}
}
async function downloadReceiptPdf(req,res){
 res.set("Cache-Control","no-store, private");
 const resolved=await resolveWalletCustomer(req,res);
 if(!resolved)return;
 try{
  const {loadTransactionReceipt,loadCustomerForInvoice}=require("./customerController");
  // loadTransactionReceipt only returns a transaction whose matched_username
  // is this customer's username, so another customer's trxId is a 404 here.
  const tx=await loadTransactionReceipt(resolved.customer.username,req.params.txId);
  if(!tx)return res.status(404).json({success:false,message:"Receipt not found."});
  const customer=await loadCustomerForInvoice(resolved.customer.id);
  if(!customer)return res.status(404).json({success:false,message:"PPPoE account could not be found."});
  const pdfBranding=require("../services/pdfBranding");
  const invoicePdfService=require("../services/invoicePdfService");
  const {brand,settings,tenantId:docTenantId}=await pdfBranding.resolveDocumentBrand({customer,tenantId:req.tenantId});
  const pdfBuffer=await invoicePdfService.buildTransactionReceiptPdf({customer,transaction:tx,brand,settings,tenantId:docTenantId});
  const safeTx=String(tx.trx_id||tx.id).replace(/[^a-zA-Z0-9._-]+/g,"_");
  res.setHeader("Content-Type","application/pdf");
  res.setHeader("Content-Disposition",`attachment; filename="${brandFilePrefix(brand,docTenantId)}-Receipt-${safeTx}.pdf"`);
  res.setHeader("Cache-Control","no-store");
  return res.send(pdfBuffer);
 }catch(e){console.error("[Customer self-care receipt PDF]",e);return res.status(500).json({success:false,message:"Unable to generate PDF receipt."});}
}
const COOLDOWN_SECONDS={onu_reboot:120,onu_reset:120,pppoe_refresh:60,speedtest:15};
const actionCooldowns=new Map();
const SPEEDTEST_MIN_BYTES=65536;
const SPEEDTEST_DEFAULT_BYTES=2*1024*1024;
const SPEEDTEST_MAX_DOWNLOAD_BYTES=5*1024*1024;
const SPEEDTEST_MAX_UPLOAD_BYTES=3*1024*1024;
const SPEEDTEST_CHUNK=Buffer.alloc(65536,0x5a);
let hardwareDepsOverride={};
function setHardwareDeps(deps){hardwareDepsOverride=deps&&typeof deps==="object"?deps:{};}
function checkCooldown(tenantId,customerId,action,cooldownSec,now=Date.now()){
 const key=`${Number(tenantId)}:${Number(customerId)}:${action}`;
 const until=actionCooldowns.get(key)||0;
 if(until>now){
  return {allowed:false,retryAfterSec:Math.max(1,Math.ceil((until-now)/1000))};
 }
 return {allowed:true,retryAfterSec:0};
}
function markCooldown(tenantId,customerId,action,cooldownSec,now=Date.now()){
 if(actionCooldowns.size>5000){
  for(const [k,v] of actionCooldowns.entries()){if(v<=now)actionCooldowns.delete(k);}
 }
 actionCooldowns.set(`${Number(tenantId)}:${Number(customerId)}:${action}`,now+cooldownSec*1000);
}
function classifySignalHealth(rxPowerDbm){
 if(rxPowerDbm===null||rxPowerDbm===undefined||rxPowerDbm==="")return "unknown";
 const rx=Number(rxPowerDbm);
 if(!Number.isFinite(rx))return "unknown";
 if(rx>=-25)return "good";
 if(rx>=-28)return "warning";
 return "critical";
}
async function findCustomerLinkedOnu(customer){
 const onuMac=normalizeMac(customer?.onu_mac);
 const routerMac=normalizeMac(customer?.router_mac);
 const callerMac=normalizeMac(customer?.caller_id);
 const learnedCandidates=[...new Set([routerMac,callerMac].filter(Boolean).flatMap(m=>[m.toUpperCase(),m.toLowerCase()]))];
 if(!onuMac&&!learnedCandidates.length)return null;
 const r=await db.query(
  `SELECT o.olt_device_id,o.onu_id,o.pon_port,o.onu_mac,o.status,o.rx_power_dbm,o.tx_power_dbm,o.observed_at
     FROM olt_onu_inventory o
     JOIN network_devices nd ON nd.id=o.olt_device_id AND nd.tenant_id=o.tenant_id
    WHERE o.tenant_id=$1
      AND (($2::macaddr IS NOT NULL AND o.onu_mac=$2::macaddr) OR (cardinality($3::text[])>0 AND o.learned_macs ?| $3::text[]))
    ORDER BY o.observed_at DESC LIMIT 1`,
  [customer.tenant_id,onuMac||null,learnedCandidates]
 );
 return r.rows[0]||null;
}
async function getOnuStatus(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const onu=await findCustomerLinkedOnu(customer).catch(()=>null);
  if(!onu){
   return res.json({success:true,linked:false});
  }
  const rx=onu.rx_power_dbm==null?null:Number(onu.rx_power_dbm);
  const tx=onu.tx_power_dbm==null?null:Number(onu.tx_power_dbm);
  return res.json({
   success:true,
   linked:true,
   status:String(onu.status||"unknown"),
   rxPowerDbm:rx,
   txPowerDbm:tx,
   signalHealth:classifySignalHealth(rx),
   ponPort:onu.pon_port||null,
   onuId:onu.onu_id,
   observedAt:onu.observed_at||null,
   canReboot:true,
   canReset:true
  });
 }catch(e){
  console.error("[Customer self-care ONU status]",e);
  return res.json({success:true,linked:false});
 }
}
async function runCustomerOnuAction(req,res,kind){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const actionKey=kind==="reset"?"onu_reset":"onu_reboot";
  const cooldownSec=COOLDOWN_SECONDS[actionKey];
  const cd=checkCooldown(customer.tenant_id,customer.id,actionKey,cooldownSec);
  if(!cd.allowed){
   return res.status(429).json({success:false,error:`Please wait ${cd.retryAfterSec}s before trying again.`,retryAfterSec:cd.retryAfterSec});
  }
  // Strictly resolve customer's OWN linked ONU; ignore any req.body IDs (zero IDOR).
  const linked=await findCustomerLinkedOnu(customer);
  if(!linked){
   return res.status(404).json({success:false,error:"No ONU is linked to your account."});
  }
  const oltCtrl=require("./oltController");
  const loadDevice=hardwareDepsOverride.loadOltDevice||oltCtrl.loadOltDevice;
  const deviceRow=await loadDevice(linked.olt_device_id,customer.tenant_id);
  if(!deviceRow||Number(deviceRow.tenantId??deviceRow.tenant_id??customer.tenant_id)!==Number(customer.tenant_id)){
   return res.status(404).json({success:false,error:"Linked OLT device is unavailable."});
  }
  const rawDevice=(!hardwareDepsOverride.loadOltDevice&&typeof oltCtrl.deviceForPoll==="function")?oltCtrl.deviceForPoll(deviceRow):deviceRow;
  const device={...rawDevice,id:rawDevice.id??deviceRow.id,tenantId:rawDevice.tenantId??rawDevice.tenant_id??customer.tenant_id,tenant_id:rawDevice.tenant_id??rawDevice.tenantId??customer.tenant_id};
  const coordinator=hardwareDepsOverride.coordinator||require("../services/olt/coordinator");
  const vsolCli=hardwareDepsOverride.vsolCli||require("../services/olt/vsolCli");
  await coordinator.run(device,{timeoutMs:25000},(signal)=>
   kind==="reset"
    ? vsolCli.resetOnu(device,linked.onu_id,{signal})
    : vsolCli.instantRebootOnu(device,linked.onu_id,{signal})
  );
  markCooldown(customer.tenant_id,customer.id,actionKey,cooldownSec);
  const auditFn=hardwareDepsOverride.audit||require("../services/auditService").audit;
  await auditFn(req,{
   action:kind==="reset"?"CUSTOMER_ONU_RESET":"CUSTOMER_ONU_REBOOT",
   resourceType:"customer",
   resourceId:customer.id,
   after:{oltDeviceId:linked.olt_device_id,onuId:linked.onu_id}
  }).catch(()=>{});
  return res.json({
   success:true,
   ok:true,
   message:kind==="reset"?"ONU reset command sent. Your fiber box will reconnect shortly.":"ONU reboot command sent. Your fiber box will restart in a moment.",
   cooldownSec
  });
 }catch(e){
  console.error("[Customer self-care ONU action:"+kind+"]",e);
  return res.status(503).json({success:false,error:e?.message||"Unable to complete ONU action right now."});
 }
}
async function rebootCustomerOnu(req,res){return runCustomerOnuAction(req,res,"reboot");}
async function resetCustomerOnu(req,res){return runCustomerOnuAction(req,res,"reset");}
async function refreshPppoeSession(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const cooldownSec=COOLDOWN_SECONDS.pppoe_refresh;
  const cd=checkCooldown(customer.tenant_id,customer.id,"pppoe_refresh",cooldownSec);
  if(!cd.allowed){
   return res.status(429).json({success:false,error:`Please wait ${cd.retryAfterSec}s before refreshing again.`,retryAfterSec:cd.retryAfterSec});
  }
  const mt=hardwareDepsOverride.mikrotikService||mikrotikService;
  const routerSvc=customer.router_id&&typeof mt.getMikroTikService==="function"
   ? await mt.getMikroTikService(customer.router_id)
   : mt;
  const result=await withTimeout(routerSvc.kickActiveUser(customer.username),"Customer PPPoE refresh",7000);
  markCooldown(customer.tenant_id,customer.id,"pppoe_refresh",cooldownSec);
  const auditFn=hardwareDepsOverride.audit||require("../services/auditService").audit;
  await auditFn(req,{
   action:"CUSTOMER_PPPOE_REFRESH",
   resourceType:"customer",
   resourceId:customer.id,
   after:{username:customer.username,kicked:Boolean(result?.kicked)}
  }).catch(()=>{});
  return res.json({
   success:true,
   ok:true,
   kicked:Boolean(result?.kicked),
   message:result?.kicked?"Connection refreshed. Your router will reconnect in a few seconds.":"Your session is currently offline. Power cycle your router if needed.",
   cooldownSec
  });
 }catch(e){
  console.error("[Customer self-care PPPoE refresh]",e);
  return res.status(503).json({success:false,error:"Unable to refresh connection right now. Please try again shortly."});
 }
}
async function getLiveSpeed(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const mt=hardwareDepsOverride.mikrotikService||mikrotikService;
  const traffic=await withTimeout(mt.getPppoeLiveTraffic(customer.username),"Customer live speed",4000);
  if(!traffic){
   return res.json({success:true,online:false,downloadMbps:0,uploadMbps:0,timestamp:Date.now()});
  }
  return res.json({
   success:true,
   online:true,
   downloadMbps:Number((Number(traffic.txBitsPerSecond||0)/1000000).toFixed(2)),
   uploadMbps:Number((Number(traffic.rxBitsPerSecond||0)/1000000).toFixed(2)),
   timestamp:Date.now()
  });
 }catch(_){
  return res.json({success:true,online:false,downloadMbps:0,uploadMbps:0,timestamp:Date.now()});
 }
}
async function speedtestPing(req,res){
 res.set("Cache-Control","no-store, private");
 const s=readToken(req);
 if(!s)return res.status(401).json({success:false,message:"Please sign in to view your account."});
 return res.json({success:true,ok:true,ts:Date.now()});
}
async function speedtestDownload(req,res){
 res.set("Cache-Control","no-store, private");
 const resolved=await resolveWalletCustomer(req,res);
 if(!resolved)return;
 const {customer}=resolved;
 const cd=checkCooldown(customer.tenant_id,customer.id,"speedtest",COOLDOWN_SECONDS.speedtest);
 if(!cd.allowed){
  return res.status(429).json({success:false,error:`Please wait ${cd.retryAfterSec}s before starting another speed test.`,retryAfterSec:cd.retryAfterSec});
 }
 markCooldown(customer.tenant_id,customer.id,"speedtest",COOLDOWN_SECONDS.speedtest);
 const raw=Number(req.query?.bytes);
 const totalBytes=Number.isFinite(raw)?Math.min(SPEEDTEST_MAX_DOWNLOAD_BYTES,Math.max(SPEEDTEST_MIN_BYTES,Math.floor(raw))):SPEEDTEST_DEFAULT_BYTES;
 res.setHeader("Content-Type","application/octet-stream");
 res.setHeader("Content-Length",String(totalBytes));
 let remaining=totalBytes;
 while(remaining>0){
  const n=Math.min(remaining,SPEEDTEST_CHUNK.length);
  const chunk=n===SPEEDTEST_CHUNK.length?SPEEDTEST_CHUNK:SPEEDTEST_CHUNK.subarray(0,n);
  res.write(chunk);
  remaining-=n;
 }
 return res.end();
}
async function speedtestUpload(req,res){
 res.set("Cache-Control","no-store, private");
 const resolved=await resolveWalletCustomer(req,res);
 if(!resolved)return;
 const cl=Number(req.headers["content-length"]);
 if(Number.isFinite(cl)&&cl>SPEEDTEST_MAX_UPLOAD_BYTES){
  return res.status(413).json({success:false,error:"Upload test payload exceeds 3 MB limit."});
 }
 if(Buffer.isBuffer(req.body)){
  if(req.body.length>SPEEDTEST_MAX_UPLOAD_BYTES){
   return res.status(413).json({success:false,error:"Upload test payload exceeds 3 MB limit."});
  }
  return res.json({success:true,ok:true,receivedBytes:req.body.length});
 }
 let receivedBytes=0;
 let aborted=false;
 return new Promise((resolve)=>{
  req.on("data",(chunk)=>{
   if(aborted)return;
   receivedBytes+=chunk.length;
   if(receivedBytes>SPEEDTEST_MAX_UPLOAD_BYTES){
    aborted=true;
    if(!res.headersSent)res.status(413).json({success:false,error:"Upload test payload exceeds 3 MB limit."});
    if(typeof req.destroy==="function")req.destroy();
    resolve();
   }
  });
  req.on("end",()=>{
   if(aborted)return;
   res.json({success:true,ok:true,receivedBytes});
   resolve();
  });
  req.on("error",()=>{
   if(aborted)return;
   if(!res.headersSent)res.status(400).json({success:false,error:"Upload stream interrupted."});
   resolve();
  });
 });
}
module.exports={login,logout,profile,renew,usage,photo,getWallet,downloadInvoicePdf,downloadReceiptPdf,setWalletAutoRenew,getReferrals,createSupportTicket,listSupportTickets,listPackages,createPackageChangeRequest,listPackageChangeRequests,createMacResetRequest,listMacResetRequests,topupWallet,renewWallet,sendWalletOtp,verifyWalletOtp,sendMacResetOtp,verifyMacResetOtp,getOnuStatus,rebootCustomerOnu,resetCustomerOnu,refreshPppoeSession,getLiveSpeed,speedtestPing,speedtestDownload,speedtestUpload,readToken,issueToken,_testHelpers:{actionCooldowns,classifySignalHealth,setHardwareDeps}};
