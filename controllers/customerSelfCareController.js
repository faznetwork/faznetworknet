const crypto=require("crypto");
const db=require("../db");
const mikrotikService=require("../services/mikrotikService");
const renewalService=require("../services/renewalService");
const customerUsageService=require("../services/customerUsageService");
const walletService=require("../services/customerWalletService");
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
function readToken(req){const raw=String(req.headers.cookie||"").split(";").map(x=>x.trim()).find(x=>x.startsWith(COOKIE+"="))?.slice(COOKIE.length+1);if(!raw||!secret())return null;try{const t=decodeURIComponent(raw),p=t.split("."),expected=sign(p[0]+"."+p[1]);if(p.length!==3||p[2].length!==expected.length||!crypto.timingSafeEqual(Buffer.from(p[2]),Buffer.from(expected)))return null;const d=JSON.parse(Buffer.from(p[1],"base64url").toString("utf8"));return d.sub&&["pppoe","hotspot"].includes(d.type)&&Number(d.exp)>Math.floor(Date.now()/1000)?d:null;}catch(_){return null;}}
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
const WALLET_HTTP_STATUS={MIN_TOPUP:400,INVALID_AMOUNT:400,INVALID_TYPE:400,NOTE_REQUIRED:400,INVALID_IDEMPOTENCY_KEY:400,TRX_AMOUNT_MISMATCH:400,NO_PLAN_PRICE:400,TRX_NOT_FOUND:404,TRX_REFERENCE_MISMATCH:403,TRX_ALREADY_USED:409,TRX_NOT_ELIGIBLE:409,INSUFFICIENT_BALANCE:409,ROUTER_PROVISIONING_PENDING:503,WALLET_NOT_FOUND:404};
function walletErrorResponse(res,e){const status=WALLET_HTTP_STATUS[e?.code]||503;return res.status(status).json({success:false,message:e?.message||"Wallet request could not be completed.",code:e?.code||"WALLET_ERROR"});}
// Resolves the logged-in PPPoE customer row for the wallet endpoints. Identity
// is always the session subject, never the request body. Sends the 401/400/404
// response itself and returns null when the caller must stop.
async function resolveWalletCustomer(req,res){
 const s=readToken(req);
 if(!s){res.status(401).json({success:false,message:"Please sign in to view your account."});return null;}
 if(s.type!=="pppoe"){res.status(400).json({success:false,message:"This service is for PPPoE subscribers."});return null;}
 const q=await db.query("SELECT id,username,phone,wallet_balance FROM customers WHERE LOWER(username)=LOWER($1) LIMIT 1",[s.sub]);
 const customer=q.rows[0]||null;
 if(!customer){res.status(404).json({success:false,message:"PPPoE account could not be found."});return null;}
 return {session:s,customer};
}
async function login(req,res){
 if(!allowLogin(req.ip))return res.status(429).json({success:false,message:"Too many login attempts. Wait one minute and try again."});
 if(!rootSecret)return res.status(503).json({success:false,message:"Customer login is not configured yet. Please contact FAZ NETWORK support."});
 try{
  const type=clean(req.body?.type||req.body?.accountType,20).toLowerCase(),identifier=clean(req.body?.identifier||req.body?.username||req.body?.phone,120),password=String(req.body?.password??"");
  if(!["pppoe","hotspot"].includes(type))return res.status(400).json({success:false,message:"Choose PPPoE or Hotspot subscriber login."});
  if(!identifier||!password)return res.status(400).json({success:false,message:"Login details are required."});
  let subject="",name="",mobile="";
  if(type==="hotspot"){
   const p=phone(identifier);if(!validPhone(p)||password!==p)return res.status(401).json({success:false,message:"Enter the registered 11-digit mobile number as the Hotspot self-care password."});
   const q=await db.query("SELECT * FROM hotspot_vouchers WHERE REGEXP_REPLACE(COALESCE(phone,''),'[^0-9]','','g') IN ($1,'880'||substring($1 from 2)) ORDER BY id DESC LIMIT 20",[p]);
   const now=Date.now(),account=(q.rows||[]).find(row=>["pending_claim","active","unused"].includes(String(row.status||"").toLowerCase())&&!(row.expires_at&&new Date(row.expires_at).getTime()<=now));
   if(!account||!(await passwordMatches(p,account.password)))return res.status(401).json({success:false,message:"No pending or active Hotspot account matches this phone number."});
   // Use phone as the stable self-care subject because RouterOS username becomes the MAC on first login.
   subject=p;name=p;mobile=p;
  }else{
   const p=phone(identifier),q=await db.query("SELECT * FROM customers WHERE LOWER(username)=LOWER($1) OR regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN ($2, '880'||substring($2 from 2)) LIMIT 1",[identifier,p]),c=q.rows[0]||null,username=c?.username||identifier;
   const ures=await db.query("SELECT * FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[username]),u=ures.rows[0]||null;
   let ok=await passwordMatches(password,c?.password)||await passwordMatches(password,u?.password);
   if(!ok){try{const s=await mikrotikService.getPppoeSecret(username);ok=await passwordMatches(password,s?.password)}catch(_){}}
   if(!ok)return res.status(401).json({success:false,message:"Invalid PPPoE username/phone or password."});
   subject=clean(c?.username||u?.username||username,100);name=clean(c?.full_name||subject,200);mobile=clean(c?.phone||u?.phone,40);
  }
  setCookie(res,issueToken({sub:subject,type,name,phone:mobile}));return res.json({success:true,type,redirect:"/customer/dashboard"});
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
   const records=await db.query("SELECT * FROM hotspot_vouchers WHERE REGEXP_REPLACE(COALESCE(phone,''),'[^0-9]','','g') IN ($1,'880'||substring($1 from 2)) ORDER BY id DESC LIMIT 20",[p]);
   const v=(records.rows||[]).find(row=>["pending_claim","active","unused"].includes(String(row.status||"").toLowerCase())&&!(row.expires_at&&new Date(row.expires_at).getTime()<=Date.now()))||null;
   if(!v)return res.status(404).json({success:false,message:"Hotspot account could not be found."});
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
  const username=s.sub,qr=await db.query("SELECT c.id,c.username,c.full_name,c.phone,c.whatsapp_phone,c.email,c.installation_address,c.area_zone,c.package_name,c.profile,c.monthly_bill,c.wallet_balance,c.phone_verified_at,c.email_verified_at,c.expiration_date,c.billing_status,c.status,p.plan_name AS linked_plan_name,p.profile_name AS linked_profile_name,p.price AS linked_price,p.rate_limit AS linked_rate_limit,p.duration_months AS linked_duration_months FROM customers c LEFT JOIN LATERAL (SELECT p.plan_name,p.profile_name,p.price,p.rate_limit,p.duration_months FROM packages p WHERE LOWER(p.profile_name)=LOWER(c.profile) OR LOWER(p.plan_name)=LOWER(c.package_name) OR LOWER(p.profile_name)=LOWER(c.package_name) ORDER BY CASE WHEN LOWER(p.profile_name)=LOWER(c.profile) THEN 0 WHEN LOWER(p.plan_name)=LOWER(c.package_name) THEN 1 ELSE 2 END,p.id ASC LIMIT 1) p ON TRUE WHERE LOWER(c.username)=LOWER($1) LIMIT 1",[username]),c=qr.rows[0]||null,ur=await db.query("SELECT * FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[username]),u=ur.rows[0]||null;
  if(!c&&!u)return res.status(404).json({success:false,message:"PPPoE account could not be found."});
  const results=await Promise.allSettled([withTimeout(mikrotikService.getActiveSessions(),"PPPoE active-session lookup"),withTimeout(mikrotikService.getPppoeLiveTraffic(username),"PPPoE live-traffic lookup"),db.query("SELECT trx_id,channel,amount,status,created_at,used,matched_username FROM transactions WHERE LOWER(TRIM(COALESCE(matched_username,'')))=LOWER($1) AND LOWER(TRIM(status)) IN ('paid','processed','success','completed') AND used=true ORDER BY created_at DESC LIMIT 25",[username]),c?.id?db.query("SELECT 1 FROM customer_identity_media WHERE customer_id=$1 AND slot='photo' LIMIT 1",[c.id]):Promise.resolve({rows:[]})]);
  const sessions=results[0].status==="fulfilled"?results[0].value:[],live=(Array.isArray(sessions)?sessions:[]).find(x=>String(x.username||"").toLowerCase()===username.toLowerCase())||null,traffic=results[1].status==="fulfilled"?results[1].value:null,expiry=normalizeExpiryDate(c?.expiration_date)||normalizeExpiryDate(u?.expiry_date)||null,remaining=daysLeft(expiry),payments=results[2].status==="fulfilled"?results[2].value.rows:[],latestPayment=payments[0]||null,storedBilling=String(c?.billing_status||u?.billing_status||"").trim().toLowerCase(),latestPaymentStatus=String(latestPayment?.status||"").trim().toLowerCase(),billingStatus=["paid","processed","success","completed"].includes(latestPaymentStatus)?"paid":storedBilling||"unpaid";
  const hasPhoto=results[3]&&results[3].status==="fulfilled"&&Array.isArray(results[3].value.rows)&&results[3].value.rows.length>0;
  const status=remaining!==null&&remaining<0?"Expired":(c?.status==="inactive"||u?.disabled?"Suspended":live?"Active":"Offline");
  const paymentAccounts=await readMfsAccounts();return res.json({success:true,customer:{type:"pppoe",name:s.name||c?.full_name||username,username,phone:c?.phone||u?.phone||s.phone||null,status,online:Boolean(live),ip:traffic?.ip||live?.address||null,uptime:traffic?.uptime||live?.uptime||null,profile:clean(c?.profile||u?.profile||c?.linked_profile_name,100),planName:clean(c?.linked_plan_name||c?.package_name||c?.profile||u?.profile,120),rateLimit:clean(c?.linked_rate_limit||"",100),packageDurationMonths:Number(c?.linked_duration_months||0),monthlyFee:Number(c?.monthly_bill??c?.linked_price??0),walletBalance:Number(c?.wallet_balance??0),expiryDate:expiry,remainingDays:remaining,billingStatus:clean(billingStatus,30),photoUrl:hasPhoto?"/api/customer/photo":null,verified:Boolean(c?.phone_verified_at),phoneVerifiedAt:c?.phone_verified_at||null,email:c?.email||null,whatsappPhone:c?.whatsapp_phone||c?.phone||u?.phone||null,address:c?.installation_address||null,areaZone:c?.area_zone||null,downloadMbps:Number(traffic?.txBitsPerSecond||0)/1000000,uploadMbps:Number(traffic?.rxBitsPerSecond||0)/1000000,bytesIn:Number(traffic?.downloadBytes??traffic?.bytesOut??0),bytesOut:Number(traffic?.uploadBytes??traffic?.bytesIn??0),paymentAccounts,payments}});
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
  const txResult=await db.query("SELECT * FROM transactions WHERE UPPER(TRIM(trx_id))=$1 LIMIT 1",[trx]);
  const tx=txResult.rows[0];
  if(!tx)return res.status(404).json({success:false,message:"Transaction not found. Please wait for payment SMS verification."});
  if(tx.used||String(tx.status||"").trim().toLowerCase()!=="unmatched")return res.status(409).json({success:false,message:"This transaction has already been used or cannot be verified."});
  if(tx.service_type&&String(tx.service_type).toLowerCase()!=="pppoe")return res.status(409).json({success:false,message:"This TrxID belongs to a different service type."});
  const transactionUsername=String(tx.matched_username||"").trim().toLowerCase();
  const reference=String(tx.reference_user||"").trim().toLowerCase();
  const referenceMatches=Boolean(reference)&&[s.sub,c?.id,u?.id].filter(value=>value!==undefined&&value!==null&&String(value)!=="").some(value=>String(value).trim().toLowerCase()===reference);
  // Phone-alone never links a payment: only an exact reference match
  // (username or numeric customer id) or a matched_username equal to the
  // logged-in subscriber may renew. Anything else stays unmatched for
  // manual verification by support.
  const matchedToSelf=Boolean(transactionUsername)&&transactionUsername===s.sub.toLowerCase();
  if(transactionUsername&&!matchedToSelf&&!referenceMatches)return res.status(403).json({success:false,message:"This TrxID is linked to another account."});
  if(!matchedToSelf&&!referenceMatches)return res.status(403).json({success:false,message:"This payment could not be linked to your registered account. Contact support for manual verification."});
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
  return res.json({success:true,wallet:{balance,currency:"BDT",planPrice,planName:pkg?(clean(pkg.plan_name||"",120)||null):null,canRenew:planPrice>0&&balance>=planPrice},history});
 }catch(e){console.error("[Customer self-care wallet]",e);return res.status(503).json({success:false,message:"Unable to load your wallet right now."});}
}
async function topupWallet(req,res){
 res.set("Cache-Control","no-store, private");
 try{
  const resolved=await resolveWalletCustomer(req,res);
  if(!resolved)return;
  const {customer}=resolved;
  const trxId=clean(req.body?.trxId||req.body?.trx_id,100);
  const rawAmount=req.body?.amount;
  if(!trxId||rawAmount===undefined||rawAmount===null||String(rawAmount).trim()==="")return res.status(400).json({success:false,message:"TrxID and amount are required."});
  const result=await walletService.topupWithTrx({customerId:customer.id,trxId,amount:Number(rawAmount),createdBy:"self-care:"+customer.username});
  return res.json({success:true,replayed:result.replayed,balance:result.balanceAfter,amount:result.amount,ledgerId:result.ledgerId,message:result.replayed?"This TrxID was already credited to your wallet.":"Wallet topped up by ৳"+Number(result.amount).toFixed(2)+". New balance: ৳"+Number(result.balanceAfter).toFixed(2)+"."});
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
  if(e?.code==="ROUTER_PROVISIONING_PENDING")return res.status(503).json({success:false,code:"RENEWAL_PROVISIONING_PENDING",charged:true,newExpiration:e.newExpiration||null,balance:e.balanceAfter??null,message:"Wallet charged and renewal recorded. Router provisioning is pending; retry this request to finish without charging again."});
  return walletErrorResponse(res,e);
 }
}
async function usage(req,res){
 res.set("Cache-Control","no-store, private");
 const s=readToken(req);if(!s)return res.status(401).json({success:false,message:"Please sign in to view your account."});
 if(s.type!=="pppoe")return res.status(400).json({success:false,message:"Usage history is available for PPPoE subscribers."});
 try{
  const q=await db.query("SELECT id,username,expiration_date,billing_cycle,billing_duration_days,connection_date FROM customers WHERE LOWER(username)=LOWER($1) LIMIT 1",[s.sub]);
  const customer=q.rows[0];
  if(!customer)return res.status(404).json({success:false,message:"PPPoE account could not be found."});
  // Same shared usage service as the admin 360 endpoint: one cycle
  // definition, one date handling, one aggregation.
  const data=await customerUsageService.getCustomerUsage(db.query,customer);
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
  const q=await db.query("SELECT id FROM customers WHERE LOWER(username)=LOWER($1) LIMIT 1",[s.sub]);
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
module.exports={login,logout,profile,renew,usage,photo,getWallet,topupWallet,renewWallet,readToken,issueToken};
