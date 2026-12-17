const crypto=require("crypto");const db=require("../db");const mikrotikService=require("../services/mikrotikService");const {normalizeProfileValidity,parseStoredValidity,resolveHotspotPackage,buildHotspotOnLoginScript}=require("../services/hotspotProfileConfig");const {syncHotspotProfileScripts}=require("../jobs/hotspotProfileScriptSync");const {syncAllPopPackages}=require("../services/resellerHotspotPackageSyncService");
const notificationDispatcher=require("../services/notificationDispatcher");
const hotspotRenewalOperations=require("../services/hotspotRenewalOperationService");
const hotspotVoucherGenerator=require("../services/hotspotVoucherGenerator");
const {deleteHotspotSubscriber}=require("../services/hotspotDeletionService");
const {normalizeSalesCategory,transactionCategorySql}=require("../services/hotspotSalesCategory");
// The tunnel path to the router is slow: the RouterOS handshake alone can
// exceed the service's 10s defaults. Router-touching ACTIONS pass this 30s
// handshake + 30s operation budget; display/list paths never pass it.
const SLOW_ROUTER_TIMEOUTS=Object.freeze({operationTimeoutMs:30000,handshakeTimeoutMs:30000});
function clean(v,max=255){return String(v??"").trim().slice(0,max)}
function booleanValue(value){return value===true||value===1||["true","yes","1"].includes(String(value??"").trim().toLowerCase())}
function normalizeHotspotPhone(value){const bangla="০১২৩৪৫৬৭৮৯";let digits=String(value??"").replace(/[০-৯]/g,ch=>String(bangla.indexOf(ch))).replace(/\D/g,"");if(digits.startsWith("880")&&digits.length===13)digits="0"+digits.slice(3);return digits;}
function normalizeHotspotMac(value){const compact=String(value??"").trim().replace(/[:-]/g,"");return /^[0-9a-fA-F]{12}$/.test(compact)?compact.match(/.{2}/g).join(":").toUpperCase():"";}
function normalizeProfileIdentifier(value){return String(value??"").normalize("NFKC").trim().toLowerCase().replace(/\b(hours?|hrs?)\b/g,"h").replace(/\b(minutes?|mins?)\b/g,"m").replace(/\b(seconds?|secs?)\b/g,"s").replace(/\b(days?)\b/g,"d").replace(/\b(weeks?)\b/g,"w").replace(/\b(months?)\b/g,"mo").replace(/[^a-z0-9]/g,"");}
function profileIdentifierMatches(profileName,metadata,requested){if(!requested)return false;const aliases=[profileName,metadata?.id,metadata?.profileId,metadata?.profile_id,metadata?.packageId,metadata?.package_id,metadata?.packageName,metadata?.package_name,metadata?.alias,metadata?.aliases];const target=normalizeProfileIdentifier(requested);return Boolean(target)&&aliases.flatMap(value=>Array.isArray(value)?value:[value]).filter(value=>value!==undefined&&value!==null&&String(value).trim()!=="").some(value=>normalizeProfileIdentifier(value)===target);}
function hotspotError(code,statusCode,message){const error=new Error(message);error.code=code;error.statusCode=statusCode;return error;}
function requireTenantId(){const tid=Number(require("../services/tenantContext").getCurrentTenantId());if(!Number.isSafeInteger(tid)||tid<1)throw hotspotError("TENANT_CONTEXT_REQUIRED",403,"Tenant context is required.");return tid;}
function errorResponse(res,e){console.error("[Hotspot API]",e);const message=e?.message||"Hotspot operation failed.";return res.status(e?.statusCode||503).json({success:false,users:[],profiles:[],message,error:message});}
async function loadTenantBrand(){try{const brand=await require("../services/appSettings").getBrandSettings();return {companyName:require("../services/tenantBrand").fallbackCompanyName(brand.company_name),supportPhone:String(brand.support_phone||"").trim()};}catch{return {companyName:require("../services/tenantBrand").fallbackCompanyName(""),supportPhone:""};}}
function normalizeFilter(value){const filter=String(value||"all").trim().toLowerCase();return ["all","online","active","offline","expired"].includes(filter)?filter:"all";}
function validityMs(value){const m=String(value||"").trim().match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i);if(!m)return 0;const n=Number(m[1]),u=m[2].toLowerCase();const unit=u.startsWith("s")?1000:u.startsWith("m")?60000:u.startsWith("h")?3600000:u.startsWith("w")?604800000:86400000;return n*unit;}
function voucherValidUntil(createdAt,validity){const ms=validityMs(validity);return ms?new Date(new Date(createdAt).getTime()+ms):null;}
function hotspotExpiryComment(validity){const ms=validityMs(validity);if(!ms)return "";return "Exp: "+new Date(Date.now()+ms+6*60*60*1000).toISOString().slice(0,10);}
async function page(req,res){if(String(req.get?.("accept")||req.headers?.accept||"").includes("application/json"))return res.json({success:true,redirect:"/admin/hotspot/dashboard"});return res.redirect(302,"/admin/hotspot/dashboard");}
async function readProfileMetadata(){const tid=require("../services/tenantContext").getCurrentTenantId();const raw=tid>1?await require("../services/appSettings").getSetting("hotspot_profile_metadata",tid):(await db.query("SELECT value FROM app_settings WHERE key='hotspot_profile_metadata' LIMIT 1")).rows?.[0]?.value;try{const v=JSON.parse(raw||"{}");return v&&typeof v==="object"&&!Array.isArray(v)?v:{};}catch(_){return {};}}
async function ensureCalendarProfile(profile, routerProfile, profileValidity) {
  const existing = String(routerProfile?.raw?.["on-login"] || "");
  if (existing.includes("FAZ|EXP=PENDING|PROF=")) return { updated: false };
  if (typeof mikrotikService.updateHotspotProfile !== "function") return { updated: false, skipped: true };
  const onLogin = buildHotspotOnLoginScript({
    name: profile,
    sharedUsers: Number(routerProfile?.sharedUsers) || 1,
    validityValue: profileValidity.value,
    validityUnit: profileValidity.unit
  });
  const customScript = existing.trim() && !existing.includes("FAZ|PROFILE=") ? " ; " + existing.trim() : "";
  const result = await mikrotikService.updateHotspotProfile({
    name: profile,
    rateLimit: routerProfile.rateLimit,
    sharedUsers: Number(routerProfile.sharedUsers) || 1,
    sessionTimeout: profileValidity.validity,
    clearSessionTimeout: false,
    keepaliveTimeout: routerProfile.keepaliveTimeout,
    onLogin: onLogin + customScript
  });
  return { updated: true, result };
}
async function writeProfileMetadata(v){const tid=require("../services/tenantContext").getCurrentTenantId();if(tid>1){await require("../services/appSettings").upsertSetting("hotspot_profile_metadata",JSON.stringify(v),tid);}else{await db.query("INSERT INTO app_settings(key,value,updated_at) VALUES('hotspot_profile_metadata',$1,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[JSON.stringify(v)]);}}
// Panel is the master for POP packages: after a profile change, sync every
// POP's package rows from core metadata. Best-effort — the router profile
// and metadata are already saved, so a POP sync failure is reported as a
// warning instead of rolling the profile change back.
async function syncPopPackagesBestEffort(){
 try{
  const results=await syncAllPopPackages(db);
  return {popSync:results};
 }catch(error){
  const warning="Panel profile saved, but POP packages could not be synced: "+String(error.message||error).slice(0,200);
  console.warn("[Hotspot POP package sync]",warning);
  return {popSyncWarning:warning};
 }
}
async function servers(req,res){try{const data=await mikrotikService.getHotspotServers();return res.json({success:true,servers:data.map(s=>({name:s.name,interface:s.interface,profile:s.profile}))});}catch(e){return errorResponse(res,e);}}
function maskServerProfileRow(row){
 const rawPwd=String(row.mac_auth_password??row.macAuthPassword??"");
 const rawLoginBy=row.login_by??row.loginBy??"";
 const loginBy=Array.isArray(rawLoginBy)?rawLoginBy.map(v=>String(v).trim()).filter(Boolean):String(rawLoginBy).split(",").map(v=>v.trim()).filter(Boolean);
 return {
  id:String(row.id??row.router_id??row.name??""),
  dbId:row.id!=null&&/^\d+$/.test(String(row.id))?Number(row.id):null,
  routerId:String(row.router_id??row.routerId??""),
  name:String(row.name||""),
  protected:String(row.name||"").trim().toLowerCase()==="default",
  hotspotAddress:String(row.hotspot_address??row.hotspotAddress??""),
  dnsName:String(row.dns_name??row.dnsName??""),
  htmlDirectory:String(row.html_directory??row.htmlDirectory??""),
  htmlDirectoryOverride:String(row.html_directory_override??row.htmlDirectoryOverride??""),
  loginBy,
  httpCookieLifetime:String(row.http_cookie_lifetime??row.httpCookieLifetime??"3d"),
  httpProxy:String(row.http_proxy??row.httpProxy??""),
  smtpServer:String(row.smtp_server??row.smtpServer??""),
  macAuthPassword:"",
  hasMacAuthPassword:Boolean(rawPwd),
  macAuthPasswordMasked:rawPwd?"••••••••":"",
  sslCertificate:String(row.ssl_certificate??row.sslCertificate??"none"),
  trialUptimeLimit:String(row.trial_uptime_limit??row.trialUptimeLimit??""),
  trialUptimeReset:String(row.trial_uptime_reset??row.trialUptimeReset??""),
  trialUserProfile:String(row.trial_user_profile??row.trialUserProfile??""),
  splitUserDomain:Boolean(row.split_user_domain??row.splitUserDomain),
  useRadius:Boolean(row.use_radius??row.useRadius),
  radiusAccounting:Boolean(row.radius_accounting??row.radiusAccounting),
  radiusDefaultDomain:String(row.radius_default_domain??row.radiusDefaultDomain??""),
  radiusLocationId:String(row.radius_location_id??row.radiusLocationId??""),
  radiusLocationName:String(row.radius_location_name??row.radiusLocationName??""),
  radiusMacFormat:String(row.radius_mac_format??row.radiusMacFormat??""),
  radiusInterimUpdate:String(row.radius_interim_update??row.radiusInterimUpdate??"received"),
  nasPortType:String(row.nas_port_type??row.nasPortType??""),
  rateLimit:String(row.rate_limit??row.rateLimit??""),
  syncStatus:String(row.sync_status??row.syncStatus??"synced")
 };
}
async function upsertServerProfileDb(tenantId, name, data, opts={}){
 const loginByStr=Array.isArray(data.loginBy)?data.loginBy.join(","):String(data.loginBy||"mac,http-pap,http-chap,cookie");
 const syncStatus=opts.syncStatus||"synced";
 const routerId=opts.routerId!==undefined?(opts.routerId||null):null;
 const res=await db.query(
  `INSERT INTO hotspot_server_profiles(
    tenant_id,name,router_id,hotspot_address,dns_name,html_directory,html_directory_override,
    login_by,http_cookie_lifetime,http_proxy,smtp_server,mac_auth_password,ssl_certificate,
    trial_uptime_limit,trial_uptime_reset,trial_user_profile,split_user_domain,use_radius,
    radius_accounting,radius_default_domain,radius_location_id,radius_location_name,
    radius_mac_format,radius_interim_update,nas_port_type,rate_limit,sync_status,updated_at
  ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,NOW())
  ON CONFLICT (tenant_id, LOWER(name)) DO UPDATE SET
    router_id=COALESCE(EXCLUDED.router_id, hotspot_server_profiles.router_id),
    hotspot_address=EXCLUDED.hotspot_address,
    dns_name=EXCLUDED.dns_name,
    html_directory=EXCLUDED.html_directory,
    html_directory_override=EXCLUDED.html_directory_override,
    login_by=EXCLUDED.login_by,
    http_cookie_lifetime=EXCLUDED.http_cookie_lifetime,
    http_proxy=EXCLUDED.http_proxy,
    smtp_server=EXCLUDED.smtp_server,
    mac_auth_password=EXCLUDED.mac_auth_password,
    ssl_certificate=EXCLUDED.ssl_certificate,
    trial_uptime_limit=EXCLUDED.trial_uptime_limit,
    trial_uptime_reset=EXCLUDED.trial_uptime_reset,
    trial_user_profile=EXCLUDED.trial_user_profile,
    split_user_domain=EXCLUDED.split_user_domain,
    use_radius=EXCLUDED.use_radius,
    radius_accounting=EXCLUDED.radius_accounting,
    radius_default_domain=EXCLUDED.radius_default_domain,
    radius_location_id=EXCLUDED.radius_location_id,
    radius_location_name=EXCLUDED.radius_location_name,
    radius_mac_format=EXCLUDED.radius_mac_format,
    radius_interim_update=EXCLUDED.radius_interim_update,
    nas_port_type=EXCLUDED.nas_port_type,
    rate_limit=EXCLUDED.rate_limit,
    sync_status=EXCLUDED.sync_status,
    updated_at=NOW()
  RETURNING *`,
  [
   tenantId, name, routerId,
   String(data.hotspotAddress??""), String(data.dnsName??""), String(data.htmlDirectory??""), String(data.htmlDirectoryOverride??""),
   loginByStr, String(data.httpCookieLifetime??"3d"), String(data.httpProxy??""), String(data.smtpServer??""),
   String(data.macAuthPassword??""), String(data.sslCertificate??"none"),
   String(data.trialUptimeLimit??""), String(data.trialUptimeReset??""), String(data.trialUserProfile??""),
   Boolean(data.splitUserDomain), Boolean(data.useRadius), Boolean(data.radiusAccounting),
   String(data.radiusDefaultDomain??""), String(data.radiusLocationId??""), String(data.radiusLocationName??""),
   String(data.radiusMacFormat??""), String(data.radiusInterimUpdate??"received"), String(data.nasPortType??""),
   String(data.rateLimit??""), syncStatus
  ]
 );
 return res.rows?.[0]||null;
}
async function listServerProfiles(req,res){
 try{
  const tenantId=requireTenantId();
  let routerProfiles=[];
  let routerAvailable=true;
  let routerSyncWarning=null;
  try{
   const fetched=await mikrotikService.getHotspotServerProfiles();
   if(!Array.isArray(fetched))throw new Error("MikroTik returned an invalid Hotspot server profile list.");
   routerProfiles=fetched.filter(p=>p&&p.name&&String(p.name).trim().toLowerCase()!=="default");
  }catch(routerErr){
   routerAvailable=false;
   routerSyncWarning="MikroTik router is currently unreachable. Showing saved panel server profiles.";
   console.warn("[Hotspot Server Profiles] Router unreachable; serving panel DB rows:",routerErr?.message||routerErr);
  }
  if(routerAvailable&&routerProfiles.length){
   for(const rp of routerProfiles){
    const rpName=clean(rp.name,100);
    if(!rpName||rpName.toLowerCase()==="default")continue;
    try{
     await upsertServerProfileDb(tenantId,rpName,{
      hotspotAddress:rp.hotspotAddress||"",dnsName:rp.dnsName||"",htmlDirectory:rp.htmlDirectory||"",
      htmlDirectoryOverride:rp.htmlDirectoryOverride||"",loginBy:rp.loginBy||"mac,http-pap,http-chap,cookie",
      httpCookieLifetime:rp.httpCookieLifetime||"3d",httpProxy:rp.httpProxy||"",smtpServer:rp.smtpServer||"",
      macAuthPassword:rp.macAuthPassword||"",sslCertificate:rp.sslCertificate||"none",
      trialUptimeLimit:rp.trialUptimeLimit||"",trialUptimeReset:rp.trialUptimeReset||"",trialUserProfile:rp.trialUserProfile||"",
      splitUserDomain:Boolean(rp.splitUserDomain),useRadius:Boolean(rp.useRadius),radiusAccounting:Boolean(rp.radiusAccounting),
      radiusDefaultDomain:rp.radiusDefaultDomain||"",radiusLocationId:rp.radiusLocationId||"",radiusLocationName:rp.radiusLocationName||"",
      radiusMacFormat:rp.radiusMacFormat||"",radiusInterimUpdate:rp.radiusInterimUpdate||"received",nasPortType:rp.nasPortType||"",
      rateLimit:rp.rateLimit||""
     },{routerId:rp.id||null,syncStatus:"synced"});
    }catch(dbErr){
     console.warn("[Hotspot Server Profiles] Could not merge live profile into DB:",rpName,dbErr?.message||dbErr);
    }
   }
  }
  const dbRowsRes=await db.query("SELECT * FROM hotspot_server_profiles WHERE tenant_id=$1 AND LOWER(name)<>'default' ORDER BY id ASC",[tenantId]);
  const profiles=(dbRowsRes.rows||[]).map(maskServerProfileRow);
  return res.set("Cache-Control","no-store").json({
   success:true,
   routerAvailable,
   offline:!routerAvailable,
   ...(routerSyncWarning?{routerSyncWarning}:{}),
   profiles
  });
 }catch(e){return errorResponse(res,e);}
}
async function listMikrotikFiles(req,res){try{const directories=await mikrotikService.getMikrotikDirectories();return res.set("Cache-Control","no-store").json({success:true,directories});}catch(e){return errorResponse(res,e);}}
async function listServerProfileOptions(req,res){try{const options=await mikrotikService.getHotspotServerProfileOptions();return res.set("Cache-Control","no-store").json({success:true,...options});}catch(e){return errorResponse(res,e);}}
function serverProfilePayload(body={}, options={}){
 const allowClear=options.allowClear===true;
 const textFields={hotspotAddress:64,dnsName:255,htmlDirectory:255,htmlDirectoryOverride:255,httpProxy:64,smtpServer:64,macAuthPassword:255,httpCookieLifetime:64,sslCertificate:255,trialUptimeLimit:64,trialUptimeReset:64,trialUserProfile:100,radiusDefaultDomain:255,radiusLocationId:255,radiusLocationName:255,radiusMacFormat:64,radiusInterimUpdate:64,nasPortType:64,rateLimit:128};
 const payload={};
 for(const [key,max] of Object.entries(textFields)){if(!Object.prototype.hasOwnProperty.call(body,key))continue;const value=key==="macAuthPassword"?String(body[key]??"").slice(0,max):clean(body[key],max);if(key==="sslCertificate"&&(value===""||value.toLowerCase()==="none")){if(allowClear)payload[key]="none";continue;}if(value!==""||allowClear)payload[key]=value;}
 if(Array.isArray(body.loginBy))payload.loginBy=body.loginBy;
 for(const key of ["splitUserDomain","useRadius","radiusAccounting"])if(Object.prototype.hasOwnProperty.call(body,key))payload[key]=booleanValue(body[key]);
 return payload;
}
async function createServerProfile(req,res){
 try{
  const tenantId=requireTenantId();
  const body=req.body&&typeof req.body==="object"?req.body:{},name=clean(body.name,100);
  if(!name||name.toLowerCase()==="default")return res.status(400).json({success:false,message:"Choose a custom name; the built-in default profile cannot be created."});
  const payload=serverProfilePayload(body);
  const normalizedLoginBy=mikrotikService._normalizeHotspotServerLoginBy(payload.loginBy);
  payload.loginBy=normalizedLoginBy.split(",");
  const dup=await db.query("SELECT id FROM hotspot_server_profiles WHERE tenant_id=$1 AND LOWER(name)=LOWER($2) LIMIT 1",[tenantId,name]);
  if(dup.rows?.length)return res.status(409).json({success:false,message:"A Hotspot server profile with this name already exists."});
  let savedRow=await upsertServerProfileDb(tenantId,name,payload,{routerId:null,syncStatus:"pending_router"});
  let routerSyncWarning=null;
  try{
   const routerCreated=await mikrotikService.createHotspotServerProfile({name,...payload});
   savedRow=await upsertServerProfileDb(tenantId,name,payload,{routerId:routerCreated?.id||null,syncStatus:"synced"});
  }catch(routerErr){
   routerSyncWarning="Server profile saved in panel DB, but MikroTik is unreachable — it will sync once MikroTik is reachable.";
   console.warn("[Hotspot Server Profiles] MikroTik create deferred:",routerErr?.message||routerErr);
  }
  return res.status(201).json({
   success:true,
   message:routerSyncWarning?"Hotspot server profile saved in panel. "+routerSyncWarning:"Hotspot server profile created and synced to MikroTik.",
   profile:maskServerProfileRow(savedRow||{name,...payload}),
   ...(routerSyncWarning?{routerSyncWarning}:{})
  });
 }catch(e){return errorResponse(res,e);}
}
async function updateServerProfile(req,res){
 try{
  const tenantId=requireTenantId();
  const id=clean(req.params?.id,100),body=req.body&&typeof req.body==="object"?req.body:{};
  if(!id)return res.status(400).json({success:false,message:"Hotspot server profile ID is required."});
  const numericId=/^\d+$/.test(id)&&Number.isSafeInteger(Number(id))?Number(id):null;
  const found=await db.query(
   "SELECT * FROM hotspot_server_profiles WHERE tenant_id=$1 AND (($2::bigint IS NOT NULL AND id=$2::bigint) OR router_id=$3 OR LOWER(name)=LOWER($3)) LIMIT 1",
   [tenantId,numericId,id]
  );
  const existingRow=found.rows?.[0]||null;
  const targetName=clean(existingRow?.name||body.name||id,100);
  if(!targetName||targetName.toLowerCase()==="default")return res.status(400).json({success:false,message:"The built-in default Hotspot server profile is protected."});
  const payload=serverProfilePayload(body,{allowClear:true});
  const merged={
   hotspotAddress:payload.hotspotAddress!==undefined?payload.hotspotAddress:(existingRow?.hotspot_address||""),
   dnsName:payload.dnsName!==undefined?payload.dnsName:(existingRow?.dns_name||""),
   htmlDirectory:payload.htmlDirectory!==undefined?payload.htmlDirectory:(existingRow?.html_directory||""),
   htmlDirectoryOverride:payload.htmlDirectoryOverride!==undefined?payload.htmlDirectoryOverride:(existingRow?.html_directory_override||""),
   loginBy:payload.loginBy!==undefined?mikrotikService._normalizeHotspotServerLoginBy(payload.loginBy).split(","):String(existingRow?.login_by||"mac,http-pap,http-chap,cookie").split(",").filter(Boolean),
   httpCookieLifetime:payload.httpCookieLifetime!==undefined?payload.httpCookieLifetime:(existingRow?.http_cookie_lifetime||"3d"),
   httpProxy:payload.httpProxy!==undefined?payload.httpProxy:(existingRow?.http_proxy||""),
   smtpServer:payload.smtpServer!==undefined?payload.smtpServer:(existingRow?.smtp_server||""),
   macAuthPassword:payload.macAuthPassword!==undefined?payload.macAuthPassword:(existingRow?.mac_auth_password||""),
   sslCertificate:payload.sslCertificate!==undefined?payload.sslCertificate:(existingRow?.ssl_certificate||"none"),
   trialUptimeLimit:payload.trialUptimeLimit!==undefined?payload.trialUptimeLimit:(existingRow?.trial_uptime_limit||""),
   trialUptimeReset:payload.trialUptimeReset!==undefined?payload.trialUptimeReset:(existingRow?.trial_uptime_reset||""),
   trialUserProfile:payload.trialUserProfile!==undefined?payload.trialUserProfile:(existingRow?.trial_user_profile||""),
   splitUserDomain:payload.splitUserDomain!==undefined?payload.splitUserDomain:Boolean(existingRow?.split_user_domain),
   useRadius:payload.useRadius!==undefined?payload.useRadius:Boolean(existingRow?.use_radius),
   radiusAccounting:payload.radiusAccounting!==undefined?payload.radiusAccounting:Boolean(existingRow?.radius_accounting),
   radiusDefaultDomain:payload.radiusDefaultDomain!==undefined?payload.radiusDefaultDomain:(existingRow?.radius_default_domain||""),
   radiusLocationId:payload.radiusLocationId!==undefined?payload.radiusLocationId:(existingRow?.radius_location_id||""),
   radiusLocationName:payload.radiusLocationName!==undefined?payload.radiusLocationName:(existingRow?.radius_location_name||""),
   radiusMacFormat:payload.radiusMacFormat!==undefined?payload.radiusMacFormat:(existingRow?.radius_mac_format||""),
   radiusInterimUpdate:payload.radiusInterimUpdate!==undefined?payload.radiusInterimUpdate:(existingRow?.radius_interim_update||"received"),
   nasPortType:payload.nasPortType!==undefined?payload.nasPortType:(existingRow?.nas_port_type||""),
   rateLimit:payload.rateLimit!==undefined?payload.rateLimit:(existingRow?.rate_limit||"")
  };
  let savedRow=await upsertServerProfileDb(tenantId,targetName,merged,{routerId:existingRow?.router_id||null,syncStatus:"pending_router"});
  let routerSyncWarning=null;
  try{
   const routerKey=existingRow?.router_id||targetName;
   let routerResult;
   try{
    routerResult=await mikrotikService.updateHotspotServerProfile(routerKey,payload);
   }catch(updateErr){
    if(updateErr?.statusCode===404){
     routerResult=await mikrotikService.createHotspotServerProfile({name:targetName,...merged});
    }else throw updateErr;
   }
   savedRow=await upsertServerProfileDb(tenantId,targetName,merged,{routerId:routerResult?.id||existingRow?.router_id||null,syncStatus:"synced"});
  }catch(routerErr){
   routerSyncWarning="Server profile saved in panel DB, but MikroTik is unreachable — changes will remain saved in panel.";
   console.warn("[Hotspot Server Profiles] MikroTik update deferred:",routerErr?.message||routerErr);
  }
  return res.json({
   success:true,
   message:routerSyncWarning?"Hotspot server profile saved in panel. "+routerSyncWarning:"Hotspot server profile updated on panel and MikroTik.",
   profile:maskServerProfileRow(savedRow||{name:targetName,...merged}),
   ...(routerSyncWarning?{routerSyncWarning}:{})
  });
 }catch(e){return errorResponse(res,e);}
}
async function deleteServerProfile(req,res){
 try{
  const tenantId=requireTenantId();
  const identifier=clean(req.params?.name||req.params?.id||req.body?.name,100);
  if(!identifier)return res.status(400).json({success:false,message:"Hotspot server profile name is required."});
  if(identifier.toLowerCase()==="default")return res.status(400).json({success:false,code:"HOTSPOT_SERVER_PROFILE_PROTECTED",message:"The built-in default Hotspot server profile cannot be deleted."});
  const numericId=/^\d+$/.test(identifier)&&Number.isSafeInteger(Number(identifier))?Number(identifier):null;
  const found=await db.query(
   "SELECT id,name,router_id FROM hotspot_server_profiles WHERE tenant_id=$1 AND (LOWER(name)=LOWER($2) OR router_id=$2 OR ($3::bigint IS NOT NULL AND id=$3::bigint)) LIMIT 1",
   [tenantId,identifier,numericId]
  );
  const existingRow=found.rows?.[0]||null;
  const targetName=clean(existingRow?.name||identifier,100);
  if(targetName.toLowerCase()==="default")return res.status(400).json({success:false,code:"HOTSPOT_SERVER_PROFILE_PROTECTED",message:"The built-in default Hotspot server profile cannot be deleted."});
  // Panel DB master first: always delete from DB first so offline/panel-only deletions succeed.
  await db.query(
   "DELETE FROM hotspot_server_profiles WHERE tenant_id=$1 AND (LOWER(name)=LOWER($2) OR ($3::bigint IS NOT NULL AND id=$3::bigint))",
   [tenantId,targetName,existingRow?.id||null]
  );
  let routerSyncWarning=null;
  let routerResult=null;
  try{
   routerResult=await mikrotikService.deleteHotspotServerProfile(existingRow?.router_id||targetName,SLOW_ROUTER_TIMEOUTS);
  }catch(routerErr){
   routerSyncWarning="Server profile deleted from panel, but MikroTik could not remove it: "+String(routerErr?.message||routerErr).slice(0,220);
   console.warn("[Hotspot Server Profiles] Best-effort MikroTik delete warning:",routerSyncWarning);
  }
  return res.json({
   success:true,
   deleted:true,
   name:targetName,
   router:routerResult,
   message:routerSyncWarning?"Server profile deleted from panel. "+routerSyncWarning:"Hotspot server profile deleted from panel and MikroTik.",
   ...(routerSyncWarning?{routerSyncWarning}:{})
  });
 }catch(e){return errorResponse(res,e);}
}
// Panel is the master for Hotspot profiles: the list is built from panel
// metadata first. The router is only merged in best-effort, so the panel
// keeps listing saved profiles while MikroTik is offline.
function buildPanelProfileRow(name, m) {
  let v;
  try {
    v = m.validityValue !== undefined && m.validityUnit
      ? normalizeProfileValidity(m.validityValue, m.validityUnit)
      : { value: 0, unit: "", validity: "", validityLabel: m.validityLabel || "", limitBytesTotal: Number(m.limitBytesTotal || m.limit_bytes_total || 0) };
  } catch (_) {
    v = { value: 0, unit: "", validity: "", validityLabel: m.validityLabel || "", limitBytesTotal: Number(m.limitBytesTotal || m.limit_bytes_total || 0) };
  }
  const quota = Number(m.limitBytesTotal || m.limit_bytes_total || v.limitBytesTotal || 0);
  const dataOnly = !v.validity && quota > 0;
  return {
    name,
    profile_id: String(m.id || m.profileId || m.profile_id || m.packageId || m.package_id || m.packageName || m.package_name || m.alias || name),
    price: Number(m.price || 0),
    validityValue: dataOnly ? 0 : v.value,
    validityUnit: dataOnly ? "gb" : v.unit,
    validityLabel: dataOnly ? (v.validityLabel || "Data quota") : (m.validityLabel || v.validityLabel),
    validity: dataOnly ? "" : v.validity,
    sessionTimeout: dataOnly ? "" : v.validity,
    limitBytesTotal: quota,
    rateLimit: m.rateLimit !== undefined ? m.rateLimit : (m.rate_limit !== undefined ? m.rate_limit : ""),
    sharedUsers: m.sharedUsers !== undefined ? m.sharedUsers : (m.shared_users !== undefined ? m.shared_users : 1)
  };
}
function enrichRouterProfileRow(p, m) {
  let v;
  try { v = m.validityValue !== undefined && m.validityUnit ? normalizeProfileValidity(m.validityValue, m.validityUnit) : parseStoredValidity(p); }
  catch (_) { v = parseStoredValidity(p); }
  const quota = Number(m.limitBytesTotal || m.limit_bytes_total || v.limitBytesTotal || 0);
  const dataOnly = !v.validity && quota > 0;
  return { ...p, profile_id: String(m.id || m.profileId || m.profile_id || m.packageId || m.package_id || m.packageName || m.package_name || m.alias || p.name), price: Number(m.price || 0), validityValue: dataOnly ? 0 : v.value, validityUnit: dataOnly ? "gb" : v.unit, validityLabel: dataOnly ? (v.validityLabel || "Data quota") : (m.validityLabel || v.validityLabel), limitBytesTotal: quota };
}
async function profiles(req,res) {
  try {
    const meta = await readProfileMetadata();
    let routerProfiles = [];
    let routerAvailable = true;
    try {
      const fetched = await mikrotikService.getHotspotProfiles();
      if (!Array.isArray(fetched)) throw new Error("MikroTik returned an invalid Hotspot profile list.");
      routerProfiles = fetched;
    } catch (routerError) {
      routerAvailable = false;
      console.warn("[Hotspot API] MikroTik profile list unavailable; serving panel profiles.", routerError?.message || routerError);
    }
    const routerByName = new Map();
    for (const p of routerProfiles) {
      if (!p || !p.name || String(p.name).toLowerCase() === "default") continue;
      routerByName.set(String(p.name), p);
    }
    const rows = [];
    const seen = new Set();
    for (const name of Object.keys(meta || {})) {
      if (!name || String(name).trim().toLowerCase() === "default") continue;
      const m = meta[name] || {};
      const routerRow = routerByName.get(name);
      rows.push(routerRow ? enrichRouterProfileRow(routerRow, m) : buildPanelProfileRow(name, m));
      seen.add(name);
    }
    for (const [name, p] of routerByName) {
      if (seen.has(name)) continue;
      let v;
      try { v = parseStoredValidity(p); } catch (_) { v = { value: 0, unit: "", validity: "", validityLabel: "", limitBytesTotal: 0 }; }
      const quota = Number(v.limitBytesTotal || 0);
      const dataOnly = !v.validity && quota > 0;
      rows.push({ ...p, profile_id: String(p.name), price: 0, validityValue: dataOnly ? 0 : v.value, validityUnit: dataOnly ? "gb" : v.unit, validityLabel: dataOnly ? (v.validityLabel || "Data quota") : v.validityLabel, limitBytesTotal: quota, routerOnly: true });
    }
    return res.set("Cache-Control", "no-store").json({ success: true, routerAvailable, profiles: rows });
  } catch (e) { return errorResponse(res, e); }
}
function previewProfileScript(req,res){
 try{
  const body=req.body||{};
  const name=clean(body.name||"profile",100);
  const sharedUsers=Number(body.sharedUsers??1);
  if(!name)return res.status(400).json({success:false,message:"Profile name is required for the preview."});
  if(!Number.isSafeInteger(sharedUsers)||sharedUsers<1)return res.status(400).json({success:false,message:"Shared users must be a positive whole number."});
  const validity=normalizeProfileValidity(body.validityValue??1,body.validityUnit||"days");
  const onLogin=buildHotspotOnLoginScript({name,sharedUsers,validityValue:validity.value,validityUnit:validity.unit});
  return res.json({success:true,scriptVersion:"FAZ_HOTSPOT_SESSION_BINDING_V5",onLogin});
 }catch(error){
  return res.status(400).json({success:false,message:error?.message||"Unable to generate the RouterOS on-login preview."});
 }
}
async function createProfile(req,res){try{
 const body=req.body&&typeof req.body==="object"?req.body:{};
 const name=clean(body.name,100),rateLimit=clean(body.rateLimit,100),sharedUsers=Number(body.sharedUsers??1),price=Number(body.price??0),v=normalizeProfileValidity(body.validityValue,body.validityUnit);
 if(!name||name.toLowerCase()==="default")return res.status(400).json({success:false,message:"A custom profile name is required."});
 if(!Number.isFinite(price)||price<0)return res.status(400).json({success:false,message:"Price must be zero or greater."});
 if(!Number.isSafeInteger(sharedUsers)||sharedUsers<1)return res.status(400).json({success:false,message:"Shared users must be a positive whole number."});
 const onLogin=buildHotspotOnLoginScript({name,sharedUsers,validityValue:v.value,validityUnit:v.unit});
 // Panel first: the panel database is the master, so the profile is saved
 // here before the router is touched. A router failure must never lose it.
 const meta=await readProfileMetadata();meta[name]={...(meta[name]||{}),price,rateLimit,sharedUsers,validityValue:v.value,validityUnit:v.unit,validityLabel:v.validityLabel,limitBytesTotal:v.limitBytesTotal,updatedAt:new Date().toISOString()};await writeProfileMetadata(meta);
 const popSync=await syncPopPackagesBestEffort();
 let result={name},routerSyncWarning=null;
 try{
  result=await mikrotikService.createHotspotProfile({name,rateLimit,sharedUsers,sessionTimeout:v.validity,clearSessionTimeout:v.unit==="gb",keepaliveTimeout:"",onLogin},SLOW_ROUTER_TIMEOUTS);
 }catch(routerError){
  routerSyncWarning="Hotspot profile saved in the panel, but MikroTik is unreachable — run Sync when MikroTik is back to push it to the router.";
  console.warn("[Hotspot API] MikroTik profile create deferred:",routerError?.message||routerError);
 }
 return res.json({success:true,message:routerSyncWarning?"Hotspot profile saved in the panel. "+routerSyncWarning:"Hotspot profile created and metadata saved.",profile:{...result,rateLimit,sharedUsers,price,...v,onLogin},...(routerSyncWarning?{routerSyncWarning}:{}),...popSync});
}catch(e){return errorResponse(res,e);}}
async function updateProfile(req,res){try{
 const body=req.body&&typeof req.body==="object"?req.body:{};
 const pathName=clean(req.params&&req.params.id,100),name=pathName||clean(body.name,100),bodyName=clean(body.name||name,100),rateLimit=clean(body.rateLimit,100),sharedUsers=Number(body.sharedUsers??1),price=Number(body.price??0),v=normalizeProfileValidity(body.validityValue,body.validityUnit);
 if(!name||name.toLowerCase()==="default")return res.status(400).json({success:false,message:"A custom profile name is required."});
 if(pathName&&bodyName!==pathName)return res.status(400).json({success:false,message:"Profile name is the identifier and cannot be changed while editing."});
 if(!Number.isFinite(price)||price<0)return res.status(400).json({success:false,message:"Price must be zero or greater."});
 if(!Number.isSafeInteger(sharedUsers)||sharedUsers<1)return res.status(400).json({success:false,message:"Shared users must be a positive whole number."});
 const onLogin=buildHotspotOnLoginScript({name,sharedUsers,validityValue:v.value,validityUnit:v.unit});
 // Panel first: the panel database is the master, so the profile is saved
 // here before the router is touched. A router failure must never lose it.
 const meta=await readProfileMetadata();meta[name]={...(meta[name]||{}),price,rateLimit,sharedUsers,validityValue:v.value,validityUnit:v.unit,validityLabel:v.validityLabel,limitBytesTotal:v.limitBytesTotal,updatedAt:new Date().toISOString()};await writeProfileMetadata(meta);
 const popSync=await syncPopPackagesBestEffort();
 let result={name},routerSyncWarning=null;
 try{
  result=await mikrotikService.updateHotspotProfile({name,rateLimit,sharedUsers,sessionTimeout:v.validity,clearSessionTimeout:v.unit==="gb",keepaliveTimeout:"",onLogin},SLOW_ROUTER_TIMEOUTS);
 }catch(routerError){
  routerSyncWarning="Hotspot profile saved in the panel, but MikroTik is unreachable — run Sync when MikroTik is back to push it to the router.";
  console.warn("[Hotspot API] MikroTik profile update deferred:",routerError?.message||routerError);
 }
 return res.json({success:true,message:routerSyncWarning?"Hotspot profile saved in the panel. "+routerSyncWarning:"Hotspot profile updated and metadata saved.",profile:{...result,rateLimit,sharedUsers,price,...v,onLogin},...(routerSyncWarning?{routerSyncWarning}:{}),...popSync});
}catch(e){return errorResponse(res,e);}}
async function syncProfiles(req,res){
 try{
  const [routerProfiles,metadata]=await Promise.all([mikrotikService.getHotspotProfiles(SLOW_ROUTER_TIMEOUTS),readProfileMetadata()]);
  if(!Array.isArray(routerProfiles))throw new Error("MikroTik returned an invalid Hotspot profile list.");
  const routerByName=new Map(routerProfiles.map(profile=>[String(profile.name||"").trim(),profile]).filter(([name])=>name));
  const panelProfiles=Object.entries(metadata||{}).filter(([name,value])=>name&&name.trim().toLowerCase()!=="default"&&value&&typeof value==="object"&&!Array.isArray(value));
  const names=new Set([...routerByName.keys(),...panelProfiles.map(([name])=>name.trim())]);
  const panelByName=new Map(panelProfiles.map(([name,value])=>[name.trim(),value]));
  const result={checked:0,created:0,updated:0,failed:0,results:[]};
  for(const name of names){
   if(!name||name.toLowerCase()==="default")continue;
   const current=routerByName.get(name)||null,panel=panelByName.get(name)||{};
   result.checked++;
   try{
    let validity;
    try{
     validity=panel.validityValue!==undefined&&panel.validityUnit
      ?normalizeProfileValidity(panel.validityValue,panel.validityUnit)
      :current?parseStoredValidity(current):normalizeProfileValidity(0,"gb");
    }catch(_){
     if(!current)throw new Error("Panel profile has invalid validity settings.");
     validity=parseStoredValidity(current);
    }
    const sharedUsers=Number(panel.sharedUsers||panel.shared_users||current?.sharedUsers||1);
    if(!Number.isSafeInteger(sharedUsers)||sharedUsers<1)throw new Error("Panel profile has invalid shared-user settings.");
    const storedRateLimit=Object.prototype.hasOwnProperty.call(panel,"rateLimit")?panel.rateLimit:panel.rate_limit;
    const rateLimit=storedRateLimit!==undefined?clean(storedRateLimit,100):clean(current?.rateLimit,100);
    const existingLogin=String(current?.raw?.["on-login"]||"");
    const onLogin=buildHotspotOnLoginScript({name,sharedUsers,validityValue:validity.value,validityUnit:validity.unit});
    const customScript=existingLogin.trim()&&!existingLogin.includes("FAZ|PROFILE=")?" ; "+existingLogin.trim():"";
    const profileData={name,rateLimit,sharedUsers,sessionTimeout:validity.validity,clearSessionTimeout:validity.unit==="gb",keepaliveTimeout:current?.keepaliveTimeout||"",onLogin:onLogin+customScript};
    if(current){await mikrotikService.updateHotspotProfile(profileData,SLOW_ROUTER_TIMEOUTS);result.updated++;}
    else{await mikrotikService.createHotspotProfile(profileData,SLOW_ROUTER_TIMEOUTS);result.created++;}
    result.results.push({name,status:current?"updated":"created"});
   }catch(error){
    result.failed++;
    result.results.push({name,status:"failed",error:error?.message||"Profile sync failed."});
   }
  }
  // Keep the established session-expiry and MAC-auth profile maintenance after the panel settings are applied.
  const scriptSync=await syncHotspotProfileScripts({timeouts:SLOW_ROUTER_TIMEOUTS});
  const serverAuth=scriptSync.serverAuth||{checked:0,updated:0,skipped:0,failed:0};
  // Heal POP package rows from the same panel metadata, so a manual sync
  // also repairs price/validity/quota drift and deactivates removed profiles.
  const popSync=await syncPopPackagesBestEffort();
  const sync={panelProfiles:result,...scriptSync,serverAuth,...(popSync.popSync?{popSync:popSync.popSync}:{})};
  const success=result.failed===0&&Number(scriptSync.failed||0)===0&&Number(serverAuth.failed||0)===0;
  return res.status(success?200:502).json({success,message:success?"Panel Hotspot profiles synced to MikroTik.":"Panel profile sync completed with errors; review the per-profile results.",sync,...(popSync.popSyncWarning?{popSyncWarning:popSync.popSyncWarning}:{})});
 }catch(e){return errorResponse(res,e);}
}
async function deleteProfile(req,res){
 try{
  const name=clean(req.body?.name,100);
  if(!name)return res.status(400).json({success:false,code:"HOTSPOT_PROFILE_NAME_REQUIRED",message:"Hotspot profile name is required."});
  if(name.toLowerCase()==="default")return res.status(400).json({success:false,code:"HOTSPOT_PROFILE_PROTECTED",message:"The built-in default Hotspot profile cannot be deleted."});
  // Panel first: delete from panel metadata first so offline and panel-only
  // profiles can always be removed cleanly. RouterOS deletion is best-effort.
  const meta=await readProfileMetadata();
  delete meta[name];
  await writeProfileMetadata(meta);
  // A deleted profile must stop selling immediately: deactivate its POP
  // package rows. Best-effort — the profile itself is already deleted.
  let popSyncWarning=null;
  try{
    await db.query("UPDATE public.pop_hotspot_packages SET is_active=FALSE, updated_at=NOW() WHERE profile_key=$1",[name]);
  }catch(error){
    popSyncWarning="Panel profile deleted, but its POP packages could not be deactivated: "+String(error.message||error).slice(0,200);
    console.warn("[Hotspot POP package sync]",popSyncWarning);
  }
  const popSync=await syncPopPackagesBestEffort();
  if(popSync.popSyncWarning)popSyncWarning=popSyncWarning?popSyncWarning+"; "+popSync.popSyncWarning:popSync.popSyncWarning;
  let result={name},routerSyncWarning=null;
  try{
    result=await mikrotikService.deleteHotspotProfile(name,SLOW_ROUTER_TIMEOUTS);
  }catch(routerError){
    if(routerError?.code!=="HOTSPOT_PROFILE_NOT_FOUND"){
      routerSyncWarning="Hotspot profile deleted from the panel, but MikroTik could not remove it: "+String(routerError?.message||routerError).slice(0,220);
      console.warn("[Hotspot profile deletion] Best-effort MikroTik delete warning:",routerSyncWarning);
    }
  }
  return res.json({
    success:true,
    message:routerSyncWarning?"Hotspot profile deleted from the panel. "+routerSyncWarning:"Hotspot profile deleted successfully from panel and MikroTik.",
    profile:result,
    ...(routerSyncWarning?{routerSyncWarning}:{}),
    ...(popSync.popSync?{popSync:popSync.popSync}:{}),
    ...(popSyncWarning?{popSyncWarning}:{})
  });
 }catch(e){
  console.error("[Hotspot profile deletion]",{code:e?.code||null,message:e?.message||String(e)});
  const status=Number.isInteger(e?.statusCode)?e.statusCode:503;
  return res.status(status).json({success:false,code:e?.code||"HOTSPOT_PROFILE_DELETE_FAILED",message:e?.message||"Hotspot profile deletion failed."});
 }
}
let hotspotListCache={expiresAt:0,users:null,activeUsers:[]},hotspotListRefresh=null;
async function refreshHotspotListCache(){
 if(hotspotListRefresh)return hotspotListRefresh;
 hotspotListRefresh=(async()=>{
  // Persist expiry state first so both this response and downstream cleanup observe the same lifecycle state.
  await db.query("UPDATE hotspot_vouchers SET status='expired',cleanup_status=CASE WHEN LOWER(COALESCE(cleanup_status,'')) IN ('completed','not_required') THEN cleanup_status ELSE 'pending' END,expired_at=COALESCE(expired_at,expires_at,NOW()),updated_at=NOW() WHERE expires_at < NOW() AND LOWER(COALESCE(status,'')) NOT IN ('archived','expired','deleted')");
  // PostgreSQL is the subscriber source of truth. RouterOS contributes live-session telemetry only.
  const ledgerPromise=db.query("SELECT id,username,password,status,comment,expires_at,first_login_at,validity,customer_name,phone,mac_address,server,transaction_id,profile,price,mac_lock,subscriber_type,activation_type,profile_id,created_at,updated_at FROM hotspot_vouchers WHERE LOWER(COALESCE(status,'')) NOT IN ('archived','deleted') ORDER BY id DESC");
  const sessionsPromise=mikrotikService.getActiveHotspotSessions().catch(error=>{console.warn("[Hotspot API] Active-session lookup unavailable; returning database records as offline:",error.message);return [];});
  const [ledger,sessionRows]=await Promise.all([ledgerPromise,sessionsPromise]);
  const now=Date.now();
  const expiredUsers=new Set((ledger.rows||[]).filter(row=>String(row.status||"").toLowerCase()==="expired"||(row.expires_at&&new Date(row.expires_at).getTime()<=now)).flatMap(row=>[String(row.username||"").trim().toLowerCase(),normalizeHotspotMac(row.mac_address||row.username).toLowerCase()].filter(Boolean)));
  const activeUsers=(Array.isArray(sessionRows)?sessionRows:[]).filter(row=>String(row?.username||"").trim()&&String(row.username).toLowerCase()!=="default-trial"&&!expiredUsers.has(String(row.username||"").trim().toLowerCase())&&!expiredUsers.has(normalizeHotspotMac(row.macAddress||row.mac_address||row["mac-address"]||"").toLowerCase())).map(row=>({id:row.id||"",sessionId:row.id||"",user:row.username,username:row.username,address:row.address||"",macAddress:normalizeHotspotMac(row.macAddress||row.mac_address||row["mac-address"]||""),uptime:row.uptime||"",sessionTimeLeft:row.sessionTimeLeft||"",bytesIn:Number(row.bytesIn||0),bytesOut:Number(row.bytesOut||0),server:row.server||"",profile:row.profile||""}));
  const users=(ledger.rows||[]).map(row=>{
   const mac=normalizeHotspotMac(row.mac_address)||normalizeHotspotMac(row.username);
   const session=activeUsers.find(item=>(mac&&normalizeHotspotMac(item.macAddress)===mac)||String(item.username||"").trim().toLowerCase()===String(row.username||"").trim().toLowerCase())||null;
   const expiry=row.expires_at?new Date(row.expires_at):null;
   const isExpired=Boolean((expiry&&!Number.isNaN(expiry.getTime())&&expiry.getTime()<=now)||String(row.status||"").toLowerCase()==="expired");
   const status=isExpired?"expired":String(row.status||"").toLowerCase();
   return {id:row.id,voucherId:row.id,username:row.username||mac||"",password:row.password||"",name:row.customer_name||"",customer_name:row.customer_name||"",phone:row.phone||"",macAddress:mac||row.mac_address||"",mac_address:mac||row.mac_address||"",transaction_id:row.transaction_id||null,price:Number(row.price||0),profile:row.profile||"",profile_id:row.profile_id||null,subscriber_type:row.subscriber_type||"legacy",activation_type:row.activation_type||"legacy",uptime:session?.uptime||"",limitUptime:"",bytesIn:Number(session?.bytesIn||0),bytesOut:Number(session?.bytesOut||0),ip:session?.address||"",address:session?.address||"",sessionId:session?.sessionId||session?.id||"",comment:row.comment||"",disabled:status==="expired"||status==="archived",status,expires_at:row.expires_at||null,first_login_at:row.first_login_at||null,validity:row.validity||"",server:row.server||"all",macLock:row.mac_lock!==false,is_online:Boolean(session&&String(session.address||"").trim()),online:Boolean(session&&String(session.address||"").trim()),created_at:row.created_at||null,updated_at:row.updated_at||null};
  });
  hotspotListCache={expiresAt:Date.now()+8000,users,activeUsers};
  return hotspotListCache;
 })().finally(()=>{hotspotListRefresh=null;});
 return hotspotListRefresh;
}

function parseHotspotExpiry(comment) {
 const match=String(comment||"").match(/Exp: ([0-9]{4}-[0-9]{2}-[0-9]{2})(?: ([0-9]{2}:[0-9]{2}:[0-9]{2}))?/i);
 if(!match)return null;
 const value=match[1]+"T"+(match[2]||"23:59:59")+"+06:00";
 const parsed=new Date(value);
 return Number.isNaN(parsed.getTime())?null:parsed;
}
function formatHotspotExpiry(dateValue) {
 const date=dateValue instanceof Date?dateValue:new Date(dateValue);
 if(Number.isNaN(date.getTime()))return "";
 const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(date);
 const field=type=>parts.find(part=>part.type===type)?.value||"00";
 return "Exp: "+field("year")+"-"+field("month")+"-"+field("day")+" "+field("hour")+":"+field("minute")+":"+field("second");
}
async function importFromMikrotik(req,res) {
 try {
  const routerUsers=await mikrotikService.getHotspotUsers(SLOW_ROUTER_TIMEOUTS);
  let imported=0,skipped=0,skippedExisting=0;
  for(const routerUser of (Array.isArray(routerUsers)?routerUsers:[])) {
   const routerName=clean(routerUser?.username||routerUser?.name,100);
   const mac=normalizeHotspotMac(routerName);
   if(!mac){skipped++;continue;}
   const profile=clean(routerUser?.profile,100)||"default";
   const expiry=parseHotspotExpiry(routerUser?.comment);
   const comment=clean(routerUser?.comment,500);
   const phone=clean(routerUser?.comment_phone,40)||"Unlinked";
   const server=clean(routerUser?.server,100)||"all";
   try {
    const outcome=await db.withTransaction(async client=>{
     // Serialize imports of the same MAC without relying on a schema-specific ON CONFLICT target.
     await client.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)",["faz-hotspot-import:"+mac]);
     const match=await client.query(
      "SELECT id,status FROM hotspot_vouchers WHERE LOWER(mac_address)=LOWER($1) OR LOWER(username)=LOWER($1) OR LOWER(COALESCE(last_known_mac,''))=LOWER($1) ORDER BY id DESC LIMIT 1 FOR UPDATE",
      [mac]
     );
     const existing=match.rows?.[0];
     // Panel is the master: an existing panel row is never overwritten by
     // the router, and an expired/deleted/archived row is never resurrected.
     // Import only discovers router users the panel has never seen.
     if(existing) return "skippedExisting";
     await client.query(
      "INSERT INTO hotspot_vouchers(username,password,profile,validity,price,status,comment,phone,customer_name,server,expires_at,mac_address,first_login_at) VALUES($1,$2,$3,'imported',0,'active',$4,$5,'Imported Subscriber',$6,$7,$8,NOW()) RETURNING id",
      [mac,clean(routerUser?.password,100)||mac,profile,comment,phone,server,expiry,mac]
     );
     return "imported";
    });
    if(outcome==="imported")imported++;else skippedExisting++;
   } catch(error) {
    // A concurrent provisioning path may win the unique username/MAC index race.
    // The failed transaction is rolled back before re-reading; the existing
    // panel row is left untouched — Panel is the master, so the router must
    // never overwrite it or resurrect a terminal row.
    if(error?.code!=="23505")throw error;
    const raced=await db.query(
     "SELECT id,status FROM hotspot_vouchers WHERE LOWER(mac_address)=LOWER($1) OR LOWER(username)=LOWER($1) ORDER BY id DESC LIMIT 1",
     [mac]
    );
    if(!raced.rows?.[0])throw error;
    skippedExisting++;
   }
  }
  hotspotListCache.expiresAt=0;
  return res.json({success:true,imported,skipped,skippedExisting});
 } catch(error) { return errorResponse(res,error); }
}
async function pushToMikrotik(req,res) {
 try {
  // Panel is the master: only live 'active' vouchers are pushed. Expired,
  // deleted and archived rows are never sent to the router, and PIN/scratch
  // vouchers without a bound MAC are pushed by their voucher username.
  const result=await db.query("SELECT id,username,password,profile,validity,status,comment,server,mac_address,data_limit,time_limit,expires_at,created_at FROM hotspot_vouchers WHERE status='active' ORDER BY id ASC");
  let meta={};
  try{meta=await readProfileMetadata();}catch(_){meta={};}
  const vouchers=[];
  let skipped=0;
  for(const row of (result.rows||[])) {
   // Defence in depth: the SELECT already excludes them, but a non-active
   // row must never reach the router even if the query changes.
   if(String(row.status||"").toLowerCase()!=="active"){skipped++;continue;}
   const profile=clean(row.profile,100);
   if(!profile){skipped++;continue;}
   const mac=normalizeHotspotMac(row.mac_address);
   const pin=clean(row.username,100);
   const username=mac||pin;
   const password=mac||clean(row.password,100);
   if(!username||!password){skipped++;continue;}
   // Data-only package: no time expiry; quota from the voucher row, else
   // from core profile metadata. A data package with no quota is skipped.
   const quotaBytes=Math.max(0,Math.floor(Number(String(row.data_limit||"").trim())||0))||Math.max(0,Math.floor(Number((meta[profile]||{}).limitBytesTotal||0)));
   const durationMs=validityMs(row.validity||row.time_limit||"");
   if(quotaBytes>0&&durationMs<=0){
    vouchers.push({username,password,macAddress:mac||"",profile,server:clean(row.server,100)||"all",comment:"FAZ|DATA_ONLY",limitBytesTotal:quotaBytes,expired:false,dataOnly:true});
    continue;
   }
   const expiry=row.expires_at?new Date(row.expires_at):(parseHotspotExpiry(row.comment)||voucherValidUntil(row.created_at,row.validity));
   if(!expiry||Number.isNaN(expiry.getTime())){skipped++;continue;}
   if(expiry.getTime()<=Date.now()){skipped++;continue;}
   vouchers.push({username,password,macAddress:mac||"",profile,server:clean(row.server,100)||"all",comment:formatHotspotExpiry(expiry),limitBytesTotal:quotaBytes,expired:false});
  }
  const sync=vouchers.length?await mikrotikService.syncHotspotUsers(vouchers,SLOW_ROUTER_TIMEOUTS):{provisioned:0,refreshed:0,skipped:0,disconnected:0,failed:[]};
  hotspotListCache.expiresAt=0;
  return res.json({success:true,provisioned:Number(sync.provisioned||0),refreshed:Number(sync.refreshed||0),skipped:skipped+Number(sync.skipped||0),failed:Array.isArray(sync.failed)?sync.failed:[],disconnected:0});
 } catch(error) { return errorResponse(res,error); }
}

async function list(req,res){try{const filter=normalizeFilter(req.query.filter);const c=hotspotListCache.users&&hotspotListCache.expiresAt>Date.now()?hotspotListCache:await refreshHotspotListCache();if(c===hotspotListCache&&c.expiresAt>Date.now())refreshHotspotListCache().catch(e=>console.warn("[Hotspot API] Background refresh failed:",e.message));const users=(c.users||[]).filter(user=>{if(filter==="online")return user.is_online;if(filter==="expired")return user.status==="expired";if(filter==="active")return !user.is_online&&user.status==="active"&&(!user.expires_at||new Date(user.expires_at).getTime()>Date.now());if(filter==="offline")return !user.is_online&&user.status!=="expired"&&(!user.expires_at||new Date(user.expires_at).getTime()>Date.now());return user.status!=="expired"&&user.status!=="archived"&&user.status!=="deleted"&&(!user.expires_at||new Date(user.expires_at).getTime()>Date.now());});return res.json({success:true,filter,count:users.length,users,activeUsers:c.activeUsers,cached:Boolean(c.expiresAt>Date.now())});}catch(e){return errorResponse(res,e);}}
async function active(req,res){
 try{
  const sessions=await mikrotikService.getActiveHotspotSessions();
  const users=(Array.isArray(sessions)?sessions:[]).filter(s=>{
    const name=String(s?.username||"").trim().toLowerCase();
    return name&&name!=="default-trial";
  }).map(s=>({
    id:s.id,
    user:s.username,
    address:s.address||"",
    macAddress:s.macAddress||"",
    uptime:s.uptime||"",
    sessionTimeLeft:s.sessionTimeLeft||"",
    idleTime:s.idleTime||"",
    bytesIn:Number(s.bytesIn||0),
    bytesOut:Number(s.bytesOut||0)
  }));
  return res.json({success:true,filter:"active",count:users.length,users,sessions:users,offline:false,routerAvailable:true});
 }catch(e){
  const warning="MikroTik router is unreachable; live Hotspot active sessions cannot be loaded right now ("+String(e?.message||"router offline").slice(0,180)+").";
  console.warn("[Hotspot Active Sessions] Router unreachable:",warning);
  return res.json({success:true,filter:"active",count:0,users:[],sessions:[],offline:true,routerAvailable:false,routerSyncWarning:warning});
 }
}
async function disconnectActive(req,res){
 try{
  const id=clean(req.body.id,100);
  if(!id)return res.status(400).json({success:false,error:"Active session id is required."});
  const result=await mikrotikService.kickActiveHotspotUser("",id);
  return res.json({success:true,...result});
 }catch(e){return errorResponse(res,e);}
}
async function generate(req,res){
 const body=req.body&&typeof req.body==="object"?req.body:{};
 const quantity=Number(body.quantity??body.count??1);
 const requestedProfile=clean(body.profile_id||body.profileId||body.profile||"",100);
 const price=Number(body.price??0);
 const server=clean(body.server||"all",100)||"all";
 const userPrefix=clean(body.userPrefix??body.user_prefix??"",20).replace(/[^a-zA-Z0-9_-]/g,"").toUpperCase();
 const charLength=Number(body.charLength??body.char_length??6);
 if(!Number.isSafeInteger(quantity)||quantity<1||quantity>500)return res.status(400).json({success:false,code:"INVALID_QUANTITY",error:"Quantity must be a whole number from 1 to 500."});
 if(!requestedProfile)return res.status(400).json({success:false,code:"PROFILE_REQUIRED",error:"Select an existing Hotspot profile."});
 if(!Number.isFinite(price)||price<0||price>1000000)return res.status(400).json({success:false,code:"INVALID_PRICE",error:"Enter a valid non-negative price."});
 if(!Number.isSafeInteger(charLength)||charLength<4||charLength>16)return res.status(400).json({success:false,code:"INVALID_PIN_LENGTH",error:"Voucher PIN length must be between 4 and 16 characters."});
 try{
  // Panel DB master: validate selected profile against saved panel metadata first
  // so voucher generation works even while MikroTik is offline.
  const meta=await readProfileMetadata();
  let profileName=Object.keys(meta||{}).find(k=>
   k&&String(k).toLowerCase()!=="default"&&
   (String(k)===requestedProfile||String(meta[k]?.id||meta[k]?.profileId||meta[k]?.profile_id||"")===requestedProfile)
  )||"";
  let profile=profileName?buildPanelProfileRow(profileName,meta[profileName]||{}):null;
  if(!profile){
   // Optional fallback for router-only profiles when MikroTik happens to be reachable.
   const routerProfiles=await mikrotikService.getHotspotProfiles(SLOW_ROUTER_TIMEOUTS).catch(()=>[]);
   const available=(Array.isArray(routerProfiles)?routerProfiles:[]).filter(p=>p&&p.name&&String(p.name).toLowerCase()!=="default");
   const routerMatch=available.find(p=>String(p.name)===requestedProfile||String(meta[p.name]?.id||meta[p.name]?.profileId||meta[p.name]?.profile_id||"")===requestedProfile);
   if(routerMatch){profile=routerMatch;profileName=String(routerMatch.name);}
  }
  if(!profile||!profileName)return res.status(400).json({success:false,code:"PROFILE_NOT_FOUND",error:"The selected profile is not available on the configured Hotspot profile list."});
  const profileMeta=meta[profileName]||{};
  let profileValidity;
  try {
   profileValidity=profileMeta.validityValue!==undefined&&profileMeta.validityValue!==null&&profileMeta.validityUnit
    ? normalizeProfileValidity(profileMeta.validityValue,profileMeta.validityUnit)
    : parseStoredValidity(profile);
  } catch (_) { profileValidity=parseStoredValidity(profile); }
  const hasRouterTimeout=Boolean(String(profile.sessionTimeout||profile["session-timeout"]||"").trim());
  const hasConfiguredMetadata=profileMeta.validityValue!==undefined&&profileMeta.validityValue!==null&&Boolean(profileMeta.validityUnit);
  const quota=Number(profileMeta.limitBytesTotal||profileValidity.limitBytesTotal||0);
  if(!hasRouterTimeout&&!hasConfiguredMetadata&&!quota)return res.status(400).json({success:false,code:"PROFILE_VALIDITY_MISSING",error:"The selected profile has no saved time validity or data quota. Configure validity in Hotspot Profile settings first."});
  const normalizedValidity=String(profileValidity.validity||"").trim()||(quota?"0m":"");
  const batchId=crypto.randomUUID();
  const generated=await db.withTransaction(client=>hotspotVoucherGenerator.generateVoucherBatch({
   client,profileName,validity:normalizedValidity,price,server,quantity,userPrefix,charLength,batchId,passwordEqualsUsername:true,
   timeLimit:String(profileValidity.validity||"").trim(),dataLimit:quota>0?String(quota):"",
   comment:"Scratch voucher; profile validity applies on first successful login."
  }));
  const created=generated.vouchers;
  hotspotListCache.expiresAt=0;
  return res.status(201).json({success:true,batchId,count:created.length,profile:profileName,validity:normalizedValidity,vouchers:created,message:"Voucher PINs generated successfully using the selected Hotspot profile validity."});
 }catch(error){return errorResponse(res,error);}
}
async function createUser(req, res) {
  try {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const requestedProfile = clean(body.profile_id || body.profileId || body.profile || "", 100);
    const customerName = clean(body.customer_name || body.customerName || body.name || "", 120);
    const phone = normalizeHotspotPhone(body.phone || body.customer_phone || body.mobile || "");
    const note = clean(body.note || body.address || "", 1000);
    const server = clean(body.server || "all", 100) || "all";
    const customExpiryRaw = String(body.custom_expiry || body.expires_at || "").trim();

    if (!customerName) {
      return res.status(400).json({
        success: false,
        code: "CUSTOMER_NAME_REQUIRED",
        message: "Customer Name is required."
      });
    }

    if (!phone || !/^01[3-9][0-9]{8}$/.test(phone)) {
      return res.status(400).json({
        success: false,
        code: "INVALID_ACCOUNT_PHONE",
        message: "Enter a valid 11-digit Bangladesh mobile number starting with 013–019."
      });
    }

    if (!requestedProfile) {
      return res.status(400).json({
        success: false,
        code: "PROFILE_REQUIRED",
        message: "Select a Hotspot package/profile."
      });
    }

    let customExpiry = null;
    if (customExpiryRaw) {
      const match = customExpiryRaw.match(
        /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/
      );
      if (!match) {
        return res.status(400).json({
          success: false,
          code: "INVALID_EXPIRY",
          message: "Custom expiry must be a valid YYYY-MM-DDTHH:mm date/time value."
        });
      }

      const [, year, month, day, hour, minute, second = "00"] = match;
      const daysInMonth = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
      const calendarIsValid =
        Number(month) >= 1 && Number(month) <= 12 &&
        Number(day) >= 1 && Number(day) <= daysInMonth &&
        Number(hour) >= 0 && Number(hour) <= 23 &&
        Number(minute) >= 0 && Number(minute) <= 59 &&
        Number(second) >= 0 && Number(second) <= 59;
      if (!calendarIsValid) {
        return res.status(400).json({
          success: false,
          code: "INVALID_EXPIRY",
          message: "Custom expiry contains an invalid date or time."
        });
      }

      // datetime-local has no timezone; interpret it explicitly as Asia/Dhaka (UTC+06:00).
      customExpiry = new Date(
        year + "-" + month + "-" + day + "T" + hour + ":" + minute + ":" + second + "+06:00"
      );
      if (Number.isNaN(customExpiry.getTime()) || customExpiry.getTime() <= Date.now()) {
        return res.status(400).json({
          success: false,
          code: "INVALID_EXPIRY",
          message: "Custom expiry must be a valid future date/time in Asia/Dhaka."
        });
      }
    }

    const [routerProfiles, metadata] = await Promise.all([
      mikrotikService.getHotspotProfiles(SLOW_ROUTER_TIMEOUTS),
      readProfileMetadata()
    ]);
    if (!Array.isArray(routerProfiles)) {
      throw hotspotError("HOTSPOT_PROFILE_LOOKUP_FAILED", 502, "MikroTik returned an invalid Hotspot profile list.");
    }

    const candidates = routerProfiles.filter(profileRow => {
      if (!profileRow || !profileRow.name) return false;
      const name = String(profileRow.name);
      if (name.toLowerCase() === "default") return false;
      return profileIdentifierMatches(name, metadata[name] || {}, requestedProfile);
    });
    if (candidates.length !== 1) {
      return res.status(400).json({
        success: false,
        code: candidates.length === 0 ? "PROFILE_NOT_FOUND" : "PROFILE_AMBIGUOUS",
        message: candidates.length === 0
          ? "The selected package/profile was not found."
          : "The selected package matches more than one profile. Select a unique package."
      });
    }

    const profileRow = candidates[0];
    const profileName = String(profileRow.name).trim();
    const profileMeta = metadata[profileName] || {};
    let validity = "";
    let quota = Number(profileMeta.limitBytesTotal || 0);
    const hasConfiguredValidity =
      profileMeta.validityValue !== undefined &&
      profileMeta.validityValue !== null &&
      String(profileMeta.validityValue).trim() !== "" &&
      String(profileMeta.validityUnit || "").trim() !== "";

    if (hasConfiguredValidity) {
      const normalized = normalizeProfileValidity(profileMeta.validityValue, profileMeta.validityUnit);
      validity = String(normalized.validity || "").trim();
      quota = Number(profileMeta.limitBytesTotal || normalized.limitBytesTotal || quota || 0);
    } else if (quota <= 0) {
      // A data package (quota > 0, no configured time validity) must never
      // inherit a time validity from the router's session-timeout (F5).
      const routerTimeout = String(
        profileRow.sessionTimeout || profileRow["session-timeout"] || ""
      ).trim().toLowerCase();
      if (routerTimeout && routerTimeout !== "none") {
        const compact = routerTimeout.replace(/\s+/g, "");
        const durationPattern = /(\d+)(w|d|h|m|s)/g;
        const unitMilliseconds = { w: 604800000, d: 86400000, h: 3600000, m: 60000, s: 1000 };
        let match;
        let consumed = "";
        let totalMilliseconds = 0;
        while ((match = durationPattern.exec(compact)) !== null) {
          consumed += match[0];
          totalMilliseconds += Number(match[1]) * unitMilliseconds[match[2]];
        }
        if (
          consumed !== compact ||
          !Number.isSafeInteger(totalMilliseconds) ||
          totalMilliseconds <= 0
        ) {
          return res.status(400).json({
            success: false,
            code: "PROFILE_VALIDITY_UNRECOGNIZED",
            message: "The selected profile has an unrecognized RouterOS session timeout. Configure a supported validity before creating vouchers."
          });
        }
        validity = compact;
      }
    }

    if (!validity && (!Number.isFinite(quota) || quota <= 0) && !customExpiry) {
      return res.status(400).json({
        success: false,
        code: "PROFILE_VALIDITY_MISSING",
        message: "The selected package has no configured time validity or data quota. Configure the package before creating a voucher."
      });
    }
    if (!Number.isFinite(quota) || quota < 0) {
      throw hotspotError("INVALID_PROFILE_QUOTA", 400, "The selected package has an invalid data quota.");
    }

    const profileId = String(
      profileMeta.id ||
      profileMeta.profileId ||
      profileMeta.profile_id ||
      profileMeta.packageId ||
      profileMeta.package_id ||
      profileMeta.packageName ||
      profileMeta.package_name ||
      profileMeta.alias ||
      requestedProfile
    );
    const price = Number(profileMeta.price ?? 0);
    if (!Number.isFinite(price) || price < 0) {
      throw hotspotError("INVALID_PROFILE_PRICE", 400, "The selected package has an invalid price.");
    }

    const dhakaStamp = date => {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Dhaka",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
      }).formatToParts(date);
      const field = type => parts.find(part => part.type === type)?.value || "00";
      return field("year") + "-" + field("month") + "-" + field("day") + " " +
        field("hour") + ":" + field("minute") + ":" + field("second");
    };
    const {companyName}=await loadTenantBrand();
    const comment = customExpiry
      ? companyName + " manual voucher; Exp: " + dhakaStamp(customExpiry)
      : companyName + " manual voucher; package validity applies on first successful login.";

    const batchId = crypto.randomUUID();
    const stored = await db.withTransaction(async client => {
      const generated = await hotspotVoucherGenerator.generateVoucherBatch({
        client,
        profileName,
        validity,
        price,
        server,
        quantity: 1,
        charLength: 8,
        passwordEqualsUsername: true,
        batchId,
        transactionId: null,
        comment
      });
      const voucher = generated.vouchers && generated.vouchers[0];
      if (!voucher || !voucher.id || !voucher.username || !voucher.password) {
        throw new Error("Voucher generator did not return a complete persisted voucher.");
      }

      const updated = await client.query(
        `
          UPDATE hotspot_vouchers
          SET
            phone = NULLIF($2::text, ''),
            customer_name = NULLIF($3::text, ''),
            note = NULLIF($4::text, ''),
            profile_id = NULLIF($5::text, ''),
            time_limit = NULLIF($6::text, ''),
            data_limit = NULLIF($7::text, ''),
            expires_at = $8::timestamptz,
            mac_address = NULL,
            mac_lock = FALSE,
            status = 'unused',
            subscriber_type = 'admin_voucher',
            activation_type = 'first_login',
            server = $9::text,
            comment = $10::text,
            updated_at = NOW()
          WHERE id = $1::bigint
            AND status = 'unused'
            AND subscriber_type = 'scratch_voucher'
          RETURNING
            id, username, password, profile, profile_id, validity, price,
            status, phone, customer_name, server, time_limit, data_limit,
            expires_at, batch_id, created_at
        `,
        [
          voucher.id,
          phone,
          customerName,
          note,
          profileId,
          validity,
          quota > 0 ? String(Math.trunc(quota)) : "",
          customExpiry,
          server,
          comment
        ]
      );
      if (!updated.rows || updated.rows.length !== 1) {
        throw new Error("Generated voucher package metadata could not be persisted.");
      }

      // A voucher created at the ISP counter is a cash sale immediately, not a sale
      // deferred until the customer first logs in. Record it idempotently
      // (ADM-MANUAL-<voucherId>, status PAID) so it appears in both
      // All Payments -> Hotspot and Voucher Sales History (Admin Manual).
      // Free/complimentary vouchers (price 0 or explicitly marked) record
      // no sale. Keep all ledger links atomic in this transaction.
      const complimentary = body.free === true || body.complimentary === true ||
        body.is_free === true || String(body.free || body.complimentary || "").toLowerCase() === "true";
      const sale = await require("../services/hotspotSaleRecorder").recordHotspotVoucherSale(client.query.bind(client), {
        voucherId: voucher.id,
        price: Number(updated.rows[0].price || 0),
        phone,
        profile: updated.rows[0].profile,
        saleType: "manual",
        matchedUsername: updated.rows[0].username,
        rawSms: "Admin manual counter cash sale for voucher " + voucher.id,
        claimedBy: "admin_manual:" + voucher.id,
        complimentary
      });
      if (!sale.recorded && sale.reason !== "free" && sale.reason !== "already_recorded") {
        throw new Error("Admin manual cash sale transaction could not be persisted.");
      }

      return { ...updated.rows[0], transaction_id: sale.transactionId || null, trx_id: sale.trxId || null, sale_recorded: sale.recorded, sale_reason: sale.reason };
    });

    hotspotListCache.expiresAt = 0;
    let sms = { requested: false, accepted: false };
    if (phone) {
      const customerLabel = customerName || "গ্রাহক";
      const packageName = stored.profile || profileName;
      const expiryLabel = stored.expires_at
        ? new Intl.DateTimeFormat("en-GB", {
            timeZone: "Asia/Dhaka",
            day: "2-digit",
            month: "2-digit",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit",
            hourCycle: "h23"
          }).format(new Date(stored.expires_at))
        : "";
      const message =
        companyName + " Hotspot Voucher\n" +
        "Package: " + packageName + "\n" +
        "Username/PIN: " + stored.username + "\n" +
        "Password: " + stored.password + "\n" +
        (expiryLabel ? "Expiry: " + expiryLabel : "Validity: " + (stored.validity || "Package data limit")) +
        "\nCustomer: " + customerLabel + "\nThank you, " + companyName + ".";

      const dispatch = notificationDispatcher.dispatchNotification({
        userType: "hotspot",
        event: "hotspot_voucher_created",
        to: phone,
        recipient: phone,
        phone,
        username: stored.username,
        customer: { username: stored.username, name: customerLabel, phone, profile: packageName },
        customerName: customerLabel,
        message,
        useMessageDirectly: true,
        variables: {
          name: customerLabel,
          customer_name: customerLabel,
          username: stored.username,
          password: stored.password,
          pin: stored.username,
          package: packageName,
          profile: packageName,
          expiry_date: expiryLabel,
          validity: stored.validity || ""
        }
      });
      sms = { requested: true, accepted: Boolean(dispatch && dispatch.accepted) };
    }

    return res.status(201).json({
      success: true,
      message: phone
        ? "Hotspot voucher created successfully. Notification Hub dispatch was requested."
        : "Hotspot voucher created successfully. No notification was requested because no phone number was provided.",
      subscriber_type: stored.subscriber_type || "admin_voucher",
      activation_type: stored.activation_type || "first_login",
      voucher: {
        id: stored.id,
        username: stored.username,
        pin: stored.username,
        password: stored.password,
        profile: stored.profile,
        profile_id: stored.profile_id,
        validity: stored.validity,
        time_limit: stored.time_limit,
        data_limit: stored.data_limit,
        price: Number(stored.price || 0),
        status: stored.status,
        server: stored.server,
        customer_name: stored.customer_name || "",
        phone: stored.phone || "",
        expires_at: stored.expires_at ? new Date(stored.expires_at).toISOString() : null,
        transaction_id: stored.transaction_id,
        trx_id: stored.trx_id,
        batch_id: stored.batch_id
      },
      sms
    });
  } catch (error) {
    return errorResponse(res, error);
  }
}
async function dashboardMetrics(req,res){
  try{
    const tenantId=requireTenantId();
    const [activeSessions,counts,salesRows]=await Promise.all([
      mikrotikService.getActiveHotspotSessions().catch(()=>[]),
      db.query(`SELECT
        COUNT(*) FILTER (WHERE status='unused' AND subscriber_type='scratch_voucher')::int AS unused_vouchers,
        COUNT(DISTINCT COALESCE(NULLIF(mac_address,''),username)) FILTER (WHERE status='active' AND (expires_at IS NULL OR expires_at>NOW()))::int AS active_subscribers,
        COUNT(*) FILTER (WHERE status='expired' OR (status='active' AND expires_at IS NOT NULL AND expires_at<=NOW()))::int AS expired_vouchers,
        COUNT(*) FILTER (WHERE status='expired' AND cleanup_status IN ('pending','failed'))::int AS cleanup_pending,
        COUNT(*) FILTER (WHERE status='active' AND expires_at>NOW() AND expires_at<=NOW()+INTERVAL '1 hour')::int AS expiring_soon
        FROM hotspot_vouchers WHERE tenant_id=$1 AND LOWER(COALESCE(status,'')) NOT IN ('archived','deleted')`,[tenantId]),
      db.query("SELECT COUNT(*)::int AS count,COALESCE(SUM(t.amount),0)::numeric(12,2) AS total_amount FROM transactions t WHERE t.tenant_id=$1 AND LOWER(t.status) IN ('processed','paid') AND (EXISTS (SELECT 1 FROM hotspot_voucher_payments hp WHERE hp.transaction_id=t.id) OR EXISTS (SELECT 1 FROM hotspot_vouchers v WHERE v.transaction_id=t.id AND v.tenant_id=$1)) AND t.created_at >= (((NOW() AT TIME ZONE 'Asia/Dhaka')::date)::timestamp AT TIME ZONE 'Asia/Dhaka')",[tenantId])
    ]);
    const onlineNow=(Array.isArray(activeSessions)?activeSessions:[]).filter(x=>String(x?.username||x?.user||"").trim().toLowerCase()!=="default-trial").length;
    const c=counts.rows?.[0]||{};
    return res.json({success:true,onlineNow,activeUsers:onlineNow,activeSubscribers:Number(c.active_subscribers||0),totalUsers:Number(c.active_subscribers||0),unusedVouchers:Number(c.unused_vouchers||0),expiredVouchers:Number(c.expired_vouchers||0),cleanupPending:Number(c.cleanup_pending||0),expiringWithinHour:Number(c.expiring_soon||0),vouchersSoldToday:Number(salesRows.rows?.[0]?.count||0),todayRevenue:Number(salesRows.rows?.[0]?.total_amount||0)});
  }catch(e){return errorResponse(res,e);}
}
async function voucherStats(req,res){
 try{
  const tenantId=requireTenantId();
  const result=await db.query(
   "SELECT COUNT(*)::int AS total_vouchers, COUNT(*) FILTER (WHERE status='unused' AND subscriber_type='scratch_voucher')::int AS unused_vouchers, COUNT(*) FILTER (WHERE status='active' AND (expires_at IS NULL OR expires_at>NOW()))::int AS active_vouchers, COUNT(*) FILTER (WHERE status='expired' OR (status='active' AND expires_at IS NOT NULL AND expires_at<=NOW()))::int AS expired_vouchers, COUNT(*) FILTER (WHERE first_login_at IS NOT NULL)::int AS used_vouchers, COUNT(*) FILTER (WHERE status='expired' AND cleanup_status IN ('pending','failed'))::int AS cleanup_pending FROM hotspot_vouchers WHERE tenant_id=$1 AND LOWER(COALESCE(status,'')) NOT IN ('archived','deleted')",
   [tenantId]
  );
  const row=result.rows?.[0]||{};
  return res.json({success:true,totalVouchers:Number(row.total_vouchers||0),unusedVouchers:Number(row.unused_vouchers||0),usedVouchers:Number(row.used_vouchers||0),activeVouchers:Number(row.active_vouchers||0),expiredVouchers:Number(row.expired_vouchers||0),cleanupPending:Number(row.cleanup_pending||0)});
 }catch(e){return errorResponse(res,e);}
}
async function voucherBatches(req,res){
 try{
  const result=await db.query(
   "SELECT batch_id,MIN(created_at) AS created_at,MAX(profile) AS profile,MAX(validity) AS validity,MAX(price) AS price,COUNT(*)::int AS total_count,COUNT(*) FILTER (WHERE status='unused')::int AS unused_count FROM hotspot_vouchers WHERE subscriber_type='scratch_voucher' AND batch_id IS NOT NULL AND status='unused' GROUP BY batch_id ORDER BY MIN(created_at) DESC LIMIT 200",
   []
  );
  return res.json({success:true,batches:result.rows||[]});
 }catch(e){return errorResponse(res,e);}
}
async function voucherBatch(req,res){
 try{
  const batchId=clean(req.params.batchId,64);
  if(!/^[0-9a-f-]{36}$/i.test(batchId))return res.status(400).json({success:false,message:"Invalid voucher batch id."});
  const result=await db.query(
   "SELECT id,batch_id,username,password,profile,validity,price,status,created_at FROM hotspot_vouchers WHERE batch_id=$1 AND subscriber_type='scratch_voucher' AND status='unused' ORDER BY id ASC",
   [batchId]
  );
  return res.json({success:true,batchId,count:result.rows.length,vouchers:result.rows});
 }catch(e){return errorResponse(res,e);}
}
async function voucherRecords(req,res){
 try{
  const allowed=new Set(["all","unused","active","subscribers","online","offline","expired","cleanup"]);
  const filter=String(req.query.status||"all").trim().toLowerCase();
  if(!allowed.has(filter))return res.status(400).json({success:false,message:"Invalid Hotspot user status filter."});
  const tenantId=requireTenantId();
  const [result,sessionRows]=await Promise.all([
   db.query("SELECT id,username,password,profile,profile_id,validity,price,status,phone,customer_name,mac_address,server,time_limit,data_limit,first_login_at,expires_at,expired_at,cleanup_status,cleanup_attempts,cleanup_error,router_removed_at,subscriber_type,activation_type,batch_id,created_at,updated_at FROM hotspot_vouchers WHERE tenant_id=$1 AND LOWER(COALESCE(status,'')) NOT IN ('archived','deleted') ORDER BY created_at DESC,id DESC",[tenantId]),
   mikrotikService.getActiveHotspotSessions().catch(error=>{console.warn("[Hotspot users] Live-session enrichment unavailable:",error.message);return [];})
  ]);
  const sessions=(Array.isArray(sessionRows)?sessionRows:[]).map(row=>({...row,username:String(row.user||row.username||"").trim(),macAddress:normalizeHotspotMac(row.macAddress||row.mac_address||row["mac-address"]||"")}));
  const byUsername=new Map(),byMac=new Map();
  for(const session of sessions){if(session.username)byUsername.set(session.username.toLowerCase(),session);if(session.macAddress)byMac.set(session.macAddress,session);}
  const now=Date.now();
  const all=(result.rows||[]).map(row=>{
   const username=String(row.username||"").trim(),mac=normalizeHotspotMac(row.mac_address)||normalizeHotspotMac(username);
   const session=byUsername.get(username.toLowerCase())||(mac?byMac.get(mac):null)||null;
   const expiry=row.expires_at?new Date(row.expires_at):null;
   const expired=String(row.status||"").toLowerCase()==="expired"||Boolean(expiry&&Number.isFinite(expiry.getTime())&&expiry.getTime()<=now);
   const online=Boolean(session&&String(session.address||session.ip||"").trim())&&!expired;
   const status=expired?"expired":online?"online":String(row.status||"").toLowerCase()==="pending_claim"?"pending_claim":String(row.status||"").toLowerCase()==="unused"?"unused":"offline";
   const scratchUnused=String(row.subscriber_type||"").toLowerCase()==="scratch_voucher"&&String(row.status||"").toLowerCase()==="unused";
   return {...row,mac_address:scratchUnused?"":(mac||row.mac_address||""),is_scratch_unused:scratchUnused,is_online:online,online,live_status:online?"online":"offline",status,display_status:expired?"Expired":online?"Online":String(row.status||"").toLowerCase()==="pending_claim"?"Pending first login":expiry&&expiry.getTime()>now?"Active · Offline":"Offline",db_status:row.status,subscriber_type:row.subscriber_type||"legacy",activation_type:row.activation_type||"legacy",session_ip:session?.address||session?.ip||"",session_uptime:session?.uptime||"",bytesIn:Number(session?.bytesIn||0),bytesOut:Number(session?.bytesOut||0),price:Number(row.price||0)};
  });
  let rows=all;
  if(filter==="cleanup")rows=all.filter(row=>row.db_status==="expired"&&["pending","failed"].includes(row.cleanup_status));
  else if(filter==="unused")rows=all.filter(row=>row.db_status==="unused");
  else if(filter==="expired")rows=all.filter(row=>row.status==="expired");
  else if(filter==="online")rows=all.filter(row=>row.is_online);
  else if(filter==="active"||filter==="subscribers"){
   rows=all.filter(row=>row.db_status==="active"&&(!row.expires_at||new Date(row.expires_at).getTime()>now));
   const seenMac=new Set();rows=rows.filter(row=>{const mac=normalizeHotspotMac(row.mac_address)||normalizeHotspotMac(row.username);if(!mac)return true;if(seenMac.has(mac))return false;seenMac.add(mac);return true;});
  }
  else if(filter==="offline")rows=all.filter(row=>!row.is_online);
  return res.json({success:true,filter,count:rows.length,vouchers:rows,users:rows,activeUsers:sessions.map(row=>({id:row.id||row.sessionId||"",user:row.username,username:row.username,address:row.address||row.ip||"",macAddress:row.macAddress||"",uptime:row.uptime||"",bytesIn:Number(row.bytesIn||0),bytesOut:Number(row.bytesOut||0),profile:row.profile||""}))});
 }catch(e){return errorResponse(res,e);}
}
async function voucherSales(req,res){
 try{
  const startDate=String(req.query?.startDate||"").trim();
  const endDate=String(req.query?.endDate||"").trim();
  const category=normalizeSalesCategory(req.query?.category||"all");
  const allowedCategories=new Set(["all","mfs","scratch_voucher","admin_voucher"]);
  if(!allowedCategories.has(category))return res.status(400).json({success:false,code:"INVALID_SALES_CATEGORY",message:"Select Online MFS, Scratch Card, Admin Manual, or All categories."});
  const isDate=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&!Number.isNaN(Date.parse(value+"T00:00:00Z"))&&new Date(value+"T00:00:00Z").toISOString().slice(0,10)===value;
  if((startDate&&!isDate(startDate))||(endDate&&!isDate(endDate)))return res.status(400).json({success:false,message:"Dates must use YYYY-MM-DD format."});
  if(startDate&&endDate&&startDate>endDate)return res.status(400).json({success:false,message:"Start date must be on or before end date."});
  const params=[];let dateFilter="";
  if(startDate){params.push(startDate);dateFilter+=" AND created_at >= ($"+params.length+"::date AT TIME ZONE 'Asia/Dhaka')";}
  if(endDate){params.push(endDate);dateFilter+=" AND created_at < (($"+params.length+"::date + INTERVAL '1 day') AT TIME ZONE 'Asia/Dhaka')";}
  let categoryFilter="";if(category!=="all"){params.push(category);categoryFilter+=" AND subscriber_type = $"+params.length;}
  const salesCte="WITH sales AS ("+
   "SELECT t.id AS transaction_id,t.channel,t.trx_id,t.sender_phone,t.amount,t.status,t.matched_username,t.created_at,"+
   "COALESCE((SELECT COUNT(DISTINCT COALESCE(hp.voucher_id,v.id))::int FROM hotspot_voucher_payments hp LEFT JOIN hotspot_vouchers v ON v.transaction_id=t.id OR v.id=hp.voucher_id WHERE hp.transaction_id=t.id OR v.transaction_id=t.id),0)::int AS voucher_count,true AS voucher_count_known,"+
   transactionCategorySql("t")+" AS subscriber_type "+
   "FROM transactions t WHERE LOWER(t.status) IN ('processed','paid') AND (EXISTS (SELECT 1 FROM hotspot_voucher_payments hp WHERE hp.transaction_id=t.id) OR EXISTS (SELECT 1 FROM hotspot_vouchers v WHERE v.transaction_id=t.id)) "+
   "UNION ALL SELECT a.transaction_id,a.channel,a.trx_id,a.sender_phone,a.amount,a.status,a.matched_username,a.created_at,COALESCE(a.voucher_count,0)::int AS voucher_count,(a.voucher_count IS NOT NULL) AS voucher_count_known,"+
   "COALESCE(a.subscriber_type,CASE a.sale_type WHEN 'online_mfs' THEN 'mfs' WHEN 'scratch_card' THEN 'scratch_voucher' WHEN 'manual' THEN 'admin_voucher' ELSE 'other' END) AS subscriber_type "+
   "FROM hotspot_voucher_sales_archive a WHERE LOWER(a.status) IN ('processed','paid') AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id=a.transaction_id))";
  const [summary,rows]=await Promise.all([
   db.query(salesCte+" SELECT COALESCE(SUM(voucher_count),0)::int AS total_vouchers_sold,COUNT(*)::int AS matched_transactions,COALESCE(SUM(amount),0)::numeric(12,2) AS total_amount,BOOL_AND(voucher_count_known) AS voucher_count_complete FROM sales WHERE TRUE"+dateFilter+categoryFilter,params),
   db.query(salesCte+" SELECT channel,trx_id,sender_phone,amount,status,matched_username,created_at,subscriber_type FROM sales WHERE TRUE"+dateFilter+categoryFilter+" ORDER BY created_at DESC,transaction_id DESC LIMIT 500",params)
  ]);
  const summaryRow=summary.rows?.[0]||{};
  return res.json({success:true,category,totalVouchersSold:Number(summaryRow.total_vouchers_sold||0),matchedTransactions:Number(summaryRow.matched_transactions||0),voucherCountComplete:summaryRow.voucher_count_complete===true,totalAmount:Number(summaryRow.total_amount||0),startDate:startDate||null,endDate:endDate||null,transactions:(rows.rows||[]).map(t=>({...t,amount:Number(t.amount||0)}))});
 }catch(e){return errorResponse(res,e);}
}
async function kick(req,res){try{const username=clean(req.body.username,100),id=clean(req.body.id,100);if(!username&&!id)return res.status(400).json({success:false,error:"Username or session id is required."});const result=await mikrotikService.kickActiveHotspotUser(username,id);res.json({success:true,...result});}catch(e){return errorResponse(res,e);}}
async function updateUser(req,res){try{const rawUsername=clean(req.body.username,100),username=normalizeHotspotMac(rawUsername),profile=clean(req.body.profile,100),comment=clean(req.body.comment,500);if(!rawUsername)return res.status(400).json({success:false,message:"Username is required."});if(!username)return res.status(400).json({success:false,code:"MAC_REQUIRED",message:"Hotspot credentials are MAC-based; username must be a normalized device MAC address."});if(!profile)return res.status(400).json({success:false,message:"Profile is required."});const result=await mikrotikService.updateHotspotUser(username,profile,comment,username,username);hotspotListCache.expiresAt=0;return res.json({success:true,message:"Hotspot user updated on MikroTik; username and password are the device MAC.",...result});}catch(e){return errorResponse(res,e);}}
async function deleteHotspotUser({ username: usernameValue, database = db, router = mikrotikService, logger = console } = {}) {
 const requestedUsername=clean(usernameValue,160);
 if(!requestedUsername)throw hotspotError("HOTSPOT_USERNAME_REQUIRED",400,"Username is required.");
 return deleteHotspotSubscriber({identifier:requestedUsername,database,router,logger});
}
async function remove(req,res){try{const result=await deleteHotspotUser({username:req.body?.username});hotspotListCache.expiresAt=0;return res.json({success:true,...result});}catch(e){return errorResponse(res,e);}}

