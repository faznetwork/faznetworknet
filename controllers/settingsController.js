const db=require("../db");
const brandMedia=require("../controllers/brandMediaController");
const {normalizeProfileValidity,parseStoredValidity}=require("../services/hotspotProfileConfig");
const credentials=require("../services/deviceCredentials");
const routerDeviceService=require("../services/routerDeviceService");
function errorResponse(res,error,status=400){const message=String(error?.message||"Settings operation failed.");return res.status(status).json({success:false,error:message,message});}
function parseBool(value){return value===true||String(value||"").toLowerCase()==="true"||String(value||"")==="1";}
function validateUrl(value){
  const url=String(value||"").trim();
  if(!url)return "";
  if(url.startsWith("/")&&!url.startsWith("//"))return url.replace(/\/$/,"")||"/";
  let parsed;
  try{parsed=new URL(url);}catch(_){throw new Error("Webhook URL must be a valid HTTP/HTTPS URL or an absolute path.");}
  if(!["http:","https:"].includes(parsed.protocol))throw new Error("Webhook URL must use HTTP or HTTPS.");
  return parsed.toString().replace(/\/$/,"");
}
async function readSettings(){const map=await getSettingsMap(["personal_payment_webhook_url","personal_payment_webhook_secret","personal_payment_webhook_enabled"]);return {webhookUrl:String(map.personal_payment_webhook_url||""),webhookEnabled:parseBool(map.personal_payment_webhook_enabled),secretConfigured:Boolean(String(map.personal_payment_webhook_secret||""))};}
async function hotspotWebhookSettings(req,res){try{return res.json({success:true,settings:await readSettings()});}catch(error){return errorResponse(res,error,503);}}
async function hotspotProfiles(req,res){try{
 const [profilesResult,metadataResult]=await Promise.all([
  require("../services/mikrotikService").getHotspotProfiles(),
  require("../services/appSettings").getSetting("hotspot_profile_metadata").then(v=>({rows:v!=null?[{value:v}]:[]}))
 ]);
 let metadata={};try{metadata=JSON.parse(metadataResult.rows[0]?.value||"{}");}catch(_){}
 if(!metadata||typeof metadata!=="object"||Array.isArray(metadata))metadata={};
 const profiles=profilesResult.map(profile=>{
  const saved=metadata[String(profile.name||"")]||{};
  let validity;try{validity=saved.validityValue?normalizeProfileValidity(saved.validityValue,saved.validityUnit):parseStoredValidity(profile);}catch(_){validity=parseStoredValidity(profile);}
  return {name:profile.name,rateLimit:profile.rateLimit,sessionTimeout:profile.sessionTimeout,sharedUsers:profile.sharedUsers,price:Number(saved.price||0),validityValue:validity.value,validityUnit:validity.unit,validityLabel:saved.validityLabel||validity.validityLabel,limitBytesTotal:Number(saved.limitBytesTotal||validity.limitBytesTotal||0),updatedAt:saved.updatedAt||null};
 });
 return res.set("Cache-Control","no-store").json({success:true,profiles});
 }catch(error){return errorResponse(res,error,503);}}
async function readHotspotProfileSettings(){const values=await getSettingsMap(["hotspot_price_profile_map","hotspot_default_profile"]);let mapping={};try{mapping=JSON.parse(values.hotspot_price_profile_map||"{}");}catch(_){}if(!mapping||typeof mapping!=="object"||Array.isArray(mapping))mapping={};return {mapping,defaultProfile:String(values.hotspot_default_profile||"")};}
async function getHotspotProfileSettings(req,res){try{return res.json({success:true,settings:await readHotspotProfileSettings()});}catch(error){return errorResponse(res,error,503);}}

async function saveHotspotEngine(req,res){
 try{
  const mode=String(req.body?.mode||"").trim().toLowerCase();
  if(!["seamless","credentials","chap_only"].includes(mode))return res.status(400).json({success:false,message:"Unsupported Hotspot engine mode."});
  const mikrotik=require("../services/mikrotikService");
  const servers=await mikrotik.getHotspotServers();
  const profiles=[...new Set((servers||[]).map(s=>String(s.profile||"").trim()).filter(Boolean))];
  if(!profiles.length)return res.status(409).json({success:false,message:"No enabled MikroTik Hotspot servers with a profile were found; mode was not changed."});
  const synced=[];
  for(const profile of profiles)synced.push(await mikrotik.ensureHotspotServerProfileAuth(profile,mode));
  await upsertSetting("hotspot_engine_mode",mode);
  return res.json({success:true,mode,profiles:synced,message:"Hotspot engine mode synchronized and saved."});
 }catch(error){return errorResponse(res,error,502);}
}

