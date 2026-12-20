const db = require("../db");
const {brandFilePrefix}=require("../services/tenantBrand");
const { normalizeUsername, createActiveSessionMap, findActiveSession } = require("../utils/activeSessionMatching");
const mikrotikService = require("../services/mikrotikService");
const routerStatusProber = require("../services/routerStatusProber");
const resellerFinanceService = require("../services/resellerFinanceService");
const walletService = require("../services/customerWalletService");
const churnService = require("../services/churnService");
const {logAuditAction,getAdminId,getIpAddress}=require("../utils/auditLogger");
const {evaluateCustomerBillingStatus}=require("../utils/billingStatus");
const {normalizeMacAddress}=require("../utils/macAddress");
const {isConsumerPackage}=require("../utils/consumerPackages");
const fs=require("fs");
const path=require("path");
const multer=require("multer");
const crypto = require("crypto");

const {positiveId,requestTenantId}=require("../utils/customerIdentity");
function churnTenantId(req){return requestTenantId(req);}
function recordChurn(req,entry){return churnService.recordStatusHistorySafe(db.query.bind(db),{tenantId:churnTenantId(req),changedBy:getAdminId(req),...entry});}
async function stampWinbackReactivation(customerId){
  if(!customerId)return;
  try{await db.query("UPDATE broadcast_recipients SET reactivated_at=NOW(),updated_at=NOW() WHERE customer_id=$1 AND reactivated_at IS NULL AND created_at>=NOW()-INTERVAL '90 days'",[customerId]);}catch(e){console.warn("[CHURN] win-back stamp failed:",e.message);}
}

// The tunnel path to the router is slow: the RouterOS handshake alone can
// exceed the service's 10s defaults. Router-touching ACTIONS pass this 30s
// handshake + 30s operation budget; display/list/360 paths never pass it.
const SLOW_ROUTER_TIMEOUTS=Object.freeze({operationTimeoutMs:30000,handshakeTimeoutMs:30000});

async function safePasswordMatch(password, plainPassword, passwordHash) {
  const input = String(password ?? "");
  const plain = String(plainPassword ?? "");
  if (plain && plain === input) return true;
  const hash = String(passwordHash ?? "");
  if (!hash) return false;
  try {
    const bcrypt = require("bcryptjs");
    return await bcrypt.compare(input, hash);
  } catch (error) {
    console.warn("[CUSTOMER AUTH] bcrypt comparison unavailable:", error.message);
    return false;
  }
}

async function withTimeout(task, timeoutMs = 2500) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(task),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Operation timed out")), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Live sessions for the 360 display come from the background prober's
// cached MikroTik sessions (refreshed every 30s, the same source the
// dashboard and the customer list use). No per-request router call: from
// Render the router handshake alone outlasts the old 2-3s caps, so the
// lookup always timed out and every customer showed Offline. The snapshot
// is trusted only while the prober says the router is online
// (state === "online"); a stale snapshot never keeps a customer Online
// after the router dies. When the snapshot carries no session data at
// all, sessions is null and the caller falls back to the fresh DB session
// candidate (or Offline).
function proberLiveSessions(){
  const snapshot=routerStatusProber.getRouterStatusSnapshot();
  const online=snapshot&&snapshot.state==="online";
  const sessions=online&&snapshot.data&&Array.isArray(snapshot.data.sessions)?snapshot.data.sessions:null;
  return {online:!!online,sessions,routerStatus:online?"reachable":"unreachable"};
}

// IPv4 helpers for resolving a live IP to its panel IP pool without a
// router call (the live pool lookup used to read the router's pool list).
function ipv4ToInt(value){
  const p=String(value||"").trim().split(".");
  if(p.length!==4)return null;
  let n=0;
  for(const part of p){
    if(!/^\d{1,3}$/.test(part))return null;
    const x=Number(part);
    if(x<0||x>255)return null;
    n=n*256+x;
  }
  return n>>>0;
}
function ipInPoolRange(ip,range){
  const target=ipv4ToInt(ip);
  if(target===null)return false;
  const value=String(range||"").trim(),dash=value.indexOf("-");
  if(dash>=0){
    const a=ipv4ToInt(value.slice(0,dash).trim()),b=ipv4ToInt(value.slice(dash+1).trim());
    return a!==null&&b!==null&&a<=b&&target>=a&&target<=b;
  }
  const slash=value.indexOf("/");
  if(slash>=0){
    const base=ipv4ToInt(value.slice(0,slash).trim()),text=value.slice(slash+1).trim();
    if(base===null||!/^\d{1,2}$/.test(text))return false;
    const prefix=Number(text);
    if(prefix<0||prefix>32)return false;
    const mask=prefix===0?0:(0xffffffff<<(32-prefix))>>>0;
    return (target&mask)===(base&mask);
  }
  const single=ipv4ToInt(value);
  return single!==null&&single===target;
}
// First saved panel pool whose ranges contain the IP (ranges may be
// comma-separated "a-b", CIDR, or single IPs). Null when no pool matches.
function resolvePoolNameForIp(ip,pools){
  if(ipv4ToInt(ip)===null||!Array.isArray(pools))return null;
  for(const pool of pools){
    const ranges=String(pool?.ranges||"").split(",").map(x=>x.trim()).filter(Boolean);
    if(ranges.some(r=>ipInPoolRange(ip,r)))return pool.name||null;
  }
  return null;
}

function tenantPopIds(req) { return req.tenantScope?.global ? null : (req.tenantScope?.popIds || []); }

function parseRequestedPopId(value) {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim();
  if (!/^[1-9]\d*$/.test(raw)) return { invalid: true };
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : { invalid: true };
}

function clean(value, max = 255) {
  return String(value ?? "").trim().slice(0, max);
}

function resolveCustomerRouterId(customer) {
  const value = String(customer?.router_id ?? "").trim();
  return /^[1-9]\d*$/.test(value) ? value : "";
}

async function getCustomerRouterService(target) {
  const mikrotik = mikrotikService;
  let routerId = resolveCustomerRouterId(target);
  if (!routerId && target && target.pop_id != null) {
    const popId = Number(target.pop_id);
    if (Number.isSafeInteger(popId) && popId > 0) {
      const popRow = await db.query(
        "SELECT router_id FROM public.pops WHERE id=$1 LIMIT 1",
        [popId]
      );
      if(!popRow.rows?.length)throw Object.assign(new Error("Customer POP router assignment not found."),{statusCode:409});
      routerId = resolveCustomerRouterId(popRow.rows?.[0]);
    }
  }
  if (routerId && typeof mikrotik.getMikroTikService === "function") {
    return mikrotik.getMikroTikService(routerId);
  }
  return mikrotik.getMikroTikService();
}

// Canonical 0-form BD mobile (017...) for payment matching. The 360 query
// compares the digits of sender_phone against both the 0-form and the
// 880-form, so a row stored in either form matches. Returns "" when the
// phone is not a valid 11-digit BD mobile.
function normalizeBdPhone0(phone){
  let digits=String(phone||"").replace(/[^0-9]/g,"");
  if(digits.length===13&&digits.startsWith("880"))digits="0"+digits.slice(3);
  else if(digits.startsWith("00880"))digits="0"+digits.slice(5);
  return /^01[3-9]\d{8}$/.test(digits)?digits:"";
}

function formatBdPhoneNumber(phone) {
  if (!phone) return "—";
  let cleanPhone = String(phone).replace(/[^0-9]/g, "");
  if (cleanPhone.startsWith("880")) cleanPhone = cleanPhone.substring(2);
  else if (cleanPhone.startsWith("00880")) cleanPhone = cleanPhone.substring(4);
  else if (cleanPhone.startsWith("00")) cleanPhone = cleanPhone.substring(1);
  if (!cleanPhone.startsWith("0") && cleanPhone.length === 10) cleanPhone = "0" + cleanPhone;
  return cleanPhone || "—";
}

function errorResponse(res, error) {
  console.error("[CUSTOMER API]", error);
  const message = error?.message || "Customer operation failed.";
  return res.status(error?.statusCode || 503).json({
    success: false,
    message,
    error: message
  });
}

function normalizeDate(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Dhaka", year:"numeric", month:"2-digit", day:"2-digit" }).formatToParts(value);
    const part = type => parts.find(item => item.type === type)?.value;
    return [part("year"), part("month"), part("day")].join("-");
  }
  const raw = clean(value, 40);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const [year, month, day] = raw.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? raw : "";
  }
  const dayFirst = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (dayFirst) {
    const day = Number(dayFirst[1]), month = Number(dayFirst[2]), year = Number(dayFirst[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
    return [year, String(month).padStart(2, "0"), String(day).padStart(2, "0")].join("-");
  }
  // Timestamp inputs are instants; convert them to the Bangladesh calendar date.
  if (/^\d{4}-\d{2}-\d{2}[T\s]/.test(raw)) {
    const instant = new Date(raw);
    if (Number.isNaN(instant.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Dhaka", year:"numeric", month:"2-digit", day:"2-digit" }).formatToParts(instant);
    const part = type => parts.find(item => item.type === type)?.value;
    return [part("year"), part("month"), part("day")].join("-");
  }
  return "";
}

function bangladeshToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Dhaka", year:"numeric", month:"2-digit", day:"2-digit" }).format(new Date());
}
function addBangladeshCalendarMonth(dateString) {
  const raw=normalizeDate(dateString)||bangladeshToday();
  const [year,month,day]=raw.split("-").map(Number);
  const targetYear=year+Math.floor(month/12), targetMonth=month%12;
  const lastDay=new Date(Date.UTC(targetYear,targetMonth+1,0)).getUTCDate();
  return [targetYear,String(targetMonth+1).padStart(2,"0"),String(Math.min(day,lastDay)).padStart(2,"0")].join("-");
}
function nextBillingExpiryDate(currentExpiry,cycleValue,durationDaysValue,durationMonths=1) {
  return require("../services/renewalService").cycleExpiry(normalizeDate(currentExpiry), {
    billing_cycle:cycleValue,custom_billing_days:durationDaysValue,durationMonths
  });
}
function validDateOnly(value) {
  const raw=clean(value,20);
  // Accept the strict UI format DD/MM/YYYY and legacy API ISO dates only.
  // normalizeDate validates calendar ranges without locale-dependent parsing.
  if(!/^\d{2}\/\d{2}\/\d{4}$/.test(raw)&&!/^\d{4}-\d{2}-\d{2}$/.test(raw))return false;
  return Boolean(normalizeDate(raw));
}
function dateStatus(expirationDate) {
  const expiryDate = normalizeDate(expirationDate);
  if (!expiryDate) return "active";
  // The billing cron and account dashboard use the expiry date as the first
  // expired day (00:00 Asia/Dhaka), not as a full extra day of service.
  return expiryDate <= bangladeshToday() ? "expired" : "active";
}

// Pure dynamic next-serial username detector (multi-tenant safe, zero hardcoded
// starting numbers). Detects the dominant numeric or prefix+digits sequence
// among existing usernames and returns max + 1 (preserving zero-padding), or
// null when no serial sequence exists yet.
function computeNextSerialUsername(usernames = []) {
  const list = (Array.isArray(usernames) ? usernames : [])
    .map((u) => String(u || "").trim())
    .filter(Boolean);
  if (!list.length) return null;
  const existingLower = new Set(list.map((u) => u.toLowerCase()));
  const groups = new Map();
  for (const raw of list) {
    let prefix = "";
    let digits = "";
    if (/^\d+$/.test(raw)) {
      prefix = "";
      digits = raw;
    } else {
      const m = raw.match(/^([A-Za-z][A-Za-z0-9_-]*?[-_]?)(\d+)$/);
      if (!m) continue;
      prefix = m[1];
      digits = m[2];
    }
    const isPhoneLike = prefix === "" && digits.length >= 10 && digits.startsWith("01");
    const key = isPhoneLike ? "__phone__" : prefix.toLowerCase();
    const num = Number.parseInt(digits, 10);
    if (!Number.isSafeInteger(num)) continue;
    const entry = groups.get(key) || { prefix, count: 0, max: -1, width: 0, isPhoneLike };
    entry.count += 1;
    if (num > entry.max) {
      entry.max = num;
      entry.prefix = prefix;
      entry.width = digits.startsWith("0") ? digits.length : 0;
    }
    groups.set(key, entry);
  }
  const nonPhone = [...groups.values()].filter((g) => !g.isPhoneLike);
  const candidates = nonPhone.length ? nonPhone : [...groups.values()];
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.count - a.count) || (b.max - a.max));
  const best = candidates[0];
  let nextNum = best.max + 1;
  for (let i = 0; i < 1000; i++) {
    const numStr = best.width > 0 ? String(nextNum).padStart(best.width, "0") : String(nextNum);
    const candidate = best.prefix + numStr;
    if (!existingLower.has(candidate.toLowerCase())) return candidate;
    nextNum += 1;
  }
  return null;
}

async function getNextUsername(req, res) {
  try {
    const popIds = tenantPopIds(req);
    const result = await db.query(
      "SELECT username FROM customers WHERE COALESCE(BTRIM(username),'') <> '' AND ($1::bigint[] IS NULL OR pop_id = ANY($1::bigint[]))",
      [popIds]
    );
    const nextUsername = computeNextSerialUsername((result.rows || []).map((r) => r.username));
    return res.set("Cache-Control", "no-store").json({ success: true, nextUsername });
  } catch (error) {
    console.error("[CUSTOMER NEXT USERNAME]", error?.message || error);
    return res.status(503).json({ success: false, message: "Unable to compute next PPPoE username." });
  }
}

function formatDurationLabel(activationDate, expirationDate, explicitLabel) {
  const cleanLabel = clean(explicitLabel || "", 40);
  if (cleanLabel && cleanLabel.toLowerCase() !== "expired") return cleanLabel;
  const a = new Date(String(activationDate || "").slice(0, 10) + "T00:00:00Z");
  const e = new Date(String(expirationDate || "").slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(a.getTime()) || !Number.isFinite(e.getTime()) || e <= a) return "";
  const days = Math.round((e.getTime() - a.getTime()) / 86400000);
  if (days >= 355 && days <= 375) return "1 Year";
  if (days >= 175 && days <= 190) return "6 Months";
  if (days >= 85 && days <= 95) return "3 Months";
  if (days >= 27 && days <= 33) return "1 Month";
  return days + " Day" + (days === 1 ? "" : "s");
}

function effectiveProfile(profile, expirationDate) {
  return dateStatus(expirationDate) === "expired" ? clean(process.env.EXPIRED_PROFILE_NAME || "EXPIRED-PROFILE", 100) : clean(profile, 100);
}

function formatRouterOsExpirationDate(value) {
  // Keep the expiry marker in ISO YYYY-MM-DD form. RouterOS stores this
  // as ordinary comment text; the billing panel parses the date itself.
  return normalizeDate(value);
}

function cleanAdminNote(value) {
  const raw = clean(value, 1000);
  if (!raw) return "";
  // Older records may contain a full RouterOS comment in the remarks field.
  // Keep only actual note text so customer/phone/EXP fields are not duplicated.
  const noteParts = raw.split("|").map(part => part.trim()).filter(Boolean);
  const cleaned = noteParts
    .map(part => part.replace(/^Note\s*:\s*/i, "").trim())
    .filter(part => part && !/^(?:Customer|Phone|Mobile|EXP)\s*:/i.test(part));
  return cleaned.join(" | ").slice(0, 300);
}

function buildExpirationComment(fullName, phone, expirationDate, remarks, meta = null) {
  // MikroTik Winbox comment preserves ISO EXP date for unambiguous parsing,
  // with optional FAZ|POP=<name>|RESELLER=<id> tag for POP/reseller traceability.
  const formattedExpiration = formatRouterOsExpirationDate(expirationDate);
  const expPart = formattedExpiration ? "EXP: " + formattedExpiration : "";
  if (meta && (meta.resellerId || (meta.popName && String(meta.popName).trim() !== "FAZ Main (Direct)"))) {
    const cleanPop = String(meta.popName || "").replace(/[|\r\n]+/g, " ").trim().slice(0, 60);
    const parts = ["FAZ"];
    if (cleanPop) parts.push("POP=" + cleanPop);
    if (meta.resellerId) parts.push("RESELLER=" + Number(meta.resellerId));
    const tag = parts.join("|");
    return expPart ? expPart + " | " + tag : tag;
  }
  return expPart;
}

function extractExpirationDate(comment) {
  const match = String(comment || "").match(/EXP:\s*(\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4})/i);
  return match ? normalizeDate(match[1]) : "";
}

async function resolvePackageDefinition(profile, packageName = "") {
  const selectedProfile=clean(profile,100),selectedPackage=clean(packageName,100);
  if(!selectedProfile&&!selectedPackage)return null;
  const r=await db.query("SELECT id,plan_name,pool_name,rate_limit,price,duration_months,profile_name FROM packages WHERE LOWER(plan_name)=LOWER($1) OR LOWER(profile_name)=LOWER($1) OR LOWER(plan_name)=LOWER($2) OR LOWER(profile_name)=LOWER($2) LIMIT 1",[selectedPackage,selectedProfile]);
  if(!r.rows.length)return null;const x=r.rows[0];return {id:x.id,name:clean(x.plan_name,100),profileName:clean(x.profile_name,100),price:Number(x.price||0),durationMonths:Math.max(1,Number(x.duration_months||1)),poolName:clean(x.pool_name,100),rateLimit:clean(x.rate_limit,100)};
}
async function packages(req,res){try{const r=await db.query("SELECT plan_name AS name,plan_name AS profile,price,pool_name,rate_limit,duration_months,profile_name FROM packages ORDER BY plan_name ASC");let pools=[];try{pools=await mikrotikService.getIpPools();}catch(e){}const map=new Map((Array.isArray(pools)?pools:[]).map(x=>[String(x.name||"").toLowerCase(),x]));return res.json({success:true,packages:r.rows.map(x=>{const pool=map.get(String(x.pool_name||"").toLowerCase());return {name:x.name,profile:x.profile,profileName:x.profile_name,price:Number(x.price||0),poolName:x.pool_name||"",poolRanges:pool?.ranges||"",rateLimit:x.rate_limit||"",durationMonths:Number(x.duration_months||1)};})});}catch(error){return errorResponse(res,error);}}

function nextUnusedIp(ranges,used,exclude){
  const toN=x=>{const parts=String(x||"").trim().split(".");return parts.length===4&&parts.every(o=>/^\d{1,3}$/.test(o)&&Number(o)<=255)?parts.reduce((n,o)=>n*256+Number(o),0):null;};
  const toText=n=>[24,16,8,0].map(shift=>(n>>>shift)&255).join(".");
  const blocked=new Set();
  for(const value of [...(used||[]),...(Array.isArray(exclude)?exclude:exclude?[exclude]:[])]){const n=toN(value);if(n!==null)blocked.add(n);}
  for(const part of String(ranges||"").split(",").map(x=>x.trim()).filter(Boolean)){
    let start=null,end=null;
    const cidr=part.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s*\/\s*(\d{1,2})$/);
    const range=part.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s*-\s*(\d{1,3}(?:\.\d{1,3}){3})$/);
    if(cidr&&Number(cidr[2])<=32){const ip=toN(cidr[1]),size=Math.pow(2,32-Number(cidr[2]));if(ip!==null){start=Math.floor(ip/size)*size;end=start+size-1;}}
    else if(range){start=toN(range[1]);end=toN(range[2]);}
    else{start=end=toN(part);}
    if(start===null||end===null||end<start)continue;
    for(let n=start;n<=end;n++){if(!blocked.has(n))return toText(n);}
  }
  return null;
}
async function maybeAutoAssignStaticIp(customer){
  try{
    const tenantContext=require("../services/tenantContext");
    const tid=tenantContext.parseValidTenantId(customer?.tenantId??customer?.tenant_id??tenantContext.getTenantStore()?.tenantId);
    if(!tid||!customer?.username||customer.remoteAddress)return null;
    const candidates=[];
    if(customer.poolName)candidates.push(String(customer.poolName).trim());
    const lookupProfile=String(customer.effectiveProfile||customer.profile||"").trim();
    const lookupPkg=String(customer.packageName||customer.package_name||"").trim();
    if((lookupPkg||lookupProfile)&&!candidates.length){
      const pkgRow=await db.query(
        "SELECT pool_name,remote_address FROM packages WHERE tenant_id=$1 AND (LOWER(plan_name)=LOWER($2) OR LOWER(profile_name)=LOWER($3)) ORDER BY id ASC LIMIT 1",
        [tid,lookupPkg,lookupProfile]
      ).catch(()=>({rows:[]}));
      if(pkgRow.rows?.[0]?.pool_name)candidates.push(String(pkgRow.rows[0].pool_name).trim());
      if(pkgRow.rows?.[0]?.remote_address)candidates.push(String(pkgRow.rows[0].remote_address).trim());
    }
    if(lookupProfile)candidates.push(lookupProfile);
    if(lookupPkg)candidates.push(lookupPkg);
    const uniqueCandidates=[...new Set(candidates.filter(Boolean))];
    let poolRow=null;
    for(const poolName of uniqueCandidates){
      const p=await db.query("SELECT id,name,ranges,local_address FROM ip_pools WHERE tenant_id=$1 AND auto_assign_static_ip=TRUE AND lower(name)=lower($2)",[tid,poolName]);
      if(p.rows?.[0]){poolRow=p.rows[0];break;}
    }
    if(!poolRow)return null;
    const [uRes,cRes]=await Promise.all([
      db.query("SELECT remote_address FROM pppoe_users WHERE tenant_id=$1 AND remote_address IS NOT NULL",[tid]),
      db.query("SELECT remote_address FROM customers WHERE tenant_id=$1 AND remote_address IS NOT NULL",[tid])
    ]);
    const used=new Set([...(uRes.rows||[]),...(cRes.rows||[])].map(r=>String(r.remote_address||"").trim()).filter(Boolean));
    const ip=nextUnusedIp(poolRow.ranges,used,poolRow.local_address||null);
    if(!ip)return {ip:null,poolName:poolRow.name,mikrotikSynced:false,mikrotikError:"No unused IPv4 addresses available in pool "+poolRow.name+"."};
    let mikrotikSynced=false,mikrotikError=null;
    try{
      const mt=await getCustomerRouterService(customer);
      if(typeof mt.setSecretRemoteAddress==="function"){
        await mt.setSecretRemoteAddress(customer.username,ip,SLOW_ROUTER_TIMEOUTS);
      }else if(typeof mt.updateSecret==="function"){
        await mt.updateSecret(customer.username,{remoteAddress:ip,allowStaticRemoteAddress:true},SLOW_ROUTER_TIMEOUTS);
      }else{
        throw new Error("Router service does not support static remote-address assignment.");
      }
      mikrotikSynced=true;
    }catch(e){
      mikrotikError=e.message||String(e);
      console.warn("[AUTO STATIC IP] MikroTik sync failed for "+customer.username+":",mikrotikError);
      return {ip:null,poolName:poolRow.name,mikrotikSynced:false,mikrotikError};
    }
    await db.query("UPDATE pppoe_users SET remote_address=$1,updated_at=NOW() WHERE tenant_id=$2 AND LOWER(username)=LOWER($3)",[ip,tid,customer.username]);
    await db.query("UPDATE customers SET remote_address=$1,updated_at=NOW() WHERE tenant_id=$2 AND LOWER(username)=LOWER($3)",[ip,tid,customer.username]);
    return {ip,poolName:poolRow.name,mikrotikSynced:true,mikrotikError:null};
  }catch(e){
    console.warn("[AUTO STATIC IP] Failed:",e?.message||e);
    return null;
  }
}