async function manualRenew(req,res){
 return res.status(410).json({
  success:false,
  code:"HOTSPOT_MANUAL_RENEW_DISABLED",
  message:"Admin manual Hotspot renewal has been removed. Subscribers purchase or claim vouchers through the portal."
 });
}

async function findHotspotVoucherByIdentifier(identifier) {
  const cleanId = String(identifier || "").trim().slice(0, 255);
  if (!cleanId) return null;
  const numeric = /^\d+$/.test(cleanId) && Number.isSafeInteger(Number(cleanId)) ? Number(cleanId) : null;
  const result = await db.query(
    `SELECT id, username, customer_name, phone, mac_address, profile, profile_id,
            validity, data_limit, time_limit, price, status, server, mac_lock,
            comment, note, expires_at, first_login_at, transaction_id, created_at, updated_at
       FROM hotspot_vouchers
      WHERE ($1::bigint IS NOT NULL AND id=$1)
         OR LOWER(username)=LOWER($2)
         OR LOWER(COALESCE(mac_address,''))=LOWER($2)
      ORDER BY CASE WHEN ($1::bigint IS NOT NULL AND id=$1) THEN 0 ELSE 1 END, id DESC
      LIMIT 1`,
    [numeric, cleanId]
  );
  return result.rows?.[0] || null;
}