async function saveHotspotProfileSettings(req,res){try{const body=req.body||{},mapping=body.mapping&&typeof body.mapping==="object"&&!Array.isArray(body.mapping)?body.mapping:{},defaultProfile=String(body.defaultProfile||"").trim();const normalized={};for(const [rawAmount,rawProfile] of Object.entries(mapping)){const amount=Number(rawAmount),profile=String(rawProfile||"").trim();if(!profile)continue;if(!Number.isFinite(amount)||amount<0||amount>1000000)throw new Error("Each mapping must use a valid payment amount.");normalized[amount.toFixed(2)]=profile;}const profiles=await require("../services/mikrotikService").getHotspotProfiles(),available=new Set(profiles.map(p=>String(p.name||"").toLowerCase()));for(const profile of [...Object.values(normalized),...(defaultProfile?[defaultProfile]:[])])if(!available.has(profile.toLowerCase()))throw new Error("Hotspot profile is not available on MikroTik: "+profile);await upsertSetting("hotspot_price_profile_map",JSON.stringify(normalized));await upsertSetting("hotspot_default_profile",defaultProfile);return res.json({success:true,message:"Hotspot package/profile settings saved successfully.",settings:{mapping:normalized,defaultProfile}});}catch(error){return errorResponse(res,error,400);}}
async function saveHotspotWebhookSettings(req,res){
 try{
  const body=req.body||{},webhookUrl=validateUrl(body.webhookUrl),webhookEnabled=parseBool(body.webhookEnabled),newSecret=String(body.webhookSecret||"").trim();
  if(webhookEnabled&&!webhookUrl)throw new Error("Webhook URL is required when automation is enabled.");
  const appSettingsSvc=require("../services/appSettings");
  const tid=tenantContext.getTenantId();
  const saved=await db.withTransaction(async tx=>{
   const currentSecret=String((await appSettingsSvc.getSetting("personal_payment_webhook_secret",tid,tx))||"");
   if(webhookEnabled&&!newSecret&&!currentSecret)throw new Error("Webhook Secret Key / Token is required when automation is enabled.");
   const emailService=require("../services/emailService");
   const secret=newSecret?emailService.encryptEmailSecret(newSecret):currentSecret;
   for(const [key,value] of [["personal_payment_webhook_url",webhookUrl],["personal_payment_webhook_enabled",webhookEnabled?"true":"false"],["personal_payment_webhook_secret",secret]]){
    await appSettingsSvc.upsertSetting(key,value,tid,tx);
   }
   return await appSettingsSvc.getSettingsMap(["personal_payment_webhook_url","personal_payment_webhook_enabled","personal_payment_webhook_secret"],tid,tx);
  });
  const settings={webhookUrl:String(saved.personal_payment_webhook_url||""),webhookEnabled:parseBool(saved.personal_payment_webhook_enabled),secretConfigured:Boolean(String(saved.personal_payment_webhook_secret||""))};
  try{require("./paymentController").invalidateDynamicWebhookCache(tid);}catch(_){}
  return res.set("Cache-Control","no-store").json({success:true,message:"Payment webhook settings saved to PostgreSQL.",data:settings,settings});
 }catch(error){return errorResponse(res,error,400);}
}