async function createCustomer(req, res) {
  const quota = await require("../services/tenantQuotaService").checkTenantQuota("customers", {
    tenantId: req.tenantId
  });
  if (!quota.allowed) {
    return res.status(403).json({ success: false, code: quota.code, message: quota.message });
  }
  const body = req.body || {};
  const customer = {
    fullName: clean(body.fullName || body.name, 200),
    routerId: clean(body.routerId ?? body.router_id, 20) || null,
    phone: formatBdPhoneNumber(body.phone),
    connectionDate: normalizeDate(body.activationDate || body.activation_date || body.connectionDate || body.connection_date),
    username: clean(body.username, 100),
    password: clean(body.password, 255),
    packageName: clean(body.package || body.packageName || body.profile, 100),
    profile: clean(body.packageProfile || body.profile || body.package || body.packageName, 100),
    activationDate: normalizeDate(body.activationDate || body.activation_date || body.connectionDate || body.connection_date),
    expirationDate: normalizeDate(body.expirationDate || body.expiration_date),
    nid: clean(body.nid, 100),
    installationAddress: clean(body.installationAddress || body.address, 500),
    fiberBox: clean(body.fiberBox, 150),
    areaZone: clean(body.areaZone || body.area_zone, 150),
    subZone: clean(body.subZone || body.sub_zone, 150),
    onuMac: null,
    routerMac: clean(body.routerMac || body.router_mac, 100),
    alternativePhone: clean(body.alternativePhone || body.alternative_phone, 40),
    oltPonPort: null,
    distributionBox: clean(body.distributionBox || body.distribution_box || body.fiberBox, 150),
    onuSerial: clean(body.onuSerial || body.onu_serial, 150),
    fiberDropCore: clean(body.fiberDropCore || body.fiber_drop_core, 80),
    billingCycle: String(body.billingCycle || body.billing_cycle || "monthly").trim().toLowerCase(),
    billingDurationDays: body.billingDurationDays || body.billing_duration_days ? Number.parseInt(body.billingDurationDays || body.billing_duration_days,10) : null,
    billingStatus: String(body.billingStatus || body.billing_status || "unpaid").trim().toLowerCase()==="paid" ? "paid" : "unpaid",
    email: clean(body.email,254),
    whatsappPhone: clean(body.whatsappPhone || body.whatsapp_phone,40),
    telegramLink: clean(body.telegramLink || body.telegram_link,255),
    facebookLink: clean(body.facebookLink || body.facebook_link,500),
    billingExpiryOverride: [true,"true",1,"1","yes","on"].includes(body.billingExpiryOverride ?? body.billing_expiry_override),
    disabled: [true,"true",1,"1","yes","on"].includes(body.disabled),
    remarks: clean(body.remarks || body.note, 1000)
  };
  if(customer.routerId&&!/^[1-9]\d*$/.test(customer.routerId))return res.status(400).json({success:false,message:"A valid router ID is required when supplied."});
  if(!["monthly","15_days","30_days","custom_days"].includes(customer.billingCycle))customer.billingCycle="monthly";
  if(customer.billingCycle==="custom_days"&&(!Number.isInteger(customer.billingDurationDays)||customer.billingDurationDays<1||customer.billingDurationDays>3650))return res.status(400).json({success:false,message:"Custom billing duration must be between 1 and 3650 days."});
  if(customer.email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email))return res.status(400).json({success:false,message:"Enter a valid customer email address."});
  const whatsappRaw=customer.whatsappPhone;
  const whatsappDigits=whatsappRaw.replace(/[^0-9]/g,"");
  customer.whatsappPhone=whatsappDigits?(/^(?:8801[3-9]\d{8}|01[3-9]\d{8})$/.test(whatsappDigits)?whatsappDigits:null):null;
  if(whatsappRaw&&!customer.whatsappPhone)return res.status(400).json({success:false,message:"Enter a valid Bangladesh WhatsApp number or leave it blank."});
  // No WhatsApp override was sent (the Add Customer form has no separate
  // WhatsApp field): the primary phone is the WhatsApp contact.
  if(!customer.whatsappPhone)customer.whatsappPhone=customer.phone&&customer.phone!=="—"?customer.phone:null;
  const locationLatitude=parseCoordinate(body.latitude,-90,90),locationLongitude=parseCoordinate(body.longitude,-180,180),locationUrlParsed=parseLocationUrl(body.locationUrl??body.location_url);
  if(locationLatitude.invalid||locationLongitude.invalid)return res.status(400).json({success:false,message:"Enter a valid location (latitude -90 to 90, longitude -180 to 180)."});
  if(locationUrlParsed.invalid)return res.status(400).json({success:false,message:"Enter a valid Google Maps link."});
  customer.latitude=locationLatitude.present?locationLatitude.value:null;
  customer.longitude=locationLongitude.present?locationLongitude.value:null;
  customer.locationUrl=locationUrlParsed.present?locationUrlParsed.value:null;
  const safeContactLink=(value,kind)=>{if(!value)return null;const v=String(value).trim();if(kind==="telegram"&&/^@[A-Za-z0-9_]{5,32}$/.test(v))return v;if(kind==="telegram"&&/^t\.me\/[A-Za-z0-9_]{5,32}\/?$/i.test(v))return "https://"+v;if(!/^https:\/\//i.test(v))return null;try{const u=new URL(v);const host=u.hostname.toLowerCase();if(kind==="telegram"&&![ "t.me","www.t.me","telegram.me","www.telegram.me"].includes(host))return null;if(kind==="facebook"&&![ "facebook.com","www.facebook.com","m.facebook.com","fb.me","www.messenger.com","messenger.com"].includes(host))return null;return u.toString();}catch(_){return null;}};
  const telegramRaw=customer.telegramLink,facebookRaw=customer.facebookLink;
  customer.telegramLink=safeContactLink(telegramRaw,"telegram");customer.facebookLink=safeContactLink(facebookRaw,"facebook");
  if(telegramRaw&&!customer.telegramLink)return res.status(400).json({success:false,message:"Telegram must be an @username or a valid t.me link."});
  if(facebookRaw&&!customer.facebookLink)return res.status(400).json({success:false,message:"Facebook must be a valid HTTPS Facebook/Messenger link."});
  customer.effectiveProfile = customer.billingExpiryOverride ? customer.profile : effectiveProfile(customer.profile, customer.expirationDate);

  if (!customer.fullName || !customer.phone || customer.phone === '—' || !customer.connectionDate || !customer.activationDate || !customer.expirationDate ||
      !customer.username || !customer.password || !customer.packageName || !customer.profile) {
    return res.status(400).json({
      success: false,
      message: "Name, phone, connection date, username, password, and package/profile are required."
    });
  }

  try {
    const packageDefinition = await resolvePackageDefinition(customer.profile, customer.packageName);
    const role = req.auth?.role;
    const isReseller = role === 'reseller';
    if (!['super_admin', 'tenant_admin', 'admin', 'reseller'].includes(role)) return res.status(403).json({ success: false, message: 'You are not authorized to create customers.' });
    const requestedPopId = parseRequestedPopId(body.pop_id);
    if (requestedPopId?.invalid) return res.status(400).json({ success: false, message: 'A valid positive integer POP ID is required.' });
    const rawZoneId = body.zone_id ?? body.zoneId;
    const requestedZoneId = rawZoneId == null || String(rawZoneId).trim() === '' ? null : parseRequestedPopId(rawZoneId);
    if (requestedZoneId?.invalid) return res.status(400).json({ success: false, message: 'A valid positive integer Zone ID is required.' });
    const rawSubZoneId = body.sub_zone_id ?? body.subZoneId;
    const requestedSubZoneId = rawSubZoneId == null || String(rawSubZoneId).trim() === '' ? null : parseRequestedPopId(rawSubZoneId);
    if (requestedSubZoneId?.invalid) return res.status(400).json({ success: false, message: 'A valid positive integer Sub-Zone ID is required.' });
    if (requestedSubZoneId !== null && requestedZoneId === null) {
      return res.status(400).json({ success: false, message: 'Select a Zone before assigning a Sub-Zone.' });
    }
    if (isReseller && requestedPopId === null) return res.status(400).json({ success: false, message: 'Select an assigned POP before creating the customer.' });
    if (!packageDefinition) return res.status(400).json({ success: false, message: "Selected package/profile is not configured in the billing package table." });
    customer.monthlyBill = packageDefinition.price;
    customer.packageName=packageDefinition.name;customer.profile=packageDefinition.profileName||customer.profile;customer.poolName=packageDefinition.poolName||"";
    // Resolve the effective RouterOS profile only after the package profile is canonicalized.
    customer.effectiveProfile = customer.billingExpiryOverride ? customer.profile : effectiveProfile(customer.profile, customer.expirationDate);

    // Serialize customer creation against POP status changes. The POP row lock is
    // held only through the duplicate check and customer INSERT; RouterOS work
    // starts after commit so network latency never extends the database lock.
    const creation = await db.withTransaction(async client => {
      let resolvedZoneId = null;
      let resolvedSubZoneId = null;
      let zonePopId = null;
      if (requestedZoneId !== null) {
        const zoneRes = await client.query("SELECT id, tenant_id, name, pop_id FROM public.zones WHERE id=$1 LIMIT 1", [requestedZoneId]);
        if (!zoneRes.rows.length) return { kind: "invalid_zone" };
        resolvedZoneId = zoneRes.rows[0].id;
        zonePopId = zoneRes.rows[0].pop_id || null;
        customer.areaZone = String(zoneRes.rows[0].name || "").slice(0, 150);
        if (requestedSubZoneId !== null) {
          const szRes = await client.query(
            "SELECT id, name FROM public.sub_zones WHERE id=$1 AND zone_id=$2 AND tenant_id=$3 LIMIT 1",
            [requestedSubZoneId, resolvedZoneId, zoneRes.rows[0].tenant_id]
          );
          if (!szRes.rows.length) {
            throw Object.assign(new Error("Selected Sub-Zone does not belong to the selected Zone."), { statusCode: 400 });
          }
          resolvedSubZoneId = szRes.rows[0].id;
          customer.subZone = String(szRes.rows[0].name || "").slice(0, 150);
        }
      }
      customer.subZoneId = resolvedSubZoneId;
      const effectivePopId = requestedPopId !== null ? requestedPopId : (!isReseller && zonePopId ? zonePopId : null);
      // Direct company customers save pop_id=NULL; the legacy internal
      // direct POP row is never auto-assigned to new customers.
      let selectedPop = null;
      if (effectivePopId !== null) {
        const selectedPopResult = await client.query("SELECT id,name,reseller_id,status,pppoe_enabled,pppoe_ip_pool,router_id FROM pops WHERE id=$1 AND status='active' FOR UPDATE", [effectivePopId]);
        if (!selectedPopResult.rows.length) return { kind: "inactive_pop" };
        selectedPop = selectedPopResult.rows[0];
        if (selectedPop.reseller_id == null && selectedPop.name === 'FAZ Main (Direct)') selectedPop = null;
        else if (String(selectedPop.status).toLowerCase() !== 'active') return { kind: "inactive_pop" };
        else if (isReseller && Number(selectedPop.reseller_id) !== Number(req.auth.resellerId)) return { kind: "forbidden_pop" };
      }
      // PPPoE IP Pool is optional: a pool-less POP inherits the IP pool from the
      // Package's own MikroTik Profile (the RouterOS secret only carries the
      // profile; the profile remote-address is the pool). Only PPPoE enablement gates.
      if (isReseller && (!selectedPop || selectedPop.pppoe_enabled !== true)) return { kind: "pppoe_not_configured" };
      customer.popId = selectedPop ? selectedPop.id : null;
      customer.popRouterId = selectedPop && selectedPop.router_id != null ? String(selectedPop.router_id) : null;
      customer.zoneId = resolvedZoneId;
      const existing = await client.query(
        `SELECT id, username, phone, full_name, pop_id FROM customers
         WHERE LOWER(username)=LOWER($1) OR phone=$2 LIMIT 1`,
        [customer.username, customer.phone]
      );
      if (existing.rows.length) return { kind: "duplicate", match: existing.rows[0] };
      // The exact-match check above misses the same number typed in the
      // other format (017... vs 88017...). Compare canonical 880 forms.
      const phoneMatch = await findCustomerByPhone(client, customer.phone, null);
      if (phoneMatch) return { kind: "duplicate_phone", match: phoneMatch };
      // Mandatory verification for admin creates. For resellers, WhatsApp phone OTP
      // is optional (configurable via app_settings.reseller_require_whatsapp_otp) so
      // reseller customer onboarding never hard-stalls when WhatsApp is offline/disabled.
      const phoneTarget = normalizeVerificationPhone(customer.phone);
      const emailTarget = customer.email ? normalizeVerificationEmail(customer.email) : null;
      const hasPhoneToken = Boolean(String(req.body?.phoneVerificationToken || "").trim());
      let phoneVerifiedAt = phoneTarget && hasPhoneToken && (await consumeVerificationToken(client, { channel: "whatsapp", target: phoneTarget, token: req.body?.phoneVerificationToken })) ? new Date() : null;
      if (!phoneVerifiedAt) {
        if (!isReseller) return { kind: "verification_required", field: "phone" };
        // If reseller explicitly configured mandatory OTP, enforce it; otherwise allow optional.
        let requireResellerOtp = false;
        try {
          const otpSetting = await client.query("SELECT value FROM app_settings WHERE key='reseller_require_whatsapp_otp' LIMIT 1");
          requireResellerOtp = ["true", "1", "yes"].includes(String(otpSetting.rows?.[0]?.value || "").toLowerCase());
        } catch (_) {}
        if (requireResellerOtp) return { kind: "verification_required", field: "phone" };
      }
      let emailVerifiedAt = null;
      if (emailTarget) {
        const hasEmailToken = Boolean(String(req.body?.emailVerificationToken || "").trim());
        if (hasEmailToken) {
          emailVerifiedAt = (await consumeVerificationToken(client, { channel: "email", target: emailTarget, token: req.body?.emailVerificationToken })) ? new Date() : null;
          if (!emailVerifiedAt) return { kind: "verification_required", field: "email" };
        } else if (!isReseller) {
          return { kind: "verification_required", field: "email" };
        }
      }

      // Per-reseller allowed PPPoE packages & wholesale rate enforcement
      let resellerWholesaleCharge = Number(packageDefinition.price || 0);
      if (isReseller) {
        const tenantContextMod = require("../services/tenantContext");
        const pkgTenantId = tenantContextMod.parseValidTenantId(requestTenantId(req));
        const allowedPkgSvc = require("../services/resellerAllowedPackagesService");
        const pricing = await allowedPkgSvc.resolveResellerPppoePackagePricing(client.query.bind(client), {
          tenantId: pkgTenantId,
          resellerId: req.auth.resellerId,
          popId: selectedPop.id,
          packageDef: packageDefinition
        });
        if (!pricing.allowed) {
          return { kind: "package_not_allowed", code: pricing.code, message: pricing.message };
        }
        resellerWholesaleCharge = Number(pricing.wholesalePrice);
      }


      const inserted = await client.query(
        `INSERT INTO customers
         (full_name, phone, connection_date, username, password, package_name, profile,
          monthly_bill, nid, installation_address, area_zone, fiber_box, onu_mac, remarks, expiration_date,
          alternative_phone, olt_pon_port, distribution_box, onu_serial, fiber_drop_core, billing_cycle,
          billing_duration_days, billing_expiry_override, billing_status, paid_until, provisioning_status, status,
          email, whatsapp_phone, telegram_link, facebook_link, pop_id, phone_verified_at, email_verified_at, latitude, longitude, location_url, zone_id, sub_zone, sub_zone_id, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::date,$16,$17,$18,$19,$20,$21,$22,$23,$24,CASE WHEN $24::text='paid' THEN $15::date ELSE NULL::date END,'pending',$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,NOW(),NOW())
         RETURNING id, username, tenant_id`,
        [
          customer.fullName, customer.phone, customer.connectionDate, customer.username,
          customer.password, customer.packageName, customer.profile, customer.monthlyBill,
          customer.nid || null, customer.installationAddress || null, customer.areaZone || null, customer.fiberBox || null,
          null, customer.remarks || null, customer.expirationDate,
          customer.alternativePhone || null, null, customer.distributionBox || null, customer.onuSerial || null, customer.fiberDropCore || null,
          customer.billingCycle, customer.billingCycle==="custom_days"?customer.billingDurationDays:null, customer.billingExpiryOverride, customer.billingStatus,
          (dateStatus(customer.expirationDate)==="expired"&&!customer.billingExpiryOverride)?"expired":customer.disabled?"inactive":"active",
          customer.email||null,customer.whatsappPhone||null,customer.telegramLink||null,customer.facebookLink||null,customer.popId,phoneVerifiedAt,emailVerifiedAt,customer.latitude,customer.longitude,customer.locationUrl,customer.zoneId,customer.subZone||null,customer.subZoneId??null
        ]
      );
      if (!inserted.rows.length) throw new Error("Customer insert did not return the created record.");
      let billing = null;
      if (isReseller && resellerWholesaleCharge > 0) {
        billing = await resellerFinanceService.chargeCustomer(client, {
          resellerId: req.auth.resellerId,
          customerId: inserted.rows[0].id,
          amount: resellerWholesaleCharge.toFixed(2),
          idempotencyKey: 'reseller-customer-initial:' + String(inserted.rows[0].id),
          description: 'Initial activation for customer ' + customer.username,
          actorUserId: req.auth.resellerId
        });
      }
      const popMeta = selectedPop
        ? { popName: selectedPop.name, resellerId: selectedPop.reseller_id || null }
        : null;
      return { kind: "created", inserted: inserted.rows[0], billing, resellerWholesaleCharge, popMeta };
    });

    if (creation.kind === "package_not_allowed") {
      return res.status(403).json({ success: false, code: creation.code || "PACKAGE_NOT_ALLOWED_FOR_RESELLER", message: creation.message });
    }
    if (creation.kind === "invalid_zone") {
      return res.status(400).json({ success: false, message: "Selected Zone / Area does not exist." });
    }
    if (creation.kind === "verification_required") {
      return res.status(400).json({
        success: false,
        code: "VERIFICATION_REQUIRED",
        message: creation.field === "email"
          ? "Verify the email address first. Send the code and enter it before saving."
          : "Verify the phone number first. Send the WhatsApp code and enter it before saving."
      });
    }
    if (creation.kind === "inactive_pop") {
      return res.status(400).json({
        success: false,
        message: "Selected POP does not exist or is inactive."
      });
    }
    if (creation.kind === "forbidden_pop") return res.status(403).json({ success: false, message: "The selected POP is not assigned to your reseller account." });
    if (creation.kind === "pppoe_not_configured") return res.status(409).json({ success: false, code: 'PPPOE_SERVICE_NOT_CONFIGURED', message: "The selected POP does not have PPPoE Broadband enabled. Contact your administrator before creating this subscriber." });
    const isForeignDuplicateForReseller = (match) => {
      if (!isReseller) return false;
      const ownedPopIds = Array.isArray(req.tenantScope?.popIds) ? req.tenantScope.popIds.map(Number) : [Number(customer.popId)].filter(Boolean);
      return match?.pop_id == null || !ownedPopIds.includes(Number(match.pop_id));
    };
    if (creation.kind === "duplicate_phone") {
      const match = creation.match;
      if (isForeignDuplicateForReseller(match)) {
        return res.status(409).json({ success: false, message: "This phone number or username is already registered." });
      }
      return res.status(409).json({
        success: false,
        message: "This phone number already belongs to an existing customer (" + (match.full_name || match.username) + ", " + match.username + ")."
      });
    }
    if (creation.kind === "duplicate") {
      const match = creation.match;
      if (isForeignDuplicateForReseller(match)) {
        return res.status(409).json({ success: false, message: "This phone number or username is already registered." });
      }
      return res.status(409).json({
        success: false,
        message: String(match.username).toLowerCase() === customer.username.toLowerCase()
          ? "A customer with this PPPoE username already exists."
          : "This phone number already belongs to an existing customer (" + (match.full_name || match.username) + ", " + match.username + ")."
      });
    }
    const inserted = { rows: [creation.inserted] };

    const customerId = inserted.rows[0].id;
    // Persist the selected router (and optional Router MAC / PPPoE Caller ID)
    // before attempting network provisioning.
    await db.query("UPDATE customers SET router_id=$1, router_mac=COALESCE(NULLIF($2,''), router_mac) WHERE id=$3", [customer.routerId, customer.routerMac || "", customerId]);
    // Optional referral code attachment & first-payment bonus trigger (non-blocking)
    try {
      const referralService = require("../services/referralService");
      await referralService.ensureCustomerReferralCode(customerId);
      const refCode = req.body?.referralCode || req.body?.referral_code || req.body?.ref || "";
      if (refCode) {
        await referralService.attachReferralOnCustomerCreate({ referredCustomerId: customerId, referralCode: refCode });
        const initialPaid = Number(customer.paidAmount || 0);
        if (initialPaid > 0 && String(customer.billingStatus || "").toLowerCase() === "paid") {
          void referralService.creditReferralBonusIfEligible({ referredCustomerId: customerId, paymentAmount: initialPaid }).catch(() => {});
        }
      }
    } catch (refErr) {
      console.warn("[Referral] Customer create hook warning:", refErr?.message || refErr);
    }
    // A new admin-created customer explicitly revives its username, so clear
    // any previous deletion tombstone before router synchronization.
    await db.query("DELETE FROM customer_deletion_tombstones WHERE LOWER(username)=LOWER($1)",[customer.username]);
    let provisioning = "pending";

    try {
      const targetRouterId = customer.popRouterId || null;
      const routerService = await getCustomerRouterService(targetRouterId ? { router_id: targetRouterId } : (customer.popId ? { pop_id: customer.popId } : null));
      const routerReady = await routerService.testConnection();
      if(routerReady){
        if (targetRouterId) {
          customer.routerId = targetRouterId;
        } else {
          const activeRouter=await db.query("SELECT id FROM router_devices WHERE is_active=TRUE AND api_type='native_api' ORDER BY id ASC LIMIT 2");
          customer.routerId=activeRouter.rows.length===1?String(activeRouter.rows[0].id):null;
        }
      }
      if (routerReady) {
        const isExpiredOnCreate = dateStatus(customer.expirationDate) === "expired" && !customer.billingExpiryOverride;
        if (isExpiredOnCreate && typeof routerService.ensureExpiredProfile === "function") {
          await routerService.ensureExpiredProfile().catch((err) => {
            console.warn("[CUSTOMER PROVISION] Could not ensure expired profile on MikroTik:", err?.message || err);
          });
        }
        const secretComment = buildExpirationComment(customer.fullName, customer.phone, customer.expirationDate, customer.remarks, creation.popMeta);
        await routerService.createSecret({
          username: customer.username,
          password: customer.password,
          profile: customer.effectiveProfile,
          callerId: customer.routerMac || undefined,
          comment: secretComment,
          disabled: isExpiredOnCreate ? false : Boolean(customer.disabled)
        });
        provisioning = "provisioned";
        await db.query(
          `UPDATE customers SET provisioning_status='provisioned', router_id=$1, status=$2, updated_at=NOW() WHERE id=$3`,
          [customer.routerId, isExpiredOnCreate ? "expired" : customer.disabled ? "inactive" : "active", customerId]
        );
        await db.query(
          `INSERT INTO pppoe_users
           (username,password,profile,service,disabled,comment,phone,router_id,expiry_date,status,caller_id,synced_at,updated_at)
           VALUES ($1,$2,$3,'pppoe',$4,$5,$6,$7,$8,$9,$10,NOW(),NOW())
           ON CONFLICT (tenant_id, username) DO UPDATE SET
             password=EXCLUDED.password, profile=EXCLUDED.profile, disabled=EXCLUDED.disabled,
             comment=EXCLUDED.comment, phone=EXCLUDED.phone, router_id=EXCLUDED.router_id,
             expiry_date=EXCLUDED.expiry_date, status=EXCLUDED.status, caller_id=COALESCE(NULLIF(EXCLUDED.caller_id,''),pppoe_users.caller_id), synced_at=NOW(), updated_at=NOW()`,
          [
            customer.username,
            customer.password,
            customer.effectiveProfile,
            isExpiredOnCreate ? false : Boolean(customer.disabled),
            secretComment,
            customer.phone,
            customer.routerId,
            customer.expirationDate,
            isExpiredOnCreate ? "expired" : customer.disabled ? "inactive" : "active",
            customer.routerMac || null
          ]
        );
        await maybeAutoAssignStaticIp(customer);
      }
    } catch (routerError) {
      provisioning = "failed";
      console.warn("[CUSTOMER PROVISION] MikroTik provisioning deferred:", routerError.message);
      await db.query(
        `UPDATE customers SET provisioning_status='failed', updated_at=NOW() WHERE id=$1`,
        [customerId]
      );
    }

    // Initial paid recharge: record transaction + invoice/VAT + GL (idempotent trx).
    // For reseller-created customers, reseller wallet/receivable was already debited
    // inside the transaction: post DR 2300 (prepaid) / DR 1100 (postpaid) and CR 4000
    // (NEVER DR 1000 Cash which would double-count cash alongside the reseller top-up).
    const tenantContext = require("../services/tenantContext");
    const createTenantId = tenantContext.parseValidTenantId(requestTenantId(req));
    if (isReseller && Number(creation.resellerWholesaleCharge || 0) > 0 && createTenantId) {
      const amount = Number(creation.resellerWholesaleCharge);
      const billingMode = String(creation.billing?.billingMode || "prepaid").toLowerCase() === "postpaid" ? "postpaid" : "prepaid";
      const sourceId = "reseller-customer-initial:" + customerId;
      void require("../services/invoiceService").issueInvoiceSafe({ tenantId: createTenantId, customer: { ...inserted.rows[0], id: customerId, tenant_id: createTenantId }, amount, paidAmount: amount, sourceType: "transaction", sourceId });
      void (() => {
        const gl = require("../services/glService");
        return gl.postSafely(gl.resellerPppoeChargeEntry({
          tenantId: createTenantId,
          sourceId,
          amount,
          billingMode,
          memo: "Reseller initial customer activation (" + billingMode + ")"
        }));
      })();
    } else if (!isReseller && String(customer.billingStatus || "").toLowerCase() === "paid" && Number(customer.monthlyBill) > 0 && createTenantId) {
      const trxId = "CASH-NEW-" + customerId;
      const amount = Number(customer.monthlyBill);
      await db.query("INSERT INTO transactions(tenant_id,channel,trx_id,amount,status,matched_username,sender_phone,used,claim_flow) VALUES($1,'cash',$2,$3,'PAID',$4,$5,TRUE,'pppoe') ON CONFLICT DO NOTHING", [createTenantId, trxId, amount, customer.username, customer.phone || null]).catch((e) => console.warn("[CUSTOMER CREATE] transaction insert failed:", e.message));
      void require("../services/invoiceService").issueInvoiceSafe({ tenantId: createTenantId, customer: { ...inserted.rows[0], id: customerId, tenant_id: createTenantId }, amount, paidAmount: amount, sourceType: "transaction", sourceId: trxId });
      void (() => { const gl = require("../services/glService"); return gl.postSafely(gl.paymentEntry({ tenantId: createTenantId, sourceId: "trx:" + trxId, amount, channel: "cash" })); })();
    }
    // Trigger recharge / activation notification ONLY for active (non-expired)
    // new customers; never block customer creation if messaging fails.
    const createdAsExpired = dateStatus(customer.expirationDate) === "expired" && !customer.billingExpiryOverride;
    if (!createdAsExpired && !customer.disabled && (customer.whatsappPhone || customer.phone)) {
      try {
        const durationLabel = formatDurationLabel(customer.activationDate, customer.expirationDate, req.body?.durationLabel || req.body?.duration_label);
        const pkgLabel = customer.packageName || customer.profile || customer.effectiveProfile;
        const notifyTarget = customer.whatsappPhone || customer.phone;
        const companyName = await require("../services/tenantBrand").getTenantCompanyName();
        const msg = "Welcome to " + companyName + ", " + (customer.fullName || customer.username) +
          ". Your PPPoE package (" + pkgLabel + (durationLabel ? " — " + durationLabel : "") +
          ") is active. Username: " + customer.username + ". Expiry: " + customer.expirationDate + ".";
        const dispatch = require("../services/notificationDispatcher").dispatchNotification({
          userType: "pppoe",
          event: "renewal",
          to: notifyTarget,
          username: customer.username,
          message: msg,
          variables: {
            name: customer.fullName || customer.username,
            username: customer.username,
            package: pkgLabel,
            profile: customer.effectiveProfile,
            duration: durationLabel,
            amount: customer.monthlyBill,
            expiry_date: customer.expirationDate,
            new_expiry_date: customer.expirationDate
          }
        });
        if (dispatch && dispatch.task && typeof dispatch.task.catch === "function") {
          dispatch.task.catch((err) => console.warn("[CUSTOMER CREATE] Notification delivery failed:", err?.message || err));
        }
      } catch (notifyErr) {
        console.warn("[CUSTOMER CREATE] Notification dispatch skipped:", notifyErr?.message || notifyErr);
      }
    }

    return res.status(201).json({
      success: true,
      message: provisioning === "provisioned"
        ? "Customer provisioned successfully"
        : "Customer created successfully; MikroTik provisioning is pending.",
      customer: {
        id: customerId,
        username: customer.username,
        profile: customer.profile,
        monthlyBill: customer.monthlyBill,
        provisioningStatus: provisioning,
        expirationDate: customer.expirationDate,
        status: dateStatus(customer.expirationDate),
        effectiveProfile: customer.effectiveProfile
      },
      ...(creation.billing ? { billing: {
        billingMode: creation.billing.billingMode,
        ledgerEntryId: creation.billing.ledgerEntryId,
        walletBalance: creation.billing.account?.wallet_balance == null ? undefined : String(creation.billing.account.wallet_balance),
        receivableBalance: creation.billing.account?.receivable_balance == null ? undefined : String(creation.billing.account.receivable_balance)
      } } : {})
    });
  } catch (error) {
    if (error && (error.code === "23505" || /duplicate key/i.test(String(error.message || "")))) {
      const phoneMatch = await findCustomerByPhone(db, customer.phone, null).catch(() => null);
      if (phoneMatch) return res.status(409).json({ success: false, message: "This phone number already belongs to an existing customer (" + (phoneMatch.full_name || phoneMatch.username) + ", " + phoneMatch.username + ")." });
      return res.status(409).json({ success: false, message: "A customer with this PPPoE username already exists." });
    }
    return errorResponse(res, error);
  }
}

async function syncPanelCustomersToMikroTik(req,res){
  try{
    // This is an explicit admin push from the current Billing Panel records.
    // Tombstoned usernames are excluded defensively, even if a damaged database
    // somehow contains both a current customer row and a deletion tombstone.
    const result=await db.query(`SELECT c.id,c.username,c.password,c.profile,c.static_ip,c.full_name,c.phone,c.router_mac,c.expiration_date,c.remarks,c.status,c.billing_expiry_override,c.fup_throttled,c.fup_active_profile,u.disabled AS router_disabled,u.caller_id AS stored_caller_id
      FROM customers c
      LEFT JOIN pppoe_users u ON LOWER(u.username)=LOWER(c.username)
      WHERE c.username IS NOT NULL AND BTRIM(c.username)<>''
        AND NOT EXISTS (SELECT 1 FROM customer_deletion_tombstones t WHERE LOWER(t.username)=LOWER(c.username))
      ORDER BY COALESCE(c.created_at,'1970-01-01'::timestamp) ASC,c.username ASC,c.id ASC`);
    const customers=result.rows.map(customer=>{
      const username=clean(customer.username,100);
      const expiry=normalizeDate(customer.expiration_date);
      const comment=buildExpirationComment(customer.full_name,customer.phone,expiry,customer.remarks);
      const expired=Boolean(expiry&&dateStatus(expiry)==="expired");
      const preservePastDue=Boolean(customer.billing_expiry_override);
      const customerState=String(customer.status||"").toLowerCase();
      const normalProfile=preservePastDue?clean(customer.profile,120):effectiveProfile(clean(customer.profile,120),expiry);
      const profile=require("../services/fupService").resolveRouterProfile(customer,normalProfile);
      // Expiry alone never disables a secret: an expired line is quarantined
      // (EXPIRED-PROFILE) by the billing cron. Only inactive/suspended
      // status, or an already-disabled router secret, disables it here.
      const disabled=customer.router_disabled===null||customer.router_disabled===undefined
        ? ["inactive","suspended"].includes(customerState)
        : preservePastDue
          ? Boolean(customer.router_disabled)
          : Boolean(customer.router_disabled||["inactive","suspended"].includes(customerState));
      const finalStatus=expired?"expired":(disabled?"suspended":dateStatus(expiry));
      return {
        id:customer.id,username,password:customer.password||"",profile,comment,disabled,
        staticIp:clean(customer.static_ip,64),
        callerId:clean(customer.router_mac||customer.stored_caller_id,100),
        phone:formatBdPhoneNumber(customer.phone)==="—"?"":formatBdPhoneNumber(customer.phone),
        expirationDate:expiry,finalStatus
      };
    });
    const sync=await mikrotikService.syncPanelCustomerSecrets(customers,SLOW_ROUTER_TIMEOUTS);
    const syncResults=Array.isArray(sync.results)?sync.results:[];
    const successfulResults=syncResults.filter(item=>["updated","created"].includes(item.status));
    const sourceByUsername=new Map(customers.map(customer=>[customer.username.toLowerCase(),customer]));
    const databaseFailures=[];
    const routerId=require("../services/tenantContext").isRootTenant()?String(process.env.ROUTER_HOST||""):"";
    for(const item of successfulResults){
      const customer=sourceByUsername.get(String(item.username||"").toLowerCase());
      if(!customer)continue;
      try{
        await db.query(`INSERT INTO pppoe_users
          (username,password,profile,service,disabled,comment,phone,router_id,expiry_date,status,caller_id,synced_at,updated_at)
          VALUES ($1,$2,$3,'pppoe',$4,$5,$6,$7,$8::date,$9,$10,NOW(),NOW())
          ON CONFLICT(tenant_id, username) DO UPDATE SET
            password=CASE WHEN EXCLUDED.password IS NULL OR EXCLUDED.password='' THEN pppoe_users.password ELSE EXCLUDED.password END,
            profile=EXCLUDED.profile,service='pppoe',disabled=EXCLUDED.disabled,comment=EXCLUDED.comment,
            phone=COALESCE(NULLIF(EXCLUDED.phone,''),pppoe_users.phone),router_id=EXCLUDED.router_id,
            expiry_date=EXCLUDED.expiry_date,status=EXCLUDED.status,caller_id=COALESCE(NULLIF(EXCLUDED.caller_id,''),pppoe_users.caller_id),synced_at=NOW(),updated_at=NOW()`,
          [customer.username,customer.password||null,customer.profile,customer.disabled,customer.comment,customer.phone||null,routerId,customer.expirationDate||null,customer.finalStatus,customer.callerId||null]);
      }catch(error){
        databaseFailures.push({username:customer.username,status:"failed",reason:"RouterOS was updated, but the local PPPoE database row could not be saved: "+(error.message||"database update failed")});
      }
    }
    const results=[...syncResults,...databaseFailures];
    const failed=(sync.failed||0)+databaseFailures.length;
    const skipped=sync.skipped||0;
    const created=sync.created||0;
    const updated=sync.updated||0;
    const message=`Panel-to-MikroTik sync finished: ${updated} existing PPPoE secrets updated, ${created} missing PPPoE secrets created, ${skipped} skipped, ${failed} failed. RouterOS comments contain only EXP: YYYY-MM-DD. No tombstoned customer was recreated.`;
    await logAuditAction({customerId:null,adminId:getAdminId(req),action:"BULK_SYNC_MIKROTIK",details:{message:"Panel-to-MikroTik bulk PPPoE sync completed",total:customers.length,updated,created,skipped,failed},ipAddress:getIpAddress(req)});
    return res.json({success:failed===0,total:customers.length,updated,created,skipped,failed,results,message});
  }catch(error){
    console.error("[PANEL TO MIKROTIK SYNC]",error);
    return res.status(503).json({success:false,message:error.message||"Unable to sync panel customer data to MikroTik."});
  }
}
async function syncSingleCustomerToMikroTik(req,res){
  try{
    const key=clean(req.tenantCustomer?.id??req.params.id,100);
    const found=await db.query(`SELECT c.id,c.router_id,c.pop_id,c.username,c.password,c.profile,c.full_name,c.phone,c.router_mac,c.expiration_date,c.remarks,c.status,c.billing_expiry_override,c.fup_throttled,c.fup_active_profile,u.disabled AS router_disabled,u.caller_id AS stored_caller_id
      FROM customers c LEFT JOIN pppoe_users u ON LOWER(u.username)=LOWER(c.username)
      WHERE (c.id::text=$1 OR LOWER(c.username)=LOWER($1)) AND (c.id::text=$1 OR $1 !~ '^[0-9]+$')
        AND ($2::bigint[] IS NULL OR c.pop_id=ANY($2::bigint[]))
      ORDER BY CASE WHEN c.id::text=$1 THEN 0 ELSE 1 END,c.id LIMIT 1`,[key,tenantPopIds(req)]);
    const row=found.rows[0];
    if(!row)return res.status(404).json({success:false,message:"Customer not found or is marked deleted."});
    const username=clean(row.username,100),password=clean(row.password,255),expiry=normalizeDate(row.expiration_date);
    if(!username||!password)return res.status(400).json({success:false,message:"Panel PPPoE username and password are required before syncing."});
    const routerService=await getCustomerRouterService(row);
    const expired=Boolean(expiry&&dateStatus(expiry)==="expired"),preservePastDue=Boolean(row.billing_expiry_override);
    const customerState=String(row.status||"").toLowerCase();
    let profile=require("../services/fupService").resolveRouterProfile(row,preservePastDue?clean(row.profile,120):effectiveProfile(clean(row.profile,120),expiry));
    // Resolve the expiry profile against RouterOS before syncing. Some existing
    // installations use EXPIRED-PROFILE rather than EXPIRED; never create or
    // modify a RouterOS profile as a side effect of this customer sync.
    if(expired&&!preservePastDue&&String(profile).toLowerCase()==="expired"){
      const availableProfiles=await routerService.fetchExistingProfiles(SLOW_ROUTER_TIMEOUTS);
      const names=new Set((Array.isArray(availableProfiles)?availableProfiles:[]).map(item=>String(item.name||"").trim().toLowerCase()).filter(Boolean));
      if(!names.has("expired")){
        if(names.has("expired-profile"))profile="EXPIRED-PROFILE";
        else return res.status(409).json({success:false,message:'This customer is expired, but neither MikroTik PPP profile "EXPIRED" nor "EXPIRED-PROFILE" exists. No RouterOS change was made. Configure the intended expiry profile first.'});
      }
    }
    // Expiry alone never disables a secret (see syncPanelCustomersToMikroTik):
    // an expired line is quarantined (EXPIRED-PROFILE) by the billing cron.
    const disabled=preservePastDue
      ? (row.router_disabled===null||row.router_disabled===undefined
          ? ["inactive","suspended"].includes(customerState)
          : Boolean(row.router_disabled))
      : row.router_disabled===null||row.router_disabled===undefined
        ? ["inactive","suspended"].includes(customerState)
        : Boolean(row.router_disabled||["inactive","suspended"].includes(customerState));
    const comment=buildExpirationComment(row.full_name,row.phone,expiry,row.remarks);
    const callerId=clean(row.router_mac||row.stored_caller_id,100);
    const sync=await routerService.syncPanelCustomerSecrets([{id:row.id,username,password,profile,comment,disabled,callerId,phone:formatBdPhoneNumber(row.phone)==="—"?"":formatBdPhoneNumber(row.phone),expirationDate:expiry,finalStatus:expired?"expired":disabled?"suspended":dateStatus(expiry)}],SLOW_ROUTER_TIMEOUTS);
    const result=(sync.results||[]).find(item=>String(item.username||"").toLowerCase()===username.toLowerCase());
    if(!result||!["updated","created"].includes(result.status))return res.status(502).json({success:false,message:result?.reason||"MikroTik did not confirm the PPPoE secret update.",result});
    const routerId=resolveCustomerRouterId(row);
    await db.query(`INSERT INTO pppoe_users (username,password,profile,service,disabled,comment,phone,router_id,expiry_date,status,caller_id,synced_at,updated_at)
      VALUES ($1,$2,$3,'pppoe',$4,$5,$6,$7,$8::date,$9,$10,NOW(),NOW())
      ON CONFLICT(tenant_id, username) DO UPDATE SET password=EXCLUDED.password,profile=EXCLUDED.profile,service='pppoe',disabled=EXCLUDED.disabled,comment=EXCLUDED.comment,phone=COALESCE(NULLIF(EXCLUDED.phone,''),pppoe_users.phone),router_id=EXCLUDED.router_id,expiry_date=EXCLUDED.expiry_date,status=EXCLUDED.status,caller_id=COALESCE(NULLIF(EXCLUDED.caller_id,''),pppoe_users.caller_id),synced_at=NOW(),updated_at=NOW()`,
      [username,password,profile,disabled,comment,formatBdPhoneNumber(row.phone)==="—"?"":formatBdPhoneNumber(row.phone),routerId,expiry||null,expired?"expired":disabled?"suspended":dateStatus(expiry),callerId||null]);
    await logAuditAction({customerId:row.id,adminId:getAdminId(req),action:"CUSTOMER360_SYNC_MIKROTIK",details:{message:"Single customer PPPoE credentials, profile, expiry comment and Caller ID synchronized",username,callerId:callerId||null,expiryDate:expiry||null,result:result.status},ipAddress:getIpAddress(req)});
    return res.json({success:true,message:"Customer synced successfully: PPPoE username, password, profile, expiry comment and Caller ID/MAC were pushed to MikroTik; local PPPoE record was updated.",username,callerId:callerId||"",expiryDate:expiry||"",status:result.status});
  }catch(error){console.error("[CUSTOMER 360 SINGLE SYNC]",error);return res.status(503).json({success:false,message:error.message||"Unable to sync this customer to MikroTik."});}
}

async function syncExpiryDatesToMikroTik(req,res){
  try{
    const result=await db.query("SELECT id,username,full_name,phone,expiration_date FROM customers WHERE username IS NOT NULL AND BTRIM(username)<>'' ORDER BY COALESCE(created_at,'1970-01-01'::timestamp) ASC, username ASC, id ASC");
    const customers=result.rows.map(row=>({
      username:clean(row.username,100),
      expiryDate:normalizeDate(row.expiration_date),
      comment:buildExpirationComment(row.full_name,row.phone,row.expiration_date)
    }));
    const eligible=customers.filter(row=>row.username&&row.expiryDate);
    const sync=await mikrotikService.syncPppoeExpiryComments(eligible,SLOW_ROUTER_TIMEOUTS);
    const successful=(sync.results||[]).filter(item=>item.status==='updated').map(item=>item.username.toLowerCase());
    for(const row of eligible.filter(item=>successful.includes(item.username.toLowerCase()))){
      await db.query("UPDATE pppoe_users SET comment=$1,expiry_date=$2::date,synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($3)",[row.comment,row.expiryDate,row.username]);
    }
    const skipped=(customers.length-eligible.length)+(sync.skipped||0);
    return res.json({success:(sync.failed||0)===0,total:customers.length,eligible:eligible.length,updated:sync.updated||0,skipped,failed:sync.failed||0,results:sync.results||[],message:"Expiry-only comments (EXP: YYYY-MM-DD) pushed to MikroTik. PPPoE profiles, passwords, and disabled states were not changed."});
  }catch(error){console.error("[CUSTOMER EXP SYNC]",error);return res.status(503).json({success:false,message:error.message||"Unable to sync customer expiry dates to MikroTik."});}
}
async function getCustomerSyncDiagnostics(req,res){
  try{
    const databaseRuntimeStatus = db.getStatus();
    const databaseIdentityResult = await db.query("SELECT current_database() AS database_name, current_schema() AS schema_name");
    const [
      customerCountResult,
      pppoeCountResult,
      tombstoneCountResult,
      customersResult,
      pppoeUsersResult,
      tombstonesResult,
      customersMissingPppoeResult,
      pppoeUsersMissingCustomerResult
    ]=await Promise.all([
      db.query("SELECT COUNT(*)::int AS count FROM customers"),
      db.query("SELECT COUNT(*)::int AS count FROM pppoe_users"),
      db.query("SELECT COUNT(*)::int AS count FROM customer_deletion_tombstones"),
      db.query("SELECT id,username,full_name,phone,profile,package_name,monthly_bill,expiration_date,created_at FROM customers ORDER BY created_at ASC,username ASC,id ASC LIMIT 200"),
      db.query("SELECT username,service,created_at FROM pppoe_users ORDER BY created_at ASC,username ASC LIMIT 200"),
      db.query("SELECT username,customer_id,deleted_at FROM customer_deletion_tombstones ORDER BY deleted_at DESC LIMIT 200"),
      db.query("SELECT c.username FROM customers c LEFT JOIN pppoe_users u ON LOWER(u.username)=LOWER(c.username) WHERE u.username IS NULL ORDER BY c.created_at ASC,c.username ASC LIMIT 200"),
      db.query("SELECT u.username FROM pppoe_users u LEFT JOIN customers c ON LOWER(c.username)=LOWER(u.username) WHERE c.username IS NULL ORDER BY u.created_at ASC,u.username ASC LIMIT 200")
    ]);

    let routerPppoeUsers=[];
    let routerReadError=null;
    try{
      const secrets=await withTimeout(()=>mikrotikService.fetchExistingSecrets(),8000);
      routerPppoeUsers=(Array.isArray(secrets)?secrets:[]).map(user=>({
        username:String(user.username||user.name||"").trim(),
        service:String(user.service||"").trim()||"any"
      })).filter(user=>user.username);
    }catch(error){
      routerReadError=error.message||"RouterOS read failed.";
      console.warn("[CUSTOMER SYNC DIAGNOSTICS] MikroTik read failed:",routerReadError);
    }

    return res.json({
      success:true,
      checkedAt:new Date().toISOString(),
      database:{
        configured:databaseRuntimeStatus.configured,
        source:databaseRuntimeStatus.source,
        connected:databaseRuntimeStatus.connected,
        databaseName:databaseIdentityResult.rows[0]?.database_name||null,
        schemaName:databaseIdentityResult.rows[0]?.schema_name||null
      },
      counts:{
        panelCustomers:customerCountResult.rows[0]?.count||0,
        pppoeUsersInDatabase:pppoeCountResult.rows[0]?.count||0,
        deletionTombstones:tombstoneCountResult.rows[0]?.count||0,
        eligibleMikroTikPppoeUsers:routerPppoeUsers.length
      },
      customers:customersResult.rows,
      pppoeUsersInDatabase:pppoeUsersResult.rows,
      customersMissingPppoeDatabaseLink:customersMissingPppoeResult.rows.map(row=>row.username),
      pppoeDatabaseUsersMissingPanelCustomer:pppoeUsersMissingCustomerResult.rows.map(row=>row.username),
      deletionTombstones:tombstonesResult.rows,
      eligibleMikroTikPppoeUsers:routerPppoeUsers,
      routerReadError
    });
  }catch(error){
    console.error("[CUSTOMER SYNC DIAGNOSTICS]",error);
    return errorResponse(res,error);
  }
}

async function listCustomers(req,res){
  try{
    const requestedStatus=clean(req.query?.status||"all",20).toLowerCase();
    const allowed=new Set(["all","paid","due","unpaid"]);
    if(!allowed.has(requestedStatus))return res.status(400).json({success:false,message:"Invalid billing status filter.",allowedStatuses:Array.from(allowed)});

    const popFilterRaw = req.query?.pop_id ?? req.query?.popId;
    const zoneFilterRaw = req.query?.zone_id ?? req.query?.zoneId;
    const subZoneFilterRaw = req.query?.sub_zone_id ?? req.query?.subZoneId;
    const filterPopId = popFilterRaw != null && String(popFilterRaw).trim() !== "" ? Number(popFilterRaw) : null;
    const filterZoneId = zoneFilterRaw != null && String(zoneFilterRaw).trim() !== "" ? Number(zoneFilterRaw) : null;
    const filterSubZoneId = subZoneFilterRaw != null && String(subZoneFilterRaw).trim() !== "" ? Number(subZoneFilterRaw) : null;
    const listParams = [req.tenantScope?.global ? null : (req.tenantScope?.popIds || [])];
    const extraWhere = [];
    if (String(popFilterRaw || "").trim().toLowerCase() === "direct") {
      extraWhere.push(chr(34)+DC+chr(34));
    } else if (Number.isSafeInteger(filterPopId) && filterPopId > 0) {
      listParams.push(filterPopId);
      extraWhere.push("c.pop_id = $" + listParams.length);
    }
    if (Number.isSafeInteger(filterZoneId) && filterZoneId > 0) {
      listParams.push(filterZoneId);
      extraWhere.push("c.zone_id = $" + listParams.length);
    }
    if (Number.isSafeInteger(filterSubZoneId) && filterSubZoneId > 0) {
      listParams.push(filterSubZoneId);
      extraWhere.push("c.sub_zone_id = $" + listParams.length);
    }
    const result=await db.query(`
      SELECT c.*,u.disabled AS pppoe_disabled,u.remote_address AS pppoe_remote_address,
             u.caller_id AS pppoe_caller_id,u.comment AS pppoe_comment,u.expiry_date AS pppoe_expiry_date,
             u.profile AS pppoe_profile,
             CASE WHEN pop.reseller_id IS NULL AND pop.name='FAZ Main (Direct)' THEN NULL ELSE c.pop_id END AS pop_id,CASE WHEN c.pop_id IS NULL OR (pop.reseller_id IS NULL AND pop.name='FAZ Main (Direct)') THEN 'Direct' ELSE pop.name END AS pop_name,pop.area_zone AS pop_area_zone,pop.vlan_id,
             pop.mikrotik_ip_pool,pop.commission_type,pop.commission_rate,
             z.name AS zone_name,
             reseller.id AS reseller_id,reseller.name AS reseller_name
      FROM customers c
      LEFT JOIN pppoe_users u ON LOWER(u.username)=LOWER(c.username)
      LEFT JOIN pops pop ON pop.id=c.pop_id
      LEFT JOIN public.zones z ON z.id=c.zone_id AND z.tenant_id=c.tenant_id
      LEFT JOIN resellers reseller ON reseller.id=pop.reseller_id
      WHERE ($1::bigint[] IS NULL OR c.pop_id = ANY($1::bigint[]))
        ${extraWhere.length ? "AND " + extraWhere.join(" AND ") : ""}
      ORDER BY COALESCE(c.created_at, '1970-01-01'::timestamp) ASC, c.username ASC, c.id ASC
    `, listParams);

    let sessions=[];
    let sessionReport={liveSync:"unavailable",routerCount:0,reachableRouterCount:0,failedRouterCount:0,failedRouters:[]};
    // Online status comes only from the background prober's cached live
    // sessions (refreshed every 30s, the same source the dashboard uses).
    // No per-request router call here: a slow/offline router must never
    // hide the saved panel rows, and the list shows the same live status
    // the dashboard shows. The snapshot is trusted only while the prober
    // says the router is online (state === "online"); a stale snapshot is
    // never presented as live. When it has no sessions the customers render
    // Offline (live status unknown). Customer 360 keeps its own live lookup.
    const snapshot=routerStatusProber.getRouterStatusSnapshot();
    const snapshotSessions=snapshot&&snapshot.state==="online"&&snapshot.data&&Array.isArray(snapshot.data.sessions)?snapshot.data.sessions:null;
    if(snapshotSessions){
      sessionReport={liveSync:"ok",sessions:snapshotSessions,routerCount:1,reachableRouterCount:1,failedRouterCount:0,failedRouters:[],lastSyncAt:snapshot.lastSeenAt||null,latencyMs:null,activeCount:snapshotSessions.length};
      sessions=snapshotSessions;
    }
    const sessionMap=createActiveSessionMap(sessions);

    const mapped=result.rows.map(row=>{
      const billing=evaluateCustomerBillingStatus({...row,expiration_date:row.expiration_date||row.pppoe_expiry_date||null});
      const session=sessionMap.get(normalizeUsername(row.username));
      const expiration=row.expiration_date||row.pppoe_expiry_date||null;
      const comment=String(row.pppoe_comment||row.remarks||"").trim();
      const commentName=comment.match(/Customer:\s*([^|]+)/i)?.[1]?.trim() || comment.split("|")[0]?.trim() || "";
      const commentPhone=comment.match(/Phone:\s*([^|]+)/i)?.[1]?.trim() || "";
      // Treat placeholders as missing for every customer, rather than displaying "-" as a real name.
      const isMissingValue=value=>!String(value??"").trim() || ["-","—","n/a","na","none","null","undefined","unknown"].includes(String(value).trim().toLowerCase());
      const canonicalName=!isMissingValue(row.full_name)?String(row.full_name).trim():(!isMissingValue(row.fullName)?String(row.fullName).trim():"");
      const parsedCommentName=commentName&&!/^EXP:|^Phone:/i.test(commentName)&&!isMissingValue(commentName)?commentName:"";
      const displayName=canonicalName||parsedCommentName;
      return {
        ...row,
        full_name:displayName,
        fullName:displayName,
        phone:formatBdPhoneNumber(!isMissingValue(row.phone)?row.phone:commentPhone),
        alternative_phone:formatBdPhoneNumber(row.alternative_phone),
        expiration_date:expiration,
        expiry_date:expiration,
        billing_status:billing.status,
        billing_badge_class:billing.badgeClass,
        billing_label:billing.label,
        days_left:billing.daysLeft,
        badgeClass:billing.badgeClass,
        active:Boolean(session),
        online:Boolean(session),
        session:session||null,
        session_ip:session?.address||null,
        session_uptime:session?.uptime||null,
        session_caller_id:session?.callerId||null,
        remote_address:row.pppoe_remote_address||row.remote_address||null,
        caller_id:row.pppoe_caller_id||row.caller_id||null,
        comment:row.pppoe_comment||row.remarks||"",
        profile:row.profile||row.pppoe_profile||"",
        wallet_balance:Number(row.wallet_balance||0),
        verified:Boolean(row.phone_verified_at),
        computed_status:billing.status
      };
    }).filter(row=>requestedStatus==="all"||(requestedStatus==="unpaid"?["unpaid","expired"].includes(row.billing_status):row.billing_status===requestedStatus));

    const allMapped=result.rows.map(row=>evaluateCustomerBillingStatus({...row,expiration_date:row.expiration_date||row.pppoe_expiry_date||null}).status);
    const counts={
      all:result.rows.length,
      paid:allMapped.filter(s=>s==="paid").length,
      due:allMapped.filter(s=>s==="due").length,
      unpaid:allMapped.filter(s=>s==="unpaid"||s==="expired").length
    };

    return res.json({success:true,count:mapped.length,total:result.rows.length,status:requestedStatus,counts,liveSync:sessionReport.liveSync,statusSource:sessionReport.liveSync==="ok"?"mikrotik-live":"router-unavailable",routerCount:sessionReport.routerCount,reachableRouterCount:sessionReport.reachableRouterCount,failedRouterCount:sessionReport.failedRouterCount,failedRouters:sessionReport.failedRouters,users:mapped,customers:mapped});
  }catch(error){return errorResponse(res,error);}
}

async function getCustomer(req, res) {
  try {
    const id = clean(req.params.id, 50);
    const result = await db.query("SELECT * FROM customers WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1", [id,tenantPopIds(req)]);
    if (!result.rows.length) return res.status(404).json({ success: false, message: "Customer not found." });
    const customer = result.rows[0];
    if (customer.pop_id != null) {
      const legacy = await db.query("SELECT 1 FROM public.pops WHERE id=$1 AND reseller_id IS NULL AND name='FAZ Main (Direct)' LIMIT 1", [customer.pop_id]).catch(() => ({ rows: [] }));
      if (legacy.rows.length) { customer.pop_id = null; customer.pop_name = 'Direct'; }
    }
    return res.json({ success: true, customer });
  } catch (error) { return errorResponse(res, error); }
}

async function profile(req,res){
  try{
    const username=clean(req.query.username,100);
    if(!username)return res.status(400).json({success:false,message:"Username is required."});
    let dbUser=null,pppoeRow=null,mtSecret=null,session=null;
    try{
      const q=await db.query("SELECT * FROM customers WHERE LOWER(BTRIM(username))=LOWER(BTRIM($1)) AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1",[username,tenantPopIds(req)]);
      dbUser=q.rows[0]||null;
    }catch(error){
      console.warn("[Customer 360] Sorted customer lookup failed; retrying basic lookup:",error.message);
      try{const q=await db.query("SELECT * FROM customers WHERE LOWER(BTRIM(username))=LOWER(BTRIM($1)) AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) LIMIT 1",[username,tenantPopIds(req)]);dbUser=q.rows[0]||null;}
      catch(fallbackError){console.error("[Customer 360] Customer lookup failed:",fallbackError.message);}
    }
    try{
      const q=await db.query("SELECT * FROM pppoe_users WHERE LOWER(BTRIM(username))=LOWER(BTRIM($1)) ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1",[username]);
      pppoeRow=q.rows[0]||null;
    }catch(error){
      console.warn("[Customer 360] Sorted PPPoE lookup failed; retrying basic lookup:",error.message);
      try{const q=await db.query("SELECT * FROM pppoe_users WHERE LOWER(BTRIM(username))=LOWER(BTRIM($1)) LIMIT 1",[username]);pppoeRow=q.rows[0]||null;}
      catch(fallbackError){console.error("[Customer 360] PPPoE lookup failed:",fallbackError.message);}
    }
    // Live session comes from the background prober's cached MikroTik
    // sessions (same source as the dashboard and the customer list). No
    // per-request router call: from Render the handshake alone outlasts
    // the old 2s cap, so the lookup always failed and the modal showed
    // Offline. The snapshot is trusted only while state === "online";
    // a stale snapshot never keeps a customer Online after the router
    // dies (the prober flips to offline 120s after the last success).
    mtSecret=pppoeRow?{name:pppoeRow.username,profile:pppoeRow.profile,password:pppoeRow.password,disabled:pppoeRow.disabled,remoteAddress:pppoeRow.remote_address,callerId:pppoeRow.caller_id,service:pppoeRow.service,comment:pppoeRow.comment}:null;
    const proberResult=proberLiveSessions();
    session=proberResult.sessions?findActiveSession(proberResult.sessions,String(username||"").trim().toLowerCase()):null;
    if(!dbUser&&!pppoeRow)return res.status(404).json({success:false,message:`Customer "${username}" not found in database`});
    let networkDetails=null;
    if(dbUser?.pop_id!=null){
      const networkResult=await db.query(
        `SELECT CASE WHEN p.reseller_id IS NULL AND p.name='FAZ Main (Direct)' THEN 'Direct' ELSE p.name END AS pop_name,r.name AS reseller_name,p.vlan_id,p.mikrotik_ip_pool,
                p.commission_type,p.commission_rate
         FROM pops p LEFT JOIN resellers r ON r.id=p.reseller_id
         WHERE p.id=$1 LIMIT 1`,[dbUser.pop_id]
      );
      networkDetails=networkResult.rows[0]||null;
    }
    const comment=String(mtSecret?.comment||pppoeRow?.comment||"");
    const nameMatch=comment.match(/Customer:\s*([^|]+)/i),phoneMatch=comment.match(/Phone:\s*([^|]+)/i),expMatch=comment.match(/EXP:\s*([^|]+)/i);
    // Prefer the panel's canonical expiry, then the synchronized PPPoE record,
    // and only then RouterOS comment metadata. This avoids blank/default dates
    // when the panel expiry is absent but a current synchronized date exists.
    const expiration=normalizeDate(dbUser?.expiration_date)||normalizeDate(pppoeRow?.expiry_date)||(expMatch?normalizeDate(expMatch[1].trim()):"");
    const profileName=clean(mtSecret?.profile||dbUser?.profile||"",100),today=bangladeshToday();
    const paidUntil=normalizeDate(dbUser?.paid_until);
    const expired=Boolean(expiration&&dateStatus(expiration)==="expired");
    const billing=evaluateCustomerBillingStatus({expiration_date:expiration});
    const billingStatus=billing.status;
    const remainingDays=expiration?Math.ceil((Date.parse(expiration+"T00:00:00Z")-Date.parse(today+"T00:00:00Z"))/86400000):null;
    let plans=[],payments=[];
    try{const q=await db.query("SELECT id,plan_name,profile_name,price,duration_months,rate_limit,remote_address FROM packages ORDER BY price ASC,plan_name ASC");plans=q.rows.map(x=>({id:x.id,name:clean(x.plan_name,120),profileName:clean(x.profile_name,120),price:Number(x.price||0),durationMonths:Number(x.duration_months||1),rateLimit:clean(x.rate_limit,100),remoteAddress:clean(x.remote_address,100)}));}catch(error){console.warn("[Customer plans warning]:",error.message);}
    try{const q=await db.query(`SELECT trx_id,amount,channel AS gateway,created_at,status FROM transactions WHERE LOWER(TRIM(status)) IN ('paid','processed') AND (LOWER(COALESCE(matched_username,''))=LOWER($1) OR ($2<>'' AND REGEXP_REPLACE(COALESCE(sender_phone,''),'[^0-9]','','g') IN ($2,'880'||substring($2 from 2)) AND channel<>'cash' AND (matched_username IS NULL OR matched_username=''))) ORDER BY created_at DESC LIMIT 50`,[username,normalizeBdPhone0(dbUser?.phone)]);payments=q.rows.map(x=>({trxId:clean(x.trx_id,100),amount:Number(x.amount||0),gateway:clean(x.gateway,30),date:x.created_at,status:clean(x.status,30)}));}catch(error){console.warn("[Customer payments warning]:",error.message);}
    const storedMac=clean(pppoeRow?.caller_id||dbUser?.router_mac||"",100);
    // Locked MAC = the panel's stored MAC (pppoe_users.caller_id). The live
    // secret is not read here: a slow secret read must never discard a live
    // session. Live MAC = the MAC of the current session only ("" while
    // offline) — never a stored value, so the admin can see a changed
    // router instead of the old locked MAC.
    let wallet={balance:Number(dbUser?.wallet_balance||0),currency:"BDT",history:[]};
    if(dbUser?.id){try{wallet={balance:Number(dbUser.wallet_balance||0),currency:"BDT",history:await walletService.getHistory(dbUser.id,50)};}catch(walletError){console.warn("[Customer 360] Wallet history lookup failed:",walletError.message);}}
    const lockedMac=clean(storedMac,100);
    const macLock={locked:Boolean(lockedMac),lockedMac,liveMac:clean(session?.callerId||"",100),storedMac};
    const customer={
      id:dbUser?.id||null,username:clean(mtSecret?.name||dbUser?.username||username,100),
      full_name:clean(dbUser?.full_name||(nameMatch?nameMatch[1].trim():"")||username,200),
      fullName:clean(dbUser?.full_name||(nameMatch?nameMatch[1].trim():"")||username,200),
      phone:clean(dbUser?.phone||(phoneMatch?phoneMatch[1].trim():""),40),alternative_phone:clean(dbUser?.alternative_phone,40),email:clean(dbUser?.email,254)||null,whatsapp_phone:clean(dbUser?.whatsapp_phone,40)||null,phone_verified_at:dbUser?.phone_verified_at||null,email_verified_at:dbUser?.email_verified_at||null,verified:Boolean(dbUser?.phone_verified_at),nid:clean(dbUser?.nid,100),photo_url:clean(dbUser?.photo_url,500)||null,nid_front_url:clean(dbUser?.nid_front_url,500)||null,nid_back_url:clean(dbUser?.nid_back_url,500)||null,
      profile:profileName||clean(pppoeRow?.profile,100)||"—",package_name:clean(dbUser?.package_name||profileName||pppoeRow?.profile||"—",120),password:clean(mtSecret?.password||pppoeRow?.password||dbUser?.password||"",255),
      expiration_date:expiration||null,expirationDate:expiration||null,billing_cycle:clean(dbUser?.billing_cycle||"monthly",30),billing_duration_days:dbUser?.billing_duration_days==null?null:Number(dbUser.billing_duration_days),billing_expiry_override:Boolean(dbUser?.billing_expiry_override),remainingDays,billing_status:billing.status,billing_badge_class:billing.badgeClass,badgeClass:billing.badgeClass,billing_label:billing.label,days_left:billing.daysLeft,paid_until:paidUntil||null,
      disabled:Boolean(mtSecret?.disabled??pppoeRow?.disabled),remote_address:clean(mtSecret?.remoteAddress||pppoeRow?.remote_address||dbUser?.remote_address,100),caller_id:clean(mtSecret?.callerId||pppoeRow?.caller_id||dbUser?.caller_id,100),
      service:clean(mtSecret?.service||"pppoe",30),installation_address:dbUser?.installation_address||"",area_zone:clean(dbUser?.area_zone,150)||"",
      distribution_box:dbUser?.distribution_box||dbUser?.fiber_box||"",onu_serial:dbUser?.onu_serial||"",olt_pon_port:clean(dbUser?.olt_pon_port,100)||"",onu_mac:clean(dbUser?.onu_mac,100)||"",router_mac:clean(dbUser?.router_mac,100)||"",
      fiber_drop_core:dbUser?.fiber_drop_core||"",remarks:dbUser?.remarks||"",connection_date:dbUser?.connection_date||null,
      pop_id:(networkDetails?.pop_name==='Direct'?null:(dbUser?.pop_id??null)),pop_name:clean(networkDetails?.pop_name,100)||'Direct',reseller_name:clean(networkDetails?.reseller_name,100),
      vlan_id:networkDetails?.vlan_id??null,mikrotik_ip_pool:clean(networkDetails?.mikrotik_ip_pool,100),
      commission_type:clean(networkDetails?.commission_type,20),commission_rate:networkDetails?.commission_rate==null?null:Number(networkDetails.commission_rate),latitude:dbUser?.latitude==null?null:Number(dbUser.latitude),longitude:dbUser?.longitude==null?null:Number(dbUser.longitude),location_url:clean(dbUser?.location_url,1000)||null
    };
    return res.json({success:true,customer,live:{online:Boolean(session),ip:session?.address||customer.remote_address||"",mac:session?.callerId||customer.caller_id||"",uptime:session?.uptime||"",bytesIn:session?.bytesIn||"0",bytesOut:session?.bytesOut||"",lastSeenAt:dbUser?.last_seen_at||null},macLock,plans,payments,wallet,source:dbUser&&mtSecret?"database+mikrotik":mtSecret?"mikrotik":"database"});
  }catch(error){return errorResponse(res,error);}
}

async function publicCustomerLogin(req,res){
  try{
    const identifier=clean(req.body?.identifier,120);
    const password=String(req.body?.password??"").trim();
    if(!identifier||!password){
      return res.status(400).json({success:false,message:"Username/Phone and password are required."});
    }

    let dbUser=null;
    try{
      const q=await db.query(
        "SELECT c.*,p.plan_name AS linked_plan_name,p.profile_name AS linked_profile_name FROM customers c LEFT JOIN packages p ON LOWER(p.profile_name)=LOWER(c.profile) OR LOWER(p.plan_name)=LOWER(c.package_name) WHERE LOWER(c.username)=LOWER($1) OR c.phone=$1 LIMIT 1",
        [identifier]
      );
      dbUser=q.rows[0]||null;
    }catch(error){
      console.warn("[Public Customer Login DB warning]:",error.message);
    }

    // Authenticate against PostgreSQL first. Support both existing plaintext passwords
    // and bcrypt hashes without making MikroTik availability a prerequisite.
    let authenticated=await safePasswordMatch(password,dbUser?.password,dbUser?.password_hash);

    // If DB authentication did not succeed, fall back to the RouterOS PPP secret.
    // This is also isolated from the request so a slow router cannot crash the login.
    let mtSecret=null;
    const candidateUsername=dbUser?.username||identifier;
    if(!authenticated){
      try{
        mtSecret=await withTimeout(
          ()=>mikrotikService.getPppoeSecret(candidateUsername),
          2500
        );
        authenticated=await safePasswordMatch(password,mtSecret?.password,mtSecret?.password_hash);
      }catch(error){
        console.warn("[Public Customer Login MikroTik auth warning]:",error.message);
      }
    }

    if(!authenticated){
      return res.status(401).json({
        success:false,
        message:dbUser||mtSecret ? "Incorrect password" : "User not found"
      });
    }

    // Profile enrichment is best-effort. Authentication has already succeeded.
    if(!mtSecret){
      try{
        mtSecret=await withTimeout(
          ()=>mikrotikService.getPppoeSecret(candidateUsername),
          2500
        );
      }catch(error){
        console.warn("[Public Customer Login MikroTik profile warning]:",error.message);
      }
    }

    const comment=String(mtSecret?.comment||"");
    const nameMatch=comment.match(/Customer:\s*([^|]+)/i);
    const phoneMatch=comment.match(/Phone:\s*([^|]+)/i);
    const expMatch=comment.match(/EXP:\s*(\d{4}-\d{2}-\d{2})/i);
    const expiration=normalizeDate(dbUser?.expiration_date)||(expMatch?normalizeDate(expMatch[1]):"");
    const today=bangladeshToday();
    const remainingDays=expiration?Math.max(0,Math.ceil((Date.parse(expiration+"T00:00:00Z")-Date.parse(today+"T00:00:00Z"))/86400000)):null;

    // Live-session data is explicitly non-critical. A slow/unavailable router
    // simply leaves the customer as Offline instead of failing the login.
    let online=false,liveIp="",uptime="";
    try{
      const sessions=await withTimeout(
        ()=>mikrotikService.getActiveSessions(),
        2000
      );
      const target=String(mtSecret?.name||dbUser?.username||candidateUsername).toLowerCase();
      const session=findActiveSession(sessions,target);
      online=Boolean(session);
      liveIp=String(session?.address||"");
      uptime=String(session?.uptime||"");
    }catch(error){
      console.warn("[Public Customer Login session warning]:",error.message);
    }

    const paidUntil=normalizeDate(dbUser?.paid_until);
    const accountState=String(dbUser?.status||"").trim().toLowerCase();
    const suspended=Boolean(mtSecret?.disabled)||["expired","suspended","disabled","left","terminated","due"].includes(accountState);
    const billingStatus=String(dbUser?.billing_status||"").toLowerCase()==="paid" &&
      Boolean(paidUntil&&paidUntil>=today) && !suspended && dateStatus(expiration)==="active" ? "Paid" : "Unpaid";

    const profile=clean(mtSecret?.profile||dbUser?.profile||dbUser?.linked_profile_name||dbUser?.package_name||"-",100);
    const packageName=clean(dbUser?.linked_plan_name||dbUser?.package_name||profile,100);
    const portalBrand=await require("../services/appSettings").getBrandSettings().catch(()=>({}));
    const supportPhone=clean(portalBrand.support_phone||process.env.SUPPORT_PHONE||process.env.CONTACT_PHONE||"",40);
    const officeAddress=clean(portalBrand.office_address||process.env.OFFICE_ADDRESS||"",300);
    const whatsappNumber=clean(portalBrand.whatsapp_number||process.env.SUPPORT_WHATSAPP||supportPhone,40).replace(/\D/g,"");
    const rechargeUrl=String(process.env.RECHARGE_URL||"").trim();

    req.session.customerUser={
      id:dbUser?.id||null,
      username:clean(mtSecret?.name||dbUser?.username||candidateUsername,100)
    };
    req.session.isCustomer=true;
    req.session.customerLoginAt=Date.now();
    return req.session.save(err=>{
      if(err){
        console.error("[Customer Session Save Error]:",err);
        return res.status(500).json({success:false,message:"Failed to initialize customer session."});
      }
      return res.json({
      success:true,
      customer:{
        customerId:dbUser?.id||null,
        name:clean(dbUser?.full_name||(nameMatch?nameMatch[1].trim():"")||dbUser?.username||mtSecret?.name||candidateUsername,200),
        username:clean(mtSecret?.name||dbUser?.username||candidateUsername,100),
        phone:clean(dbUser?.phone||(phoneMatch?phoneMatch[1].trim():""),40),
        package:packageName,
        profile,
        expirationDate:expiration||null,
        remainingDays,
        connectionStatus:online?"Online":"Offline",
        liveIp:liveIp||null,
        uptime:uptime||null,
        billingStatus,
        paidUntil:paidUntil||null,
        disabled:Boolean(mtSecret?.disabled),
        supportPhone,
        whatsappUrl:whatsappNumber?"https://wa.me/"+(whatsappNumber.startsWith("88")?whatsappNumber:"88"+whatsappNumber.replace(/^0/,"")):"",
        officeAddress,
        rechargeUrl:rechargeUrl||null
      }
      });
    });
  }catch(error){
    console.error("[Public Customer Login Error]:",error);
    return res.status(503).json({success:false,message:"Customer login is temporarily unavailable."});
  }
}

const WALLET_HTTP_STATUS={INVALID_TYPE:400,NOTE_REQUIRED:400,INVALID_AMOUNT:400,INVALID_IDEMPOTENCY_KEY:400,WALLET_NOT_FOUND:404,INSUFFICIENT_BALANCE:409,TRX_ALREADY_USED:409,TRX_NOT_FOUND:404,TOPUP_REQUEST_NOT_FOUND:404,TOPUP_REQUEST_NOT_PENDING:409};
function walletErrorResponse(res,e){const status=WALLET_HTTP_STATUS[e?.code]||503;return res.status(status).json({success:false,message:e?.message||"Wallet request could not be completed.",code:e?.code||"WALLET_ERROR"});}
// Admin wallet: the :id customer is resolved the way the other :id handlers do
// it (resolveCustomer360 re-checks the tenant scope; null means 404). The
// service re-validates type/amount/note and the idempotency key; the checks
// here are defense in depth so a bad request never reaches the ledger.
async function getWallet(req,res){
  try{
    // Guarded HTTP requests already carry the canonical ID, but recheck
    // both tenant and POP ownership without building a full history payload.
    const tenantId=requestTenantId(req);
    const canonicalId=positiveId(req.tenantCustomer?.id);
    if(!canonicalId||!req.tenantScope)return res.status(403).json({success:false,message:"Verified customer scope is required."});
    const row=await db.query("SELECT id FROM customers WHERE id=$1 AND tenant_id=$2 AND ($3::bigint[] IS NULL OR pop_id=ANY($3::bigint[])) LIMIT 1",[canonicalId,tenantId,tenantPopIds(req)]);
    const customerId=row.rows[0]?.id;
    if(!customerId)return res.status(404).json({success:false,message:"Customer not found."});
    const wallet=await walletService.getWallet(customerId);
    return res.json({success:true,wallet:{balance:Number(wallet.balance),currency:"BDT",history:wallet.history}});
  }catch(e){if([400,403].includes(e.statusCode))return errorResponse(res,e);return walletErrorResponse(res,e);}
}
async function adjustWallet(req,res){
  try{
    const payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);
    if(!payload)return res.status(404).json({success:false,message:"Customer not found."});
    const type=String(req.body?.type||"").trim();
    const amount=Number(req.body?.amount);
    const note=String(req.body?.note||"").trim();
    if(type!=="admin_credit"&&type!=="admin_debit")return res.status(400).json({success:false,code:"INVALID_TYPE",message:"Adjustment type must be 'admin_credit' or 'admin_debit'."});
    if(!Number.isFinite(amount)||amount<=0)return res.status(400).json({success:false,code:"INVALID_AMOUNT",message:"Adjustment amount must be a positive value."});
    if(!note)return res.status(400).json({success:false,code:"NOTE_REQUIRED",message:"A note is required for a manual wallet adjustment."});
    const idempotencyKey=String(req.headers["idempotency-key"]||req.body?.idempotencyKey||"").trim()||crypto.randomUUID();
    const result=await walletService.adminAdjust({customerId:payload.customer.id,amount,type,note,adminId:getAdminId(req),idempotencyKey});
    return res.json({success:true,replayed:result.replayed,balance:result.balanceAfter,ledgerId:result.ledgerId});
  }catch(e){return walletErrorResponse(res,e);}
}