async function getSubscriberUsageDetails(req, res) {
  const { recordHotspotSample, getHotspotSubscriberUsage } = require("../services/hotspotUsageService");
  const identifier = String(req.params.id || "").trim();
  if (!identifier) return res.status(400).json({ success: false, message: "Subscriber identifier is required." });
  try {
    const voucher = await findHotspotVoucherByIdentifier(identifier);
    if (!voucher) return res.status(404).json({ success: false, message: "Hotspot subscriber not found." });

    const [profileMetaMap, liveSnapshot, paymentsRes] = await Promise.all([
      readProfileMetadata().catch(() => ({})),
      mikrotikService.getHotspotSubscriberLiveSnapshot(
        { username: voucher.username, macAddress: voucher.mac_address },
        { operationTimeoutMs: 20000, handshakeTimeoutMs: 20000 }
      ).catch((err) => {
        console.warn("[HOTSPOT USAGE] Live snapshot unavailable:", err?.message || err);
        return { routerUser: null, activeSession: null, routerProfiles: [] };
      }),
      db.query(
        `SELECT DISTINCT ON (t.id)
                t.id AS transaction_id, t.trx_id, t.channel, t.amount, t.status,
                t.sender_phone, t.sale_type, t.created_at
           FROM transactions t
           LEFT JOIN hotspot_voucher_payments hp ON hp.transaction_id = t.id
          WHERE hp.voucher_id = $1
             OR ($2::bigint IS NOT NULL AND t.id = $2)
             OR (t.claim_flow IN ('hotspot','manual_hotspot')
                 AND (LOWER(COALESCE(t.matched_username,'')) = LOWER($3)
                      OR ($4 <> '' AND LOWER(COALESCE(t.sender_phone,'')) = LOWER($4))))
          ORDER BY t.id DESC
          LIMIT 15`,
        [voucher.id, voucher.transaction_id || null, voucher.username || "", String(voucher.phone || "").trim()]
      ).catch(() => ({ rows: [] }))
    ]);
    const routerUser = liveSnapshot?.routerUser || null;
    const activeSession = liveSnapshot?.activeSession || null;
    const routerProfiles = Array.isArray(liveSnapshot?.routerProfiles) ? liveSnapshot.routerProfiles : [];

    if (routerUser || activeSession) {
      await recordHotspotSample(db.query.bind(db), voucher, { userRow: routerUser, activeSession }).catch((err) => {
        console.warn("[HOTSPOT USAGE] On-demand sample skipped:", err?.message || err);
      });
    }

    const profileName = String(voucher.profile || "").trim();
    const profileMeta = (profileMetaMap && profileName && profileMetaMap[profileName]) || {};
    const mikrotikProfile = (Array.isArray(routerProfiles) ? routerProfiles : []).find(
      (p) => String(p?.name || "").trim().toLowerCase() === profileName.toLowerCase()
    ) || {};

    const usage = await getHotspotSubscriberUsage(db.query.bind(db), voucher, {
      profileMeta,
      mikrotikProfile,
      mikrotikUser: routerUser,
      activeSession
    });

    const isOnline = Boolean(activeSession && String(activeSession.address || activeSession.ip || "").trim());
    const liveSession = {
      online: isOnline,
      sessionId: activeSession?.id || null,
      ip: String(activeSession?.address || activeSession?.ip || "").trim() || null,
      macAddress: String(activeSession?.macAddress || voucher.mac_address || "").trim() || null,
      uptime: String(activeSession?.uptime || routerUser?.uptime || "").trim() || null,
      idleTime: String(activeSession?.idleTime || "").trim() || null,
      sessionTimeLeft: String(activeSession?.sessionTimeLeft || "").trim() || null,
      bytesIn: Number(activeSession?.bytesIn || 0),
      bytesOut: Number(activeSession?.bytesOut || 0),
      server: String(activeSession?.server || voucher.server || "").trim() || null
    };

    const paymentHistory = (paymentsRes.rows || [])
      .sort((a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime())
      .map((row) => ({
        transactionId: row.transaction_id,
        trxId: row.trx_id || "",
        channel: row.channel || "",
        amount: Number(row.amount || 0),
        status: row.status || "",
        senderPhone: row.sender_phone || "",
        saleType: row.sale_type || "",
        createdAt: row.created_at || null
      }));

    return res.set("Cache-Control", "no-store").json({
      success: true,
      subscriber: {
        id: voucher.id,
        username: voucher.username,
        customer_name: voucher.customer_name || "",
        phone: voucher.phone || "",
        mac_address: voucher.mac_address || "",
        profile: voucher.profile || "",
        validity: voucher.validity || "",
        price: Number(voucher.price || 0),
        status: voucher.status || "",
        server: voucher.server || "all",
        mac_lock: voucher.mac_lock !== false,
        note: voucher.note || "",
        comment: voucher.comment || "",
        expires_at: voucher.expires_at || null,
        first_login_at: voucher.first_login_at || null,
        created_at: voucher.created_at || null
      },
      liveSession,
      today: usage.today,
      cycle: usage.cycle,
      quota: usage.quota,
      daily: usage.daily,
      paymentHistory
    });
  } catch (error) {
    console.error("[HOTSPOT USAGE] Details lookup failed:", error?.message || error);
    return res.status(503).json({ success: false, message: "Unable to load Hotspot usage details." });
  }
}

async function disconnectSubscriberSession(req, res) {
  const identifier = String(req.params.id || "").trim();
  if (!identifier) return res.status(400).json({ success: false, message: "Subscriber identifier is required." });
  try {
    const voucher = await findHotspotVoucherByIdentifier(identifier);
    if (!voucher) return res.status(404).json({ success: false, message: "Hotspot subscriber not found." });
    const sessionId = String(req.body?.sessionId || "").trim();
    const result = await mikrotikService.disconnectHotspotActiveSessions(
      { username: voucher.username, macAddress: voucher.mac_address, sessionId },
      { operationTimeoutMs: 30000, handshakeTimeoutMs: 30000 }
    );
    return res.json({
      success: true,
      disconnected: result.disconnected,
      message: result.disconnected > 0
        ? "Active Hotspot session disconnected."
        : "Subscriber is already offline (no active session found)."
    });
  } catch (error) {
    console.error("[HOTSPOT DISCONNECT] Failed:", error?.message || error);
    return res.status(503).json({ success: false, message: error?.message || "Failed to disconnect active session." });
  }
}

async function unlockSubscriberMac(req, res) {
  const identifier = String(req.params.id || "").trim();
  if (!identifier) return res.status(400).json({ success: false, message: "Subscriber identifier is required." });
  try {
    const voucher = await findHotspotVoucherByIdentifier(identifier);
    if (!voucher) return res.status(404).json({ success: false, message: "Hotspot subscriber not found." });
    const saved = await db.query(
      `UPDATE hotspot_vouchers SET mac_lock=FALSE, updated_at=NOW()
        WHERE id=$1
        RETURNING id, username, customer_name, phone, mac_address, mac_lock, profile, status, expires_at`,
      [voucher.id]
    );
    let routerSync = true;
    let routerSyncMessage = null;
    try {
      await mikrotikService.clearHotspotUserMac(voucher.username, { operationTimeoutMs: 30000, handshakeTimeoutMs: 30000 });
    } catch (routerErr) {
      routerSync = false;
      routerSyncMessage = String(routerErr?.message || routerErr).slice(0, 240);
      console.warn("[HOTSPOT MAC UNLOCK] Router clear failed:", routerSyncMessage);
    }
    return res.json({
      success: true,
      subscriber: saved.rows[0],
      router_sync: routerSync,
      ...(routerSyncMessage ? { router_sync_message: routerSyncMessage } : {}),
      message: routerSync
        ? "MAC lock unlocked on panel and MikroTik. The subscriber can now log in from a new device."
        : "MAC lock unlocked in panel (MikroTik sync unavailable: " + routerSyncMessage + ")."
    });
  } catch (error) {
    console.error("[HOTSPOT MAC UNLOCK] Failed:", error?.message || error);
    return res.status(503).json({ success: false, message: "Failed to unlock MAC binding." });
  }
}

module.exports={page,servers,profiles,listServerProfiles,listMikrotikFiles,listServerProfileOptions,createServerProfile,updateServerProfile,deleteServerProfile,maskServerProfileRow,previewProfileScript,createProfile,updateProfile,deleteProfile,syncProfiles,list,active,disconnectActive,generate,voucherBatches,voucherBatch,createUser,manualRenew,dashboardMetrics,voucherStats,voucherRecords,voucherSales,kick,remove,updateUser,deleteHotspotUser,importFromMikrotik,pushToMikrotik,getSubscriberUsageDetails,disconnectSubscriberSession,unlockSubscriberMac,invalidateListCache:()=>{hotspotListCache.expiresAt=0;},refreshHotspotListCache};