const mikrotikService=require("../services/mikrotikService");
const ROUTER_KEYS=["mikrotik_host","mikrotik_port","mikrotik_user","mikrotik_password"];
const MFS_KEYS={bkash:"mfs_bkash_number",nagad:"mfs_nagad_number",rocket:"mfs_rocket_number",upay:"mfs_upay_number"};
const tenantContext=require("../services/tenantContext");
async function upsertSetting(key,value){
 const tenantId=tenantContext.getTenantId();
 if(tenantId>1){
  await db.query("INSERT INTO tenant_settings(tenant_id,key,value,updated_at) VALUES($1,$2,$3,NOW()) ON CONFLICT(tenant_id,key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[tenantId,key,String(value??"")]);
 }else{
  await db.query("INSERT INTO app_settings(key,value,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[key,String(value??"")]);
 }
 try{require("../services/appSettings").invalidate(tenantId);}catch(_){}
}
async function getSettingsMap(keys){
 const tenantId=tenantContext.getTenantId();
 const result=tenantId>1
  ? await db.query("SELECT key,value FROM tenant_settings WHERE tenant_id=$1 AND key=ANY($2::varchar[])",[tenantId,keys])
  : await db.query("SELECT key,value FROM app_settings WHERE key=ANY($1::varchar[])",[keys]);
 return Object.fromEntries((result.rows||[]).map(row=>[row.key,row.value]));
}
async function resolveSettingsRouter(routerId) {
 return mikrotikService.resolveActiveRouter(routerId);
}

async function generalSettings(req,res){
 try{
  const keys=["personal_payment_webhook_url","personal_payment_webhook_enabled","personal_payment_webhook_secret",...Object.values(MFS_KEYS)];
  const s=await getSettingsMap(keys);
  let router=null;
  try{router=await resolveSettingsRouter(req.query?.router_id);}catch(rErr){
   // P2-26: only "no router configured" is a soft empty-router result.
   // The old condition was dead on tenant > 1 (!getTenantId is !function,
   // always false), so every router failure there was swallowed silently.
   if(rErr?.code!=="ROUTER_NOT_CONFIGURED")throw rErr;
  }
  return res.set("Cache-Control","no-store").json({success:true,settings:{
   router:router?{id:String(router.id),router_name:router.router_name,host:router.host,port:Number(router.api_port||8728),user:router.username,passwordConfigured:Boolean(router.password_encrypted),passwordSource:router.password_encrypted?"encrypted_router_record":"unset"}:{id:null,router_name:"",host:"",port:8728,user:"",passwordConfigured:false,passwordSource:"unset"},
   webhook:{url:s.personal_payment_webhook_url||"/api/webhooks/macrodroid-sms",enabled:parseBool(s.personal_payment_webhook_enabled),secretConfigured:Boolean(s.personal_payment_webhook_secret)},
   mfs:Object.fromEntries(Object.entries(MFS_KEYS).map(([name,key])=>[name,String(s[key]||"")]))
  }});
 }catch(error){return errorResponse(res,error,Number(error?.statusCode)||503);}
}
async function testMikrotik(req,res){
 try{
  const body=req.body||{};
  const hasExplicitConfig=["host","port","user","password"].some(key=>Object.prototype.hasOwnProperty.call(body,key));
  if(hasExplicitConfig){
   const result=await routerDeviceService.testConnection({
    router_name:String(body.router_name||"Connection test").trim(),
    host:body.host,api_port:body.port,username:body.user,password:body.password,timeout:body.timeout
   });
   return res.set("Cache-Control","no-store").json({success:true,message:"Router connection successful.",router:result});
  }
  const selected=await resolveSettingsRouter(body.router_id);
  const runtime=await mikrotikService.getMikroTikService(selected.id);
  const result=await runtime.testConnection();
  return res.set("Cache-Control","no-store").json({
   success:true,message:"Router connection successful.",
   router:{...result,id:String(selected.id),host:selected.host,port:Number(selected.api_port)}
  });
 }catch(error){
  const message=String(error?.message||"MikroTik connection failed.");
  return res.status(Number(error?.statusCode)||502).set("Cache-Control","no-store").json({
   success:false,message,error:message,code:error?.code||"MIKROTIK_TEST_FAILED"
  });
 }
}

async function syncMikrotikProfilesInternal(routerId){
 const runtime=await mikrotikService.getMikroTikService(routerId);
 const [pppoeProfiles,hotspotProfiles]=await Promise.all([runtime.fetchExistingProfiles(),runtime.getHotspotProfiles()]);
 for(const p of pppoeProfiles){
  await db.query("INSERT INTO pppoe_profiles(name,rate_limit,local_address,remote_address,session_timeout,idle_timeout,only_one,change_tcp_mss,comment,router_id,raw_config,synced_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,NOW(),NOW()) ON CONFLICT(tenant_id,name) DO UPDATE SET rate_limit=EXCLUDED.rate_limit,local_address=EXCLUDED.local_address,remote_address=EXCLUDED.remote_address,session_timeout=EXCLUDED.session_timeout,idle_timeout=EXCLUDED.idle_timeout,only_one=EXCLUDED.only_one,change_tcp_mss=EXCLUDED.change_tcp_mss,comment=EXCLUDED.comment,raw_config=EXCLUDED.raw_config,synced_at=NOW(),updated_at=NOW()",[p.name,p.rateLimit,p.localAddress,p.remoteAddress,p.sessionTimeout,p.idleTimeout,Boolean(p.onlyOne),String(p.changeTcpMss||"").toLowerCase()==="yes",p.comment||"",String(routerId),JSON.stringify(p.raw||p)]);
 }
 const metadataKey="hotspot_profile_metadata_"+String(routerId);
 const current=await getSettingsMap([metadataKey]);let existingMetadata={};
 try{existingMetadata=JSON.parse(current[metadataKey]||"{}");}catch(error){console.error("[MikroTik profile sync] Invalid router-scoped metadata JSON; rebuilding from live profiles.",{routerId,message:error?.message||String(error)});}
 if(!existingMetadata||typeof existingMetadata!=="object"||Array.isArray(existingMetadata))existingMetadata={};
 const liveMetadata={};
 for(const p of hotspotProfiles){const name=String(p.name||"").trim();if(!name)continue;liveMetadata[name]=Object.prototype.hasOwnProperty.call(existingMetadata,name)&&existingMetadata[name]&&typeof existingMetadata[name]==="object"&&!Array.isArray(existingMetadata[name])?existingMetadata[name]:{};}
 await upsertSetting(metadataKey,JSON.stringify(liveMetadata));
 return {routerId:String(routerId),pppoeProfiles:pppoeProfiles.length,hotspotProfiles:hotspotProfiles.length,message:"Live MikroTik profiles synced for the selected router."};
}
async function saveMikrotik(req,res){
 let credentialsSaved=false;
 try{
  const body=req.body||{},selected=await resolveSettingsRouter(body.router_id);
  const routerName=String(body.router_name??selected.router_name??"").trim();
  const host=String(body.host??selected.host??"").trim(),user=String(body.user??selected.username??"").trim(),port=Number(body.port??selected.api_port??8728);
  if(!routerName||routerName.length>120)throw Object.assign(new Error("Enter a valid router name."),{statusCode:400});
  if(!host||host.length>253)throw Object.assign(new Error("Enter a valid Router Host / IP."),{statusCode:400});
  if(!Number.isInteger(port)||port<1||port>65535)throw Object.assign(new Error("API Port must be between 1 and 65535."),{statusCode:400});
  if(!user||user.length>160)throw Object.assign(new Error("Enter a valid API Username."),{statusCode:400});
  const password=String(body.password||"")||credentials.decrypt(selected.password_encrypted);
  if(!password)throw Object.assign(new Error("API Password is required for the first save."),{statusCode:400});
  const handshake=await routerDeviceService.testConnection({router_name:routerName,host,api_port:port,username:user,password,timeout:selected.timeout_ms||8000});
  const savedResult=await db.query("UPDATE router_devices SET router_name=$1,host=$2,api_port=$3,username=$4,password_encrypted=$5,status='online',last_synced=NOW(),updated_at=NOW() WHERE id=$6 AND api_type='native_api' AND is_active=TRUE RETURNING id,router_name,host,api_port,username,password_encrypted",[routerName,handshake.host||host,Number(handshake.api_port||port),user,credentials.encrypt(password),String(selected.id)]);
  const saved=savedResult.rows?.[0];if(!saved)throw Object.assign(new Error("Selected active router no longer exists."),{statusCode:409});
  credentialsSaved=true;
  const savedRouter={
   id:String(saved.id),router_name:saved.router_name,host:saved.host,
   api_type:"native_api",api_port:Number(saved.api_port),is_active:true
  };
  await mikrotikService.runtimePool.replace(saved.id,savedRouter);
  const sync=await syncMikrotikProfilesInternal(String(saved.id));
  return res.set("Cache-Control","no-store").json({success:true,credentialsSaved:true,profileSync:"completed",message:"Router credentials saved and profiles synchronized.",router:{id:String(saved.id),router_name:saved.router_name,host:saved.host,port:saved.api_port,user:saved.username,passwordConfigured:true},sync});
 }catch(error){
  console.error("[MikroTik Settings] Save operation failed",{credentialsSaved,message:error?.message||String(error)});
  if(credentialsSaved)return res.status(502).json({success:false,credentialsSaved:true,profileSync:"failed",message:"Router credentials were saved, but profile synchronization failed.",error:String(error?.message||"Profile synchronization failed.")});
  return errorResponse(res,error,Number(error?.statusCode)||400);
 }
}
async function syncMikrotik(req,res){
 try{const router=await resolveSettingsRouter(req.body?.router_id||req.query?.router_id);return res.json({success:true,message:"MikroTik profile synchronization completed.",sync:await syncMikrotikProfilesInternal(String(router.id))});}
 catch(error){return errorResponse(res,error,502);}
}
async function saveGeneralSettings(req,res){
 try{
  const body=req.body||{},mfs=body.mfs&&typeof body.mfs==="object"?body.mfs:body,normalized={};
  for(const [name] of Object.entries(MFS_KEYS)){const value=String(mfs[name]??"").trim();if(value&&!/^[+()\d\s-]{8,24}$/.test(value))throw new Error("Enter a valid "+name+" Send Money number.");normalized[name]=value;}
  const appSettingsSvc=require("../services/appSettings");
  const tid=tenantContext.getTenantId();
  await db.withTransaction(async tx=>{
   for(const [name,key] of Object.entries(MFS_KEYS)){
    await appSettingsSvc.upsertSetting(key,normalized[name],tid,tx);
   }
  });
  try{require("../services/appSettings").invalidate();}catch(_){}
  return res.set("Cache-Control","no-store").json({success:true,message:"MFS receiving numbers saved to PostgreSQL.",data:normalized,accounts:normalized});
 }catch(error){return errorResponse(res,error,400);}
}
async function saveMfsAccounts(req,res){
 try{
  const body=req.body||{},normalized={};
  for(const [name] of Object.entries(MFS_KEYS)){const value=String(body[name]??"").trim();if(value&&!/^[+()\d\s-]{8,24}$/.test(value))throw new Error("Enter a valid "+name+" Send Money number.");normalized[name]=value;}
  for(const [name,key] of Object.entries(MFS_KEYS))await upsertSetting(key,normalized[name]);
  return res.json({success:true,message:"Personal MFS Send Money accounts saved.",accounts:normalized});
 }catch(error){return errorResponse(res,error,400);}
}


const appSettingsService=require("../services/appSettings");
const SETTINGS_RULES={
 company_name:{max:160},company_tagline:{max:200},public_base_url:{url:true,max:500},logo_url:{pathOrUrl:true,max:1000},favicon_url:{pathOrUrl:true,max:1000},voucher_template:{oneOf:["basic","standard","pro"]},theme_color:{hexColor:true,max:7},
 support_phone:{phone:true,max:40},whatsapp_number:{phone:true,max:24},office_address:{max:1000},support_hours:{max:1000},btrc_license_number:{max:200},footer_copyright:{max:300},
 // Fixed billing policy (single source of truth): same-date monthly cycle and
 // quarantine-only expiry. billing_cycle_type and expiry_action are
 // intentionally NOT settable here; updateSettings ignores them if an older
 // client still sends them.
 grace_period_days:{numberMin:0,numberMax:7},
 personal_payment_webhook_url:{pathOrUrl:true,max:500},personal_payment_webhook_enabled:{bool:true},personal_payment_webhook_secret:{secret:true,encrypt:true,max:300},
 mfs_bkash_number:{phone:true,max:24},mfs_nagad_number:{phone:true,max:24},mfs_rocket_number:{phone:true,max:24},mfs_upay_number:{phone:true,max:24},
 sms_gateway_mode:{oneOf:["bulk_sms","personal_device","provider_preset","custom_http","disabled"]},sms_provider_mode:{oneOf:["bulk_sms","personal_device","provider_preset","custom_http","disabled"]},
 sms_provider_preset:{oneOf:["greenweb","alpha_sms","elitbuzz","custom"]},sms_api_url:{url:true,max:1000},sms_api_key:{secret:true,encrypt:true,max:1000},sms_sender_id:{max:80},sms_api_method:{oneOf:["GET","POST","POST_JSON","POST_FORM"]},
 sms_http_param_mapping:{json:true,max:4000},sms_device_url:{url:true,max:1000},sms_device_webhook_url:{url:true,max:1000},sms_device_token:{secret:true,encrypt:true,max:500},sms_device_http_method:{oneOf:["GET","POST","POST_JSON","POST_FORM"]},sms_device_param_mapping:{json:true,max:4000},
 notification_channel_sms_enabled:{bool:true},notification_channel_whatsapp_enabled:{bool:true},notification_channel_email_enabled:{bool:true},whatsapp_enabled:{bool:true},
 email_provider_mode:{oneOf:["resend","smtp","apps_script"]},resend_api_key:{secret:true,encrypt:true,max:300},email_reply_to:{email:true,max:254},email_apps_script_url:{appsScriptUrl:true,max:1000},email_apps_script_token:{secret:true,encrypt:true,max:1000},smtp_host:{max:253},smtp_port:{numberMin:1,numberMax:65535},smtp_secure:{bool:true},smtp_username:{max:254},smtp_password:{secret:true,encrypt:true,max:1000},email_from_name:{max:160},email_from_address:{email:true,max:254},
 sms_event_expiry_warning:{bool:true},sms_event_payment_receipt:{bool:true},sms_event_line_expiry:{bool:true},sms_event_welcome:{bool:true},
 sms_template_expiry_warning:{max:1200},sms_template_payment_receipt:{max:1200},sms_template_line_block:{max:1200},sms_template_welcome:{max:1200},
 olt_outage_alert_enabled:{bool:true},olt_outage_min_offline_count:{numberMin:2,numberMax:500},olt_outage_cooldown_minutes:{numberMin:1,numberMax:1440},olt_outage_alert_phones:{max:500},olt_outage_alert_emails:{max:500},
 olt_collector_token:{secret:true,encrypt:true,max:300},
olt_webui_url:{max:300},
 router_health_alert_enabled:{bool:true},router_cpu_threshold_pct:{numberMin:50,numberMax:100},router_ram_threshold_pct:{numberMin:50,numberMax:100},router_wan_threshold_pct:{numberMin:50,numberMax:100},router_health_cooldown_minutes:{numberMin:1,numberMax:1440},
 referral_enabled:{bool:true},referral_bonus_amount:{numberMin:200,numberMax:50000},referral_min_first_payment:{numberMin:0,numberMax:100000},
 pgw_enabled:{bool:true},pgw_active_provider:{oneOf:["none","bkash_tokenized","sslcommerz","aamarpay"]},pgw_sandbox_mode:{bool:true},pgw_allow_personal_mfs_fallback:{bool:true},
 pgw_bkash_app_key:{secret:true,encrypt:true,max:300},pgw_bkash_app_secret:{secret:true,encrypt:true,max:300},pgw_bkash_username:{max:160},pgw_bkash_password:{secret:true,encrypt:true,max:300},
 pgw_sslcommerz_store_id:{max:160},pgw_sslcommerz_store_passwd:{secret:true,encrypt:true,max:300},
 pgw_aamarpay_store_id:{max:160},pgw_aamarpay_signature_key:{secret:true,encrypt:true,max:300}
};
for(const type of ["hotspot","pppoe"])for(const event of ["payment","recharge","renewal","welcome","expiry_warning","expired","suspension"])for(const channel of ["sms","whatsapp","email"])SETTINGS_RULES["notification_rule_"+type+"_"+event+"_"+channel+"_enabled"]={bool:true};
function validateSettingValue(key,value,rule){
 if(rule.bool)return parseBool(value)?"true":"false";
 if(rule.json){let parsed=value;if(typeof value==="string"){try{parsed=JSON.parse(value||"{}");}catch(_){throw new Error(key+" must be valid JSON.");}}if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw new Error(key+" must be a JSON object.");if(Object.keys(parsed).length>40)throw new Error(key+" has too many parameters.");return JSON.stringify(parsed);}
 if(rule.oneOf&&!rule.oneOf.includes(String(value)))throw new Error("Invalid value for "+key+".");
 if(rule.numberMin!==undefined){const n=Number(value);if(!Number.isInteger(n)||n<rule.numberMin||n>rule.numberMax)throw new Error(key+" must be between "+rule.numberMin+" and "+rule.numberMax+".");return String(n);}
 let out=String(value??"").trim();
 if(out.length>(rule.max||1000))throw new Error(key+" is too long.");
 if(rule.phone&&out&&!/^[+()\d\s-]{6,40}$/.test(out))throw new Error("Enter a valid phone number for "+key+".");
 if(rule.url&&out){let u;try{u=new URL(out);}catch(_){throw new Error(key+" must be a valid HTTP(S) URL.");}if(!["http:","https:"].includes(u.protocol))throw new Error(key+" must use HTTP or HTTPS.");out=u.toString();}
 if(rule.pathOrUrl&&out)out=validateUrl(out);
 if(rule.appsScriptUrl&&out){let parsed;try{parsed=new URL(out);}catch(_){throw new Error(key+" must be a valid Google Apps Script Web App URL.");}if(parsed.protocol!=="https:"||parsed.hostname!=="script.google.com"||!/^\/macros\/s\/[^/]+\/exec\/?$/.test(parsed.pathname))throw new Error(key+" must be an HTTPS Google Apps Script URL ending in /macros/s/…/exec.");out=parsed.toString();}
 if(rule.email&&out&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out))throw new Error(key+" must be a valid email address.");
 if(rule.hexColor&&out&&!/^#[0-9a-fA-F]{6}$/.test(out))throw new Error(key+" must be a hex colour like #1d4ed8.");
 return out;
}
function sanitizeSettingsOutput(map){
 const emailService=require("../services/emailService");
 const out={...map};
 const PGW_SECRET_KEYS=["pgw_bkash_app_key","pgw_bkash_app_secret","pgw_bkash_password","pgw_sslcommerz_store_passwd","pgw_aamarpay_signature_key"];
 for(const key of ["personal_payment_webhook_secret","sms_api_key","sms_device_token","smtp_password","resend_api_key","email_apps_script_token","mikrotik_password","olt_collector_token",...PGW_SECRET_KEYS])delete out[key];
 out.has_olt_collector_token=Boolean(map.olt_collector_token);
 out.olt_collector_token_masked=map.olt_collector_token?emailService.maskEmailSecret(map.olt_collector_token):null;
 for(const key of PGW_SECRET_KEYS){
  out[key+"_configured"]=Boolean(map[key]);
  out[key+"_masked"]=map[key]?emailService.maskEmailSecret(map[key]):null;
 }
 out.personal_payment_webhook_secret_configured=Boolean(map.personal_payment_webhook_secret);
 out.personal_payment_webhook_secret_masked=map.personal_payment_webhook_secret?emailService.maskEmailSecret(map.personal_payment_webhook_secret):null;
 out.email_apps_script_token_configured=Boolean(map.email_apps_script_token);
 out.sms_api_key_configured=Boolean(map.sms_api_key);
 out.sms_api_key_masked=map.sms_api_key?emailService.maskEmailSecret(map.sms_api_key):null;
 out.sms_device_token_configured=Boolean(map.sms_device_token);
 out.sms_device_token_masked=map.sms_device_token?emailService.maskEmailSecret(map.sms_device_token):null;
 out.smtp_password_configured=Boolean(map.smtp_password);
 out.resend_api_key_configured=Boolean(map.resend_api_key);
 out.resend_api_key_masked=map.resend_api_key?emailService.maskEmailSecret(map.resend_api_key):null;
 out.resend_env_configured=tenantContext.isRootTenant()?Boolean(String(process.env.RESEND_API_KEY||"").trim()):false;
 return out;
}
async function getAllSettings(req,res){
 try{
  const map=await appSettingsService.getAllSettings();
  return res.set("Cache-Control","no-store").json({success:true,settings:sanitizeSettingsOutput(map)});
 }catch(error){return errorResponse(res,error,503);}
}
async function updateSettings(req,res){
 try{
  const input=req.body?.settings&&typeof req.body.settings==="object"?req.body.settings:(req.body||{});
  const emailService=require("../services/emailService");
  const updates=[];
  const BRAND_IMAGE_SLOTS={logo_url:"logo",favicon_url:"favicon",admin_avatar_url:"admin_avatar"};
  const guardedKept=[];
  for(const [key,rule] of Object.entries(SETTINGS_RULES)){
   if(!Object.prototype.hasOwnProperty.call(input,key))continue;
   const raw=input[key];
   if(rule.secret&&String(raw??"").trim()==="")continue;
   let value=validateSettingValue(key,raw,rule);
   if(rule.encrypt&&value)value=emailService.encryptEmailSecret(value);
   if(value===""&&BRAND_IMAGE_SLOTS[key]){
    const slot=BRAND_IMAGE_SLOTS[key];
    const tid=tenantContext.getTenantId();
    const storedVal=tid>1?await appSettingsService.getSetting(key,tid):(await db.query("SELECT value FROM app_settings WHERE key=$1 LIMIT 1",[key])).rows?.[0]?.value;
    const asset=await db.query("SELECT 1 FROM brand_assets WHERE tenant_id=$1 AND slot=$2 LIMIT 1",[tid,slot]);
    if(asset.rows&&asset.rows.length&&brandMedia.isBrandMediaUrl(String(storedVal||""))){guardedKept.push(key);continue;}
   }
   updates.push([key,value]);
  }
  if(!updates.length&&!guardedKept.length)throw new Error("No supported settings were supplied.");
  for(const [key,value] of updates)await upsertSetting(key,value);
  appSettingsService.invalidate();
  if(updates.some(([key])=>key==="personal_payment_webhook_url")){try{require("./paymentController").invalidateDynamicWebhookCache(tenantContext.getTenantId());}catch(_){}}
  const all=await appSettingsService.getAllSettings();
  const safe=sanitizeSettingsOutput(all);
  const message=guardedKept.length?("System settings saved. Kept the saved brand image ("+guardedKept.join(", ")+") — upload a new image to replace it."):("System settings saved. Cached branding/settings refreshed.");
   return res.set("Cache-Control","no-store").json({success:true,message,settings:safe,updatedKeys:updates.map(([key])=>key)});
 }catch(error){return errorResponse(res,error,400);}
}
async function publicSettings(req,res){
 try{
  const brand=await appSettingsService.getBrandSettings();
  const all=await appSettingsService.getAllSettings();
  const paymentAccounts={bkash:String(all.mfs_bkash_number||"").trim(),nagad:String(all.mfs_nagad_number||"").trim(),rocket:String(all.mfs_rocket_number||"").trim(),upay:String(all.mfs_upay_number||"").trim()};
  const activePaymentMethods=Object.keys(paymentAccounts).filter(method=>Boolean(paymentAccounts[method]));
  return res.set("Cache-Control","no-store").json({success:true,settings:{...brand,payment_accounts:paymentAccounts,active_payment_methods:activePaymentMethods}});
 }catch(error){return res.status(503).json({success:false,message:"Public settings temporarily unavailable."});}
}


async function testNotification(req,res){
 try{
  const channel=String(req.body?.channel||"sms").toLowerCase(),to=String(req.body?.to||"").trim();
  const brand=await appSettingsService.getBrandSettings().catch(()=>({}));
  const message=String(req.body?.message||((brand.company_name?brand.company_name+" ":"")+"test notification")).trim();
  if(channel==="sms"||channel==="whatsapp"){if(!to)throw new Error("A recipient mobile number is required.");}
  const result=await require("../services/notificationDispatcher").testChannel(channel,{to,message});
  return res.set("Cache-Control","no-store").json({success:true,message:"Test notification request completed.",result});
 }catch(error){return errorResponse(res,error,502);}
}
async function testEmail(req,res){
 const deadlineMs=12_000;
 let timeout;
 const abortController=new AbortController();
 try{
  const to=String(req.body?.to||req.body?.recipientEmail||"").trim();
  const subject=String(req.body?.subject||"").trim();
  if(!to||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))throw new Error("A valid recipient email address is required.");
  if(!subject)throw new Error("Test email subject is required.");
  if(subject.length>200)throw new Error("Test email subject must be 200 characters or fewer.");
  const emailService=require("../services/emailService");
  const brand=await appSettingsService.getBrandSettings().catch(()=>({}));
  const hubName=String(brand.company_name||"").trim()?String(brand.company_name).trim()+" Notification Hub":"Notification Hub";
  const timeoutPromise=new Promise((_,reject)=>{timeout=setTimeout(()=>{abortController.abort();const error=new Error("Email provider did not respond within 12 seconds. The active transport was aborted; check provider connectivity and configuration.");error.code="ETIMEDOUT";reject(error);},deadlineMs);});
  // A successful test send proves SMTP connectivity and delivery. Avoid a separate verify()
  // handshake, which doubles the network wait and can stall the interactive request.
  const result=await Promise.race([emailService.sendEmail({to,subject,html:"<p>This is a test email from <strong>"+hubName+"</strong>.</p><p>Your active email provider is configured and responding.</p>",text:"This is a test email from "+hubName+". Your active email provider is configured and responding.",signal:abortController.signal}),timeoutPromise]);
  if(!result.success){
   const code=String(result.code||"");
   const status=code==="ETIMEDOUT"?504:(code==="SMTP_CONFIG_INVALID"||code==="ERESEND_NOT_CONFIGURED"||code==="ERESEND_SENDER_NOT_VERIFIED"||/required|valid recipient|valid from email/i.test(String(result.error||""))?400:502);
   return res.status(status).set("Cache-Control","no-store").json({success:false,message:result.error||"Test email delivery failed.",error:result.error||"Test email delivery failed.",code:code||"EMAIL_TEST_FAILED",details:result});
  }
  return res.set("Cache-Control","no-store").json({success:true,message:result.provider==="resend"?"Test email accepted by Resend HTTP API.":"SMTP test email sent successfully.",result});
 }catch(error){
  const message=String(error?.message||"SMTP test failed.");
  console.error("[SettingsController] SMTP test failed:",{code:error?.code||"SMTP_TEST_FAILED",message:message.slice(0,300)});
  const code=String(error?.code||"SMTP_TEST_FAILED");
  const status=code==="ETIMEDOUT"?504:(code==="ERESEND_NOT_CONFIGURED"||code==="ERESEND_SENDER_NOT_VERIFIED"||/required|valid recipient|test email subject/i.test(message)?400:502);
  return res.status(status).set("Cache-Control","no-store").json({success:false,message,error:message,code});
 }finally{if(timeout)clearTimeout(timeout);}
}
async function whatsappStatus(req,res){try{return res.set("Cache-Control","no-store").json({success:true,status:await require("../services/whatsappService").getStatusSnapshot()});}catch(error){return errorResponse(res,error,503);}}
async function whatsappQr(req,res){try{const status=await require("../services/whatsappService").getStatusSnapshot();return res.set("Cache-Control","no-store, no-cache, must-revalidate").json({success:true,hasQr:Boolean(status.qrDataUrl),qrDataUrl:status.qrDataUrl||null,status:status.status,isLinked:status.isLinked});}catch(error){return errorResponse(res,error,503);}}
async function testWhatsApp(req,res){
 try{
  const to=String(req.body?.to||req.body?.phone||"").trim();
  const message=String(req.body?.message||"").trim();
  if(!to)throw new Error("Recipient mobile number is required.");
  if(!message)throw new Error("Test message is required.");
  if(message.length>4000)throw new Error("Test message must be 4000 characters or fewer.");
  const result=await require("../services/notificationDispatcher").testChannel("whatsapp",{to,message});
  // A skipped test send (this tenant has not linked WhatsApp) is a failure
  // to report, not a success: sendMessage returns {skipped:true} instead of
  // throwing when the tenant's own device is not linked.
  if(result&&result.skipped)throw new Error(result.reason||"WhatsApp is not linked for this tenant. Connect a WhatsApp device first.");
  return res.set("Cache-Control","no-store").json({success:true,message:"WhatsApp test message sent to the gateway successfully.",result});
 }catch(error){return errorResponse(res,error,502);}
}
async function whatsappConnect(req,res){try{return res.set("Cache-Control","no-store").json({success:true,status:await require("../services/whatsappService").connect({freshQr:true})});}catch(error){return errorResponse(res,error,502);}}
async function whatsappUnlink(req,res){try{return res.set("Cache-Control","no-store").json({success:true,status:await require("../services/whatsappService").unlink()});}catch(error){return errorResponse(res,error,502);}}

module.exports={testNotification,testWhatsApp,testEmail,whatsappStatus,whatsappQr,whatsappConnect,whatsappUnlink,hotspotWebhookSettings,saveHotspotWebhookSettings,website:hotspotWebhookSettings,saveWebsite:saveHotspotWebhookSettings,hotspotProfiles,getHotspotProfileSettings,saveHotspotProfileSettings,saveHotspotEngine,generalSettings,saveGeneralSettings,testMikrotik,saveMikrotik,syncMikrotik,saveMfsAccounts,getAllSettings,updateSettings,publicSettings,sanitizeSettingsOutput};