// Admin approve / reject for a pending Cash In wallet top-up request.
// The credit itself runs in the wallet service (one transaction); the audit
// log is written here after commit. No admin UI page is built for this.
async function approveTopupRequest(req,res){
  try{
    const payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);
    if(!payload)return res.status(404).json({success:false,message:"Customer not found."});
    const result=await walletService.approveTopupRequest({customerId:payload.customer.id,requestId:req.params.requestId,adminId:getAdminId(req)});
    await logAuditAction({customerId:payload.customer.id,adminId:getAdminId(req),action:"WALLET_TOPUP_APPROVE",details:{message:"Wallet top-up request approved: credited ৳"+Number(result.amount).toFixed(2)+" for TrxID "+result.trxId,amount:result.amount,trxId:result.trxId,method:result.method,channel:result.channel,balanceAfter:result.balanceAfter,ledgerId:result.ledgerId},ipAddress:getIpAddress(req)});
    return res.json({success:true,balance:result.balanceAfter,amount:result.amount,ledgerId:result.ledgerId,message:"Wallet topped up by ৳"+Number(result.amount).toFixed(2)+". New balance: ৳"+Number(result.balanceAfter).toFixed(2)+"."});
  }catch(e){return walletErrorResponse(res,e);}
}
async function rejectTopupRequest(req,res){
  try{
    const payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);
    if(!payload)return res.status(404).json({success:false,message:"Customer not found."});
    const requestId=Number(String(req.params.requestId||"").trim());
    if(!Number.isFinite(requestId)||requestId<=0)return res.status(400).json({success:false,message:"A valid top-up request id is required."});
    const note=String(req.body?.note||"").trim();
    // reviewed_by is BIGINT: the admin identity is a username string, so it
    // is stored only when it is numeric, otherwise NULL.
    const adminIdValue=String(getAdminId(req)||"");
    const reviewedBy=/^\d+$/.test(adminIdValue)?Number(adminIdValue):null;
    const updated=await db.query("UPDATE wallet_topup_requests SET status='rejected', reviewed_by=$1, reviewed_at=NOW(), note=$2 WHERE id=$3 AND customer_id=$4 AND status='pending' RETURNING id, trx_id, amount",[reviewedBy,note||null,requestId,payload.customer.id]);
    if(!updated.rows.length)return res.status(409).json({success:false,code:"TOPUP_REQUEST_NOT_PENDING",message:"This top-up request has already been reviewed or was not found."});
    const row=updated.rows[0];
    await logAuditAction({customerId:payload.customer.id,adminId:getAdminId(req),action:"WALLET_TOPUP_REJECT",details:{message:"Wallet top-up request rejected for TrxID "+row.trx_id,amount:Number(row.amount),trxId:row.trx_id,note:note||null},ipAddress:getIpAddress(req)});
    return res.json({success:true,message:"Top-up request rejected."});
  }catch(e){return walletErrorResponse(res,e);}
}


async function getAuditLogs(req,res){
  try{
    const id=clean(req.tenantCustomer?.id??req.params.id,50);
    const result=await db.query(`SELECT id,customer_id,admin_id,action,details,ip_address,created_at FROM audit_logs WHERE customer_id::text=$1 AND ($2::bigint[] IS NULL OR customer_id IN (SELECT id FROM customers WHERE pop_id=ANY($2::bigint[]))) ORDER BY created_at DESC LIMIT 30`,[id,tenantPopIds(req)]);
    return res.json({success:true,logs:result.rows});
  }catch(error){return errorResponse(res,error);}
}

