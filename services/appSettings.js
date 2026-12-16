"use strict";
const db=require("../db");
const tenantContext=require("./tenantContext");
const CACHE_TTL_MS=30_000;
const DEFAULTS={
 company_name:"FAZ NETWORK",company_tagline:"Fiber Internet & Smart Hotspot services.",public_base_url:"",logo_url:"",voucher_logo_url:"",favicon_url:"",admin_avatar_url:"",voucher_template:"standard",
 support_phone:"01339932887",whatsapp_number:"8801339932887",office_address:"Maligaon, Sarkar Para, Atwari, Panchagarh",support_hours:"09:00 AM – 06:00 PM (7 Days a Week / Daily)",
 btrc_license_number:"",vat_registration_number:"",footer_copyright:"© {year} {company_name}. All Rights Reserved.",
 billing_cycle_type:"same_date_monthly",grace_period_days:"0",expiry_action:"quarantine",
 sms_gateway_mode:"disabled",sms_provider_mode:"disabled",sms_provider_preset:"custom",sms_api_url:"",sms_api_key:"",sms_sender_id:"",sms_api_method:"POST_JSON",sms_http_param_mapping:'{"to":"{to}","message":"{message}","token":"{token}","sender_id":"{sender_id}"}',
 sms_device_url:"",sms_device_webhook_url:"",sms_device_token:"",sms_device_http_method:"POST_JSON",sms_device_param_mapping:'{"to":"{to}","message":"{message}","token":"{token}"}',
 notification_channel_sms_enabled:"true",notification_channel_whatsapp_enabled:"true",notification_channel_email_enabled:"false",
 whatsapp_enabled:"false",email_provider_mode:"resend",resend_api_key:"",email_reply_to:"",smtp_host:"",smtp_port:"587",smtp_secure:"false",smtp_username:"",smtp_password:"",email_from_name:"",email_from_address:"",email_apps_script_url:"",email_apps_script_token:"",
 sms_event_expiry_warning:"true",sms_event_payment_receipt:"true",sms_event_line_expiry:"true",sms_event_welcome:"true",
 sms_template_welcome:"Welcome to {company_name}, {name}. Your internet account {username} is ready. Helpline: {support_phone}",
 ...Object.fromEntries(["hotspot","pppoe"].flatMap(type=>["payment","recharge","renewal","welcome","expiry_warning","expired","suspension"].flatMap(event=>["sms","whatsapp","email"].map(channel=>["notification_rule_"+type+"_"+event+"_"+channel+"_enabled",String(type==="pppoe"&&channel==="sms"&&["payment","expiry_warning","expired"].includes(event))])))),
 notification_rule_hotspot_payment_sms_enabled:"true",notification_rule_hotspot_recharge_sms_enabled:"true",notification_rule_hotspot_renewal_sms_enabled:"true",notification_rule_hotspot_welcome_sms_enabled:"true",
 notification_rule_pppoe_payment_sms_enabled:"true",notification_rule_pppoe_renewal_sms_enabled:"true",notification_rule_pppoe_renewal_whatsapp_enabled:"true",notification_rule_pppoe_expiry_warning_sms_enabled:"true",notification_rule_pppoe_expired_sms_enabled:"true",notification_rule_pppoe_suspension_sms_enabled:"true",
 sms_template_expiry_warning:"Dear {name}, your {company_name} bill of Tk {amount} is expiring on {expiry_date}. Please pay to avoid line cut. Helpline: {support_phone}",
 sms_template_payment_receipt:"Dear {name}, payment of Tk {amount} received successfully via {gateway}. TrxID: {trx_id}. Your line is active till {new_expiry_date}. Thank you, {company_name}.",
 sms_template_line_block:"Dear {name}, your internet connection has expired. Please recharge via bKash/Nagad to reactivate your internet immediately. Helpline: {support_phone}",
 olt_outage_alert_enabled:"true",
 olt_outage_min_offline_count:"3",
 olt_outage_cooldown_minutes:"30",
 olt_outage_alert_phones:"",
 olt_outage_alert_emails:"",
 ipdr_retention_days:"180",
 router_backup_retention_days:"30",
 router_health_alert_enabled:"true",
 router_cpu_threshold_pct:"85",
 router_ram_threshold_pct:"90",
 router_wan_threshold_pct:"90",
 router_health_cooldown_minutes:"30",
 referral_enabled:"true",
 referral_bonus_amount:"200",
 referral_min_first_payment:"0",
 pgw_enabled:"false",
 pgw_active_provider:"none",
 pgw_sandbox_mode:"true",
 pgw_allow_personal_mfs_fallback:"true",
 pgw_bkash_app_key:"",
 pgw_bkash_app_secret:"",
 pgw_bkash_username:"",
 pgw_bkash_password:"",
 pgw_sslcommerz_store_id:"",
 pgw_sslcommerz_store_passwd:"",
 pgw_aamarpay_store_id:"",
 pgw_aamarpay_signature_key:"",
 olt_collector_token:"",
 olt_webui_url:"",
 theme_color:"",totp_policy:"optional",
};
const tenantCaches=new Map();
function resolveSettingsTenantId(explicitTenantId=null){
 const id=Number(explicitTenantId||tenantContext.getTenantId());
 if(!Number.isSafeInteger(id)||id<1)throw Object.assign(new Error("tenant_id is required."),{statusCode:400});
 return id;
}
function getCacheEntry(tenantId){
 const key=resolveSettingsTenantId(tenantId);
 let entry=tenantCaches.get(key);
 if(!entry){entry={cached:null,expiresAt:0,refreshPromise:null};tenantCaches.set(key,entry);}
 return entry;
}
function bool(v){return v===true||String(v||"").toLowerCase()==="true"||String(v||"")==="1";}
// Two-letter initials for the no-logo fallback (admin shell / login /
// self-care): first letters of the first two words, else first two letters.
function brandInitials(name){
 const words=String(name||"").trim().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
 if(!words.length)return "ISP";
 if(words.length===1)return words[0].slice(0,2).toUpperCase();
 return (words[0][0]+words[1][0]).toUpperCase();
}
// Cache-bust a brand-media URL with the asset row's version token
// (updated_at epoch + size, loaded in load()). The stored setting keeps the
// stable /api/brand-media/<slot> URL; only the served URL carries ?v=, so a
// replaced logo/favicon is a new URL for browsers/CDNs while the DB value
// never goes stale. External/data/upload URLs are returned untouched, as is
// a brand-media URL whose asset row (hence version) is unknown.
function cacheBustBrandMediaUrl(url,versions){
 const raw=String(url||"");
 const m=raw.match(/^(\/api\/brand-media\/([a-z0-9_]+))(?:\?[^#]*)?(#.*)?$/i);
 if(!m)return raw;
 const version=versions&&versions[m[2]];
 if(!version)return raw;
 return m[1]+"?v="+encodeURIComponent(String(version))+(m[3]||"");
}
function normalize(map){
 const out={...DEFAULTS,...map};
 // Canonical SMS setting keys are kept compatible with the first settings-suite release.
 if(map.sms_provider_mode)out.sms_gateway_mode=map.sms_provider_mode;else out.sms_provider_mode=out.sms_gateway_mode;
 if(map.sms_device_webhook_url)out.sms_device_url=map.sms_device_webhook_url;else out.sms_device_webhook_url=out.sms_device_url;
 out.company_name=String(out.company_name||DEFAULTS.company_name).slice(0,160);
 out.company_tagline=String(out.company_tagline||"").slice(0,200);
 out.public_base_url=String(out.public_base_url||"").slice(0,500);
 const versions=(map.__brand_media_versions&&typeof map.__brand_media_versions==="object")?map.__brand_media_versions:{};
 out.brand_media_versions=versions;
 out.logo_url=cacheBustBrandMediaUrl(String(out.logo_url||"").slice(0,1000),versions);
 out.voucher_logo_url=cacheBustBrandMediaUrl(String(map.portal_logo_url||out.logo_url||"").slice(0,1000),versions);
 out.favicon_url=cacheBustBrandMediaUrl(String(out.favicon_url||"").slice(0,1000),versions);
 out.admin_avatar_url=cacheBustBrandMediaUrl(String(out.admin_avatar_url||"").slice(0,1000),versions);
 out.support_phone=String(out.support_phone||"").slice(0,40);
 out.whatsapp_number=String(out.whatsapp_number||"").replace(/\D/g,"").slice(0,20);
 out.office_address=String(out.office_address||"").slice(0,1000);
 out.support_hours=String(out.support_hours||"").slice(0,1000);
 out.btrc_license_number=String(out.btrc_license_number||"").slice(0,200);
 out.footer_copyright=String(out.footer_copyright||DEFAULTS.footer_copyright).slice(0,300);
 out.brand_name=out.company_name;
 out.brand_initials=brandInitials(out.company_name);
 // Logo mime: the brand_assets row when the logo is a /api/brand-media URL,
 // else the data: URI mime, else the file extension. Only a PNG logo can be
 // used as a PWA icon / apple-touch-icon, so expose that flag directly.
 const logoUrl=String(out.logo_url||"");
 const logoMime=String(map.logo_mime||"").toLowerCase();
 out.logo_mime=logoMime;
 out.logo_is_png=logoMime==="image/png"||/^data:image\/png/i.test(logoUrl)||/\.png([?#]|$)/i.test(logoUrl);
 return out;
}
async function queryWithTimeout(promise,ms){let timer;try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error("Settings lookup timed out.")),ms);})]);}finally{if(timer)clearTimeout(timer);}}
async function load(force=false,explicitTenantId=null){
 const tenantId=resolveSettingsTenantId(explicitTenantId);
 const entry=getCacheEntry(tenantId);
 if(!force&&entry.cached&&Date.now()<entry.expiresAt)return entry.cached;
 if(entry.refreshPromise)return entry.refreshPromise;
 entry.refreshPromise=(async()=>{try{
  let map={};
  if(tenantId>1){
   const result=await queryWithTimeout(db.query("SELECT key,value FROM tenant_settings WHERE tenant_id=$1",[tenantId]),1200);
   map=Object.fromEntries((result.rows||[]).map(r=>[r.key,r.value]));
   const ctx=tenantContext.getTenantContext();
   // A tenant's company name comes from its own settings, then from its
   // tenants row. Never inherit the root DEFAULTS.company_name: an explicit
   // tenant id (customer.tenant_id in a background PDF job) may differ from
   // the ambient request tenant, so the context name is only used when it
   // actually belongs to THIS tenant.
   // A tenant row copied from root settings must not resurrect the root
   // brand: treat the platform name as unset for tenant > 1.
   if(String(map.company_name||"").trim()===DEFAULTS.company_name)map.company_name="";
   if(!map.company_name){
    const ctxName=Number(ctx?.tenant?.id)===tenantId?ctx?.tenant?.name:null;
    map.company_name=ctxName?String(ctxName):"";
    if(!map.company_name){
     try{const tr=await queryWithTimeout(tenantContext.runUnscoped(()=>db.query("SELECT name FROM tenants WHERE id=$1 LIMIT 1",[tenantId])),1200);map.company_name=String((tr.rows||[])[0]?.name||"");}catch(_){}
    }
    if(!map.company_name)map.company_name="ISP Workspace";
   }
   if(!Object.prototype.hasOwnProperty.call(map,"company_tagline"))map.company_tagline="";
   if(!Object.prototype.hasOwnProperty.call(map,"support_phone"))map.support_phone="";
   if(!Object.prototype.hasOwnProperty.call(map,"whatsapp_number"))map.whatsapp_number="";
   if(!Object.prototype.hasOwnProperty.call(map,"office_address"))map.office_address="";
   if(!Object.prototype.hasOwnProperty.call(map,"support_hours"))map.support_hours="";
   if(!Object.prototype.hasOwnProperty.call(map,"notification_channel_sms_enabled"))map.notification_channel_sms_enabled="false";
   if(!Object.prototype.hasOwnProperty.call(map,"notification_channel_whatsapp_enabled"))map.notification_channel_whatsapp_enabled="false";
   try{const portal=await queryWithTimeout(db.query("SELECT portal_logo_url FROM hotspot_portal_settings WHERE tenant_id=$1 LIMIT 1",[tenantId]),1200);const row=(portal.rows||[])[0];if(row&&row.portal_logo_url)map.portal_logo_url=row.portal_logo_url;}catch(_){}
  }else{
   const result=await queryWithTimeout(db.query("SELECT key,value FROM app_settings"),1200);
   map=Object.fromEntries((result.rows||[]).map(r=>[r.key,r.value]));
   try{const portal=await queryWithTimeout(db.query("SELECT portal_logo_url FROM hotspot_portal_settings WHERE id=1"),1200);const row=(portal.rows||[])[0];if(row&&row.portal_logo_url)map.portal_logo_url=row.portal_logo_url;}catch(_){}
  }
  // Brand-asset versions for cache-busting, bound to THIS tenant: the same
  // /api/brand-media/logo URL is a different image per workspace, and its
  // ?v= must come from that workspace's own asset row, never the root's.
  try{
   const assets=await queryWithTimeout(db.query("SELECT slot,mime,updated_at,size_bytes FROM brand_assets WHERE tenant_id=$1",[tenantId]),1200);
   const versions={};
   for(const row of assets.rows||[]){
    if(!row||!row.slot)continue;
    const ts=row.updated_at?new Date(row.updated_at).getTime():0;
    versions[String(row.slot)]=(Number.isFinite(ts)&&ts>0?ts:0)+"-"+(Number(row.size_bytes)||0);
    if(row.slot==="logo"&&row.mime)map.logo_mime=String(row.mime);
   }
   map.__brand_media_versions=versions;
  }catch(_){}
  entry.cached=normalize(map);entry.expiresAt=Date.now()+CACHE_TTL_MS;return entry.cached;
 }catch(error){
  if(entry.cached){entry.expiresAt=Date.now()+CACHE_TTL_MS;return entry.cached;}
  // A failed settings read must NEVER fall back to the platform's own name,
  // phone, address or logo on a tenant document (e.g. a PDF invoice).
  let seed={};
  if(tenantId>1){
   const ctx=tenantContext.getTenantContext();
   const ctxName=Number(ctx?.tenant?.id)===tenantId?ctx?.tenant?.name:null;
   seed={company_name:ctxName?String(ctxName):"ISP Workspace",company_tagline:"",support_phone:"",whatsapp_number:"",office_address:"",support_hours:"",logo_url:"",favicon_url:"",admin_avatar_url:"",portal_logo_url:"",btrc_license_number:"",vat_registration_number:"",notification_channel_sms_enabled:"false",notification_channel_whatsapp_enabled:"false"};
  }
  entry.cached=normalize(seed);entry.expiresAt=Date.now()+CACHE_TTL_MS;return entry.cached;
 }finally{entry.refreshPromise=null;}})();
 return entry.refreshPromise;
}
function invalidate(explicitTenantId=null){
 if(explicitTenantId==="all"){for(const e of tenantCaches.values())e.expiresAt=0;return;}
 const tenantId=resolveSettingsTenantId(explicitTenantId);
 const entry=tenantCaches.get(tenantId);
 if(entry)entry.expiresAt=0;
}
// An explicit tenant id lets a PDF (or any background job) read the settings
// of the record's own tenant, independent of the ambient request context.
async function getBrandSettings(explicitTenantId=null){const s=await load(false,explicitTenantId);return {
 company_name:s.company_name,brand_initials:s.brand_initials||brandInitials(s.company_name),company_tagline:s.company_tagline,public_base_url:s.public_base_url,logo_url:s.logo_url,logo_mime:s.logo_mime,logo_is_png:s.logo_is_png,voucher_logo_url:s.voucher_logo_url,favicon_url:s.favicon_url,admin_avatar_url:s.admin_avatar_url,brand_media_versions:s.brand_media_versions||{},voucher_template:s.voucher_template,
 support_phone:s.support_phone,whatsapp_number:s.whatsapp_number,office_address:s.office_address,support_hours:s.support_hours,
 btrc_license_number:s.btrc_license_number,vat_registration_number:s.vat_registration_number||"",footer_copyright:s.footer_copyright
};}
async function getSetting(key,explicitTenantId=null,client=null){
 const tenantId=resolveSettingsTenantId(explicitTenantId);
 const q=client||db;
 if(tenantId>1){
  const r=await q.query("SELECT value FROM tenant_settings WHERE tenant_id=$1 AND key=$2 LIMIT 1",[tenantId,key]);
  return r.rows?.[0]?.value??null;
 }
 const r=await q.query("SELECT value FROM app_settings WHERE key=$1 LIMIT 1",[key]);
 return r.rows?.[0]?.value??null;
}
async function getSettingsMap(keys,explicitTenantId=null,client=null){
 const tenantId=resolveSettingsTenantId(explicitTenantId);
 const q=client||db;
 const list=Array.isArray(keys)?keys:[keys];
 const r=tenantId>1
  ? await q.query("SELECT key,value FROM tenant_settings WHERE tenant_id=$1 AND key=ANY($2::varchar[])",[tenantId,list])
  : await q.query("SELECT key,value FROM app_settings WHERE key=ANY($1::varchar[])",[list]);
 return Object.fromEntries((r.rows||[]).map(row=>[row.key,row.value]));
}
async function upsertSetting(key,value,explicitTenantId=null,client=null){
 const tenantId=resolveSettingsTenantId(explicitTenantId);
 const q=client||db;
 if(tenantId>1){
  await q.query("INSERT INTO tenant_settings(tenant_id,key,value,updated_at) VALUES($1,$2,$3,NOW()) ON CONFLICT(tenant_id,key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[tenantId,key,String(value??"")]);
 }else{
  await q.query("INSERT INTO app_settings(key,value,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW()",[key,String(value??"")]);
 }
 invalidate(tenantId);
}
async function getAllSettings(explicitTenantId=null){return load(false,explicitTenantId);}
module.exports={DEFAULTS,load,getBrandSettings,getAllSettings,getSetting,getSettingsMap,upsertSetting,invalidate,bool,brandInitials,cacheBustBrandMediaUrl,normalizeSettings:normalize};