async function markPaid(req,res){
  const username=clean(req.body?.username,100);
  if(!username)return res.status(400).json({success:false,message:"Username is required."});
  try{
    churnTenantId(req);
    const customerResult=await db.query("SELECT * FROM customers WHERE LOWER(username)=LOWER($1) AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) LIMIT 1",[username,tenantPopIds(req)]);
    const pppoeResult=await db.query("SELECT * FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[username]);
    const customer=customerResult.rows[0]||null,routerUser=pppoeResult.rows[0]||null;
    if(!customer&&!routerUser)return res.status(404).json({success:false,message:"Customer not found."});
    const currentExp=normalizeDate(customer?.expiration_date||routerUser?.expiry_date);
    const packageResult=customer?.package_name
      ? await db.query("SELECT profile_name,duration_months FROM packages WHERE LOWER(plan_name)=LOWER($1) LIMIT 1",[customer.package_name])
      : {rows:[]};
    const paidUntil=nextBillingExpiryDate(currentExp,customer?.billing_cycle,customer?.billing_duration_days,packageResult.rows[0]?.duration_months ?? 1);
    const activeProfile=clean(packageResult.rows[0]?.profile_name||customer?.profile||routerUser?.profile||"",100);
    if(!activeProfile||activeProfile.toUpperCase()==="EXPIRED"||activeProfile.toUpperCase()==="EXPIRED-PROFILE")throw new Error("Customer package profile is missing or invalid.");
    const comment=buildExpirationComment(customer?.full_name||"",customer?.phone||routerUser?.phone||"",paidUntil,clean(customer?.remarks||routerUser?.comment||"",1000));
    await mikrotikService.updateSecret(username,{password:customer?.password||routerUser?.password||"",profile:activeProfile,comment,disabled:false},SLOW_ROUTER_TIMEOUTS);
    await mikrotikService.kickActiveUser(username,SLOW_ROUTER_TIMEOUTS);
    await db.query("UPDATE customers SET expiration_date=$1,status='active',billing_status='paid',last_paid_at=NOW(),paid_until=$1,provisioning_status='provisioned',left_at=NULL,left_reason=NULL,left_note=NULL,fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL,fup_manual_forced=FALSE,fup_cycle_bytes=0,fup_cycle_start=NULL,updated_at=NOW() WHERE LOWER(username)=LOWER($2)",[paidUntil,username]);
    await db.query("UPDATE pppoe_users SET profile=$1,expiry_date=$2,status='active',disabled=FALSE,comment=$3,billing_status='paid',last_paid_at=NOW(),paid_until=$2,synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($4)",[activeProfile,paidUntil,comment,username]);
    const paidAmount=Number(customer?.monthly_bill||routerUser?.price||0);
    const paidTrxId="CASH-"+Date.now()+"-"+(customer?.id||username);
    const paidPhone=clean(customer?.phone||routerUser?.phone||"",40);
    // Record the payment like renew() does: without this row the renewal
    // never appears in Customer 360's Record of Payment.
    await db.query("INSERT INTO transactions(tenant_id,channel,trx_id,amount,status,matched_username,sender_phone,used,claim_flow) VALUES($5,'cash',$1,$2,'PAID',$3,$4,TRUE,'pppoe')",[paidTrxId,paidAmount,username,paidPhone,Number(customer?.tenant_id||req.tenantId)]);void require("../services/invoiceService").issueInvoiceSafe({tenantId:customer?.tenant_id,customer,amount:paidAmount,paidAmount,sourceType:"transaction",sourceId:paidTrxId});void (()=>{const gl=require("../services/glService");return gl.postSafely(gl.paymentEntry({tenantId:customer?.tenant_id,sourceId:"trx:"+paidTrxId,amount:paidAmount,channel:"cash"}));})();
    const paidCustomer=customer||{id:null,package_name:routerUser?.profile||activeProfile};
    if(paidCustomer.id){await recordChurn(req,{customerId:paidCustomer.id,username,oldStatus:customer?.status,newStatus:"active",reason:"payment"});await stampWinbackReactivation(paidCustomer.id);} if(paidCustomer.id)await logAuditAction({customerId:paidCustomer.id,adminId:getAdminId(req),action:"RENEW",details:{message:"Bill marked as paid; restored package profile and reset active session",paidUntil,package:paidCustomer.package_name,profile:activeProfile,amount:paidAmount,method:"cash",trxId:paidTrxId},ipAddress:getIpAddress(req)});
    const companyName=await require("../services/tenantBrand").getTenantCompanyName();
    const pdfNotify=await require("../services/invoicePdfNotification").sendInvoicePdfNotification({customer:customer||null,transaction:{trx_id:paidTrxId,channel:"cash",amount:paidAmount,status:"PAID",created_at:new Date()},event:"payment",req});
    const pdfSuffix=require("../services/invoicePdfNotification").pdfLinkSuffix(pdfNotify);
    require("../services/notificationDispatcher").dispatchNotification({userType:"pppoe",event:"payment",customer:customer||routerUser,to:paidCustomer.phone||routerUser?.phone||paidCustomer.mobile||paidCustomer.account_phone||paidCustomer.mobile_number||paidCustomer.contact_no,username,message:"Your "+companyName+" bill is marked paid. Service active until "+paidUntil+"."+pdfSuffix,variables:{name:paidCustomer.full_name||paidCustomer.fullName||username,username,amount:paidCustomer.monthly_bill,gateway:"manual collection",new_expiry_date:paidUntil}});
    return res.json({success:true,username,paidUntil,profile:activeProfile,message:`Bill marked as paid. Package profile restored until ${paidUntil}; active session reset.`});
  }catch(error){return errorResponse(res,error);}
}
async function renew(req,res){
  const username=clean(req.body?.username,100);
  if(!username)return res.status(400).json({success:false,message:"Username is required."});
  try{
    churnTenantId(req);
    const customerResult=await db.query("SELECT * FROM customers WHERE LOWER(username)=LOWER($1) LIMIT 1",[username]);
    const pppoeResult=await db.query("SELECT * FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[username]);
    const customer=customerResult.rows[0]||null, routerUser=pppoeResult.rows[0]||null;
    if(!customer&&!routerUser)return res.status(404).json({success:false,message:"Customer not found."});
    const currentExp=normalizeDate(customer?.expiration_date||routerUser?.expiry_date);
    const packageProfileResult=customer?.package_name
      ? await db.query("SELECT profile_name,duration_months FROM packages WHERE LOWER(plan_name)=LOWER($1) LIMIT 1",[customer.package_name])
      : {rows:[]};
    const newExpDate=nextBillingExpiryDate(currentExp,customer?.billing_cycle,customer?.billing_duration_days,packageProfileResult.rows[0]?.duration_months ?? 1);
    const phone=clean(customer?.phone||routerUser?.phone||"",40),fullName=clean(customer?.full_name||"",200);
    const comment=buildExpirationComment(fullName,phone,newExpDate,clean(customer?.remarks||"",1000));
    const activeProfile=clean(packageProfileResult.rows[0]?.profile_name||customer?.profile||routerUser?.profile||"",100);
    if(!activeProfile||activeProfile.toUpperCase()==="EXPIRED"||activeProfile.toUpperCase()==="EXPIRED-PROFILE")throw new Error("Customer package profile is missing or invalid.");
    await mikrotikService.updateSecret(username,{password:customer?.password||routerUser?.password||"",profile:activeProfile,comment,disabled:false},SLOW_ROUTER_TIMEOUTS);
    await mikrotikService.kickActiveUser(username,SLOW_ROUTER_TIMEOUTS);
    await db.query("UPDATE customers SET expiration_date=$1,status='active',billing_status='paid',last_paid_at=NOW(),paid_until=$1,provisioning_status='provisioned',left_at=NULL,left_reason=NULL,left_note=NULL,fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL,fup_manual_forced=FALSE,fup_cycle_bytes=0,fup_cycle_start=NULL,updated_at=NOW() WHERE LOWER(username)=LOWER($2)",[newExpDate,username]);
    await db.query("UPDATE pppoe_users SET profile=$1,expiry_date=$2,status='active',disabled=FALSE,comment=$3,billing_status='paid',last_paid_at=NOW(),paid_until=$2,synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($4)",[activeProfile,newExpDate,comment,username]);
    const paidAmount=Number(customer?.monthly_bill||routerUser?.price||0);
    const trxId="CASH-"+Date.now()+"-"+(customer?.id||username);
    await db.query("INSERT INTO transactions(tenant_id,channel,trx_id,amount,status,matched_username,sender_phone,used,claim_flow) VALUES($5,'cash',$1,$2,'PAID',$3,$4,TRUE,'pppoe')",[trxId,paidAmount,username,phone,Number(customer?.tenant_id||req.tenantId)]);void require("../services/invoiceService").issueInvoiceSafe({tenantId:customer?.tenant_id,customer,amount:paidAmount,paidAmount,sourceType:"transaction",sourceId:trxId});void (()=>{const gl=require("../services/glService");return gl.postSafely(gl.paymentEntry({tenantId:customer?.tenant_id,sourceId:"trx:"+trxId,amount:paidAmount,channel:"cash"}));})();
    if(customer?.id){await recordChurn(req,{customerId:customer.id,username,oldStatus:customer.status,newStatus:"active",reason:"payment"});await stampWinbackReactivation(customer.id);}
    await logAuditAction({customerId:customer?.id,adminId:getAdminId(req),action:"RENEW",details:{message:`Received ৳${paidAmount.toFixed(2)} via cash (TrxID: ${trxId}). Extended validity to ${newExpDate}`,amount:paidAmount,method:"cash",trxId,newExpiration:newExpDate},ipAddress:getIpAddress(req)});
    const companyName=await require("../services/tenantBrand").getTenantCompanyName();
    const pdfNotify=await require("../services/invoicePdfNotification").sendInvoicePdfNotification({customer:customer||null,transaction:{trx_id:trxId,channel:"cash",amount:paidAmount,status:"PAID",created_at:new Date()},event:"renewal",req});
    const pdfSuffix=require("../services/invoicePdfNotification").pdfLinkSuffix(pdfNotify);
    const notificationDispatch=require("../services/notificationDispatcher").dispatchNotification({userType:"pppoe",event:"renewal",customer:customer||routerUser,to:customer?.whatsapp_phone||customer?.whatsapp||customer?.phone||customer?.mobile||customer?.account_phone||customer?.mobile_number||customer?.contact_no||routerUser?.whatsapp_phone||routerUser?.whatsapp||routerUser?.phone||routerUser?.mobile||routerUser?.account_phone||routerUser?.mobile_number||routerUser?.contact_no||phone,username,message:"Your "+companyName+" service renewal is complete. New expiry: "+newExpDate+"."+pdfSuffix,variables:{name:fullName||username,username,amount:paidAmount,gateway:"cash",trx_id:trxId,new_expiry_date:newExpDate}});notificationDispatch.task.then(result=>{if(!result?.success)console.error("[Manual Renewal] All Customer notification delivery failed:",JSON.stringify({username,results:result?.results||[],error:result?.error||null}));else console.info("[Manual Renewal] All Customer notification result:",JSON.stringify({username,results:result?.results||[]}));});
    return res.json({success:true,username,newExpDate,message:`User ${username} renewed until ${newExpDate}`});
  }catch(error){return errorResponse(res,error);}
}
async function removeCustomer(req,res){
  // When the client provides a username, it is the authoritative identity.
  // Never resolve a numeric pppoe_users.id against customers.id: those sequences
  // are independent, and that collision could delete a different panel customer.
  const requestedUsername=clean(req.body?.username,100);
  const target=requestedUsername||clean(req.params?.id||req.body?.id||req.body?.username,100);
  if(!target)return res.status(400).json({success:false,message:"Customer identifier is required"});

  let username=null;
  let customerId=null;
  let previousStatus=null;
  let routerCleanup={terminatedSessions:0,removed:false};

  try{
    churnTenantId(req);
    // Username is the durable join key across customers and pppoe_users.
    const customerResult=requestedUsername
      ? await db.query("SELECT id,username,status FROM customers WHERE LOWER(username)=LOWER($1) AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) LIMIT 1",[requestedUsername,tenantPopIds(req)])
      : await db.query("SELECT id,username,status FROM customers WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1",[target,tenantPopIds(req)]);
    if(customerResult.rows.length){
      customerId=customerResult.rows[0].id;
      previousStatus=customerResult.rows[0].status||null;
      username=clean(customerResult.rows[0].username,100)||null;
    }else{
      const pppoeResult=requestedUsername
        ? await db.query("SELECT id,username FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[requestedUsername])
        : await db.query("SELECT id,username FROM pppoe_users WHERE id::text=$1 OR LOWER(username)=LOWER($1) LIMIT 1",[target]);
      if(pppoeResult.rows.length){
        username=clean(pppoeResult.rows[0].username,100)||null;
        const linkedCustomer=await db.query(
          "SELECT id,username,status FROM customers WHERE LOWER(username)=LOWER($1) AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) LIMIT 1",
          [username,tenantPopIds(req)]
        );
        if(linkedCustomer.rows.length){
          customerId=linkedCustomer.rows[0].id;
          previousStatus=linkedCustomer.rows[0].status||null;
          username=clean(linkedCustomer.rows[0].username,100)||username;
        }
      }else{
        // Last-resort username fallback: deletion must not be blocked merely
        // because the identifier exists in neither lookup table.
        username=target;
      }
    }

    if(!username)username=target;
    if(customerId){
      const ledger=await db.query("SELECT 1 FROM customer_wallet_transactions WHERE tenant_id=$1 AND customer_id=$2 LIMIT 1",[churnTenantId(req),customerId]);
      if(ledger.rows.length)return res.status(409).json({success:false,message:"Customer has wallet history. Suspend or mark the account left instead of deleting it."});
    }

    // RouterOS deletion must be confirmed (or the secret verified absent)
    // before removing the database record. On connection/API failure, preserve
    // the customer row so the UI cannot report a false successful deletion.
    try{
      routerCleanup=await mikrotikService.removeCustomer(username);
    }catch(routerErr){
      console.error("[MikroTik Safe Delete] Router cleanup was not confirmed:",routerErr?.message||routerErr);
      return res.status(503).json({
        success:false,
        code:"MIKROTIK_DELETE_UNCONFIRMED",
        message:"MikroTik deletion could not be verified. The customer was not deleted from PostgreSQL; please retry when the router is reachable."
      });
    }

    // Legacy disk files behind a stale /uploads/... URL are collected
    // inside the transaction (before the customer row is gone) and
    // unlinked best-effort after it commits. Media rows stored in
    // PostgreSQL disappear with the customer row via ON DELETE CASCADE.
    let legacyIdentityPaths = [];
    await db.withTransaction(async(client)=>{
      // Financial and support history is retained. Invoices and audit rows
      // use ON DELETE SET NULL; never delete their history or invoice lines.
      // The tenant was validated before any router or database mutation.
      if(customerId){
        // Usage rows are keyed by customer_id, which is NOT NULL. The live
        // database still carries ON DELETE SET NULL on these FKs (schema.sql
        // says CASCADE, but live drifted), so deleting the customer row
        // without removing these rows first fails with a not-null violation.
        // Delete them explicitly so the delete never depends on the FK
        // action alone; the CASCADE migration is the second layer.
        await client.query("DELETE FROM customer_usage_counters WHERE customer_id=$1",[customerId]);
        await client.query("DELETE FROM customer_usage_daily WHERE customer_id=$1",[customerId]);
      }
      if(customerId){
        const mediaUrls = await client.query("SELECT photo_url, nid_front_url, nid_back_url FROM customers WHERE id=$1 LIMIT 1",[customerId]);
        const mediaRow = mediaUrls.rows[0] || {};
        for(const column of Object.values(IDENTITY_PHOTO_SLOTS)){
          const mediaUrl = String(mediaRow[column] || "");
          if(isCustomerPhotoUrl(mediaUrl)) legacyIdentityPaths.push(path.join(IDENTITY_PHOTO_DIR, path.basename(mediaUrl)));
        }
      }
      await client.query("DELETE FROM pppoe_users WHERE LOWER(username)=LOWER($1)",[username]);
      await client.query("DELETE FROM customers WHERE LOWER(username)=LOWER($1)",[username]);

      await client.query(
        "INSERT INTO customer_deletion_tombstones(username,customer_id,deleted_at) VALUES(LOWER($1),$2,NOW()) ON CONFLICT(tenant_id, username) DO UPDATE SET customer_id=EXCLUDED.customer_id,deleted_at=NOW()",
        [username,customerId]
      );
    });

    await recordChurn(req,{customerId,username,oldStatus:previousStatus,newStatus:"deleted",reason:"admin_delete"});
    for (const legacyPath of legacyIdentityPaths) await fs.promises.unlink(legacyPath).catch(() => {});

    return res.json({
      success:true,
      message:"Customer completely removed from system",
      username,
      customerId:customerId||null,
      terminatedSessions:routerCleanup?.terminatedSessions||0
    });
  }catch(error){
    console.error("[CUSTOMER DELETE] Unconditional deletion failed:",error);
    return errorResponse(res,error);
  }
}
async function updateCustomer(req,res){try{churnTenantId(req);}catch(error){return errorResponse(res,error);}
  const body=req.body||{},id=clean(req.tenantCustomer?.id??(req.params.id||body.id||body.username),100);
  const role=req.auth?.role;
  const isReseller=role==='reseller';
  const hasPopAssignment=Object.prototype.hasOwnProperty.call(body,'pop_id');
  if(isReseller&&hasPopAssignment)return res.status(403).json({success:false,message:'Resellers cannot change a customer POP assignment.'});
  if(hasPopAssignment&&!['super_admin','tenant_admin','admin'].includes(role))return res.status(403).json({success:false,message:'Only administrators can change customer POP assignments.'});
  const requestedPopId=hasPopAssignment?parseRequestedPopId(body.pop_id):null;
  if(requestedPopId?.invalid)return res.status(400).json({success:false,message:'A valid positive integer POP ID is required.'});
  if(!id)return res.status(400).json({success:false,message:"Customer ID or username is required."});
  try{
    const companyName=await require("../services/tenantBrand").getTenantCompanyName();
    const selectedUsername=clean(body.username,100);
    let current;
    if(selectedUsername && selectedUsername.toLowerCase()===id.toLowerCase()){
      // The Online Customer editor sends the PPPoE username as both the route
      // key and identity, so never let a numeric RouterOS username collide with
      // another customer's numeric database ID.
      current=await db.query("SELECT * FROM customers WHERE LOWER(username)=LOWER($1) AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) LIMIT 1",[selectedUsername,tenantPopIds(req)]);
    }else{
      // Keep backwards compatibility for other panel screens that still submit
      // a database ID rather than the PPPoE username.
      current=await db.query("SELECT * FROM customers WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1",[id,tenantPopIds(req)]);
    }
    // Online Customer rows may exist only in MikroTik. When an admin edits one,
    // import its edited identity into billing first instead of returning 404 or
    // accidentally matching an unrelated customer by numeric RouterOS ID.
    if(!current.rows.length){
      const username=clean(body.username||id,100);
      if(username.toLowerCase()!==id.toLowerCase())return res.status(409).json({success:false,message:"Change the PPPoE username only after the original customer has been imported into billing."});

      // An admin deletion is authoritative. RouterOS presence alone must never
      // recreate a billing customer through the edit/import fallback.
      const deleted=await db.query(
        "SELECT 1 FROM customer_deletion_tombstones WHERE LOWER(username)=LOWER($1) LIMIT 1",
        [username]
      );
      if(deleted.rows.length){
        return res.status(410).json({
          success:false,
          code:"CUSTOMER_ADMIN_DELETED",
          message:"This PPPoE username was explicitly deleted by an administrator. It cannot be auto-imported; create a new customer intentionally to restore it."
        });
      }

      let secret=null;
      try{secret=await mikrotikService.getPppoeSecret(username,SLOW_ROUTER_TIMEOUTS);}catch(error){return res.status(404).json({success:false,message:"This customer is not in Billing Panel and MikroTik could not be read: "+(error.message||"router lookup failed")});}
      if(!secret)return res.status(404).json({success:false,message:"Customer not found in Billing Panel or MikroTik."});
      const fullName=clean(body.fullName||body.name||"",200),phone=clean(body.phone,40);
      const connectionDate=normalizeDate(body.activationDate||body.activation_date||body.connectionDate||body.connection_date)||bangladeshToday();
      const expirationDate=normalizeDate(body.expirationDate||body.expiration_date)||bangladeshToday();
      const requestedProfile=clean(body.packageProfile||body.profile||secret.profile,120);
      const packageName=clean(body.package||body.packageName||requestedProfile,120);
      if(!fullName||!phone||!requestedProfile||!clean(body.password||secret.password,255)){
        return res.status(400).json({success:false,message:"Name, phone, password, and a configured package/profile are required to import this MikroTik customer into Billing Panel."});
      }
      const packageDefinition=await resolvePackageDefinition(requestedProfile,packageName);
      if(!packageDefinition)return res.status(400).json({success:false,message:"Selected MikroTik profile is not mapped to a Billing Panel package. Configure the package/profile first."});
      const duplicate=await db.query("SELECT id,username FROM customers WHERE phone=$1 LIMIT 1",[phone]);
      if(duplicate.rows.length)return res.status(409).json({success:false,message:"This phone number is already assigned to Billing Panel customer "+duplicate.rows[0].username+"."});
      const imported=await db.query(`INSERT INTO customers
        (full_name,phone,connection_date,username,password,package_name,profile,monthly_bill,installation_address,area_zone,fiber_box,onu_mac,remarks,expiration_date,provisioning_status,status,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'provisioned',$15,NOW(),NOW())
        ON CONFLICT (tenant_id, username) DO NOTHING RETURNING id`,
        [fullName,phone,connectionDate,username,clean(body.password||secret.password,255),packageDefinition.name,packageDefinition.profileName||requestedProfile,packageDefinition.price,clean(body.installationAddress||body.address,1000)||null,clean(body.areaZone||body.area_zone,150)||null,clean(body.fiberBox||body.distributionBox,150)||null,null,clean(body.remarks||body.note,1000)||null,expirationDate,dateStatus(expirationDate)]);
      current=await db.query("SELECT * FROM customers WHERE LOWER(username)=LOWER($1) LIMIT 1",[username]);
      if(!current.rows.length)return res.status(409).json({success:false,message:"Could not create the Billing Panel record for this MikroTik customer. Check for a duplicate username or database constraint."});
    }
    const row=current.rows[0],username=clean(body.username||row.username,100);
    const hasBodyKey=(key)=>Object.prototype.hasOwnProperty.call(body,key);
    // A field that was sent empty is an explicit edit, never a silent
    // fallback to the stored value: required fields reject, optional
    // fields clear. Only absent keys keep the stored value.
    if((hasBodyKey("fullName")||hasBodyKey("name"))&&!clean(body.fullName||body.name,200))return res.status(400).json({success:false,message:"Full name is required."});
    if(hasBodyKey("phone")&&!clean(body.phone,40))return res.status(400).json({success:false,message:"Phone number is required."});
    if(hasBodyKey("phone")&&clean(body.phone,40)&&!normalizeVerificationPhone(body.phone))return res.status(400).json({success:false,message:"Enter a valid Bangladesh mobile number (01XXXXXXXXX)."});
    const fullName=clean(body.fullName||body.name||row.full_name,200),phone=clean(body.phone||row.phone,40);
    let nextPopId=row.pop_id;
    if(hasPopAssignment&&requestedPopId===null){
      nextPopId=null;
    }else if(hasPopAssignment){
      const targetPop=await db.query("SELECT id,status FROM pops WHERE id=$1 LIMIT 1",[requestedPopId]);
      if(!targetPop.rows.length)return res.status(400).json({success:false,message:'Selected POP does not exist.'});
      if(String(targetPop.rows[0].status).toLowerCase()!=='active')return res.status(400).json({success:false,message:'An inactive POP cannot be assigned to a customer.'});
      nextPopId=targetPop.rows[0].id;
    }
    const connectionDate=normalizeDate(body.activationDate||body.activation_date||body.connectionDate||body.connection_date)||normalizeDate(row.connection_date);
    const activationDateKey=["activationDate","activation_date","connectionDate","connection_date"].find(key=>Object.prototype.hasOwnProperty.call(body,key));
    if(activationDateKey&&String(body[activationDateKey]||"").trim()&&!validDateOnly(body[activationDateKey])){
      return res.status(400).json({success:false,message:"Activation date must be a valid DD/MM/YYYY date (or legacy YYYY-MM-DD)."});
    }
    const hasOwn=(key)=>Object.prototype.hasOwnProperty.call(body,key);
    const emailRaw=hasOwn("email")?clean(body.email,254):clean(row.email,254);
    if(emailRaw&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw))return res.status(400).json({success:false,message:"Enter a valid customer email address."});
    const whatsappRaw=hasOwn("whatsappPhone")?clean(body.whatsappPhone,40):hasOwn("whatsapp_phone")?clean(body.whatsapp_phone,40):clean(row.whatsapp_phone,40);
    const whatsappDigits=whatsappRaw.replace(/[^0-9]/g,"");
    let whatsappPhone=whatsappDigits?(/^(?:8801[3-9]\d{8}|01[3-9]\d{8})$/.test(whatsappDigits)?whatsappDigits:""):null;
    // No WhatsApp number stored or sent: the primary phone is the contact.
    if(!whatsappPhone){const fallbackPhone=formatBdPhoneNumber(phone);whatsappPhone=fallbackPhone==="—"?null:fallbackPhone;}
    const telegramRaw=hasOwn("telegramLink")?clean(body.telegramLink,255):hasOwn("telegram_link")?clean(body.telegram_link,255):clean(row.telegram_link,255);
    const facebookRaw=hasOwn("facebookLink")?clean(body.facebookLink,500):hasOwn("facebook_link")?clean(body.facebook_link,500):clean(row.facebook_link,500);
    const safeContactLink=(value,kind)=>{if(!value)return null;const v=String(value).trim();if(kind==="telegram"&&/^@[A-Za-z0-9_]{5,32}$/.test(v))return v;if(kind==="telegram"&&/^t\.me\/[A-Za-z0-9_]{5,32}\/?$/i.test(v))return "https://"+v;if(!/^https:\/\//i.test(v))return null;try{const u=new URL(v);const host=u.hostname.toLowerCase();if(kind==="telegram"&&!["t.me","www.t.me","telegram.me","www.telegram.me"].includes(host))return null;if(kind==="facebook"&&!["facebook.com","www.facebook.com","m.facebook.com","fb.me","www.messenger.com","messenger.com"].includes(host))return null;return u.toString();}catch(_){return null;}};
    const telegramLink=safeContactLink(telegramRaw,"telegram"),facebookLink=safeContactLink(facebookRaw,"facebook");
    if(telegramRaw&&!telegramLink)return res.status(400).json({success:false,message:"Telegram must be an @username or a valid t.me link."});
    if(facebookRaw&&!facebookLink)return res.status(400).json({success:false,message:"Facebook must be a valid HTTPS Facebook/Messenger link."});
    const alternativePhone=(hasOwn("alternativePhone")||hasOwn("alternative_phone"))?clean(body.alternativePhone??body.alternative_phone,40):clean(row.alternative_phone,40);
    const billingDateKey=["billing_expiry_date","next_billing_date","expirationDate","expiration_date"].find(hasOwn);
    const rawBillingDate=billingDateKey?body[billingDateKey]:row.expiration_date;
    if(["billing_expiry_date","next_billing_date"].includes(billingDateKey)&&!String(rawBillingDate||"").trim())return res.status(400).json({success:false,message:"Billing expiry date is required."});
    if(billingDateKey&&String(rawBillingDate||"").trim()&&!validDateOnly(rawBillingDate))return res.status(400).json({success:false,message:"Billing expiry date must be a valid DD/MM/YYYY date (or legacy YYYY-MM-DD)."});
    const expirationDate=normalizeDate(rawBillingDate)||normalizeDate(row.expiration_date)||bangladeshToday();
    const cycleRaw=body.billing_cycle??body.billingCycle??row.billing_cycle??"monthly";
    const billingCycle=String(cycleRaw||"monthly").trim().toLowerCase().replace(/[ -]+/g,"_");
    if(!["monthly","15_days","30_days","custom_days"].includes(billingCycle))return res.status(400).json({success:false,message:"Billing cycle must be Monthly, 15 Days, 30 Days, or Custom Days."});
    const durationRaw=body.billing_duration_days??body.billingDurationDays??row.billing_duration_days;
    const billingDurationDays=billingCycle==="custom_days"?Number.parseInt(durationRaw,10):null;
    if(billingCycle==="custom_days"&&(!Number.isInteger(billingDurationDays)||billingDurationDays<1||billingDurationDays>3650))return res.status(400).json({success:false,message:"Custom billing duration must be between 1 and 3650 days."});
    const manualBillingOverride=["billing_expiry_date","next_billing_date","billing_cycle","billingCycle","billing_duration_days","billingDurationDays","billing_expiry_override"].some(hasOwn);
    const billingExpiryOverride=hasOwn("billing_expiry_override")?["true","1","yes","on"].includes(String(body.billing_expiry_override).toLowerCase()):manualBillingOverride?true:Boolean(row.billing_expiry_override);
    const requestedProfile=clean(body.profile||body.packageProfile||row.profile,120),packageName=clean(body.package||body.packageName||row.package_name||requestedProfile,120);
    const packageDefinition=await resolvePackageDefinition(requestedProfile,packageName);
    if(!packageDefinition)return res.status(400).json({success:false,message:"Selected package/profile is not configured in the billing package table."});
    const profileName=packageDefinition.profileName||requestedProfile,password=clean(body.password||row.password,255);
    const requestedAccountStatus=String(body.accountStatus||"").trim().toLowerCase();
    if(requestedAccountStatus&&!["active","suspended","expired","left"].includes(requestedAccountStatus))return res.status(400).json({success:false,message:"Account status must be Active, Suspended, Expired, or Left."});
    const leftReason=churnService.normalizeLeftReason(body.leftReason||body.left_reason);
    const leftNote=clean(body.leftNote||body.left_note,500);
    const leftError=churnService.validateLeftTransition(row.status,requestedAccountStatus,leftReason);
    if(leftError)return res.status(400).json({success:false,code:"LEFT_REASON_REQUIRED",message:leftError});
    if(requestedAccountStatus==="expired"&&dateStatus(expirationDate)!=="expired")return res.status(400).json({success:false,message:"An account can be marked Expired only when its expiry date is today or earlier."});
    if(requestedAccountStatus==="active"&&dateStatus(expirationDate)==="expired")return res.status(409).json({success:false,message:"This expiry date is in the past. Update the expiry date before reactivating the account."});
    const disabled=requestedAccountStatus?["suspended","left"].includes(requestedAccountStatus):body.disabled===undefined?["inactive","suspended","left"].includes(String(row.status||"").toLowerCase()):["true","yes","1"].includes(String(body.disabled).toLowerCase());
    const billingStatus=String(body.billingStatus||body.billing_status||row.billing_status||"unpaid").toLowerCase()==="paid"?"paid":"unpaid";
    const address=(hasOwn("installationAddress")||hasOwn("address"))?clean(body.installationAddress??body.address,1000):clean(row.installation_address,1000);
    let nextZoneId=row.zone_id??null;
    let resolvedZoneName="";
    if(hasOwn("zone_id")||hasOwn("zoneId")){
      const rawZone=body.zone_id!==undefined?body.zone_id:body.zoneId;
      if(rawZone===null||String(rawZone).trim()===""){
        nextZoneId=null;
      }else{
        const parsedZone=parseRequestedPopId(rawZone);
        if(parsedZone?.invalid||parsedZone===null)return res.status(400).json({success:false,message:"A valid positive integer Zone ID is required."});
        const tenantContext=require("../services/tenantContext");
        const effectiveTenantId=tenantContext.parseValidTenantId(churnTenantId(req));
        if(!effectiveTenantId)return res.status(403).json({success:false,message:"Tenant context is required."});
        const zRes=await db.query("SELECT id,name FROM public.zones WHERE id=$1 AND tenant_id=$2 LIMIT 1",[parsedZone,effectiveTenantId]);
        if(!zRes.rows.length)return res.status(400).json({success:false,message:"Selected Zone / Area does not exist."});
        nextZoneId=zRes.rows[0].id;
        resolvedZoneName=String(zRes.rows[0].name||"");
      }
    }
    const areaZone=(hasOwn("zone_id")||hasOwn("zoneId"))?(resolvedZoneName||null):((hasOwn("areaZone")||hasOwn("area_zone"))?clean(body.areaZone??body.area_zone,150):clean(row.area_zone,150));
    let nextSubZoneId=(hasOwn("zone_id")||hasOwn("zoneId"))&&nextZoneId!==(row.zone_id??null)?null:(row.sub_zone_id??null);
    let subZone=(hasOwn("subZone")||hasOwn("sub_zone"))?clean(body.subZone??body.sub_zone,150)||null:(row.sub_zone||null);
    if(hasOwn("sub_zone_id")||hasOwn("subZoneId")){
      const rawSz=body.sub_zone_id!==undefined?body.sub_zone_id:body.subZoneId;
      if(rawSz===null||String(rawSz).trim()===""){
        nextSubZoneId=null;
        if(!hasOwn("subZone")&&!hasOwn("sub_zone"))subZone=null;
      }else{
        if(!nextZoneId)return res.status(400).json({success:false,message:"Select a Zone before assigning a Sub-Zone."});
        const parsedSz=parseRequestedPopId(rawSz);
        if(parsedSz?.invalid||parsedSz===null)return res.status(400).json({success:false,message:"A valid positive integer Sub-Zone ID is required."});
        const tenantContext=require("../services/tenantContext");
        const effectiveTenantId=tenantContext.parseValidTenantId(churnTenantId(req));
        if(!effectiveTenantId)return res.status(403).json({success:false,message:"Tenant context is required."});
        const szRes=await db.query("SELECT id,name FROM public.sub_zones WHERE id=$1 AND zone_id=$2 AND tenant_id=$3 LIMIT 1",[parsedSz,nextZoneId,effectiveTenantId]);
        if(!szRes.rows.length)return res.status(400).json({success:false,message:"Selected Sub-Zone does not belong to the selected Zone."});
        nextSubZoneId=szRes.rows[0].id;
        subZone=String(szRes.rows[0].name||"");
      }
    }
    const nid=hasOwn("nid")?clean(body.nid,100):clean(row.nid,100);
    // Router remote access fields live in Edit Info (Customer 360 top
    // buttons only open/create links). Validate exactly like the
    // router-remote settings endpoint; absent keys keep stored values.
    let routerRemotePort=row.router_remote_port==null?null:Number(row.router_remote_port);
    if(hasOwn("router_remote_port")||hasOwn("routerRemotePort")){
      const rawPort=body.router_remote_port??body.routerRemotePort;
      if(rawPort===null||String(rawPort).trim()==="")routerRemotePort=null;
      else if(!Number.isInteger(Number(rawPort))||Number(rawPort)<1||Number(rawPort)>65535)return res.status(400).json({success:false,message:"Router remote port must be a whole number between 1 and 65535."});
      else routerRemotePort=Number(rawPort);
    }
    let routerRemoteProtocol=clean(row.router_remote_protocol,10).toLowerCase()||"http";
    if(hasOwn("router_remote_protocol")||hasOwn("routerRemoteProtocol")){
      routerRemoteProtocol=clean(body.router_remote_protocol??body.routerRemoteProtocol,10).toLowerCase()||"http";
      if(!["http","https"].includes(routerRemoteProtocol))return res.status(400).json({success:false,message:"Router remote protocol must be http or https."});
    }
    const routerBrand=(hasOwn("router_brand")||hasOwn("routerBrand"))?clean(body.router_brand??body.routerBrand,80):clean(row.router_brand,80);
    const updateLatitude=parseCoordinate(body.latitude,-90,90),updateLongitude=parseCoordinate(body.longitude,-180,180),updateLocationUrl=parseLocationUrl(body.locationUrl??body.location_url);
    if(updateLatitude.invalid||updateLongitude.invalid)return res.status(400).json({success:false,message:"Enter a valid location (latitude -90 to 90, longitude -180 to 180)."});
    if(updateLocationUrl.invalid)return res.status(400).json({success:false,message:"Enter a valid Google Maps link."});
    const latitude=updateLatitude.present?updateLatitude.value:(row.latitude==null?null:Number(row.latitude));
    const longitude=updateLongitude.present?updateLongitude.value:(row.longitude==null?null:Number(row.longitude));
    const locationUrl=updateLocationUrl.present?updateLocationUrl.value:(row.location_url||null);
    const distributionBox=(hasOwn("distributionBox")||hasOwn("distribution_box")||hasOwn("fiberBox"))?clean(body.distributionBox??body.distribution_box??body.fiberBox,150):clean(row.distribution_box||row.fiber_box,150);
    const routerMac=hasOwn("routerMac")?clean(body.routerMac,100):clean(row.router_mac,100);
    const remoteAddressInput=String(body.remoteAddress??body.remote_address??"").trim();
    if((hasOwn("remoteAddress")||hasOwn("remote_address"))&&remoteAddressInput){
      const octets=remoteAddressInput.split(".");
      if(octets.length!==4||!octets.every(part=>/^\d{1,3}$/.test(part)&&Number(part)<=255))return res.status(400).json({success:false,message:"Static IP must be a valid IPv4 address."});
    }
    const remoteAddress=(hasOwn("remoteAddress")||hasOwn("remote_address"))?clean(remoteAddressInput,100):clean(row.remote_address,100);
    const onuSerial=(hasOwn("onuSerial")||hasOwn("onu_serial"))?clean(body.onuSerial??body.onu_serial,150):clean(row.onu_serial,150);
    const fiberDropCore=(hasOwn("fiberDropCore")||hasOwn("fiber_drop_core"))?clean(body.fiberDropCore??body.fiber_drop_core,80):clean(row.fiber_drop_core,80);
    const remarks=(hasOwn("remarks")||hasOwn("note"))?clean(body.remarks??body.note,1000):clean(row.remarks,1000);
    const usernameChanged=String(row.username).toLowerCase()!==username.toLowerCase(),packageChanged=String(row.profile||"").toLowerCase()!==profileName.toLowerCase();
    const duplicate=await db.query("SELECT id FROM customers WHERE id<>$1 AND (LOWER(username)=LOWER($2) OR phone=$3) LIMIT 1",[row.id,username,phone]);
    if(duplicate.rows.length)return res.status(409).json({success:false,message:"Another customer already uses this username or phone number."});
    const updatePhoneMatch=await findCustomerByPhone(db,phone,row.id);
    if(updatePhoneMatch){
      if(isReseller && (!Array.isArray(req.tenantScope?.popIds) || !req.tenantScope.popIds.map(Number).includes(Number(updatePhoneMatch.pop_id)))){
        return res.status(409).json({success:false,message:"This phone number or username is already registered."});
      }
      return res.status(409).json({success:false,message:"This phone number already belongs to an existing customer ("+(updatePhoneMatch.full_name||updatePhoneMatch.username)+", "+updatePhoneMatch.username+")."});
    }
    const comment=buildExpirationComment(fullName,phone,expirationDate,remarks),expired=dateStatus(expirationDate)==="expired",previousUsername=clean(row.username,100);
    const nextBillingStatus=expired?"unpaid":billingStatus;
    // Migration overrides preserve the chosen date without automatically moving a
    // previously enabled subscriber to the EXPIRED profile or disabling their line.
    const preservePastDueConnection=manualBillingOverride&&billingExpiryOverride;
    const effectiveDisabled=preservePastDueConnection?disabled:(expired||disabled);
    const routerProfile=requestedAccountStatus==="left"?clean(process.env.EXPIRED_PROFILE_NAME||"EXPIRED-PROFILE",100):preservePastDueConnection?profileName:effectiveProfile(profileName,expirationDate);
    const nextStatus=requestedAccountStatus==="left"?"left":expired?"expired":effectiveDisabled?(requestedAccountStatus==="suspended"?"suspended":"inactive"):"active";
    const effectiveRouterProfile=nextStatus==="active"&&!packageChanged
      ?require("../services/fupService").resolveRouterProfile(row,routerProfile)
      :routerProfile;
    // Mandatory contact verification: a changed phone/email needs a fresh
    // single-use token; unchanged values keep the stored stamp (NULL for
    // legacy customers is fine — editing them is not blocked).
    const newPhone880 = normalizeVerificationPhone(phone);
    const storedPhone880 = normalizeVerificationPhone(row.phone);
    const phoneChanged = newPhone880 !== storedPhone880;
    const newEmailLower = String(emailRaw || "").trim().toLowerCase();
    const storedEmailLower = String(row.email || "").trim().toLowerCase();
    const emailChanged = newEmailLower !== storedEmailLower;
    let phoneVerifiedAt = row.phone_verified_at || null;
    let emailVerifiedAt = row.email_verified_at || null;
    if (phoneChanged) {
      const ok = await consumeVerificationToken(db, { channel: "whatsapp", target: newPhone880, token: body.phoneVerificationToken });
      if (!ok) return res.status(400).json({ success: false, code: "VERIFICATION_REQUIRED", message: "Verify the phone number first. Send the WhatsApp code and enter it before saving." });
      phoneVerifiedAt = new Date();
    } else if (String(body.phoneVerificationToken || "").trim()) {
      // Verified inside the Edit Info flow for the unchanged number (the
      // legacy-customer case): consume the token and stamp, otherwise the
      // verification is silently lost and the customer stays Unverified in
      // Customer 360 and the Customer List. An invalid token is an error,
      // never silently ignored.
      const ok = await consumeVerificationToken(db, { channel: "whatsapp", target: newPhone880, token: body.phoneVerificationToken });
      if (!ok) return res.status(400).json({ success: false, code: "VERIFICATION_TOKEN_INVALID", message: "Invalid or expired phone verification token. Send a new code and try again." });
      phoneVerifiedAt = new Date();
    }
    if (emailChanged) {
      if (newEmailLower) {
        const ok = await consumeVerificationToken(db, { channel: "email", target: newEmailLower, token: body.emailVerificationToken });
        if (!ok) return res.status(400).json({ success: false, code: "VERIFICATION_REQUIRED", message: "Verify the email address first. Send the code and enter it before saving." });
        emailVerifiedAt = new Date();
      } else {
        emailVerifiedAt = null;
      }
    } else if (newEmailLower && String(body.emailVerificationToken || "").trim()) {
      const ok = await consumeVerificationToken(db, { channel: "email", target: newEmailLower, token: body.emailVerificationToken });
      if (!ok) return res.status(400).json({ success: false, code: "VERIFICATION_TOKEN_INVALID", message: "Invalid or expired email verification token. Send a new code and try again." });
      emailVerifiedAt = new Date();
    }
    const result=await db.query(`UPDATE customers SET full_name=$1,phone=$2,username=$3,password=$4,package_name=$5,profile=$6,monthly_bill=$7,installation_address=$8,area_zone=$9,fiber_box=$10,onu_mac=$11,remarks=$12,expiration_date=$13::date,alternative_phone=$14,olt_pon_port=$15,distribution_box=$16,onu_serial=$17,fiber_drop_core=$18,billing_status=$19::text,paid_until=CASE WHEN $19::text='paid' THEN $13::date ELSE NULL::date END,billing_cycle=$20,billing_duration_days=$21,billing_expiry_override=$22,provisioning_status='provisioned',status=$23::text,updated_at=NOW(),connection_date=COALESCE($25::date,connection_date),email=$26,whatsapp_phone=$27,telegram_link=$28,facebook_link=$29,remote_address=$30,pop_id=$31,phone_verified_at=$33,email_verified_at=$34,latitude=$35,longitude=$36,location_url=$37,left_at=CASE WHEN $23::text='left' THEN COALESCE(left_at,NOW()) ELSE NULL END,left_reason=CASE WHEN $23::text='left' THEN COALESCE($38,left_reason) ELSE NULL END,left_note=CASE WHEN $23::text='left' THEN COALESCE($39,left_note) ELSE NULL END,nid=$40,router_remote_port=$41,router_remote_protocol=$42,router_brand=$43,zone_id=$44,sub_zone=$45,sub_zone_id=$46 WHERE id=$24 AND ($32::boolean=FALSE OR EXISTS (SELECT 1 FROM pops WHERE id=$31 AND status='active')) RETURNING *`,[fullName,phone,username,password,packageDefinition.name,profileName,packageDefinition.price,address,areaZone,distributionBox,null,remarks,expirationDate,alternativePhone,null,distributionBox,onuSerial,fiberDropCore,nextBillingStatus,billingCycle,billingDurationDays,billingExpiryOverride,nextStatus,row.id,connectionDate||null,emailRaw||null,whatsappPhone,telegramLink,facebookLink,remoteAddress||null,nextPopId,hasPopAssignment,phoneVerifiedAt,emailVerifiedAt,latitude,longitude,locationUrl,leftReason||null,leftNote||null,nid||null,routerRemotePort,routerRemoteProtocol,routerBrand||null,nextZoneId,subZone,nextSubZoneId]);
    if(!result.rows.length)return res.status(409).json({success:false,message:'Customer or selected POP changed during the update. Reload and try again.'});
    if(usernameChanged)await db.query("DELETE FROM pppoe_users WHERE LOWER(username)=LOWER($1)",[previousUsername]);
    await db.query(`INSERT INTO pppoe_users (username,password,profile,service,disabled,comment,phone,router_id,expiry_date,status,billing_status,paid_until,caller_id,remote_address,synced_at,updated_at)
      VALUES ($1,$2,$3,'pppoe',$4,$5,$6,$7,$8::date,$9,$10,CASE WHEN $10::text='paid' THEN $8::date ELSE NULL::date END,NULLIF($11,''),NULLIF($12,''),NOW(),NOW())
      ON CONFLICT(tenant_id, username) DO UPDATE SET password=EXCLUDED.password,profile=EXCLUDED.profile,disabled=EXCLUDED.disabled,comment=EXCLUDED.comment,phone=EXCLUDED.phone,expiry_date=EXCLUDED.expiry_date,status=EXCLUDED.status,billing_status=EXCLUDED.billing_status,paid_until=EXCLUDED.paid_until,caller_id=COALESCE(NULLIF(EXCLUDED.caller_id,''),pppoe_users.caller_id),remote_address=EXCLUDED.remote_address,synced_at=NOW(),updated_at=NOW()`,
      [username,password,effectiveRouterProfile,effectiveDisabled,comment,phone,String(process.env.ROUTER_HOST||""),expirationDate,nextStatus,nextBillingStatus,routerMac,remoteAddress]);
    // Panel DB is the source of truth and is already saved above. Router
    // sync is best-effort afterwards: a slow/unreachable MikroTik must
    // never block or roll back an Edit Info save (the old order ran up
    // to three 30s router calls before the UPDATE while the browser
    // aborted at 8s, so every field looked like it did not update).
    let routerSyncWarning="";
    try{
    if(await mikrotikService.testConnection(undefined,SLOW_ROUTER_TIMEOUTS)){
      if(usernameChanged){
        const oldSecret=await mikrotikService.getPppoeSecret(previousUsername,SLOW_ROUTER_TIMEOUTS);
        const newSecret=await mikrotikService.getPppoeSecret(username,SLOW_ROUTER_TIMEOUTS);
        if(oldSecret) await mikrotikService.updateSecretIdentity(previousUsername,{username,password,profile:effectiveRouterProfile,comment,disabled:effectiveDisabled,remoteAddress,allowStaticRemoteAddress:true},SLOW_ROUTER_TIMEOUTS);
        else if(newSecret) await mikrotikService.updateSecret(username,{password,profile:effectiveRouterProfile,comment,disabled:effectiveDisabled,callerId:routerMac||undefined,remoteAddress,allowStaticRemoteAddress:true},SLOW_ROUTER_TIMEOUTS);
        else await mikrotikService.createSecret({username,password,profile:effectiveRouterProfile,comment,disabled:effectiveDisabled,callerId:routerMac||undefined,remoteAddress,allowStaticRemoteAddress:true},SLOW_ROUTER_TIMEOUTS);
      }else{
        const secret=await mikrotikService.getPppoeSecret(username,SLOW_ROUTER_TIMEOUTS);
        if(secret) await mikrotikService.updateSecret(username,{password,profile:effectiveRouterProfile,comment,disabled:effectiveDisabled,callerId:routerMac||undefined,remoteAddress,allowStaticRemoteAddress:true},SLOW_ROUTER_TIMEOUTS);
        else await mikrotikService.createSecret({username,password,profile:effectiveRouterProfile,comment,disabled:effectiveDisabled,callerId:routerMac||undefined,remoteAddress,allowStaticRemoteAddress:true},SLOW_ROUTER_TIMEOUTS);
      }
      if(packageChanged){try{await mikrotikService.kickActiveUser(username,SLOW_ROUTER_TIMEOUTS);}catch(error){console.warn("[CUSTOMER UPDATE] Package change kick warning:",error.message);}}
    }
    }catch(routerError){
      routerSyncWarning="Saved in panel, but MikroTik sync failed: "+(routerError.message||"router unreachable")+". Use Sync to MikroTik to retry.";
      console.warn("[CUSTOMER UPDATE] Router sync warning:",routerError.message);
    }
    // Auto-assignment is best-effort only after a validated edit was persisted.
    if(packageChanged&&!remoteAddress)await maybeAutoAssignStaticIp({...row,tenantId:churnTenantId(req),username,profile:effectiveRouterProfile,remoteAddress});
    await recordChurn(req,{customerId:row.id,username,oldStatus:row.status,newStatus:nextStatus,reason:nextStatus==="left"?leftReason:null,note:nextStatus==="left"?leftNote:null});
    if(hasPopAssignment&&Number(row.pop_id)!==Number(nextPopId)){
      await logAuditAction({customerId:row.id,adminId:getAdminId(req),action:"POP_REASSIGN",details:{message:"Customer POP assignment changed by administrator.",previousPopId:row.pop_id,nextPopId,actorRole:role},ipAddress:getIpAddress(req)});
    }
    await logAuditAction({customerId:row.id,adminId:getAdminId(req),action:"UPDATE_INFO",details:{message:"Updated customer profile details",previous:{name:row.full_name,phone:row.phone,username:row.username,package:row.package_name,profile:row.profile,area:row.area_zone,expirationDate:row.expiration_date,billingCycle:row.billing_cycle,billingDurationDays:row.billing_duration_days,billingExpiryOverride:row.billing_expiry_override},next:{name:fullName,phone,username,package:packageDefinition.name,profile:profileName,area:areaZone,expirationDate,billingCycle,billingDurationDays,billingExpiryOverride,billingStatus:nextBillingStatus}},ipAddress:getIpAddress(req)});
    if(packageChanged) await require("../services/fupService").clearFupState(db.query.bind(db),row.id,row.tenant_id).catch(()=>{});
    if(packageChanged) await logAuditAction({customerId:row.id,adminId:getAdminId(req),action:"CHANGE_PACKAGE",details:{message:`Package changed from ${row.package_name||row.profile} to ${packageDefinition.name}`,previousPackage:row.package_name,previousProfile:row.profile,newPackage:packageDefinition.name,newProfile:profileName},ipAddress:getIpAddress(req)});
    const previousStatus=String(row.status||"").toLowerCase();
    if(requestedAccountStatus==="expired"&&previousStatus!=="expired")require("../services/notificationDispatcher").dispatchNotification({userType:"pppoe",event:"expired",customer:result.rows[0],username,to:result.rows[0].phone||result.rows[0].mobile||result.rows[0].account_phone||result.rows[0].mobile_number||result.rows[0].contact_no,message:"আপনার "+companyName+" ইন্টারনেট সংযোগের মেয়াদ শেষ হয়েছে। পুনরায় চালু করতে রিনিউ করুন।",variables:{name:result.rows[0].full_name||username,username,expiry_date:expirationDate,new_expiry_date:expirationDate,package:packageDefinition.name}});
    if(requestedAccountStatus==="suspended"&&previousStatus!=="suspended")require("../services/notificationDispatcher").dispatchNotification({userType:"pppoe",event:"suspension",customer:result.rows[0],username,to:result.rows[0].phone||result.rows[0].mobile||result.rows[0].account_phone||result.rows[0].mobile_number||result.rows[0].contact_no,message:"আপনার "+companyName+" ইন্টারনেট সংযোগ অ্যাডমিন কর্তৃক সাময়িকভাবে স্থগিত করা হয়েছে। বিস্তারিত জানতে সাপোর্টে যোগাযোগ করুন।",variables:{name:result.rows[0].full_name||username,username,expiry_date:expirationDate,package:packageDefinition.name}});
    return res.json({success:true,message:routerSyncWarning||"Customer profile saved and synchronized with MikroTik.",routerSyncWarning:routerSyncWarning||null,customer:result.rows[0],kicked:packageChanged});
  }catch(error){return errorResponse(res,error);}
}


async function resolveCustomer360(idValue,tenantScope){
  return resolveCustomer360Data(idValue,tenantScope);
}
// The legacy full-profile response remains unchanged. The dedicated workspace
// explicitly requests summary or billing projections, never both ledgers.
async function resolveCustomer360Data(idValue,tenantScope,options={}){
  const key=clean(idValue,100);
  const popIds=tenantScope?.global ? null : (tenantScope?.popIds || []);
  const customerResult=await db.query("SELECT * FROM customers WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[]))"+(options.tenantId?" AND tenant_id=$3":"")+" ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1",options.tenantId?[key,popIds,options.tenantId]:[key,popIds]);
  const customer=customerResult.rows[0]||null;
  if(!customer)return null;
  if(options.tenantId && Number(customer.tenant_id)!==options.tenantId)return null;
  const username=clean(customer.username,100);
  const loadPayments=()=>db.query("SELECT trx_id,amount,channel AS method,created_at,status FROM transactions WHERE LOWER(TRIM(status)) IN ('paid','processed') AND (LOWER(COALESCE(matched_username,''))=LOWER($1) OR ($2<>'' AND REGEXP_REPLACE(COALESCE(sender_phone,''),'[^0-9]','','g') IN ($2,'880'||substring($2 from 2)) AND channel<>'cash' AND (matched_username IS NULL OR matched_username=''))) "+(options.tenantId?" AND tenant_id=$3":"")+" ORDER BY created_at DESC LIMIT 50",options.tenantId?[username,normalizeBdPhone0(customer.phone),options.tenantId]:[username,normalizeBdPhone0(customer.phone)]);
  const mapPayments=rows=>rows.map(x=>({trxId:clean(x.trx_id,100),amount:Number(x.amount||0),method:clean(x.method,30),date:x.created_at,status:clean(x.status,30),packageName:clean(customer.package_name||customer.profile,120)}));
  if(options.view==="billing")return {payments:mapPayments((await loadPayments()).rows||[])};
  // Database failures remain visible as profile failures; only router failures
  // are downgraded to an explicitly unavailable live-status result.
  const [routerRecordResult,sessionResult,packageResult,paymentResult,callerIdResult]=await Promise.all([
    db.query("SELECT * FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[username]),
    db.query(`SELECT username,address,uptime,service,bytes_in AS "bytesIn",bytes_out AS "bytesOut",
                    caller_id AS "callerId",received_at AS "receivedAt"
             FROM pppoe_live_sessions
             WHERE LOWER(username)=LOWER($1)
             ORDER BY received_at DESC LIMIT 1`,[username]),
    db.query("SELECT id,plan_name AS name,profile_name AS profileName,pool_name AS poolName,price,duration_months AS durationMonths,rate_limit AS rateLimit,remote_address AS remoteAddress"+(options.view==="summary"?",fup_enabled,fup_cap_bytes,fup_rate_limit,fup_reset_mode,fup_warn_percent,fup_action_mode,fup_throttle_profile":"")+" FROM packages ORDER BY price ASC,plan_name ASC"),
    options.view==="summary"?Promise.resolve({rows:[]}):loadPayments(),
    db.query("SELECT caller_id FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[username])
  ]);
  const secret=routerRecordResult.rows?.[0]||null;
  const candidateSession=sessionResult.rows?.[0]||null;
  const receivedAtMs=candidateSession?.receivedAt?new Date(candidateSession.receivedAt).getTime():NaN;
  let session=candidateSession&&Number.isFinite(receivedAtMs)&&Date.now()-receivedAtMs>=0&&Date.now()-receivedAtMs<=3*60*1000?candidateSession:null;
  // PostgreSQL folds unquoted column aliases to lowercase, so the plans rows
  // arrive with lowercase keys (profilename, poolname, ...) — reading the
  // camelCase aliases returns undefined and the 360 showed "Pool not
  // resolved" even though the package row holds the pool. Normalise to the
  // camelCase shape the rest of this file (and the frontend) expects.
  const plans=(packageResult.rows||[]).map(x=>({id:x.id,name:clean(x.name||x.plan_name,120),profileName:clean(x.profilename||x.profile_name,100),poolName:clean(x.poolname||x.pool_name,100),price:Number(x.price||0),durationMonths:Math.max(1,Number(x.durationmonths||x.duration_months||1)),rateLimit:clean(x.ratelimit||x.rate_limit,100),remoteAddress:clean(x.remoteaddress||x.remote_address,100)}));
  const payments=paymentResult.rows||[];
  const storedMac=clean(callerIdResult.rows?.[0]?.caller_id,100);
  // Live session comes from the background prober's cached MikroTik sessions
  // (same source as the dashboard and the customer list). No per-request
  // router call: from Render the handshake alone outlasts the old 3s cap,
  // so the lookup always timed out and every customer showed Offline.
  // The snapshot is trusted only while state === "online". When it carries
  // no session data at all, the fresh DB session candidate (<=3 min, from
  // the router push) is the fallback; otherwise the customer is Offline.
  const proberResult=proberLiveSessions();
  const routerStatus=proberResult.routerStatus;
  if(proberResult.sessions){
    session=findActiveSession(proberResult.sessions,username);
  }
  // Locked MAC = the panel's stored MAC (pppoe_users.caller_id). The live
  // secret is not read here: a slow secret read must never discard a live
  // session. Live MAC = the MAC of the current session only ("" while offline).
  const lockedMac=clean(storedMac,100);
  const macLock={locked:Boolean(lockedMac),lockedMac,liveMac:clean(session?.callerId||"",100),storedMac};
  const packageDef=plans.find(x=>String(x.profileName||"").toLowerCase()===String(customer.profile||"").toLowerCase())||plans.find(x=>String(x.name||"").toLowerCase()===String(customer.package_name||"").toLowerCase());
  const expiration=normalizeDate(customer.expiration_date)||normalizeDate(secret?.comment?.match(/EXP:\s*(\d{4}-\d{2}-\d{2})/i)?.[1]);
  const billing=evaluateCustomerBillingStatus({expiration_date:expiration});
  const remainingDays=billing.daysLeft;
  const disabled=Boolean(secret?.disabled)||["inactive","suspended","left"].includes(String(customer.status||"").toLowerCase());
  const formattedPhone=formatBdPhoneNumber(customer.phone);
  const status=String(customer.status||"").toLowerCase()==="left"?"left":disabled?(String(customer.status||"").toLowerCase()==="suspended"?"suspended":"inactive"):(expiration&&dateStatus(expiration)==="expired"?"expired":"active");
  const bytesIn=session?String(session.bytesIn??0):"0";
  const bytesOut=session?String(session.bytesOut??0):"0";
  let wallet={balance:Number(customer.wallet_balance||0),currency:"BDT",history:[]};
  if(options.view!=="summary")try{wallet={balance:Number(customer.wallet_balance||0),currency:"BDT",history:await walletService.getHistory(customer.id,50)};}catch(walletError){console.warn("[Customer 360] Wallet history lookup failed:",walletError.message);}
  let overview;
  if(options.view==="summary"){
    // A failed preview is not an empty or healthy result. Core profile still loads.
    try{overview=await require("../services/customer360Overview").loadOverview(db.query,customer,packageResult.rows||[],options);}
    catch(error){console.warn("[Customer 360] Overview preview unavailable:",error.message);overview={unavailable:true};}
  }
  const liveStatus=session?"online":"offline";
  return {
    customer:{id:customer.id,tenant_id:customer.tenant_id,pop_id:customer.pop_id,router_id:resolveCustomerRouterId(customer),routerStatus,name:clean(customer.full_name,200),fullName:clean(customer.full_name,200),phone:formattedPhone,rawPhone:clean(customer.phone,40),email:clean(customer.email,254),whatsapp_phone:clean(customer.whatsapp_phone,40),telegram_link:clean(customer.telegram_link,255),facebook_link:clean(customer.facebook_link,500),alternativePhone:clean(customer.alternative_phone,40),nid:clean(customer.nid,100),photo_url:clean(customer.photo_url,500)||null,nid_front_url:clean(customer.nid_front_url,500)||null,nid_back_url:clean(customer.nid_back_url,500)||null,phone_verified_at:customer.phone_verified_at||null,email_verified_at:customer.email_verified_at||null,verified:Boolean(customer.phone_verified_at),installationAddress:clean(customer.installation_address,1000),areaZone:clean(customer.area_zone,150),zone_id:customer.zone_id??null,sub_zone_id:customer.sub_zone_id??null,subZone:clean(customer.sub_zone,150),connectionDate:customer.connection_date,username,packageName:clean(customer.package_name||secret?.profile,120),profile:clean(customer.profile||secret?.profile,120),expirationDate:expiration||null,status,disabled,splitterBox:clean(customer.distribution_box||customer.fiber_box,150),routerMac:clean(customer.router_mac,100),fiberCore:clean(customer.fiber_drop_core,80),fiberDropCore:clean(customer.fiber_drop_core,80),onuSerial:clean(customer.onu_serial,150),remarks:clean(customer.remarks,1000),password:options.staffOnly?"":clean(secret?.password||customer.password,255),remoteAddress:clean(secret?.remote_address||customer.remote_address,100),poolName:clean(packageDef?.poolName,100),monthlyBill:customer.monthly_bill==null?null:Number(customer.monthly_bill),billingCycle:clean(customer.billing_cycle||"monthly",30),billingDurationDays:customer.billing_duration_days==null?null:Number(customer.billing_duration_days),billingExpiryOverride:Boolean(customer.billing_expiry_override),billingStatus:clean(customer.billing_status||"unpaid",30),lastDisconnectReason:clean(customer.last_disconnect_reason,255),routerRemotePort:customer.router_remote_port==null?null:Number(customer.router_remote_port),routerRemoteProtocol:clean(customer.router_remote_protocol,10).toLowerCase()||"http",routerBrand:clean(customer.router_brand,80),leftAt:customer.left_at||null,leftReason:customer.left_reason||null,leftNote:customer.left_note||null,remainingDays,billing_status:billing.status,billing_badge_class:billing.badgeClass,badgeClass:billing.badgeClass,billing_label:billing.label,days_left:billing.daysLeft,latitude:customer.latitude==null?null:Number(customer.latitude),longitude:customer.longitude==null?null:Number(customer.longitude),location_url:clean(customer.location_url,1000)||null},
    live:{status:liveStatus,isLive:Boolean(session),online:Boolean(session),router_status:routerStatus,ip:clean(session?.address||"",100),mac:clean(session?.callerId||storedMac,100),routerMac:clean(session?.callerId||storedMac||customer.router_mac,100),uptime:clean(session?.uptime||"",100),bytesIn,bytesOut,traffic:{bytesIn:Number(bytesIn)||0,bytesOut:Number(bytesOut)||0},lastDisconnectReason:clean(customer.last_disconnect_reason,255),receivedAt:session?.receivedAt||null,lastSeenAt:session?.receivedAt||customer.last_seen_at||null},
    macLock,
    package:packageDef?{...packageDef,price:Number(packageDef.price||0),durationMonths:Number(packageDef.durationMonths||1),rateLimit:clean(packageDef.rateLimit,100)}:{name:clean(customer.package_name,120),profileName:clean(customer.profile,120),price:Number(customer.monthly_bill||0),durationMonths:1,rateLimit:"",poolName:""},
    plans:plans.map(x=>({...x,price:Number(x.price||0),durationMonths:Number(x.durationMonths||1),rateLimit:clean(x.rateLimit,100)})),
    ...(options.view==="summary"?{overview,wallet:{balance:wallet.balance,currency:wallet.currency}}:{payments:mapPayments(payments),wallet})
  };
}
async function getCustomerProfileById(req,res){try{
  const view=req.query?.view;
  let payload;
  if(view==="summary"||view==="billing"){
    const tenantId=requestTenantId(req);
    payload=await resolveCustomer360Data(req.tenantCustomer?.id??req.params.id,req.tenantScope,{view,tenantId,staffOnly:req.auth?.role==="staff",staffId:req.session?.userId});
  }else payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);if(!payload)return res.status(404).json({success:false,message:"Customer not found."});return res.json({success:true,...payload});}catch(error){console.warn("[Customer 360] Snapshot/profile lookup failed:",error.message);return errorResponse(res,error);}}
async function getCustomerLiveSession(req,res){
  const offlineLive=(mac="",reason="",sync="offline",routerStatus="unreachable",lastSeenAt=null)=>({
    status:"offline",isLive:false,online:false,router_status:routerStatus,ip:"",mac:clean(mac,100),uptime:"",lastSeenAt:lastSeenAt||null,
    bytesIn:"0",bytesOut:"0",traffic:{bytesIn:0,bytesOut:0},stale:false,
    source:"target-router-active-list",checkedAt:new Date().toISOString(),live_sync:sync,
    ...(reason?{diagnostic:reason}: {})
  });
  try{
    const key=clean(req.tenantCustomer?.id??req.params.id,100);
    const result=await db.query("SELECT id,username,router_id,last_seen_at FROM customers WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1",[key,tenantPopIds(req)]);
    const customer=result.rows[0];
    if(!customer)return res.status(404).json({success:false,message:"Customer not found."});
    const q=await db.query("SELECT caller_id FROM pppoe_users WHERE LOWER(username)=LOWER($1) LIMIT 1",[customer.username]);
    const storedMac=clean(q.rows?.[0]?.caller_id,100);
    // Live session from the background prober's cached MikroTik sessions
    // (same source as the dashboard, the customer list, and the 360
    // profile). No per-request router call: from Render the handshake
    // alone outlasts the old 3s cap, so the lookup always timed out and
    // the page showed Offline. The snapshot is trusted only while
    // state === "online". When it carries no session data at all, the
    // fresh DB session candidate (<=3 min, from the router push) is the
    // fallback; otherwise the customer is Offline.
    const proberResult=proberLiveSessions();
    let session=null,fromCache=false;
    if(proberResult.sessions){
      session=findActiveSession(proberResult.sessions,String(customer.username||"").trim().toLowerCase());
    }else{
      try{
        const cand=await db.query(`SELECT username,address,uptime,service,bytes_in AS "bytesIn",bytes_out AS "bytesOut",caller_id AS "callerId",received_at AS "receivedAt" FROM pppoe_live_sessions WHERE LOWER(username)=LOWER($1) ORDER BY received_at DESC LIMIT 1`,[customer.username]);
        const row=cand.rows?.[0]||null;
        const ms=row?.receivedAt?new Date(row.receivedAt).getTime():NaN;
        if(row&&Number.isFinite(ms)&&Date.now()-ms>=0&&Date.now()-ms<=3*60*1000){session=row;fromCache=true;}
      }catch(candidateError){
        session=null;
      }
    }
    if(!session){
      if(!proberResult.sessions){
        return res.json({success:true,live:offlineLive(storedMac,"Target router live status is temporarily unavailable.","unavailable",undefined,customer.last_seen_at),liveStatusAvailable:false,statusSource:"target-router-unavailable"});
      }
      return res.json({success:true,live:{...offlineLive(storedMac,"","offline","reachable",customer.last_seen_at),live_sync:"ok"},liveStatusAvailable:true,statusSource:"target-router-active-list"});
    }
    const liveIp=clean(session.address,100);
    // Pool of the live IP from the panel's saved IP pools (no router call):
    // the pool whose saved ranges contain the live IP.
    let livePoolName=null;
    try{
      const pools=await db.query("SELECT name,ranges FROM ip_pools");
      livePoolName=resolvePoolNameForIp(liveIp,pools.rows||[]);
    }catch(poolError){
      livePoolName=null;
    }
    const bytesIn=String(session.bytesIn??session.bytes_in??0),bytesOut=String(session.bytesOut??session.bytes_out??0);
    return res.json({success:true,live:{status:"online",isLive:true,online:true,router_status:proberResult.routerStatus,ip:liveIp,mac:clean(session.callerId||session.caller_id,100),poolName:livePoolName,uptime:clean(session.uptime,100),bytesIn,bytesOut,download:session.download??null,upload:session.upload??null,traffic:{bytesIn:Number(bytesIn)||0,bytesOut:Number(bytesOut)||0},service:clean(session.service,50),receivedAt:session.receivedAt||new Date().toISOString(),checkedAt:new Date().toISOString(),stale:fromCache,live_sync:fromCache?"cached":"ok",source:"target-router-active-list"},liveStatusAvailable:true,statusSource:"target-router-active-list"});
  }catch(error){
    console.error("[Customer 360 live status] Database/handler error:",error.message);
    return res.status(500).json({success:false,message:"Unable to determine live customer status.",code:"CUSTOMER_LIVE_STATUS_DATABASE_ERROR"});
  }
}

const customerUsageService=require("../services/customerUsageService");
async function getCustomerUsageRecords(req,res){
  try{
    const key=clean(req.tenantCustomer?.id??req.params.id,100);
    const result=await db.query("SELECT c.id,c.username,c.expiration_date,c.billing_cycle,c.billing_duration_days,c.connection_date,c.last_paid_at,pay.last_payment_date,c.fup_throttled,c.fup_throttled_at,c.fup_cycle_bytes,c.fup_baseline_bytes,c.fup_baseline_cycle_start,c.fup_override_mode,c.fup_custom_cap_bytes,c.fup_custom_rate_limit,c.fup_custom_throttle_profile,c.fup_custom_reset_mode,c.fup_custom_action_mode,c.fup_manual_forced,pkg.fup_enabled,pkg.fup_cap_bytes,pkg.fup_rate_limit,pkg.fup_reset_mode,pkg.fup_warn_percent,pkg.fup_action_mode FROM customers c LEFT JOIN LATERAL (SELECT pk.fup_enabled,pk.fup_cap_bytes,pk.fup_rate_limit,pk.fup_throttle_profile,pk.fup_reset_mode,pk.fup_warn_percent,pk.fup_action_mode FROM packages pk WHERE pk.tenant_id=c.tenant_id AND (LOWER(pk.plan_name)=LOWER(c.package_name) OR LOWER(pk.profile_name)=LOWER(c.profile)) ORDER BY pk.id ASC LIMIT 1) pkg ON TRUE LEFT JOIN LATERAL (SELECT (t.created_at AT TIME ZONE 'Asia/Dhaka')::date AS last_payment_date FROM transactions t WHERE t.tenant_id=c.tenant_id AND LOWER(t.matched_username)=LOWER(c.username) AND t.status IN ('PAID','processed') AND t.used=TRUE AND COALESCE(t.service_type,'pppoe')='pppoe' AND COALESCE(t.claim_flow,'') NOT IN ('wallet','hotspot','force_hotspot','saas') AND t.amount>0 ORDER BY t.created_at DESC LIMIT 1) pay ON TRUE WHERE (c.id::text=$1 OR LOWER(c.username)=LOWER($1)) AND (c.id::text=$1 OR $1 !~ '^[0-9]+$') AND ($2::bigint[] IS NULL OR c.pop_id=ANY($2::bigint[])) ORDER BY CASE WHEN c.id::text=$1 THEN 0 ELSE 1 END,c.id LIMIT 1",[key,tenantPopIds(req)]);
    const customer=result.rows[0];
    if(!customer)return res.status(404).json({success:false,message:"Customer not found."});
    // Shared with Customer Self-Care (services/customerUsageService.js):
    // one cycle definition, one date handling, one aggregation. The
    // service returns cycle summary + daily detail + monthly aggregates
    // + per-billing-cycle aggregates over all retained history.
    const usage=await customerUsageService.getCustomerUsage(db.query,customer);
    return res.json({success:true,...usage});
  }catch(error){console.warn("[Customer usage records] Failed:",error.message);return res.status(500).json({success:false,message:"Unable to load usage records."});}
}

async function kickActiveUserByUsername(req,res){
  const username=clean(req.body?.username,100);
  if(!username)return res.status(400).json({success:false,message:'Username is required.'});
  try{
    const found=await db.query("SELECT id,router_id FROM customers WHERE LOWER(username)=LOWER($1) LIMIT 1",[username]);
    const row=found.rows[0]||null;
    if(!row)return res.status(404).json({success:false,message:"Customer not found."});
    const routerService=await getCustomerRouterService(row);
    const result=await routerService.kickActiveUser(username,SLOW_ROUTER_TIMEOUTS);
    if(result.kicked){
      console.info("[CUSTOMER KICK] "+username+" kicked by "+getAdminId(req)+" sessions="+(result.count||0));
      await logAuditAction({customerId:row?.id||null,adminId:getAdminId(req),action:"KICK",details:{message:"Customer PPPoE session force-disconnected from target MikroTik",username,routerId:row?resolveCustomerRouterId(row):"",sessions:result.count||0},ipAddress:getIpAddress(req)});
    }
    return res.json({success:true,message:result.kicked?'Active session disconnected. Client will re-dial.':'User is not currently online.',...result});
  }catch(error){
    console.error('[CUSTOMER KICK] Failed:',error.message);
    return res.status(503).json({success:false,message:error.message||'Unable to disconnect active session.'});
  }
}
async function kickCustomerById(req,res){try{const payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);if(!payload)return res.status(404).json({success:false,message:"Customer not found."});const routerService=await getCustomerRouterService(payload.customer);const result=await routerService.kickActiveUser(payload.customer.username,SLOW_ROUTER_TIMEOUTS);if(result.kicked){await db.query("UPDATE customers SET last_disconnect_reason=$1,updated_at=NOW() WHERE id=$2",["Manual kick by admin",payload.customer.id]);await logAuditAction({customerId:payload.customer.id,adminId:getAdminId(req),action:"KICK",details:{message:"Customer PPPoE session force-disconnected from target MikroTik",username:payload.customer.username,routerId:resolveCustomerRouterId(payload.customer),sessions:result.count||0},ipAddress:getIpAddress(req)});}return res.json({success:true,...result});}catch(error){return errorResponse(res,error);}}
// MAC lock = the PPPoE secret's RouterOS caller-id. Locking binds the line to
// one router MAC; unlocking clears it so a changed router can dial in.
// The panel is the source of truth for the lock: both handlers write the
// router secret AND the stored MAC (customers.router_mac + pppoe_users
// .caller_id) together. A manual unlock that left the stored MAC in place
// would be undone by the next bulk sync / customer update, which re-apply
// router_mac || stored_caller_id as the secret's caller-id. The router
// write is verified before the panel record is changed, so the two can
// never disagree silently.
async function lockCustomerMac(req,res){
  try{
    const payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);
    if(!payload)return res.status(404).json({success:false,message:"Customer not found."});
    const username=clean(payload.customer.username,100);
    const targetRouter=payload.customer.router_id||payload.customer.pop_id?await getCustomerRouterService(payload.customer):mikrotikService;
    const suppliedMac=normalizeMacAddress(req.body?.mac);
    if(req.body?.mac!==undefined&&req.body?.mac!==null&&String(req.body.mac).trim()!==""&&!suppliedMac)
      return res.status(400).json({success:false,message:"Invalid MAC address. Use AA:BB:CC:DD:EE:FF."});
    // The MAC to lock must be the live session's caller-id (the router the
    // customer is actually dialing from now), never a stored value: after a
    // router change the stored MAC is the OLD router.
    let sessionMac="";
    try{
      const liveResult=await withTimeout(()=>targetRouter.getActiveSessionsSafe(undefined,{maxAttempts:1,operationTimeoutMs:30000,handshakeTimeoutMs:30000,preflightTimeoutMs:30000}),30000);
      if(liveResult&&!["timeout","unavailable"].includes(liveResult.live_sync)&&Array.isArray(liveResult.sessions)){
        const session=findActiveSession(liveResult.sessions,username);
        sessionMac=normalizeMacAddress(session?.callerId)||"";
      }
    }catch(liveError){console.warn("[CUSTOMER MAC LOCK] Live session lookup failed:",liveError.message);}
    const targetMac=suppliedMac||sessionMac;
    if(!targetMac)return res.status(400).json({success:false,message:"Customer is offline and no MAC address was provided. Connect the new router first, or provide the MAC address to lock (AA:BB:CC:DD:EE:FF)."});
    const secret=await withTimeout(()=>targetRouter.getPppoeSecret(username,SLOW_ROUTER_TIMEOUTS),30000);
    if(!secret)return res.status(404).json({success:false,message:'PPPoE secret "'+username+'" was not found on MikroTik.'});
    const previousMac=normalizeMacAddress(secret.callerId)||"";
    if(previousMac===targetMac)return res.json({success:true,locked:true,lockedMac:targetMac,liveMac:sessionMac,alreadyLocked:true,message:"MAC is already locked to "+targetMac+"."});
    await targetRouter.setSecretCallerId(username,targetMac,SLOW_ROUTER_TIMEOUTS);
    const verified=await withTimeout(()=>targetRouter.getPppoeSecret(username,SLOW_ROUTER_TIMEOUTS),30000);
    if(normalizeMacAddress(verified?.callerId)!==targetMac)return res.status(502).json({success:false,message:"MikroTik did not confirm the MAC lock. No panel record was changed."});
    // If the line is online from a different MAC, drop that session so the
    // new router re-dials and binds to the locked MAC. A failed kick never
    // fails the lock itself: new dials are already bound.
    let sessionDisconnected=false;
    if(sessionMac&&sessionMac!==targetMac){
      try{const kick=await targetRouter.kickActiveUser(username,SLOW_ROUTER_TIMEOUTS);sessionDisconnected=Boolean(kick?.kicked);}catch(kickError){console.warn("[CUSTOMER MAC LOCK] Session disconnect warning:",kickError.message);}
    }
    try{
      await db.query("UPDATE customers SET router_mac=$1,updated_at=NOW() WHERE id=$2",[targetMac,payload.customer.id]);
      await db.query("UPDATE pppoe_users SET caller_id=$1,synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($2)",[targetMac,username]);
    }catch(dbError){
      console.error("[CUSTOMER MAC LOCK] Panel record save failed after RouterOS lock:",dbError.message);
      return res.status(503).json({success:false,locked:true,lockedMac:targetMac,message:"MikroTik is locked to "+targetMac+", but the panel record could not be saved. Retry — the next panel sync may restore the previous MAC."});
    }
    console.info("[CUSTOMER MAC LOCK] "+username+" locked to "+targetMac+" by "+getAdminId(req));
    await logAuditAction({customerId:payload.customer.id,adminId:getAdminId(req),action:"MAC_LOCK",details:{message:"MAC locked to "+targetMac+(previousMac?" (was "+previousMac+")":""),username,previousMac:previousMac||null,mac:targetMac,routerId:resolveCustomerRouterId(payload.customer),sessionDisconnected},ipAddress:getIpAddress(req)});
    return res.json({success:true,locked:true,lockedMac:targetMac,liveMac:sessionMac,previousMac:previousMac||null,sessionDisconnected,message:"MAC locked to "+targetMac+". Only this router can connect now."});
  }catch(error){return errorResponse(res,error);}
}
// Shared package-change sequence (router + panel). Used by the manual
// PUT /:id/change-package endpoint AND by the admin approve of a package
// change request. The request approve must run this exact sequence —
// never a copy of it. The panel is only changed after the router profile
// change succeeds. Returns {plan, effective, expired, sessionDisconnected}.
async function applyPackageChange(payload, plan) {
  const targetRouter=payload.customer.router_id||payload.customer.pop_id?await getCustomerRouterService(payload.customer):mikrotikService;
  const expired = payload.customer.expirationDate && dateStatus(payload.customer.expirationDate) === "expired";
  const effective = expired ? clean(process.env.EXPIRED_PROFILE_NAME || "EXPIRED-PROFILE", 100) : clean(plan.profile_name || plan.plan_name, 120);

  // Standard package changes MUST update only the PPP profile.
  // MikroTik assigns the IP from the selected /ppp/profile pool.
  // Never send remote-address from this endpoint.
  await targetRouter.changeSecretProfile(payload.customer.username,effective,SLOW_ROUTER_TIMEOUTS);

  // Force an immediate PPPoE reconnect so the new profile/pool takes effect.
  let disconnected = false;
  try {
    const kickResult = await targetRouter.kickActiveUser(payload.customer.username, SLOW_ROUTER_TIMEOUTS);
    disconnected = Boolean(kickResult?.kicked);
  } catch (kickError) {
    console.warn("[CUSTOMER PACKAGE] Active session disconnect warning:", kickError.message);
  }

  // Package changes do not modify the customer's explicit static IP.
  await db.query(
    "UPDATE customers SET package_name=$1,profile=$2,monthly_bill=$3,status=$4,fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL,fup_manual_forced=FALSE,fup_cycle_bytes=0,fup_cycle_start=NULL,updated_at=NOW() WHERE id=$5",
    [plan.plan_name, plan.profile_name, plan.price, expired ? "expired" : "active", payload.customer.id]
  );
  await db.query(
    "UPDATE pppoe_users SET profile=$1,status=$2,disabled=$3,synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($4)",
    [effective, expired ? "expired" : "active", expired, payload.customer.username]
  );

  return { plan, effective, expired, sessionDisconnected: disconnected };
}

// Shared MAC-unlock sequence (router + panel). Used by the manual
// POST /:id/mac-unlock endpoint AND by the admin approve of a MAC reset
// request. The router write is verified before the panel record is
// changed, so the two can never disagree silently. Returns
// {previousMac, alreadyUnlocked}. Throws with statusCode on failure so
// the caller maps it to the right HTTP status.
async function applyMacUnlock(payload, adminId) {
  const targetRouter=payload.customer.router_id||payload.customer.pop_id?await getCustomerRouterService(payload.customer):mikrotikService;
  const username = clean(payload.customer.username, 100);
  const secret = await withTimeout(() => targetRouter.getPppoeSecret(username, SLOW_ROUTER_TIMEOUTS), 30000);
  if (!secret) throw Object.assign(new Error('PPPoE secret "' + username + '" was not found on MikroTik.'), { statusCode: 404 });
  const previousMac = normalizeMacAddress(secret.callerId) || "";
  const storedMac = normalizeMacAddress(payload.macLock?.storedMac) || "";
  if (!previousMac && !storedMac) return { previousMac: "", alreadyUnlocked: true };
  await targetRouter.setSecretCallerId(username,"",SLOW_ROUTER_TIMEOUTS);
  const verified = await withTimeout(() => targetRouter.getPppoeSecret(username, SLOW_ROUTER_TIMEOUTS), 30000);
  if (normalizeMacAddress(verified?.callerId)) throw Object.assign(new Error("MikroTik did not confirm the MAC unlock. No panel record was changed."), { statusCode: 502 });
  try {
    await db.query("UPDATE customers SET router_mac=NULL,updated_at=NOW() WHERE id=$1", [payload.customer.id]);
    await db.query("UPDATE pppoe_users SET caller_id=NULL,synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($1)", [username]);
  } catch (dbError) {
    console.error("[CUSTOMER MAC UNLOCK] Panel record save failed after RouterOS unlock:", dbError.message);
    throw Object.assign(new Error("MikroTik MAC lock is removed, but the panel record could not be cleared. Retry — the next panel sync may re-apply the previous MAC."), { statusCode: 503 });
  }
  console.info("[CUSTOMER MAC UNLOCK] " + username + " unlocked by " + adminId + (previousMac ? " (was " + previousMac + ")" : ""));
  return { previousMac, alreadyUnlocked: false };
}
async function unlockCustomerMac(req,res){
  try{
    const payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);
    if(!payload)return res.status(404).json({success:false,message:"Customer not found."});
    const username=clean(payload.customer.username,100);
    const result=await applyMacUnlock(payload,getAdminId(req));
    if(result.alreadyUnlocked)return res.json({success:true,locked:false,lockedMac:"",alreadyUnlocked:true,message:"MAC lock is already removed."});
    await logAuditAction({customerId:payload.customer.id,adminId:getAdminId(req),action:"MAC_UNLOCK",details:{message:"MAC lock removed"+(result.previousMac?" (was "+result.previousMac+")":"")+". The customer can now connect from a new router.",username,previousMac:result.previousMac||null,routerId:resolveCustomerRouterId(payload.customer)},ipAddress:getIpAddress(req)});
    return res.json({success:true,locked:false,lockedMac:"",previousMac:result.previousMac||null,message:"MAC lock removed. The customer can now connect from a new router — lock it again once the new router is online."});
  }catch(error){return errorResponse(res,error);}
}
async function toggleCustomerStatus(req,res){try{churnTenantId(req);const companyName=await require("../services/tenantBrand").getTenantCompanyName();const payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);if(!payload)return res.status(404).json({success:false,message:"Customer not found."});const suspend=Boolean(req.body?.suspend);if(!suspend&&payload.customer.expirationDate&&dateStatus(payload.customer.expirationDate)==="expired")return res.status(409).json({success:false,message:"Customer is expired. Renew the package before reactivating the line."});const row=(await db.query("SELECT * FROM customers WHERE id=$1 LIMIT 1",[payload.customer.id])).rows[0];const targetProfile=suspend?clean(process.env.EXPIRED_PROFILE_NAME||"EXPIRED-PROFILE",100):clean(row.profile,100);const comment=buildExpirationComment(row.full_name,row.phone,normalizeDate(row.expiration_date)||bangladeshToday(),row.remarks);const routerService=await getCustomerRouterService(row);await routerService.updateSecret(row.username,{password:row.password,profile:targetProfile,remoteAddress:row.remote_address,comment,disabled:suspend},SLOW_ROUTER_TIMEOUTS);await db.query("UPDATE customers SET status=$1::text,left_at=CASE WHEN $1::text='active' THEN NULL ELSE left_at END,left_reason=CASE WHEN $1::text='active' THEN NULL ELSE left_reason END,left_note=CASE WHEN $1::text='active' THEN NULL ELSE left_note END,fup_throttled=CASE WHEN $3::boolean THEN FALSE ELSE fup_throttled END,fup_throttled_at=CASE WHEN $3::boolean THEN NULL ELSE fup_throttled_at END,fup_active_profile=CASE WHEN $3::boolean THEN NULL ELSE fup_active_profile END,fup_warned_at=CASE WHEN $3::boolean THEN NULL ELSE fup_warned_at END,fup_warn_only_sent_at=CASE WHEN $3::boolean THEN NULL ELSE fup_warn_only_sent_at END,fup_manual_forced=CASE WHEN $3::boolean THEN FALSE ELSE fup_manual_forced END,fup_cycle_bytes=CASE WHEN $3::boolean THEN 0 ELSE fup_cycle_bytes END,fup_cycle_start=CASE WHEN $3::boolean THEN NULL ELSE fup_cycle_start END,updated_at=NOW() WHERE id=$2",[suspend?"suspended":"active",row.id,!suspend]);await recordChurn(req,{customerId:row.id,username:row.username,oldStatus:row.status,newStatus:suspend?"suspended":"active",reason:suspend?"admin_suspend":"admin_reactivate"});if(!suspend)await stampWinbackReactivation(row.id);await db.query("UPDATE pppoe_users SET profile=$1,disabled=$2,status=$3,updated_at=NOW(),synced_at=NOW() WHERE LOWER(username)=LOWER($4)",[targetProfile,suspend,suspend?"suspended":"active",row.username]);if(suspend)await routerService.kickActiveUser(row.username,SLOW_ROUTER_TIMEOUTS);await logAuditAction({customerId:row.id,adminId:getAdminId(req),action:suspend?"SUSPEND":"REACTIVATE",details:{message:suspend?`Account suspended. Moved to ${targetProfile} profile in MikroTik`:`Account reactivated. Restored to ${row.profile} profile`,previousStatus:row.status,newStatus:suspend?"suspended":"active",previousProfile:row.profile,newProfile:targetProfile},ipAddress:getIpAddress(req)});if(suspend&&String(row.status||"").toLowerCase()!=="suspended")require("../services/notificationDispatcher").dispatchNotification({userType:"pppoe",event:"suspension",customer:row,username:row.username,to:row.whatsapp_phone||row.whatsapp||row.phone||row.mobile||row.account_phone||row.mobile_number||row.contact_no,message:"আপনার "+companyName+" ইন্টারনেট সংযোগ অ্যাডমিন কর্তৃক সাময়িকভাবে স্থগিত করা হয়েছে। বিস্তারিত জানতে সাপোর্টে যোগাযোগ করুন।",variables:{name:row.full_name||row.username,username:row.username,expiry_date:normalizeDate(row.expiration_date)||"",package:row.package_name||row.profile||""}});return res.json({success:true,suspended,profile:targetProfile,message:suspend?"Customer line suspended.":"Customer line reactivated."});}catch(error){return errorResponse(res,error);}}
async function renewCustomerById(req,res){try{churnTenantId(req);const payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);if(!payload)return res.status(404).json({success:false,message:"Customer not found."});const amount=Number(req.body?.amount),method=clean(req.body?.paymentMethod||req.body?.method||"cash",20).toLowerCase();let trxId=clean(req.body?.trxId,100);const price=Number(payload.package?.price||0);if(!Number.isFinite(amount)||Math.abs(amount-price)>0.009)return res.status(400).json({success:false,message:"Payment amount must exactly match the current package price of ৳"+price.toFixed(2)+"."});if(!["cash","bkash","nagad","rocket"].includes(method))return res.status(400).json({success:false,message:"Unsupported payment method."});if(method!=="cash"&&!trxId)return res.status(400).json({success:false,message:"Trx ID is required for mobile banking payments."});if(!trxId)trxId="CASH-"+Date.now()+"-"+payload.customer.id;const currentExp=normalizeDate(payload.customer.expirationDate),newExpDate=nextBillingExpiryDate(currentExp,payload.customer.billingCycle,payload.customer.billingDurationDays,payload.package?.durationMonths ?? 1);
    // Always restore the configured package profile, never EXPIRED.
    const activeProfile=clean(payload.package?.profileName||payload.customer.profile,100);
    if(!activeProfile||activeProfile.toUpperCase()==="EXPIRED"||activeProfile.toUpperCase()==="EXPIRED-PROFILE")throw new Error("Customer package profile is missing or invalid.");
    const comment=buildExpirationComment(payload.customer.name,payload.customer.phone,newExpDate,"Renewed via "+method);
    const routerService=await getCustomerRouterService(payload.customer);
    await routerService.updateSecret(payload.customer.username,{password:payload.customer.password,profile:activeProfile,comment,disabled:false},SLOW_ROUTER_TIMEOUTS);
    await routerService.kickActiveUser(payload.customer.username,SLOW_ROUTER_TIMEOUTS);await db.query("UPDATE customers SET expiration_date=$1,status='active',billing_status='paid',last_paid_at=NOW(),paid_until=$1,provisioning_status='provisioned',left_at=NULL,left_reason=NULL,left_note=NULL,fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL,fup_manual_forced=FALSE,fup_cycle_bytes=0,fup_cycle_start=NULL,updated_at=NOW() WHERE id=$2",[newExpDate,payload.customer.id]);await recordChurn(req,{customerId:payload.customer.id,username:payload.customer.username,oldStatus:payload.customer.status,newStatus:"active",reason:"payment"});await stampWinbackReactivation(payload.customer.id);await db.query("UPDATE pppoe_users SET profile=$1,expiry_date=$2,status='active',disabled=FALSE,comment=$3,billing_status='paid',last_paid_at=NOW(),paid_until=$2,synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($4)",[activeProfile,newExpDate,comment,payload.customer.username]);await db.query("INSERT INTO transactions(channel,trx_id,amount,status,matched_username,sender_phone,used) VALUES($1,$2,$3,'PAID',$4,$5,TRUE)",[method,trxId,amount,payload.customer.username,payload.customer.phone]);void require("../services/invoiceService").issueInvoiceSafe({tenantId:payload.customer.tenant_id,customer:payload.customer,amount,paidAmount:amount,sourceType:"transaction",sourceId:trxId});void (()=>{const gl=require("../services/glService");return gl.postSafely(gl.paymentEntry({tenantId:payload.customer.tenant_id,sourceId:"trx:"+trxId,amount,channel:method}));})();void require("../services/referralService").creditReferralBonusIfEligible({referredCustomerId:payload.customer.id,paymentAmount:amount}).catch(()=>{});await logAuditAction({customerId:payload.customer.id,adminId:getAdminId(req),action:"RENEW",details:{message:`Received ৳${amount.toFixed(2)} via ${method} (TrxID: ${trxId}). Extended validity to ${newExpDate}`,amount,method,trxId,newExpiration:newExpDate},ipAddress:getIpAddress(req)});
    const notificationName=payload.customer.name||payload.customer.fullName||payload.customer.username;
    const packageName=payload.package?.name||payload.package?.planName||payload.customer.packageName||payload.customer.profile||"";
    const pdfNotify=await require("../services/invoicePdfNotification").sendInvoicePdfNotification({customer:payload.customer,transaction:{trx_id:trxId,channel:method,amount,status:"PAID",created_at:new Date()},event:"renewal",req});
    const pdfSuffix=require("../services/invoicePdfNotification").pdfLinkSuffix(pdfNotify);
    const companyName=await require("../services/tenantBrand").getTenantCompanyName();
    const notificationDispatch=require("../services/notificationDispatcher").dispatchNotification({
      userType:"pppoe",
      event:"renewal",
      customer:payload.customer,
      to:payload.customer.whatsapp_phone||payload.customer.whatsapp||payload.customer.phone||payload.customer.mobile||payload.customer.account_phone||payload.customer.mobile_number||payload.customer.contact_no,
            username:payload.customer.username,
      message:"আপনার "+companyName+" সংযোগ নবায়ন সম্পন্ন হয়েছে। নতুন মেয়াদ: "+newExpDate+"। ধন্যবাদ।"+pdfSuffix,
      variables:{name:notificationName,username:payload.customer.username,package:packageName,package_name:packageName,amount,gateway:method,trx_id:trxId,new_expiry_date:newExpDate,expiry_date:newExpDate}
    });
    notificationDispatch.task.then(result=>{if(!result?.success)console.error("[Manual Renewal] Customer 360 notification delivery failed:",JSON.stringify({username:payload.customer.username,results:result?.results||[],error:result?.error||null}));else console.info("[Manual Renewal] Customer 360 notification result:",JSON.stringify({username:payload.customer.username,results:result?.results||[]}));});
    return res.json({success:true,newExpDate,trxId,amount,method,message:"Payment recorded and customer renewed. Notification delivery is tracked separately."});}catch(error){return errorResponse(res,error);}}
async function changeCustomerPackage(req,res){
  try{
    const payload=await resolveCustomer360(req.tenantCustomer?.id??req.params.id,req.tenantScope);
    if(!payload)return res.status(404).json({success:false,message:"Customer not found."});
    const packageId=clean(req.body?.packageId,50);
    const p=await db.query("SELECT id,plan_name,profile_name,pool_name,price,duration_months,rate_limit,remote_address FROM packages WHERE id::text=$1 LIMIT 1",[packageId]);
    if(!p.rows.length)return res.status(404).json({success:false,message:"Package not found."});

    const plan=p.rows[0];
    const result=await applyPackageChange(payload,plan);
    const autoStatic=await maybeAutoAssignStaticIp({
      tenantId:req.tenantId,
      username:payload.customer.username,
      remoteAddress:payload.customer.remoteAddress||payload.customer.remote_address||"",
      poolName:plan.pool_name||plan.remote_address||"",
      profile:plan.profile_name,
      packageName:plan.plan_name
    }).catch(()=>null);

    await logAuditAction({
      customerId:payload.customer.id,
      adminId:getAdminId(req),
      action:"CHANGE_PACKAGE",
      details:{
        message:`Package changed to ${plan.plan_name}`,
        previousPackage:payload.customer.packageName,
        previousProfile:payload.customer.profile,
        newPackage:plan.plan_name,
        newProfile:plan.profile_name,
        newPool:plan.pool_name,
        newRateLimit:plan.rate_limit,
        sessionDisconnected:result.sessionDisconnected
      },
      ipAddress:getIpAddress(req)
    });

    return res.json({
      success:true,
      package:{
        id:plan.id,
        name:plan.plan_name,
        profileName:plan.profile_name,
        price:Number(plan.price||0),
        rateLimit:plan.rate_limit,
        poolName:plan.pool_name
      },
      sessionDisconnected:result.sessionDisconnected,
      ...(autoStatic?.ip?{autoAssignedStaticIp:autoStatic.ip}:{}),
      message:"Customer package changed successfully."
    });
  }catch(error){return errorResponse(res,error);}
}

// ---- Self-Care request flows: package change + MAC reset -----------------
// A customer submits a request from Self-Care; an admin approves or
// rejects it here. Submitting a request NEVER changes the customer's
// package, profile, bill, or MikroTik state — only an approve runs the
// shared package-change / MAC-unlock sequence. A request that is not
// pending returns 409 (no double-approve, no double-reject).

// Best-effort WhatsApp notice for a request decision. A missing phone or
// a delivery failure is only logged; it never fails the decision.
async function notifyRequestDecision(customer, message, event) {
  try {
    const to = String(customer?.whatsapp_phone || customer?.rawPhone || "").trim();
    if (!to) return;
    await require("../services/whatsappService").sendMessage({ to, message, event });
  } catch (notifyError) {
    console.warn("[REQUEST DECISION] WhatsApp notice failed for " + (customer?.username || "") + " (" + event + "):", notifyError && notifyError.message || notifyError);
  }
}

async function listPackageChangeRequests(req, res) {
  try {
    const status = String(req.query?.status || "pending").trim().toLowerCase();
    if (!["pending", "approved", "rejected", "all"].includes(status)) return res.status(400).json({ success: false, message: "status must be pending, approved, rejected or all." });
    const tenantId = requestTenantId(req);
    const customerId = positiveId(req.query?.customer_id);
    if(req.query?.customer_id!==undefined && !customerId)return res.status(400).json({success:false,message:"Invalid customer_id."});
    const result = await db.query(
      "SELECT r.id,r.customer_id,r.current_package_id,r.requested_package_id,r.note,r.status,r.admin_note,r.reviewed_by,r.created_at,r.updated_at,r.reviewed_at," +
      "c.username,c.full_name,c.phone," +
      "cp.plan_name AS current_plan_name,cp.price AS current_price," +
      "rp.plan_name AS requested_plan_name,rp.price AS requested_price,rp.rate_limit AS requested_rate_limit " +
      "FROM package_change_requests r " +
      "LEFT JOIN customers c ON c.id=r.customer_id AND c.tenant_id=r.tenant_id " +
      "LEFT JOIN packages cp ON cp.id=r.current_package_id AND cp.tenant_id=r.tenant_id " +
      "LEFT JOIN packages rp ON rp.id=r.requested_package_id AND rp.tenant_id=r.tenant_id " +
      "WHERE ($1::text='all' OR r.status=$1::text) " +
      "AND ($2::bigint IS NULL OR r.customer_id=$2) AND r.tenant_id=$4 " +
      "AND ($3::bigint[] IS NULL OR c.pop_id=ANY($3::bigint[])) " +
      "ORDER BY r.created_at DESC LIMIT 100",
      [status, customerId, tenantPopIds(req), tenantId]
    );
    return res.json({ success: true, requests: result.rows });
  } catch (error) { return errorResponse(res, error); }
}

async function approvePackageChangeRequest(req, res) {
  try {
    const companyName=await require("../services/tenantBrand").getTenantCompanyName();
    const requestId = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(requestId) || requestId <= 0) return res.status(400).json({ success: false, message: "A valid package change request id is required." });
    const found = await db.query("SELECT * FROM package_change_requests WHERE id=$1 LIMIT 1", [requestId]);
    const request = found.rows[0] || null;
    if (!request) return res.status(404).json({ success: false, message: "Package change request not found." });
    if (request.status !== "pending") return res.status(409).json({ success: false, code: "REQUEST_NOT_PENDING", message: "This package change request has already been reviewed." });
    if (!request.customer_id) return res.status(404).json({ success: false, message: "The customer for this request no longer exists." });
    const payload = await resolveCustomer360(request.customer_id, req.tenantScope);
    if (!payload) return res.status(404).json({ success: false, message: "Customer not found." });
    const planResult = await db.query("SELECT id,plan_name,profile_name,pool_name,price,duration_months,rate_limit,remote_address FROM packages WHERE id=$1 LIMIT 1", [request.requested_package_id]);
    const plan = planResult.rows[0] || null;
    if (!plan) return res.status(404).json({ success: false, message: "The requested package no longer exists." });
    // Consumer plans only (defence in depth): a request created before
    // the Self-Care filter must not apply a ৳0 / system profile.
    if (!isConsumerPackage(plan)) return res.status(400).json({ success: false, message: "The requested package is not available for a package change." });
    const adminId = getAdminId(req);
    // Claim the request first (atomic): only one approve can win, so a
    // second approve of the same request returns 409 without touching
    // the package again. If the package change then fails, the claim is
    // released back to pending so it can be retried.
    const claimed = await db.query("UPDATE package_change_requests SET status='approved',reviewed_by=$1,reviewed_at=NOW(),updated_at=NOW() WHERE id=$2 AND status='pending' RETURNING id,status,reviewed_at", [adminId, requestId]);
    if (!claimed.rows.length) return res.status(409).json({ success: false, code: "REQUEST_NOT_PENDING", message: "This package change request has already been reviewed." });
    let result;
    try {
      result = await applyPackageChange(payload, plan);
    } catch (applyError) {
      await db.query("UPDATE package_change_requests SET status='pending',reviewed_by=NULL,reviewed_at=NULL,updated_at=NOW() WHERE id=$1", [requestId]).catch(() => {});
      throw applyError;
    }
    await logAuditAction({
      customerId: payload.customer.id,
      adminId,
      action: "PACKAGE_CHANGE_REQUEST_APPROVED",
      details: {
        message: `Package change request approved: package changed to ${plan.plan_name}`,
        requestId,
        previousPackage: payload.customer.packageName,
        previousProfile: payload.customer.profile,
        newPackage: plan.plan_name,
        newProfile: plan.profile_name,
        newPrice: Number(plan.price || 0),
        sessionDisconnected: result.sessionDisconnected
      },
      ipAddress: getIpAddress(req)
    });
    await notifyRequestDecision(
      payload.customer,
      (companyName?companyName+": ":"")+"Your package change request was approved. Your plan is now " + plan.plan_name + " (৳" + Number(plan.price || 0).toFixed(2) + "/mo). Thank you!",
      "package_change_request"
    );
    return res.json({
      success: true,
      request: claimed.rows[0],
      package: { id: plan.id, name: plan.plan_name, profileName: plan.profile_name, price: Number(plan.price || 0), rateLimit: plan.rate_limit },
      sessionDisconnected: result.sessionDisconnected,
      message: "Package change approved. Customer package changed to " + plan.plan_name + "."
    });
  } catch (error) { return errorResponse(res, error); }
}

async function rejectPackageChangeRequest(req, res) {
  try {
    const companyName=await require("../services/tenantBrand").getTenantCompanyName();
    const requestId = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(requestId) || requestId <= 0) return res.status(400).json({ success: false, message: "A valid package change request id is required." });
    const reason = String(req.body?.reason || req.body?.admin_note || "").trim();
    if (!reason) return res.status(400).json({ success: false, message: "A reason is required to reject a package change request." });
    if (reason.length > 500) return res.status(400).json({ success: false, message: "Reason must be 500 characters or less." });
    const found = await db.query("SELECT * FROM package_change_requests WHERE id=$1 LIMIT 1", [requestId]);
    const request = found.rows[0] || null;
    if (!request) return res.status(404).json({ success: false, message: "Package change request not found." });
    if (request.status !== "pending") return res.status(409).json({ success: false, code: "REQUEST_NOT_PENDING", message: "This package change request has already been reviewed." });
    const adminId = getAdminId(req);
    const updated = await db.query("UPDATE package_change_requests SET status='rejected',admin_note=$1,reviewed_by=$2,reviewed_at=NOW(),updated_at=NOW() WHERE id=$3 AND status='pending' RETURNING id,status,admin_note,reviewed_at", [reason, adminId, requestId]);
    if (!updated.rows.length) return res.status(409).json({ success: false, code: "REQUEST_NOT_PENDING", message: "This package change request has already been reviewed." });
    await logAuditAction({
      customerId: request.customer_id || null,
      adminId,
      action: "PACKAGE_CHANGE_REQUEST_REJECTED",
      details: { message: "Package change request rejected.", requestId, reason },
      ipAddress: getIpAddress(req)
    });
    if (request.customer_id) {
      const customerResult = await db.query("SELECT username,phone,whatsapp_phone FROM customers WHERE id=$1 LIMIT 1", [request.customer_id]);
      const customer = customerResult.rows[0] || null;
      if (customer) {
        await notifyRequestDecision(
          { username: customer.username, whatsapp_phone: customer.whatsapp_phone, rawPhone: customer.phone },
          (companyName?companyName+": ":"")+"Your package change request was not approved. Reason: " + reason + ". Contact support if you have questions.",
          "package_change_request"
        );
      }
    }
    return res.json({ success: true, request: updated.rows[0], message: "Package change request rejected." });
  } catch (error) { return errorResponse(res, error); }
}

async function listMacResetRequests(req, res) {
  try {
    const status = String(req.query?.status || "pending").trim().toLowerCase();
    if (!["pending", "approved", "rejected", "all"].includes(status)) return res.status(400).json({ success: false, message: "status must be pending, approved, rejected or all." });
    const tenantId = requestTenantId(req);
    const customerId = positiveId(req.query?.customer_id);
    if(req.query?.customer_id!==undefined && !customerId)return res.status(400).json({success:false,message:"Invalid customer_id."});
    const result = await db.query(
      "SELECT r.id,r.customer_id,r.note,r.status,r.admin_note,r.reviewed_by,r.created_at,r.updated_at,r.reviewed_at," +
      "c.username,c.full_name,c.phone,c.router_mac " +
      "FROM mac_reset_requests r " +
      "LEFT JOIN customers c ON c.id=r.customer_id AND c.tenant_id=r.tenant_id " +
      "WHERE ($1::text='all' OR r.status=$1::text) " +
      "AND ($2::bigint IS NULL OR r.customer_id=$2) AND r.tenant_id=$4 " +
      "AND ($3::bigint[] IS NULL OR c.pop_id=ANY($3::bigint[])) " +
      "ORDER BY r.created_at DESC LIMIT 100",
      [status, customerId, tenantPopIds(req), tenantId]
    );
    return res.json({ success: true, requests: result.rows });
  } catch (error) { return errorResponse(res, error); }
}

async function approveMacResetRequest(req, res) {
  try {
    const companyName=await require("../services/tenantBrand").getTenantCompanyName();
    const requestId = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(requestId) || requestId <= 0) return res.status(400).json({ success: false, message: "A valid MAC reset request id is required." });
    const found = await db.query("SELECT * FROM mac_reset_requests WHERE id=$1 LIMIT 1", [requestId]);
    const request = found.rows[0] || null;
    if (!request) return res.status(404).json({ success: false, message: "MAC reset request not found." });
    if (request.status !== "pending") return res.status(409).json({ success: false, code: "REQUEST_NOT_PENDING", message: "This MAC reset request has already been reviewed." });
    if (!request.customer_id) return res.status(404).json({ success: false, message: "The customer for this request no longer exists." });
    const payload = await resolveCustomer360(request.customer_id, req.tenantScope);
    if (!payload) return res.status(404).json({ success: false, message: "Customer not found." });
    const adminId = getAdminId(req);
    // Claim first (same as the package change approve): only one approve
    // can win; a failed unlock releases the claim back to pending.
    const claimed = await db.query("UPDATE mac_reset_requests SET status='approved',reviewed_by=$1,reviewed_at=NOW(),updated_at=NOW() WHERE id=$2 AND status='pending' RETURNING id,status,reviewed_at", [adminId, requestId]);
    if (!claimed.rows.length) return res.status(409).json({ success: false, code: "REQUEST_NOT_PENDING", message: "This MAC reset request has already been reviewed." });
    let result;
    try {
      result = await applyMacUnlock(payload, adminId);
    } catch (applyError) {
      await db.query("UPDATE mac_reset_requests SET status='pending',reviewed_by=NULL,reviewed_at=NULL,updated_at=NOW() WHERE id=$1", [requestId]).catch(() => {});
      throw applyError;
    }
    await logAuditAction({
      customerId: payload.customer.id,
      adminId,
      action: "MAC_RESET_REQUEST_APPROVED",
      details: {
        message: "MAC reset request approved: MAC lock removed" + (result.previousMac ? " (was " + result.previousMac + ")" : "") + ". The customer can now connect from a new router.",
        requestId,
        username: payload.customer.username,
        previousMac: result.previousMac || null,
        alreadyUnlocked: result.alreadyUnlocked
      },
      ipAddress: getIpAddress(req)
    });
    await notifyRequestDecision(
      payload.customer,
      (companyName?companyName+": ":"")+"Your MAC reset request was approved. Your router MAC lock has been removed — your new router can now connect. Thank you!",
      "mac_reset_request"
    );
    return res.json({
      success: true,
      request: claimed.rows[0],
      previousMac: result.previousMac || null,
      alreadyUnlocked: result.alreadyUnlocked,
      message: "MAC reset approved. The MAC lock has been removed."
    });
  } catch (error) { return errorResponse(res, error); }
}

async function rejectMacResetRequest(req, res) {
  try {
    const companyName=await require("../services/tenantBrand").getTenantCompanyName();
    const requestId = Number(String(req.params.id || "").trim());
    if (!Number.isFinite(requestId) || requestId <= 0) return res.status(400).json({ success: false, message: "A valid MAC reset request id is required." });
    const reason = String(req.body?.reason || req.body?.admin_note || "").trim();
    if (!reason) return res.status(400).json({ success: false, message: "A reason is required to reject a MAC reset request." });
    if (reason.length > 500) return res.status(400).json({ success: false, message: "Reason must be 500 characters or less." });
    const found = await db.query("SELECT * FROM mac_reset_requests WHERE id=$1 LIMIT 1", [requestId]);
    const request = found.rows[0] || null;
    if (!request) return res.status(404).json({ success: false, message: "MAC reset request not found." });
    if (request.status !== "pending") return res.status(409).json({ success: false, code: "REQUEST_NOT_PENDING", message: "This MAC reset request has already been reviewed." });
    const adminId = getAdminId(req);
    const updated = await db.query("UPDATE mac_reset_requests SET status='rejected',admin_note=$1,reviewed_by=$2,reviewed_at=NOW(),updated_at=NOW() WHERE id=$3 AND status='pending' RETURNING id,status,admin_note,reviewed_at", [reason, adminId, requestId]);
    if (!updated.rows.length) return res.status(409).json({ success: false, code: "REQUEST_NOT_PENDING", message: "This MAC reset request has already been reviewed." });
    await logAuditAction({
      customerId: request.customer_id || null,
      adminId,
      action: "MAC_RESET_REQUEST_REJECTED",
      details: { message: "MAC reset request rejected.", requestId, reason },
      ipAddress: getIpAddress(req)
    });
    if (request.customer_id) {
      const customerResult = await db.query("SELECT username,phone,whatsapp_phone FROM customers WHERE id=$1 LIMIT 1", [request.customer_id]);
      const customer = customerResult.rows[0] || null;
      if (customer) {
        await notifyRequestDecision(
          { username: customer.username, whatsapp_phone: customer.whatsapp_phone, rawPhone: customer.phone },
          (companyName?companyName+": ":"")+"Your MAC reset request was not approved. Reason: " + reason + ". Contact support if you have questions.",
          "mac_reset_request"
        );
      }
    }
    return res.json({ success: true, request: updated.rows[0], message: "MAC reset request rejected." });
  } catch (error) { return errorResponse(res, error); }
}


// ---- Customer identity photos (customer photo + NID front/back) ----
// Photos are stored PERMANENTLY in PostgreSQL (customer_identity_media,
// bytea) — never on the panel filesystem. Render's filesystem is
// ephemeral: files written under public/uploads/customers/ vanished on
// every redeploy/restart while the DB kept the dead /uploads/... URL.
// The customers row keeps only the stable serving URL
// /api/customers/<id>/media/<slot>. Legacy /uploads/... URLs still
// stored for a customer are unlinked best-effort when the slot is
// replaced or the customer is deleted; only URLs matching the expected
// per-customer pattern are ever unlinked.
const IDENTITY_PHOTO_DIR = process.env.CUSTOMER_PHOTO_UPLOAD_DIR || path.join(__dirname, "..", "public", "uploads", "customers");
fs.mkdirSync(IDENTITY_PHOTO_DIR, { recursive: true });
const IDENTITY_PHOTO_SLOTS = { photo: "photo_url", nid_front: "nid_front_url", nid_back: "nid_back_url" };
const IDENTITY_MEDIA_MIME = { ".jpg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
const IDENTITY_MEDIA_SLOTS = ["photo", "nid_front", "nid_back"];
function identityMediaUrl(customerId, slot) {
  return "/api/customers/" + customerId + "/media/" + slot;
}
const IDENTITY_PHOTO_MAX_BYTES = 2 * 1024 * 1024;

function detectIdentityImage(buffer) {
  if (!buffer || buffer.length < 3) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return ".jpg";
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return ".png";
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return ".webp";
  return null;
}

function isCustomerPhotoUrl(value) {
  return /^\/uploads\/customers\/\d+-(photo|nid_front|nid_back)-\d+\.(jpg|jpeg|png|webp)$/.test(String(value || ""));
}


// ---------------------------------------------------------------------------
// Customer contact verification (WhatsApp OTP for phone, email OTP for
// email). A customer may only be created once the phone is verified, and an
// email is verified whenever one is entered. Codes are 6 digits, valid for
// 10 minutes, stored as HMAC-SHA256 (never plain). A successful check issues
// a single-use verification token (sha256 only, 30 minutes) that
// create/update consume to stamp phone_verified_at / email_verified_at.
// ---------------------------------------------------------------------------
const VERIFICATION_CODE_TTL_MS = 10 * 60 * 1000;
const VERIFICATION_TOKEN_TTL_MS = 30 * 60 * 1000;
const VERIFICATION_MAX_SENDS_PER_HOUR = 3;
const VERIFICATION_SEND_COOLDOWN_MS = 60 * 1000;
const VERIFICATION_MAX_ATTEMPTS = 5;

function verificationHashSecret() {
  return process.env.OTP_HASH_SECRET || process.env.ADMIN_SESSION_SECRET || process.env.SESSION_SECRET || "";
}

function hashVerificationCode(channel, target, code) {
  return crypto.createHmac("sha256", verificationHashSecret()).update(channel + ":" + target + ":" + code).digest("hex");
}

function hashVerificationToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function safeEqualHex(a, b) {
  try {
    const left = Buffer.from(String(a || ""), "hex");
    const right = Buffer.from(String(b || ""), "hex");
    if (left.length !== right.length) return false;
    return crypto.timingSafeEqual(left, right);
  } catch (_) {
    return false;
  }
}

function normalizeVerificationPhone(value) {
  const digits = String(value || "").replace(/[^0-9]/g, "");
  if (/^8801[3-9]\d{8}$/.test(digits)) return digits;
  if (/^01[3-9]\d{8}$/.test(digits)) return "88" + digits;
  if (/^1[3-9]\d{8}$/.test(digits)) return "880" + digits;
  return null;
}


// Coordinates: { present:false } = not sent (keep the stored value on
// update, NULL on create); { present:true, value } = sent; invalid = bad.
function parseCoordinate(value, min, max) {
  if (value === undefined || value === null) return { present: false };
  const raw = String(value).trim();
  if (!raw) return { present: true, value: null };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return { present: true, invalid: true };
  return { present: true, value: n };
}
function parseLocationUrl(value) {
  if (value === undefined || value === null) return { present: false };
  const raw = String(value).trim().slice(0, 1000);
  if (!raw) return { present: true, value: null };
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return { present: true, invalid: true };
    const host = u.hostname.toLowerCase();
    if (host !== "google.com" && host !== "maps.google.com" && !host.endsWith(".google.com") && host !== "goo.gl" && host !== "maps.app.goo.gl") return { present: true, invalid: true };
    return { present: true, value: u.toString() };
  } catch (_) { return { present: true, invalid: true }; }
}

// Finds a customer by phone in EITHER format (017... or 88017...): both
// sides are compared in the canonical 880 form. excludeKey is a customer
// id or username to ignore (editing the same customer). popIds limits the
// search to a tenant's POPs (null = no filter).
async function findCustomerByPhone(queryFn, phone, excludeKey, popIds) {
  const canonical = normalizeVerificationPhone(phone);
  if (!canonical) return null;
  const params = [canonical];
  const conditions = ["n.phone880 = $1"];
  const exclude = excludeKey !== undefined && excludeKey !== null && String(excludeKey).trim() !== "" ? String(excludeKey).trim() : "";
  if (exclude) { params.push(exclude); conditions.push("NOT (n.id::text = $" + params.length + " OR LOWER(n.username) = LOWER($" + params.length + "))"); }
  if (Array.isArray(popIds)) { params.push(popIds); conditions.push("($" + params.length + "::bigint[] IS NULL OR n.pop_id = ANY($" + params.length + "::bigint[]))"); }
  const runQuery = typeof queryFn === "function" ? queryFn : queryFn.query.bind(queryFn);
  const rows = await runQuery(
    `SELECT n.id, n.full_name, n.username, n.phone, n.pop_id FROM (
       SELECT id, full_name, username, phone, pop_id,
         CASE
           WHEN digits LIKE '880%' THEN digits
           WHEN digits LIKE '01%' THEN '880' || substr(digits, 2)
           WHEN digits LIKE '1%' AND length(digits) = 10 THEN '880' || digits
           ELSE digits
         END AS phone880
       FROM (SELECT id, full_name, username, phone, pop_id, regexp_replace(phone, '[^0-9]', '', 'g') AS digits FROM customers) s
     ) n WHERE ` + conditions.join(" AND ") + ` LIMIT 1`,
    params
  );
  return rows.rows?.[0] || null;
}

async function checkPhone(req, res) {
  const phone = normalizeVerificationPhone(req.query?.phone);
  if (!phone) return res.status(400).json({ success: false, message: "Enter a valid Bangladesh mobile number (01XXXXXXXXX)." });
  const excludeKey = String(req.query?.excludeId || req.query?.exclude || "").trim();
  const match = await findCustomerByPhone(db, req.query.phone, excludeKey || null, tenantPopIds(req));
  if (!match) return res.json({ success: true, exists: false });
  return res.json({ success: true, exists: true, customer: { id: match.id, full_name: match.full_name, username: match.username } });
}

function normalizeVerificationEmail(value) {
  const email = String(value || "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

function verificationCodeMessage(code, companyName) {
  // companyName defaults to the root brand for direct callers (tests, legacy
  // paths); tenant callers pass their own brand explicitly.
  const brand = require("../services/tenantBrand").fallbackCompanyName(companyName);
  return brand + " verification code: " + code + ". It expires in 10 minutes.";
}

async function sendVerificationCode(req, res) {
  try {
    const companyName=await require("../services/tenantBrand").getTenantCompanyName();
    const channel = String(req.body?.channel || "").trim().toLowerCase();
    if (channel !== "whatsapp" && channel !== "email") {
      return res.status(400).json({ success: false, message: "Choose WhatsApp or email verification." });
    }
    const target = channel === "whatsapp" ? normalizeVerificationPhone(req.body?.target) : normalizeVerificationEmail(req.body?.target);
    if (!target) {
      return res.status(400).json({ success: false, message: channel === "whatsapp" ? "Enter a valid Bangladesh mobile number (01XXXXXXXXX)." : "Enter a valid email address." });
    }
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const sends = await db.query(
      "SELECT created_at FROM customer_verifications WHERE channel=$1 AND target=$2 AND created_at>$3 ORDER BY created_at DESC",
      [channel, target, hourAgo]
    );
    if (sends.rows.length >= VERIFICATION_MAX_SENDS_PER_HOUR) {
      return res.status(429).json({ success: false, code: "VERIFICATION_RATE_LIMITED", message: "Too many codes sent. Wait a while and try again." });
    }
    const last = sends.rows[0];
    if (last && Date.now() - new Date(last.created_at).getTime() < VERIFICATION_SEND_COOLDOWN_MS) {
      const waitSeconds = Math.ceil((VERIFICATION_SEND_COOLDOWN_MS - (Date.now() - new Date(last.created_at).getTime())) / 1000);
      return res.status(429).json({ success: false, code: "VERIFICATION_RATE_LIMITED", retryAfterSeconds: waitSeconds, message: "Wait " + waitSeconds + " seconds before requesting another code." });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashVerificationCode(channel, target, code);
    const expiresAt = new Date(Date.now() + VERIFICATION_CODE_TTL_MS);
    // A new code invalidates any earlier live code for the same target.
    await db.query(
      "UPDATE customer_verifications SET consumed_at=NOW() WHERE channel=$1 AND target=$2 AND consumed_at IS NULL",
      [channel, target]
    );
    const inserted = await db.query(
      "INSERT INTO customer_verifications (channel, target, code_hash, expires_at) VALUES ($1,$2,$3,$4) RETURNING id",
      [channel, target, codeHash, expiresAt]
    );
    const rowId = inserted.rows[0]?.id;
    try {
      if (channel === "whatsapp") {
        // sendMessage returns {skipped:true} (not a throw) when this tenant
        // has not linked WhatsApp — treat it exactly like a failed send so
        // the code is consumed and the caller is told it was not sent.
        const sent = await require("../services/whatsappService").sendMessage({ to: target, message: verificationCodeMessage(code, companyName), event: "customer_verification", sensitive: true });
        if (!sent || sent.success === false) throw new Error((sent && sent.reason) || "WhatsApp is not linked. Connect WhatsApp first.");
      } else {
        const sent = await require("../services/emailService").sendEmail({ to: target, subject: (companyName?companyName+" ":"")+"verification code", text: verificationCodeMessage(code, companyName), html: "<p>" + verificationCodeMessage(code, companyName) + "</p>", event: "customer_verification", sensitive: true });
        if (!sent || sent.success === false) throw new Error((sent && sent.error) || "Email could not be sent. Check the email settings and try again.");
      }
    } catch (sendError) {
      if (rowId) await db.query("UPDATE customer_verifications SET consumed_at=NOW() WHERE id=$1", [rowId]);
      return res.status(503).json({ success: false, code: "VERIFICATION_SEND_FAILED", message: sendError.message || "The verification code could not be sent. Try again." });
    }
    return res.json({ success: true, message: "Verification code sent.", retryAfterSeconds: VERIFICATION_SEND_COOLDOWN_MS / 1000 });
  } catch (error) { return errorResponse(res, error); }
}

async function checkVerificationCode(req, res) {
  try {
    const channel = String(req.body?.channel || "").trim().toLowerCase();
    const code = String(req.body?.code || "").trim();
    if ((channel !== "whatsapp" && channel !== "email") || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ success: false, message: "Enter the 6-digit verification code." });
    }
    const target = channel === "whatsapp" ? normalizeVerificationPhone(req.body?.target) : normalizeVerificationEmail(req.body?.target);
    if (!target) return res.status(400).json({ success: false, message: "Invalid or expired code." });
    const found = await db.query(
      "SELECT id, code_hash, attempts, expires_at FROM customer_verifications WHERE channel=$1 AND target=$2 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
      [channel, target]
    );
    const row = found.rows[0] || null;
    if (!row) return res.status(400).json({ success: false, message: "Invalid or expired code." });
    if (Number(row.attempts) >= VERIFICATION_MAX_ATTEMPTS) {
      await db.query("UPDATE customer_verifications SET consumed_at=NOW() WHERE id=$1", [row.id]);
      return res.status(400).json({ success: false, message: "Too many wrong attempts. Request a new code." });
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      return res.status(400).json({ success: false, message: "Invalid or expired code." });
    }
    if (!safeEqualHex(hashVerificationCode(channel, target, code), row.code_hash)) {
      const attempts = Number(row.attempts) + 1;
      await db.query("UPDATE customer_verifications SET attempts=$1, consumed_at=CASE WHEN $1>=$2 THEN NOW() ELSE consumed_at END WHERE id=$3", [attempts, VERIFICATION_MAX_ATTEMPTS, row.id]);
      return res.status(400).json({ success: false, attemptsRemaining: Math.max(0, VERIFICATION_MAX_ATTEMPTS - attempts), message: attempts >= VERIFICATION_MAX_ATTEMPTS ? "Too many wrong attempts. Request a new code." : "Invalid code. Try again." });
    }
    const token = crypto.randomBytes(32).toString("hex");
    await db.query(
      "UPDATE customer_verifications SET consumed_at=NOW(), verification_token_hash=$1, token_expires_at=$2 WHERE id=$3",
      [hashVerificationToken(token), new Date(Date.now() + VERIFICATION_TOKEN_TTL_MS), row.id]
    );
    return res.json({ success: true, message: "Verified.", verificationToken: token, expiresInSeconds: VERIFICATION_TOKEN_TTL_MS / 1000 });
  } catch (error) { return errorResponse(res, error); }
}

async function completeCustomerVerification(req, res) {
  try {
    const channel = String(req.body?.channel || "").trim().toLowerCase();
    const token = String(req.body?.token || "").trim();
    if (channel !== "whatsapp" && channel !== "email") {
      return res.status(400).json({ success: false, message: "Choose WhatsApp or email verification." });
    }
    if (!token) return res.status(400).json({ success: false, message: "Verification token is required." });
    const id = clean(req.tenantCustomer?.id??req.params.id, 100);
    const found = await db.query("SELECT * FROM customers WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1", [id, tenantPopIds(req)]);
    const row = found.rows[0] || null;
    if (!row) return res.status(404).json({ success: false, message: "Customer not found." });
    const target = channel === "whatsapp" ? normalizeVerificationPhone(row.phone) : normalizeVerificationEmail(row.email);
    if (!target) return res.status(400).json({ success: false, message: channel === "whatsapp" ? "Customer has no valid phone number to verify." : "Customer has no email address to verify." });
    const ok = await consumeVerificationToken(db, { channel, target, token });
    if (!ok) return res.status(400).json({ success: false, code: "VERIFICATION_TOKEN_INVALID", message: "Invalid or expired verification token. Send a new code and try again." });
    const column = channel === "whatsapp" ? "phone_verified_at" : "email_verified_at";
    const updated = await db.query("UPDATE customers SET " + column + "=NOW(), updated_at=NOW() WHERE id=$1 RETURNING phone_verified_at, email_verified_at", [row.id]);
    if (!updated.rows.length) {
      // The stamp did not land (e.g. the row belongs to another tenant than
      // the active host): say so instead of a fake success that leaves the
      // customer Unverified in Customer 360 and the Customer List.
      return res.status(409).json({ success: false, code: "VERIFICATION_NOT_SAVED", message: "Verification could not be saved for this customer on this panel. Open the customer on their own tenant panel and try again." });
    }
    const stamped = updated.rows[0] || {};
    return res.json({ success: true, message: "Customer verified.", phone_verified_at: stamped.phone_verified_at || null, email_verified_at: stamped.email_verified_at || null });
  } catch (error) { return errorResponse(res, error); }
}

// Atomically consumes a single-use verification token. Returns true only
// when the token hash matches a live row for this channel+target. The code
// check already set consumed_at on the row, so single-use is enforced by
// nulling the token hash itself on consume, not by consumed_at.
async function consumeVerificationToken(client, { channel, target, token, customerId }) {
  if (!target || !token) return false;
  const hasCustomer = customerId !== undefined && customerId !== null && String(customerId) !== "";
  const result = await client.query(
    "UPDATE customer_verifications SET consumed_at=NOW(), verification_token_hash=NULL, token_expires_at=NULL WHERE verification_token_hash=$1 AND channel=$2 AND target=$3 AND token_expires_at>NOW()" + (hasCustomer ? " AND customer_id=$4" : "") + " RETURNING id",
    hasCustomer ? [hashVerificationToken(token), channel, target, customerId] : [hashVerificationToken(token), channel, target]
  );
  return result.rows.length > 0;
}
const identityPhotoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: IDENTITY_PHOTO_MAX_BYTES, files: 3 },
  fileFilter(_req, file, cb) {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if ([".jpg", ".jpeg", ".png", ".webp"].includes(ext) && ["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) return cb(null, true);
    cb(Object.assign(new Error("Upload a JPG, PNG, or WEBP image (maximum 2 MB)."), { status: 415 }));
  }
}).fields([
  { name: "photo", maxCount: 1 },
  { name: "nid_front", maxCount: 1 },
  { name: "nid_back", maxCount: 1 }
]);

function identityPhotoUploadError(err, _req, res, next) {
  if (!err) return next();
  return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : (err.status || 400)).json({ success: false, error: err.code === "LIMIT_FILE_SIZE" ? "Image must be 2 MB or smaller." : err.message });
}

async function uploadIdentityPhotos(req, res) {
  const id = clean(req.tenantCustomer?.id??req.params.id, 100);
  if (!id) return res.status(400).json({ success: false, message: "Customer ID or username is required." });
  try {
    const current = await db.query("SELECT * FROM customers WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1", [id, tenantPopIds(req)]);
    if (!current.rows.length) return res.status(404).json({ success: false, message: "Customer not found." });
    const row = current.rows[0];
    const files = req.files || {};
    const removals = Object.keys(IDENTITY_PHOTO_SLOTS).filter((slot) => String(req.body?.["remove_" + slot] || "") === "1");
    const provided = Object.keys(IDENTITY_PHOTO_SLOTS).filter((slot) => Array.isArray(files[slot]) && files[slot][0]);
    if (!provided.length && !removals.length) return res.status(400).json({ success: false, message: "Choose a customer photo or NID photo to upload." });
    const updates = {};
    const oldPaths = [];
    try {
      // Media bytes + URL columns update atomically: a failed upload
      // rolls back both, so the row never points at bytes that do not
      // exist (and vice versa). No file is ever written to disk.
      const updated = await db.withTransaction(async (client) => {
        for (const slot of provided) {
          const file = files[slot][0];
          const ext = detectIdentityImage(file.buffer);
          if (!ext) {
            const error = new Error("Image content is invalid. Upload a JPG, PNG, or WEBP file.");
            error.status = 415;
            throw error;
          }
          await client.query(
            "INSERT INTO customer_identity_media (customer_id, slot, mime, data, size_bytes, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,NOW(),NOW()) ON CONFLICT (customer_id, slot) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data, size_bytes=EXCLUDED.size_bytes, updated_at=NOW()",
            [row.id, slot, IDENTITY_MEDIA_MIME[ext], file.buffer, file.buffer.length]
          );
          updates[IDENTITY_PHOTO_SLOTS[slot]] = identityMediaUrl(row.id, slot);
          const oldUrl = String(row[IDENTITY_PHOTO_SLOTS[slot]] || "");
          if (isCustomerPhotoUrl(oldUrl)) oldPaths.push(path.join(IDENTITY_PHOTO_DIR, path.basename(oldUrl)));
        }
        for (const slot of removals) {
          const column = IDENTITY_PHOTO_SLOTS[slot];
          if (updates[column] !== undefined) continue;
          updates[column] = null;
          await client.query("DELETE FROM customer_identity_media WHERE customer_id=$1 AND slot=$2", [row.id, slot]);
          const oldUrl = String(row[column] || "");
          if (isCustomerPhotoUrl(oldUrl)) oldPaths.push(path.join(IDENTITY_PHOTO_DIR, path.basename(oldUrl)));
        }
        const columns = Object.keys(updates);
        const setClause = columns.map((column, i) => column + "=$" + (i + 1)).join(", ");
        const params = columns.map((column) => updates[column]);
        params.push(row.id);
        const result = await client.query("UPDATE customers SET " + setClause + ", updated_at=NOW() WHERE id=$" + (columns.length + 1) + " RETURNING photo_url, nid_front_url, nid_back_url", params);
        return result.rows[0] || {};
      });
      for (const oldPath of oldPaths) await fs.promises.unlink(oldPath).catch(() => {});
      const out = updated;
      return res.json({ success: true, photo_url: out.photo_url || null, nid_front_url: out.nid_front_url || null, nid_back_url: out.nid_back_url || null });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ success: false, error: error.message });
      throw error;
    }
  } catch (error) { return errorResponse(res, error); }
}


// Serves one identity-media slot straight from PostgreSQL. The URL is
// stable per customer+slot (/api/customers/<id>/media/<slot>), so it
// survives redeploys and restarts; a replaced photo keeps the same URL
// and is therefore served with no-cache (the bytes are re-read).
async function getCustomerMedia(req, res) {
  const id = clean(req.tenantCustomer?.id??req.params.id, 100);
  const slot = String(req.params.slot || "");
  if (!id) return res.status(400).json({ success: false, message: "Customer ID or username is required." });
  if (!IDENTITY_MEDIA_SLOTS.includes(slot)) return res.status(404).json({ success: false, message: "Unknown media slot." });
  try {
    const current = await db.query("SELECT * FROM customers WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND ($2::bigint[] IS NULL OR pop_id=ANY($2::bigint[])) ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1", [id, tenantPopIds(req)]);
    if (!current.rows.length) return res.status(404).json({ success: false, message: "Customer not found." });
    const media = await db.query("SELECT mime, data, size_bytes FROM customer_identity_media WHERE customer_id=$1 AND slot=$2 LIMIT 1", [current.rows[0].id, slot]);
    const mediaRow = media.rows[0] || null;
    if (!mediaRow || !mediaRow.data) return res.status(404).json({ success: false, message: "No image saved for this slot." });
    const body = Buffer.isBuffer(mediaRow.data) ? mediaRow.data : Buffer.from(mediaRow.data);
    res.setHeader("Content-Type", String(mediaRow.mime || "application/octet-stream"));
    res.setHeader("Content-Length", String(mediaRow.size_bytes || body.length));
    res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
    res.setHeader("Content-Disposition", "inline");
    return res.send(body);
  } catch (error) { return errorResponse(res, error); }
}


async function loadCustomerForInvoice(idOrUsername, tenantId, { byUsername = false } = {}) {
  const raw = String(idOrUsername || '').trim();
  if (!raw) return null;
  // Numeric paths select a database ID. Explicit username callers opt in to
  // username-only matching; a numeric PPPoE username cannot select another ID.
  // tenantId (when given, e.g. from a signed public-invoice token) is an
  // explicit filter on top of ALS scoping: a token for another tenant can
  // never load this tenant's customer.
  const tid = Number(tenantId);
  const tenantFilter = Number.isSafeInteger(tid) && tid >= 1 ? ' AND c.tenant_id = $2' : '';
  const params = Number.isSafeInteger(tid) && tid >= 1 ? [raw, tid] : [raw];
  const res = await db.query(
    `SELECT c.*,
            p.price AS package_price,
            p.plan_name AS package_plan_name,
            r.router_name AS router_name
       FROM customers c
       LEFT JOIN packages p ON LOWER(p.plan_name) = LOWER(c.package_name)
       LEFT JOIN router_devices r ON r.id::text = c.router_id
      WHERE ${byUsername ? 'LOWER(c.username) = LOWER($1)' : "(c.id::text = $1 OR LOWER(c.username) = LOWER($1)) AND (c.id::text=$1 OR $1 !~ '^[0-9]+$')"}${tenantFilter}
      ORDER BY CASE WHEN c.id::text=$1 THEN 0 ELSE 1 END,c.id LIMIT 1`,
    params
  );
  const row = res.rows?.[0] || null;
  if (row && !row.address && row.installation_address) row.address = row.installation_address;
  return row;
}

async function loadTransactionReceipt(customerUsername, trxId, tenantId) {
  const tx = String(trxId || '').trim();
  const username = String(customerUsername || '').trim();
  if (!tx || !username) return null;
  const tid = Number(tenantId);
  const tenantFilter = Number.isSafeInteger(tid) && tid >= 1 ? ' AND tenant_id = $3' : '';
  const params = Number.isSafeInteger(tid) && tid >= 1 ? [tx, username, tid] : [tx, username];
  const res = await db.query(
    `SELECT * FROM transactions
      WHERE trx_id = $1
        AND LOWER(TRIM(COALESCE(matched_username, ''))) = LOWER($2)
        AND LOWER(TRIM(status)) IN ('paid', 'processed')${tenantFilter}
      LIMIT 1`,
    params
  );
  return res.rows?.[0] || null;
}


// Latest qualifying payment transaction for a customer (invoice PAID truth:
// status paid/processed/completed/success). Tenant filter mirrors
// loadTransactionReceipt: explicit when given (signed public token), ALS
// scoping otherwise. Never throws into the PDF path: no payment row simply
// means the invoice falls back to the customer-record evaluation.
async function loadLatestQualifyingPayment(customerUsername, tenantId) {
  const username = String(customerUsername || "").trim();
  if (!username) return null;
  const tid = Number(tenantId);
  const tenantFilter = Number.isSafeInteger(tid) && tid >= 1 ? " AND tenant_id = $2" : "";
  const params = Number.isSafeInteger(tid) && tid >= 1 ? [username, tid] : [username];
  try {
    const res = await db.query(
      `SELECT * FROM transactions
        WHERE LOWER(TRIM(COALESCE(matched_username, ''))) = LOWER($1)
          AND LOWER(TRIM(status)) IN ('paid', 'processed', 'completed', 'success')${tenantFilter}
        ORDER BY created_at DESC
        LIMIT 1`,
      params
    );
    return res.rows?.[0] || null;
  } catch (_) { return null; }
}


async function ensurePersistentInvoice(customer, payment, tenantId) {
  try {
    const invoiceService = require("../services/invoiceService");
    const tenantContext = require("../services/tenantContext");
    const store = tenantContext.getTenantStore();
    const tid = tenantContext.parseValidTenantId(tenantId)
      ?? tenantContext.parseValidTenantId(customer?.tenant_id)
      ?? (store && store.unscoped !== true ? tenantContext.parseValidTenantId(store.tenantId) : null);
    if (!tid) return null;
    if (payment?.trx_id || payment?.id) {
      return await invoiceService.issueInvoice({ tenantId: tid, customer, amount: Number(payment.amount || customer.monthly_bill || 0),
        paidAmount: Number(payment.amount || 0), sourceType: "transaction", sourceId: payment.trx_id || payment.id });
    }
    const latest = await invoiceService.latestInvoiceForCustomer(tid, customer.id);
    if (latest) return latest;
    const amount = Number(customer.monthly_bill || customer.package_price || 0);
    if (!(amount > 0)) return null;
    return await invoiceService.issueInvoice({ tenantId: tid, customer, amount, paidAmount: 0,
      sourceType: "cycle", sourceId: `${customer.id}:${String(customer.expiration_date || "").slice(0, 10) || new Date().toISOString().slice(0, 7)}` });
  } catch (_) { return null; }
}

async function downloadInvoicePdf(req, res) {
  try {
    const customer = await loadCustomerForInvoice(req.tenantCustomer?.id ?? req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });
    const pdfBranding = require('../services/pdfBranding');
    const invoicePdfService = require('../services/invoicePdfService');
    // Branding is bound to the customer's own tenant record, not the ambient
    // request context (admin, reseller, cron and signed links all land here).
    const { brand, settings, tenantId: docTenantId } = await pdfBranding.resolveDocumentBrand({ customer, tenantId: req.tenantId });
    // ?vat= is accepted for old links but IGNORED: VAT comes from Settings -> Tax.
    const cycleLabel = String(req.query?.cycle || '').trim().slice(0, 60);
    const payment = await loadLatestQualifyingPayment(customer.username, docTenantId);
    const invoice = await ensurePersistentInvoice(customer, payment, docTenantId);
    const pdfBuffer = await invoicePdfService.generateInvoicePdfBuffer({ customer, payment, brand, settings, tenantId: docTenantId, cycleLabel, invoice });
    const safeUser = String(customer.username || customer.id).replace(/[^a-zA-Z0-9._-]+/g, '_');
    const stamp = new Date().toISOString().slice(0, 7);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${brandFilePrefix(brand, docTenantId)}-Invoice-${safeUser}-${stamp}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(pdfBuffer);
  } catch (err) {
    console.error('[Customer Invoice PDF]', err?.message || err);
    return res.status(500).json({ success: false, message: 'Unable to generate PDF invoice.' });
  }
}

async function emailInvoicePdf(req, res) {
  try {
    const customer = await loadCustomerForInvoice(req.tenantCustomer?.id ?? req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });
    const recipient = String(req.body?.email || customer.email || '').trim();
    if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
      return res.status(400).json({ success: false, message: 'Customer does not have a valid email address.' });
    }
    const pdfBranding = require('../services/pdfBranding');
    const invoicePdfService = require('../services/invoicePdfService');
    const emailService = require('../services/emailService');
    const { brand, settings, tenantId: docTenantId } = await pdfBranding.resolveDocumentBrand({ customer, tenantId: req.tenantId });
    const cycleLabel = String(req.body?.cycle || '').trim().slice(0, 60);
    const payment = await loadLatestQualifyingPayment(customer.username, docTenantId);
    const invoice = await ensurePersistentInvoice(customer, payment, docTenantId);
    const pdfBuffer = await invoicePdfService.generateInvoicePdfBuffer({ customer, payment, brand, settings, tenantId: docTenantId, cycleLabel, invoice });
    const company = String(brand.company_name || "").trim();
    const stamp = new Date().toISOString().slice(0, 7);
    const filename = `${brandFilePrefix(brand, docTenantId)}-Invoice-${String(customer.username || customer.id).replace(/[^a-zA-Z0-9._-]+/g, '_')}-${stamp}.pdf`;
    const sendRes = await emailService.sendEmail({
      to: recipient,
      subject: `${company ? company + " " : ""}Monthly Internet Invoice (${stamp}) — ${customer.full_name || customer.username}`,
      text: `Dear ${customer.full_name || customer.username},\n\nPlease find attached your monthly broadband invoice from ${company}.\nAccount: ${customer.username}\nPackage: ${customer.package_name || customer.profile || 'Broadband'}\nAmount: BDT ${Number(customer.monthly_bill || 0).toFixed(2)}\n\nThank you,\n${company}`,
      html: `<p>Dear ${String(customer.full_name || customer.username).replace(/</g, '&lt;')},</p><p>Please find attached your monthly broadband invoice from <strong>${String(company).replace(/</g, '&lt;')}</strong>.</p><p><strong>Account:</strong> ${String(customer.username || '').replace(/</g, '&lt;')}<br><strong>Amount:</strong> BDT ${Number(customer.monthly_bill || 0).toFixed(2)}</p><p>Thank you,<br>${String(company).replace(/</g, '&lt;')}</p>`,
      event: 'monthly_invoice_pdf',
      attachments: [{ filename, content: pdfBuffer }]
    });
    if (!sendRes || sendRes.success === false) {
      return res.status(502).json({ success: false, message: sendRes?.error || 'Email delivery failed.' });
    }
    return res.json({ success: true, message: `PDF invoice emailed to ${recipient}.`, messageId: sendRes.messageId || null });
  } catch (err) {
    console.error('[Customer Invoice Email]', err?.message || err);
    return res.status(500).json({ success: false, message: 'Unable to email PDF invoice.' });
  }
}

async function downloadTransactionReceiptPdf(req, res) {
  try {
    const customer = await loadCustomerForInvoice(req.tenantCustomer?.id ?? req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });
    const tx = await loadTransactionReceipt(customer.username, req.params.txId);
    if (!tx) return res.status(404).json({ success: false, message: 'Receipt not found.' });
    const pdfBranding = require('../services/pdfBranding');
    const invoicePdfService = require('../services/invoicePdfService');
    const { brand, settings, tenantId: docTenantId } = await pdfBranding.resolveDocumentBrand({ customer, tenantId: req.tenantId });
    const pdfBuffer = await invoicePdfService.buildTransactionReceiptPdf({ customer, transaction: tx, brand, settings, tenantId: docTenantId });
    const safeTx = String(tx.trx_id || tx.id).replace(/[^a-zA-Z0-9._-]+/g, '_');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${brandFilePrefix(brand, docTenantId)}-Receipt-${safeTx}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(pdfBuffer);
  } catch (err) {
    console.error('[Customer Receipt PDF]', err?.message || err);
    return res.status(500).json({ success: false, message: 'Unable to generate PDF receipt.' });
  }
}

// --- Per-customer FUP override (Customer 360) ---
// Tenant scope comes from tenantPopIds(req) (same as usage-records) plus
// explicit tenant_id on every write. Router writes reuse the profile-swap
// + kick pattern; expired/suspended/left/inactive lines can NEVER be
// un-throttled into active internet from here.
async function loadCustomerFupRow(req){
  const key=clean(req.tenantCustomer?.id??req.params.id,100);
  const result=await db.query("SELECT c.*,pkg.profile_name AS pkg_profile_name,pkg.fup_enabled,pkg.fup_cap_bytes,pkg.fup_rate_limit,pkg.fup_throttle_profile,pkg.fup_reset_mode,pkg.fup_warn_percent,pkg.fup_action_mode,pkg.local_address AS pkg_local_address,pkg.remote_address AS pkg_remote_address,pkg.dns_server AS pkg_dns_server,pkg.change_tcp_mss AS pkg_change_tcp_mss FROM customers c LEFT JOIN LATERAL (SELECT pk.* FROM packages pk WHERE pk.tenant_id=c.tenant_id AND (LOWER(pk.plan_name)=LOWER(c.package_name) OR LOWER(pk.profile_name)=LOWER(c.profile)) ORDER BY pk.id ASC LIMIT 1) pkg ON TRUE WHERE (c.id::text=$1::text OR LOWER(c.username)=LOWER($1::text)) AND ($2::bigint[] IS NULL OR c.pop_id=ANY($2::bigint[])) LIMIT 1",[key,tenantPopIds(req)]);
  return result.rows[0]||null;
}
function fupBlocked(row){
  const {isBlocked}=require("../services/fupService");
  const {dhakaToday}=require("../services/customerUsageService");
  return isBlocked(row,dhakaToday());
}
async function fupSwapProfile(row,profile){
  const routerService=await getCustomerRouterService(row);
  await routerService.changeSecretProfile(row.username,profile,SLOW_ROUTER_TIMEOUTS);
  await routerService.kickActiveUser(row.username,SLOW_ROUTER_TIMEOUTS);
  await db.query("UPDATE pppoe_users SET profile=$1,synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($2) AND tenant_id=$3",[profile,row.username,row.tenant_id]).catch(()=>{});
}
async function fupRestoreOnRouter(row,fullSpeedProfile,fupProfileCandidates=[]){
  const routerService=await getCustomerRouterService(row);
  // 1. Revert /ppp/secret profile back to the verified full-speed package profile.
  await routerService.changeSecretProfile(row.username,fullSpeedProfile,SLOW_ROUTER_TIMEOUTS);
  // 2. Remove any leftover FUP simple queue for this customer.
  let queueCleanup={removed:0};
  if(typeof routerService.removeFupQueue==="function"){
    queueCleanup=await routerService.removeFupQueue(row.username,SLOW_ROUTER_TIMEOUTS).catch(err=>{
      console.warn("[FUP Restore] Queue cleanup warning:",err?.message||err);
      return {removed:0,warning:err?.message||String(err)};
    });
  }
  // 3. Disconnect active PPPoE session so MikroTik reconnects immediately on the restored full-speed profile.
  await routerService.kickActiveUser(row.username,SLOW_ROUTER_TIMEOUTS);
  // 4. Delete the FUP PPP profile on MikroTik when no secrets still reference it.
  const uniqueFupProfiles=[...new Set((fupProfileCandidates||[]).map(p=>clean(p,120)).filter(p=>p&&p.toLowerCase()!==fullSpeedProfile.toLowerCase()))];
  const removedFupProfiles=[];
  if(typeof routerService.removeFupProfileIfUnused==="function"){
    for(const fupProfile of uniqueFupProfiles){
      const cleanup=await routerService.removeFupProfileIfUnused(fupProfile,{...SLOW_ROUTER_TIMEOUTS,excludeProfile:fullSpeedProfile}).catch(err=>{
        console.warn("[FUP Restore] Profile cleanup warning for "+fupProfile+":",err?.message||err);
        return {removed:false,name:fupProfile,error:err?.message||String(err)};
      });
      if(cleanup&&cleanup.removed)removedFupProfiles.push(cleanup.name||fupProfile);
    }
  }
  await db.query("UPDATE pppoe_users SET profile=$1,synced_at=NOW(),updated_at=NOW() WHERE LOWER(username)=LOWER($2) AND tenant_id=$3",[fullSpeedProfile,row.username,row.tenant_id]).catch(()=>{});
  return {queueRemoved:Number(queueCleanup?.removed||0),removedFupProfiles};
}
async function updateCustomerFup(req,res){
  try{
    const row=await loadCustomerFupRow(req);
    if(!row)return res.status(404).json({success:false,message:"Customer not found."});
    const b=req.body||{};
    const mode=clean(b.mode||b.fup_override_mode||"inherit",20).toLowerCase();
    if(!["inherit","custom","exempt"].includes(mode))return res.status(400).json({success:false,message:"FUP mode must be inherit, custom or exempt."});
    let capBytes=null,rateLimit=null,profile=null,resetMode=null,actionMode=null;
    if(mode==="custom"){
      capBytes=b.customCapBytes!=null&&b.customCapBytes!==""?Number(b.customCapBytes):(b.customCapGb!=null&&b.customCapGb!==""?Math.round(Number(b.customCapGb)*(1024**3)):null);
      rateLimit=clean(b.customRateLimit,100)||null;
      profile=clean(b.customThrottleProfile,120)||((clean(row.username,100)+"-FUP").slice(0,120));
      resetMode=clean(b.customResetMode||"cycle",20).toLowerCase();
      actionMode=clean(b.customActionMode||b.fup_custom_action_mode||"throttle",20).toLowerCase();
      if(!["throttle","warn_only"].includes(actionMode))return res.status(400).json({success:false,message:"FUP action mode must be throttle or warn_only."});
      if(!Number.isFinite(capBytes)||capBytes<=0)return res.status(400).json({success:false,message:"Custom FUP data cap (GB) is required."});
      capBytes=Math.trunc(capBytes);
      if(actionMode!=="warn_only"&&!rateLimit)return res.status(400).json({success:false,message:"Custom FUP throttled speed (e.g. 2M/2M) is required."});
      if(actionMode!=="warn_only"&&(!/^[0-9A-Za-z.\/\s]+$/.test(rateLimit)||rateLimit.length>128||!/\d/.test(rateLimit)))return res.status(400).json({success:false,message:"Custom FUP throttled speed has an invalid RouterOS rate-limit format."});
      if(!["cycle","monthly_1st","daily"].includes(resetMode))return res.status(400).json({success:false,message:"FUP reset mode must be cycle, monthly_1st or daily."});
      if(actionMode==="warn_only"){rateLimit=null;profile=null;}
      else{
        if(require("./packageController").isSystemProfile(profile)||/^expired(-profile)?$/i.test(profile))return res.status(400).json({success:false,message:"FUP throttle profile name is reserved."});
        if(profile.toLowerCase()===clean(row.profile,120).toLowerCase())return res.status(400).json({success:false,message:"FUP throttle profile must differ from the package profile."});
      }
    }
    const previous={mode:row.fup_override_mode||"inherit",customCapBytes:row.fup_custom_cap_bytes,customRateLimit:row.fup_custom_rate_limit,customThrottleProfile:row.fup_custom_throttle_profile,customResetMode:row.fup_custom_reset_mode,customActionMode:row.fup_custom_action_mode};
    // Mode is passed twice ($1 SET target, $8 CASE comparison): reusing one
    // parameter in both contexts makes Postgres reject the statement with
    // "inconsistent types deduced for parameter $1" (varchar vs text).
    await db.query("UPDATE customers SET fup_override_mode=$1,fup_custom_cap_bytes=$2,fup_custom_rate_limit=$3,fup_custom_throttle_profile=$4,fup_custom_reset_mode=$5,fup_custom_action_mode=$9,fup_manual_forced=CASE WHEN $8='exempt' OR $10='warn_only' THEN FALSE ELSE fup_manual_forced END,updated_at=NOW() WHERE id=$6 AND tenant_id=$7",
      [mode,capBytes,rateLimit,profile,resetMode,row.id,row.tenant_id,mode,actionMode,actionMode]);
    await logAuditAction({customerId:row.id,adminId:getAdminId(req),action:"FUP_OVERRIDE_UPDATE",details:{message:"Customer FUP override updated to "+mode,username:row.username,previous,next:{mode,customCapBytes:capBytes,customRateLimit:rateLimit,customThrottleProfile:profile,customResetMode:resetMode,customActionMode:actionMode}},ipAddress:getIpAddress(req)});
    // Exempt restores a throttled line immediately (blocked lines stay
    // quarantined; the evaluator also enforces this every pass).
    let restored=false;
    if((mode==="exempt"||actionMode==="warn_only")&&row.fup_throttled===true&&!fupBlocked(row)){
      try{
        const fupService=require("../services/fupService");
        const fullSpeedProfile=fupService.resolveFullSpeedProfile(row);
        await fupRestoreOnRouter(row,fullSpeedProfile,[row.fup_active_profile,row.fup_custom_throttle_profile,row.fup_throttle_profile,clean(row.username,100)+"-FUP"]);
        await db.query("UPDATE customers SET profile=COALESCE(NULLIF($3,''),profile),fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_manual_forced=FALSE,updated_at=NOW() WHERE id=$1 AND tenant_id=$2",[row.id,row.tenant_id,fullSpeedProfile]);
        await logAuditAction({customerId:row.id,adminId:getAdminId(req),action:"FUP_RESTORE",details:{message:"FUP exempt/warn-only: restored to package profile",username:row.username,profile:fullSpeedProfile,reason:mode==="exempt"?"fup_exempt":"fup_warn_only"},ipAddress:getIpAddress(req)});
        restored=true;
      }catch(restoreError){console.warn("[FUP] Exempt restore failed (evaluator will retry):",restoreError.message);}
    }
    return res.json({success:true,mode,restored,message:"Customer FUP saved."});
  }catch(error){return errorResponse(res,error);}
}
async function applyCustomerFupNow(req,res){
  try{
    const row=await loadCustomerFupRow(req);
    if(!row)return res.status(404).json({success:false,message:"Customer not found."});
    const fupService=require("../services/fupService");
    const cfg=fupService.getEffectiveFupConfig(row);
    if(cfg.exempt)return res.status(409).json({success:false,message:"Customer is FUP-exempt. Change the FUP mode first."});
    if(cfg.actionMode==="warn_only")return res.status(409).json({success:false,message:"Customer is in warn-only mode; throttling is disabled for this customer."});
    if(!cfg.enabled)return res.status(409).json({success:false,message:"No effective FUP config for this customer (package FUP off and no custom override)."});
    if(fupBlocked(row))return res.status(409).json({success:false,message:"Customer is expired/suspended/left; FUP cannot be applied to a quarantined line."});
    const periodStart=fupService.fupPeriodStart(row,require("../services/customerUsageService").dhakaToday(),cfg);
    const routerService=await getCustomerRouterService(row);
    const ensured=await routerService.ensureFupProfile({name:cfg.throttleProfile,rateLimit:cfg.rateLimit,inheritFrom:row.profile,localAddress:row.pkg_local_address||"",remoteAddress:row.pkg_remote_address||"",dnsServer:row.pkg_dns_server||"",changeTcpMss:row.pkg_change_tcp_mss||"default"},SLOW_ROUTER_TIMEOUTS);
    const throttleProfile=(ensured&&ensured.name)||cfg.throttleProfile;
    await fupSwapProfile(row,throttleProfile);
    await db.query("UPDATE customers SET fup_throttled=TRUE,fup_throttled_at=NOW(),fup_active_profile=$1,fup_manual_forced=TRUE,fup_cycle_start=$2::date,updated_at=NOW() WHERE id=$3 AND tenant_id=$4",[throttleProfile,periodStart,row.id,row.tenant_id]);
    await logAuditAction({customerId:row.id,adminId:getAdminId(req),action:"FUP_MANUAL_APPLY",details:{message:"FUP applied manually from Customer 360",username:row.username,profile:throttleProfile,rateLimit:cfg.rateLimit,mode:cfg.mode},ipAddress:getIpAddress(req)});
    // Same once-per-cycle polite upgrade request as the evaluator; manual
    // apply never reveals the cap or the speed reduction.
    try{
      const companyName=await require("../services/tenantBrand").getTenantCompanyName();
      await fupService.sendPoliteUpgradeOnce({
        query:db.query.bind(db),sendWhatsApp:(payload)=>require("../services/whatsappService").sendMessage(payload),
        row,companyName,lang:"bn",event:"fup_throttled",tenantId:row.tenant_id,
        periodStart,cycleBytes:Number(row.fup_cycle_bytes||0),
        cooldownDays:cfg.resetMode==="daily"?fupService.NOTICE_COOLDOWN_DAYS:0
      });
    }catch(noticeError){console.warn("[FUP] Manual-apply upgrade notice failed:",noticeError.message);}
    return res.json({success:true,throttled:true,profile:throttleProfile,message:"FUP applied. Customer moved to "+throttleProfile+"."});
  }catch(error){return errorResponse(res,error);}
}
async function restoreCustomerFupSpeed(req,res){
  try{
    const row=await loadCustomerFupRow(req);
    if(!row)return res.status(404).json({success:false,message:"Customer not found."});
    if(fupBlocked(row))return res.status(409).json({success:false,message:"Customer is expired/suspended/left and cannot be restored to full speed. Renew or reactivate first."});
    const fupService=require("../services/fupService");
    const {dhakaToday}=require("../services/customerUsageService");
    const cfg=fupService.getEffectiveFupConfig(row);
    const fullSpeedProfile=fupService.resolveFullSpeedProfile(row);
    if(!fullSpeedProfile)return res.status(409).json({success:false,message:"Unable to resolve the customer's original full-speed package profile."});
    const fupCandidates=[row.fup_active_profile,cfg.throttleProfile,row.fup_custom_throttle_profile,row.fup_throttle_profile,clean(row.username,100)+"-FUP"];
    const cleanup=await fupRestoreOnRouter(row,fullSpeedProfile,fupCandidates);
    // Advance FUP usage baseline to current period consumption so full speed
    // stays active immediately and FUP re-triggers cleanly after another full cap.
    const today=dhakaToday();
    const periodStart=fupService.fupPeriodStart(row,today,cfg);
    let rawPeriodBytes=Number(row.fup_cycle_bytes||0);
    try{
      const usageRes=await db.query(
        "SELECT COALESCE(SUM(COALESCE(download_bytes,0)+COALESCE(upload_bytes,0)),0)::bigint AS total_bytes FROM customer_usage_daily WHERE tenant_id=$1 AND customer_id=$2 AND usage_date>=$3::date AND usage_date<=$4::date",
        [row.tenant_id,row.id,periodStart,today]
      );
      rawPeriodBytes=Math.max(0,Number(usageRes.rows?.[0]?.total_bytes||0));
    }catch(usageErr){
      console.warn("[FUP Restore] Could not read raw period usage for baseline:",usageErr?.message||usageErr);
    }
    await db.query(
      "UPDATE customers SET profile=COALESCE(NULLIF($5,''),profile),fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL,fup_manual_forced=FALSE,fup_cycle_bytes=0,fup_cycle_start=$3::date,fup_baseline_bytes=$4::bigint,fup_baseline_cycle_start=$3::date,updated_at=NOW() WHERE id=$1 AND tenant_id=$2",
      [row.id,row.tenant_id,periodStart,rawPeriodBytes,fullSpeedProfile]
    );
    await logAuditAction({customerId:row.id,adminId:getAdminId(req),action:"FUP_MANUAL_RESTORE",details:{message:"Full speed restored manually from Customer 360 with fresh FUP quota cycle",username:row.username,profile:fullSpeedProfile,queueRemoved:cleanup.queueRemoved,removedFupProfiles:cleanup.removedFupProfiles,baselineBytes:rawPeriodBytes,periodStart},ipAddress:getIpAddress(req)});
    const removedNote=cleanup.removedFupProfiles.length?(" Removed unused FUP profile: "+cleanup.removedFupProfiles.join(", ")+"."):"";
    return res.json({success:true,throttled:false,profile:fullSpeedProfile,queueRemoved:cleanup.queueRemoved,removedFupProfiles:cleanup.removedFupProfiles,baselineBytes:rawPeriodBytes,periodStart,message:"Full speed restored to "+fullSpeedProfile+" and FUP quota cycle reset."+removedNote});
  }catch(error){return errorResponse(res,error);}
}



const isIpv4=(v)=>/^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(String(v||"").trim());
async function setStaticIp(req,res){
  try{
    const tenantContext=require("../services/tenantContext");
    const tid=requestTenantId(req);
    if(!tid)return res.status(400).json({success:false,code:"INVALID_TENANT_ID",message:"tenant_id is required."});
    const ip=String(req.body?.ip||"").trim();
    if(ip&&!isIpv4(ip))return res.status(400).json({success:false,code:"INVALID_IPV4",message:"Invalid IPv4 address."});
    const c=await db.query("SELECT id,username,router_id,remote_address FROM customers WHERE (id::text=$1 OR LOWER(username)=LOWER($1)) AND (id::text=$1 OR $1 !~ '^[0-9]+$') AND tenant_id=$2 ORDER BY CASE WHEN id::text=$1 THEN 0 ELSE 1 END,id LIMIT 1",[String(req.tenantCustomer?.id??req.params.id),tid]);
    if(!c.rows[0])return res.status(404).json({success:false,message:"Customer not found."});
    const customerRow=c.rows[0];
    if(ip){
      const gwPool=await db.query("SELECT name FROM ip_pools WHERE tenant_id=$1 AND local_address=$2 LIMIT 1",[tid,ip]).catch(()=>({rows:[]}));
      if(gwPool.rows?.[0])return res.status(400).json({success:false,code:"STATIC_IP_GATEWAY",message:"IP "+ip+" is the Local Address / Gateway of pool "+gwPool.rows[0].name+" and cannot be assigned to a customer."});
      const dupPpp=await db.query("SELECT username FROM pppoe_users WHERE tenant_id=$1 AND remote_address=$2 AND LOWER(username)<>LOWER($3) LIMIT 1",[tid,ip,customerRow.username]);
      if(dupPpp.rows?.[0])return res.status(409).json({success:false,code:"STATIC_IP_CONFLICT",message:"IP "+ip+" is already assigned to "+dupPpp.rows[0].username+"."});
      const dupCust=await db.query("SELECT username FROM customers WHERE tenant_id=$1 AND remote_address=$2 AND id<>$3 LIMIT 1",[tid,ip,customerRow.id]);
      if(dupCust.rows?.[0])return res.status(409).json({success:false,code:"STATIC_IP_CONFLICT",message:"IP "+ip+" is already assigned to "+dupCust.rows[0].username+"."});
    }
    // MikroTik FIRST — verified read-back before DB persistence (zero fake-success).
    let mt;
    try{
      mt=await getCustomerRouterService(customerRow);
      if(typeof mt.setSecretRemoteAddress==="function"){
        await mt.setSecretRemoteAddress(customerRow.username,ip||"",SLOW_ROUTER_TIMEOUTS);
      }else if(ip&&typeof mt.updateSecret==="function"){
        await mt.updateSecret(customerRow.username,{remoteAddress:ip,allowStaticRemoteAddress:true},SLOW_ROUTER_TIMEOUTS);
      }else{
        throw new Error("Router service does not support static remote-address updates.");
      }
    }catch(mtErr){
      const reason=String(mtErr?.message||mtErr||"MikroTik unreachable").slice(0,260);
      console.error("[StaticIP] Verified MikroTik write failed for "+customerRow.username+":",reason);
      return res.status(502).json({success:false,code:"MIKROTIK_STATIC_IP_FAILED",mikrotikSynced:false,message:"MikroTik failed to update remote-address: "+reason});
    }
    // Check live session IP: reconnect ONLY if online on a different IP than the newly assigned Static IP
    // (or if explicit kick requested when clearing). Pinning the same live IP requires zero disconnect.
    let liveIp="";
    try{
      if(typeof mt.getActiveSessionsSafe==="function"){
        const liveRes=await mt.getActiveSessionsSafe(undefined,{maxAttempts:1,operationTimeoutMs:12000,handshakeTimeoutMs:12000,preflightTimeoutMs:12000});
        const match=Array.isArray(liveRes?.sessions)?findActiveSession(liveRes.sessions,customerRow.username):null;
        liveIp=String(match?.address||"").trim();
      }
    }catch(_){}
    if(!liveIp){
      const ls=await db.query("SELECT address FROM pppoe_live_sessions WHERE tenant_id=$1 AND LOWER(username)=LOWER($2) LIMIT 1",[tid,customerRow.username]).catch(()=>({rows:[]}));
      liveIp=String(ls.rows?.[0]?.address||"").trim();
    }
    let reconnected=false;
    const shouldKick=Boolean((ip&&liveIp&&liveIp!==ip)||(!ip&&req.body?.kick&&liveIp));
    if(shouldKick&&typeof mt.kickActiveUser==="function"){
      try{
        const kicked=await mt.kickActiveUser(customerRow.username,SLOW_ROUTER_TIMEOUTS);
        reconnected=Boolean(kicked?.kicked!==false);
      }catch(kickErr){
        console.warn("[StaticIP] Session reconnect warning for "+customerRow.username+":",kickErr?.message||kickErr);
      }
    }
    await db.query("UPDATE pppoe_users SET remote_address=$1,synced_at=NOW(),updated_at=NOW() WHERE tenant_id=$2 AND LOWER(username)=LOWER($3)",[ip||null,tid,customerRow.username]);
    await db.query("UPDATE customers SET remote_address=$1,updated_at=NOW() WHERE tenant_id=$2 AND id=$3",[ip||null,tid,customerRow.id]);
    await logAuditAction({
      customerId:customerRow.id,
      adminId:getAdminId(req),
      action:ip?"STATIC_IP_SET":"STATIC_IP_CLEAR",
      details:{message:ip?("Static IP set to "+ip+" and verified on MikroTik"+(reconnected?" (session reconnected)":"")):"Static IP removed and verified Dynamic on MikroTik",username:customerRow.username,previousIp:customerRow.remote_address||null,ip:ip||null,liveIp:liveIp||null,reconnected},
      ipAddress:getIpAddress(req)
    }).catch(()=>{});
    const msg=ip
      ?("Static IP "+ip+" saved and verified on MikroTik"+(reconnected?" (active session reconnected to apply new IP).":"."))
      :"Static IP removed and verified Dynamic on MikroTik.";
    return res.json({success:true,verified:true,mikrotikSynced:true,reconnected,username:customerRow.username,ip:ip||null,message:msg});
  }catch(e){return errorResponse(res,e);}
}

function ipInRanges(ip,ranges){const toN=x=>x.split('.').reduce((n,o)=>n*256+ +o,0);const v=toN(ip);return String(ranges||'').split(',').some(part=>{const m=part.trim().match(/^(\d+\.\d+\.\d+\.\d+)\s*-\s*(\d+\.\d+\.\d+\.\d+)$/);return m&&v>=toN(m[1])&&v<=toN(m[2]);});}
async function assignPoolStaticIps(tid,poolRanges,mt,gatewayIp){
    let gateway=String(gatewayIp||"").trim();
    if(!gateway&&poolRanges){
      const gwRes=await db.query("SELECT local_address FROM ip_pools WHERE tenant_id=$1 AND ranges=$2 AND local_address IS NOT NULL LIMIT 1",[tid,poolRanges]).catch(()=>({rows:[]}));
      gateway=String(gwRes.rows?.[0]?.local_address||"").trim();
    }
    let liveSessions=[];
    try{
      if(typeof mt.getActiveSessionsSafe==="function"){
        const liveRes=await mt.getActiveSessionsSafe(undefined,{maxAttempts:1,operationTimeoutMs:15000,handshakeTimeoutMs:15000,preflightTimeoutMs:15000});
        if(Array.isArray(liveRes?.sessions))liveSessions=liveRes.sessions.map(s=>({username:String(s.username||s.name||"").trim(),address:String(s.address||"").trim()}));
      }
    }catch(_){}
    if(!liveSessions.length){
      const dbSess=await db.query("SELECT username,address FROM pppoe_live_sessions WHERE tenant_id=$1 AND address IS NOT NULL",[tid]).catch(()=>({rows:[]}));
      liveSessions=(dbSess.rows||[]).map(r=>({username:String(r.username||"").trim(),address:String(r.address||"").trim()}));
    }
    const existingRes=await db.query("SELECT LOWER(username) AS uname,remote_address FROM pppoe_users WHERE tenant_id=$1 AND remote_address IS NOT NULL",[tid]).catch(()=>({rows:[]}));
    const staticByUser=new Map();
    const staticOwnerByIp=new Map();
    for(const row of existingRes.rows||[]){
      const u=String(row.uname||"").trim(),addr=String(row.remote_address||"").trim();
      if(u&&addr){staticByUser.set(u,addr);staticOwnerByIp.set(addr,u);}
    }
    let pinned=0,skipped=0,alreadyStatic=0,failed=0;
    const failures=[],seenIp=new Set();
    for(const r of liveSessions){
      const uname=r.username,unameLower=uname.toLowerCase(),addr=r.address;
      if(!uname||!isIpv4(addr)||(poolRanges&&!ipInRanges(addr,poolRanges)))continue;
      if(gateway&&addr===gateway){skipped++;continue;}
      if(seenIp.has(addr)){skipped++;continue;}
      seenIp.add(addr);
      if(staticByUser.get(unameLower)===addr){alreadyStatic++;continue;}
      const conflictOwner=staticOwnerByIp.get(addr);
      if(conflictOwner&&conflictOwner!==unameLower){skipped++;continue;}
      try{
        if(typeof mt.setSecretRemoteAddress==="function"){
          await mt.setSecretRemoteAddress(uname,addr,SLOW_ROUTER_TIMEOUTS);
        }else if(typeof mt.updateSecret==="function"){
          await mt.updateSecret(uname,{remoteAddress:addr,allowStaticRemoteAddress:true},SLOW_ROUTER_TIMEOUTS);
        }else{
          throw new Error("Router service does not support static remote-address assignment.");
        }
        await db.query("UPDATE pppoe_users SET remote_address=$1,synced_at=NOW(),updated_at=NOW() WHERE tenant_id=$2 AND LOWER(username)=LOWER($3)",[addr,tid,uname]);
        await db.query("UPDATE customers SET remote_address=$1,updated_at=NOW() WHERE tenant_id=$2 AND LOWER(username)=LOWER($3)",[addr,tid,uname]);
        staticByUser.set(unameLower,addr);
        staticOwnerByIp.set(addr,unameLower);
        pinned++;
      }catch(err){
        failed++;
        failures.push({username:uname,ip:addr,error:String(err?.message||err||"MikroTik write failed").slice(0,220)});
      }
    }
    return {assigned:pinned,pinned,synced:pinned,alreadyStatic,skipped,failed,failures};
}
async function clearPoolStaticIps(tid,poolRanges,mt){
    const existingRes=await db.query("SELECT username,remote_address FROM pppoe_users WHERE tenant_id=$1 AND remote_address IS NOT NULL",[tid]);
    let cleared=0,skipped=0,failed=0;
    const failures=[];
    for(const row of existingRes.rows||[]){
      const uname=String(row.username||"").trim(),addr=String(row.remote_address||"").trim();
      if(!uname||!addr)continue;
      if(poolRanges&&!ipInRanges(addr,poolRanges)){skipped++;continue;}
      try{
        if(typeof mt.setSecretRemoteAddress!=="function")throw new Error("Router service does not support static remote-address removal.");
        await mt.setSecretRemoteAddress(uname,null,SLOW_ROUTER_TIMEOUTS);
        await db.query("UPDATE pppoe_users SET remote_address=NULL,synced_at=NOW(),updated_at=NOW() WHERE tenant_id=$1 AND LOWER(username)=LOWER($2)",[tid,uname]);
        await db.query("UPDATE customers SET remote_address=NULL,updated_at=NOW() WHERE tenant_id=$1 AND LOWER(username)=LOWER($2)",[tid,uname]);
        cleared++;
      }catch(err){
        failed++;
        failures.push({username:uname,ip:addr,error:String(err?.message||err||"MikroTik write failed").slice(0,220)});
      }
    }
    return {cleared,skipped,failed,failures};
}
async function pinAllStatic(req,res){
  try{
    const tenantContext=require("../services/tenantContext");
    const tid=requestTenantId(req);
    if(!tid)return res.status(400).json({success:false,code:"INVALID_TENANT_ID",message:"tenant_id is required."});
    let poolRanges=null,poolName=null,poolGateway=null;
    const poolId=req.body?.pool_id;
    const reqPoolName=String(req.body?.pool_name||req.body?.name||"").trim();
    if(poolId!==undefined&&poolId!==null&&poolId!==""){
      const p=await db.query("SELECT id,name,ranges,local_address FROM ip_pools WHERE tenant_id=$1 AND id=$2 LIMIT 1",[tid,poolId]);
      if(!p.rows?.[0])return res.status(404).json({success:false,message:"IP pool not found."});
      poolRanges=p.rows[0].ranges;poolName=p.rows[0].name;poolGateway=p.rows[0].local_address||null;
    }else if(reqPoolName){
      const p=await db.query("SELECT id,name,ranges,local_address FROM ip_pools WHERE tenant_id=$1 AND lower(name)=lower($2) LIMIT 1",[tid,reqPoolName]);
      if(!p.rows?.[0])return res.status(404).json({success:false,message:"IP pool not found."});
      poolRanges=p.rows[0].ranges;poolName=p.rows[0].name;poolGateway=p.rows[0].local_address||null;
    }
    let mt=null;
    try{mt=await getCustomerRouterService();}catch(mtInitErr){
      return res.status(502).json({success:false,code:"MIKROTIK_UNREACHABLE",message:"MikroTik router unavailable: "+(mtInitErr?.message||mtInitErr)});
    }
    const {pinned,alreadyStatic,skipped,failed,failures}=await assignPoolStaticIps(tid,poolRanges,mt,poolGateway);
    const statusCode=failed>0&&pinned===0?502:200;
    const summary="Assigned & synced to MikroTik: "+pinned+", Already static: "+alreadyStatic+", Skipped: "+skipped+", Failed on MikroTik: "+failed+".";
    return res.status(statusCode).json({
      success:statusCode===200,
      poolName,
      pinned,
      synced:pinned,
      alreadyStatic,
      skipped,
      failed,
      failures,
      message:failures.length?(summary+" First error ("+failures[0].username+"): "+failures[0].error):summary
    });
  }catch(e){return errorResponse(res,e);}
}

module.exports = { ipInRanges, nextUnusedIp, maybeAutoAssignStaticIp, isIpv4, setStaticIp, pinAllStatic, assignPoolStaticIps, clearPoolStaticIps, evaluateCustomerBillingStatus, listCustomers, getCustomerSyncDiagnostics, packages, createCustomer, checkPhone, getNextUsername, computeNextSerialUsername, formatDurationLabel, getCustomer, updateCustomer, profile, publicCustomerLogin, markPaid, renew, removeCustomer, getCustomerProfileById, syncSingleCustomerToMikroTik, getCustomerLiveSession, getCustomerUsageRecords, updateCustomerFup, applyCustomerFupNow, restoreCustomerFupSpeed, downloadInvoicePdf, emailInvoicePdf, downloadTransactionReceiptPdf, loadCustomerForInvoice, loadTransactionReceipt, loadLatestQualifyingPayment, getAuditLogs, getWallet, adjustWallet, kickCustomerById, kickActiveUserByUsername, lockCustomerMac, unlockCustomerMac, toggleCustomerStatus, renewCustomerById, changeCustomerPackage, listPackageChangeRequests, approvePackageChangeRequest, rejectPackageChangeRequest, listMacResetRequests, approveMacResetRequest, rejectMacResetRequest, uploadIdentityPhotos, identityPhotoUpload, identityPhotoUploadError, getCustomerMedia, sendVerificationCode, checkVerificationCode, completeCustomerVerification, approveTopupRequest, rejectTopupRequest, VERIFICATION_CODE_TTL_MS, VERIFICATION_TOKEN_TTL_MS, VERIFICATION_MAX_SENDS_PER_HOUR, VERIFICATION_SEND_COOLDOWN_MS, VERIFICATION_MAX_ATTEMPTS, normalizeVerificationPhone, hashVerificationCode, hashVerificationToken, safeEqualHex, verificationCodeMessage, consumeVerificationToken, syncExpiryDatesToMikroTik, syncPanelCustomersToMikroTik, nextBillingExpiryDate, buildExpirationComment, effectiveProfile, getCustomerRouterService, resolvePoolNameForIp };
