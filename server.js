process.env.TZ = 'Asia/Dhaka';
require("dotenv").config();
require("./services/liveLogger"); // Install recursion-safe in-memory console capture before application startup.
const deploymentInfoService = require("./services/deploymentInfo");
let deploymentInfo = null;
try {
  deploymentInfo = deploymentInfoService.readDeploymentInfo();
  if (!deploymentInfo) console.warn("[DEPLOY] deployment-info.json is missing; deployment banner will be omitted.");
} catch (error) {
  console.error("[DEPLOY] Could not read deployment-info.json; deployment banner will be omitted:", error.message);
}
if (!String(process.env.DATABASE_URL || "").trim()) {
  console.error("[Fatal Error] DATABASE_URL environment variable is missing!");
  process.exit(1);
}
const path=require("path");const http=require("http");const express=require("express");const cors=require("cors");const helmet=require("helmet");const session=require("express-session");const pgSession=require("connect-pg-simple")(session);
const rateLimiter=require("./middleware/postgresRateLimiter");
const db=require("./db");const resellerPortalController=require("./controllers/resellerPortalController");const resellerPortalRoutes=require("./routes/resellerPortalRoutes");const routerRoutes=require("./routes/routerRoutes");const pppoeRoutes=require("./routes/pppoeRoutes");const paymentRoutes=require("./routes/paymentRoutes");const paymentController=require("./controllers/paymentController");const publicPaymentController=require("./controllers/publicPaymentController");const hotspotRoutes=require("./routes/hotspotRoutes");const customerRoutes=require("./routes/customerRoutes");const popRoutes=require("./routes/popRoutes");const resellerRoutes=require("./routes/resellerRoutes");const publicRoutes=require("./routes/publicRoutes");const customerSelfCareRoutes=require("./routes/customerSelfCareRoutes");const {initializeDatabase}=require("./db/init");const packageRoutes=require("./routes/packageRoutes");const {startBillingCron}=require("./jobs/billingCron");const {startUsageCollector}=require("./jobs/customerUsageCollector");const {startNetworkDiscovery}=require("./jobs/networkDiscovery");const {startHotspotExpirationCleanup,startHotspotRetentionCleanup}=require("./jobs/hotspotExpirationCleanup");const {syncHotspotProfileScripts}=require("./jobs/hotspotProfileScriptSync");const {startHotspotAutoHeal}=require("./jobs/hotspotAutoHeal");const ipPoolRoutes=require("./routes/ipPoolRoutes");const devicesRoutes=require("./routes/devicesRoutes");const oltRoutes=require("./routes/oltRoutes");const settingsRoutes=require("./routes/settingsRoutes");const reportRoutes=require("./routes/reportRoutes");const {requireAdmin,isAdminAuthenticated,setSessionCookie,clearSessionCookie,adminCredentialsValid}=require("./middleware/adminAuth");
const {requireRole,requireStaffReadOnly}=require("./middleware/rbac");
const {loadResellerBillingAccount}=require("./middleware/resellerBillingAccount");
const {loadTenantScope,requireCustomerOwnership}=require("./middleware/tenantScope");
const dashboardController=require("./controllers/dashboardController");
const rbacAuthController=require("./controllers/rbacAuthController");
const resellerAuthController=require("./controllers/resellerAuthController");
const resellerHotspotController=require("./controllers/resellerHotspotController");const resellerFinanceRoutes=require("./routes/resellerFinanceRoutes");
const adminUserRoutes=require("./routes/adminUserRoutes");
const adminSecurityRoutes=require("./routes/adminSecurityRoutes");
const automationCallController=require("./controllers/automationCallController");
const automationCallRoutes=require("./routes/automationCallRoutes");
const connectionRequestController=require("./controllers/connectionRequestController");
const publicPagesController=require("./controllers/publicPagesController");
const androidGateway=require("./services/androidGateway");
const appSettingsService=require("./services/appSettings");
const settingsController=require("./controllers/settingsController");
const {createTenantResolver}=require("./middleware/tenantResolver");
const saasTenantController=require("./controllers/saasTenantController");
const isProduction=String(process.env.NODE_ENV||"").toLowerCase()==="production";
// WhatsApp socket runs on ONE instance only: Render. Render sets RENDER=true
// automatically, and it shares the same PostgreSQL auth state — a second
// socket fights it and WhatsApp unlinks the device. The PC never autostarts
// the socket: it used to grab the lease on every boot, so Render could never
// be the stable owner. Explicit WHATSAPP_ENABLED=true forces autostart on
// (for a manual test instance). Manual Connect / Reconnect still works on
// any instance — this only gates the boot-time autostart.
const WHATSAPP_AUTOSTART = require("./services/whatsappAutostart").resolveWhatsappAutostart();
const configuredSessionSecret=String(process.env.ADMIN_SESSION_SECRET||process.env.SESSION_SECRET||"").trim();
if(isProduction&&!configuredSessionSecret)throw new Error("ADMIN_SESSION_SECRET or SESSION_SECRET is required in production.");
const sessionSecret=configuredSessionSecret||(isProduction?"":require("crypto").randomBytes(48).toString("hex"));
if(!sessionSecret)throw new Error("A session signing secret is required.");
const app=express();app.set("trust proxy",1);const PORT=Number(process.env.PORT)||3000;
app.set("views",path.join(__dirname,"views"));app.set("view engine","ejs");
app.use(helmet({
  contentSecurityPolicy:false,
  crossOriginEmbedderPolicy:false,
  frameguard:{action:"sameorigin"},
  hsts:isProduction?{maxAge:15552000,includeSubDomains:true}:false,
  referrerPolicy:{policy:"strict-origin-when-cross-origin"}
}));
const ALLOWED_CORS_ORIGINS=new Set(
  [
    process.env.APP_BASE_URL,
    process.env.PUBLIC_APP_URL,
    process.env.PUBLIC_BASE_URL,
    process.env.BASE_URL,
    process.env.APP_URL,
    ...String(process.env.CORS_ALLOWED_ORIGINS||"").split(","),
    "https://isp.faznetwork.com",
    "https://faznetwork.com",
    "https://www.faznetwork.com"
  ]
    .map(v=>{
      const s=String(v||"").trim().replace(/\/+$/,"");
      if(!s)return "";
      try{ return new URL(s).origin; }catch(_){ return s; }
    })
    .filter(Boolean)
);
function isAllowedCorsOrigin(origin){
  if(!origin)return true;
  const normalized=String(origin).trim().replace(/\/+$/,"");
  if(ALLOWED_CORS_ORIGINS.has(normalized))return true;
  try{
    const parsed=new URL(normalized);
    const host=parsed.hostname.toLowerCase();
    if(host==="faznetwork.com"||host.endsWith(".faznetwork.com"))return parsed.protocol==="https:";
    if(host.endsWith(".onrender.com"))return parsed.protocol==="https:";
    if(!isProduction&&(host==="localhost"||host==="127.0.0.1"))return parsed.protocol==="http:"||parsed.protocol==="https:";
  }catch(_){return false;}
  return false;
}
app.use(cors({
  origin(origin,callback){
    if(isAllowedCorsOrigin(origin))return callback(null,true);
    return callback(null,false);
  },
  credentials:true
}));

// Render liveness probe intentionally runs before session, PostgreSQL, branding, and other middleware.
// It only confirms that the Node.js process can answer HTTP requests; database health is checked separately.
app.get("/healthz",(req,res)=>res.status(200).json({status:"ok",uptime:process.uptime(),timestamp:new Date().toISOString()}));
const sessionMiddleware=session({
  store:new pgSession({
    pool:db.getPool(),
    tableName:"session",
    createTableIfMissing:true,
    pruneSessionInterval:60*15
  }),
  secret:sessionSecret,
  resave:false,
  saveUninitialized:false,
  rolling:true,
  cookie:{
    maxAge:30*24*60*60*1000,
    httpOnly:true,
    secure:isProduction,
    sameSite:"lax"
  }
});
// Static assets are served BEFORE the PostgreSQL session middleware (and
// before tenant resolution: public/ files are identical for every tenant),
// so CSS/JS/icon requests never trigger session SELECT/touch UPDATE queries
// against Supabase. The /login.html redirect must stay ahead of static
// because public/login.html exists on disk and must never be served directly.
app.get("/login.html",(req,res)=>{const q=req.originalUrl.indexOf("?");res.redirect(302,"/portal"+(q>=0?req.originalUrl.slice(q):""));});
// Gzip compression via Node zlib (no extra dependency). Only compressible
// text types over 1KB, only when the client accepts gzip; never touch
// already-encoded bodies, SSE streams, or Cache-Control: no-transform.
const zlib=require("zlib");
const COMPRESSIBLE_TYPE=/^(?:text\/(?:html|css|plain|javascript|xml)|application\/(?:javascript|json|xml|x-javascript)|image\/svg\+xml)\b/i;
app.use((req,res,next)=>{
  if(req.method==="HEAD"||!/\bgzip\b/i.test(String(req.headers["accept-encoding"]||"")))return next();
  const originalWrite=res.write.bind(res);
  const originalEnd=res.end.bind(res);
  let decided=false,compressing=false,gzip=null;
  const decide=(firstChunk)=>{
    decided=true;
    const type=String(res.getHeader("Content-Type")||"");
    const encoding=String(res.getHeader("Content-Encoding")||"");
    const cacheControl=String(res.getHeader("Cache-Control")||"");
    const length=Number(res.getHeader("Content-Length"));
    if(encoding||/no-transform/i.test(cacheControl)||/^text\/event-stream\b/i.test(type)||!COMPRESSIBLE_TYPE.test(type))return false;
    if(Number.isFinite(length)&&length<1024)return false;
    return true;
  };
  const startGzip=()=>{
    // express-session flushes headers (writetop) before calling write/end;
    // once headers are sent we must not touch them or the process crashes.
    if(res.headersSent)return false;
    try{
    res.removeHeader("Content-Length");
    res.setHeader("Content-Encoding","gzip");
    const vary=String(res.getHeader("Vary")||"");
    if(!/\bAccept-Encoding\b/i.test(vary))res.setHeader("Vary",vary?vary+", Accept-Encoding":"Accept-Encoding");
    gzip=zlib.createGzip({level:zlib.constants.Z_BEST_SPEED+3});
    gzip.on("data",(chunk)=>originalWrite(chunk));
    gzip.on("end",()=>originalEnd());
    gzip.on("error",()=>{try{originalEnd();}catch(_){}});
    compressing=true;
    return true;
    }catch(_){compressing=false;gzip=null;return false;}
  };
  res.write=(chunk,encoding,callback)=>{
    if(typeof encoding==="function"){callback=encoding;encoding=undefined;}
    if(!decided){
      // Streamed bodies (chunked HTML) have no Content-Length; compress
      // when the type qualifies. One-shot small bodies are caught in end().
      if(!decide(chunk)||!startGzip())decided=true;
    }
    if(compressing&&gzip){gzip.write(chunk,encoding,callback);return true;}
    return originalWrite(chunk,encoding,callback);
  };
  res.end=(chunk,encoding,callback)=>{
    if(typeof chunk==="function"){callback=chunk;chunk=undefined;encoding=undefined;}
    if(typeof encoding==="function"){callback=encoding;encoding=undefined;}
    if(!decided){
      const size=chunk?Buffer.byteLength(chunk,typeof encoding==="string"?encoding:undefined):0;
      const length=Number(res.getHeader("Content-Length"));
      const total=Number.isFinite(length)?length:size;
      if(!(total>=1024&&decide(chunk)&&startGzip()))decided=true;
    }
    if(compressing&&gzip){
      if(chunk)gzip.write(chunk,encoding);
      gzip.end(callback);
      return res;
    }
    return originalEnd(chunk,encoding,callback);
  };
  next();
});
// Remote-router referer fallback: a proxied router page requesting
// root-relative /css, /js, /cgi-bin, /webpages, /luci-static, /api etc.
// must reach the tunnel, not express.static or the panel API below. Only
// requests whose Referer is a /remote-router/session/:id/ or
// /remote-router/:token/ page on this host enter here; they still run the
// session + tenant resolver + admin/tenant checks inside the fallback.
// All other requests fall through to static exactly as before.
const tenantResolver=createTenantResolver();
const remoteRefererFallback=require("./routes/remoteRouterRoutes").remoteRefererFallback;
const remoteRawBody=express.raw({type:()=>true,limit:"10mb"});
app.use((req,res,next)=>{
  if(!remoteRefererFallback.shouldHandle(req))return next();
  return sessionMiddleware(req,res,(sessionError)=>{
    if(sessionError)return next(sessionError);
    return tenantResolver(req,res,(tenantError)=>{
      if(tenantError)return next(tenantError);
      if(res.headersSent)return;
      return remoteRawBody(req,res,(bodyError)=>{
        if(bodyError)return next(bodyError);
        return remoteRefererFallback(req,res,next);
      });
    });
  });
});
app.use(express.static(path.join(__dirname,"public"),{
  setHeaders(res,filePath){
    const url=String((res.req&&res.req.originalUrl)||"");
    if(/\.html?$/i.test(filePath)){res.setHeader("Cache-Control","no-cache");return;}
    if(/[?&]v=/.test(url)){res.setHeader("Cache-Control","public, max-age=31536000, immutable");return;}
    if(/\.(?:css|js|png|jpe?g|gif|svg|ico|webp|woff2?|ttf)$/i.test(filePath)){
      res.setHeader("Cache-Control","public, max-age=86400");
    }
  }
}));
app.use(sessionMiddleware);
app.use(require("./middleware/auditMutations").auditMutations);
app.use(tenantResolver);
app.get("/favicon.ico",async(req,res)=>{try{const b=await appSettingsService.getBrandSettings().catch(()=>({}));const url=String(b.favicon_url||b.logo_url||"").trim();res.set("Cache-Control","public, max-age=86400");if(url&&!/^data:/i.test(url)&&!/brand-media/.test(url))return res.redirect(302,url);const initials=String(b.brand_initials||appSettingsService.brandInitials(b.company_name||"N")||"N").slice(0,2);const svg='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#0a3d2e"/><text x="32" y="42" font-family="Arial,sans-serif" font-size="26" font-weight="700" fill="#ffffff" text-anchor="middle">'+initials.replace(/[<>&"]/g,"")+'</text></svg>';return res.status(200).type("image/svg+xml").send(svg);}catch(_){return res.status(204).end();}});
// The RouterOS OLT collector posts JSON with a Content-Type Express does
// not always recognise as JSON, so capture its raw body here (before the
// global parsers) and let the OLT route parse it leniently.
app.use("/api/olt/sync-telemetry", express.raw({ type: () => true, limit: "1mb" }));
// /remote-router MUST stay mounted with express.raw BEFORE the global
// json/urlencoded parsers: router login POST bodies are relayed raw
// through the tunnel, and a parsed-then-rebuilt body breaks login.
app.use("/remote-router",express.raw({type:()=>true,limit:"10mb"}));
const routerRemoteControllerForProxy = require("./controllers/routerRemoteController");
const routerProxyRaw = express.raw({ type: () => true, limit: "10mb" });
const routerProxyAuth = [routerProxyRaw, requireAdmin, requireRole(["super_admin", "tenant_admin", "admin"])];
app.all("/admin/router-proxy/:token", ...routerProxyAuth, (req, res) => {
  if (!req.originalUrl.endsWith("/") && !req.originalUrl.includes("?")) {
    return res.redirect(302, `/admin/router-proxy/${encodeURIComponent(req.params.token)}/`);
  }
  return routerRemoteControllerForProxy.handleProxyRequest(req, res);
});
app.all("/admin/router-proxy/:token/*", ...routerProxyAuth, routerRemoteControllerForProxy.handleProxyRequest);
app.use(express.json({limit:"1mb"}));
app.use(express.urlencoded({extended:true,limit:"1mb"}));app.use(express.text({type:"text/*"}));
app.get("/payment",(req,res)=>res.sendFile(path.join(__dirname,"public","payment.html")));
// Branding is read from a short-lived in-memory cache, never queried per EJS template.
app.use(async(req,res,next)=>{
  try{res.locals.brandSettings=await appSettingsService.getBrandSettings();}
  catch(_){
    // Failure fallback uses the requesting tenant's own name, never the root
    // brand, so a tenant never sees "FAZ NETWORK" when settings fail to load.
    const fallbackName=require("./services/tenantBrand").fallbackCompanyName("",{tenantId:req.tenantId,tenantName:req.tenant&&req.tenant.name});
    const isTenant=Number(req.tenantId)>1;
    res.locals.brandSettings=await appSettingsService.getBrandSettings().catch(()=>({company_name:fallbackName,logo_url:"",favicon_url:"",support_phone:"",whatsapp_number:"",office_address:"",support_hours:isTenant?"":"09:00 AM – 06:00 PM (7 Days a Week / Daily)",footer_copyright:"© {year} "+fallbackName+". All Rights Reserved."}));
  }
  // Canonical public origin for this tenant: the tenant's configured base
  // URL when set, else the request host (trust proxy is on, so protocol is
  // correct behind Render). Used by the admin hotspot snippet and SEO links.
  // Guarantee a tenant-correct, non-empty brand for every view: a tenant
  // must never render the root name/logo because settings were empty or
  // carried a stale root copy, and the no-logo initials fallback is always
  // available to the admin shell / login / self-care.
  try{
    const b=res.locals.brandSettings||(res.locals.brandSettings={});
    b.company_name=require("./services/tenantBrand").fallbackCompanyName(b.company_name,{tenantId:req.tenantId,tenantName:req.tenant&&req.tenant.name});
    if(Number(req.tenantId)>1&&String(b.logo_url||"").startsWith("/icons/"))b.logo_url="";
    b.brand_initials=b.brand_initials||appSettingsService.brandInitials(b.company_name);
    req.brandSettings=b;
    res.locals.brandFallbackName=b.company_name;
  }catch(_){}
  try{
    const b=res.locals.brandSettings||{};
    res.locals.portalBaseUrl=String(b.public_base_url||"").trim().replace(/\/+$/,"")||((req.protocol||"https")+"://"+(req.get?req.get("host"):"")).replace(/\/+$/,"");
  }catch(_){res.locals.portalBaseUrl="";}
  next();
});
// Tenant-aware page title: "<Brand> <suffix>" from the requesting
// workspace's saved brand (root brand only on the root workspace).
function brandTitle(req,res,suffix){
  const name=require("./services/tenantBrand").fallbackCompanyName((res&&res.locals&&res.locals.brandSettings&&res.locals.brandSettings.company_name)||(req&&req.brandSettings&&req.brandSettings.company_name),{tenantId:req&&req.tenantId,tenantName:req&&req.tenant&&req.tenant.name});
  return suffix?name+" "+suffix:name;
}
// PWA manifest. Placed AFTER the brandSettings middleware on purpose: the
// name and icons come from the saved Brand Identity (services/manifestService),
// and the manifest is served no-store so a brand save shows up immediately
// (a cached manifest would keep the old company name / icon on the device).
// There is deliberately NO static public/manifest.json file: express.static
// would serve it instead of this route and the brand would never update.
app.get("/manifest.json",(req,res)=>{
  res.setHeader("Content-Type","application/manifest+json; charset=utf-8");
  res.setHeader("Cache-Control","no-store");
  return res.json(require("./services/manifestService").buildManifest(res.locals.brandSettings||{},req.tenantId));
});

app.get("/api/settings/public",settingsController.publicSettings);
app.get("/api/brand-media/:slot",require("./controllers/brandMediaController").getBrandMedia);
app.get("/health",(req,res)=>res.json({status:"ok",app:brandTitle(req,res,"Server"),database:db.getStatus(),timestamp:new Date()}));
app.get("/api/health/database",(req,res)=>{const status=db.getStatus();res.status(status.connected?200:503).json({success:status.connected,database:status});});
app.get("/api/dashboard/stats",requireAdmin,requireRole(["super_admin","admin","staff"]),requireStaffReadOnly,dashboardController.stats);
app.get("/api/dashboard/business-overview",requireAdmin,requireRole(["super_admin","admin","staff"]),requireStaffReadOnly,dashboardController.businessOverview);
app.get("/api/dashboard/hotspot-overview",requireAdmin,requireRole(["super_admin","admin","staff"]),requireStaffReadOnly,dashboardController.hotspotOverview);
app.get("/login",(req,res)=>{
  if(isAdminAuthenticated(req)) return res.redirect("/admin");
  return res.render("login",{next:String(req.query.next||"/admin"),error:null});
});
app.post("/login",rateLimiter.adminLogin,rbacAuthController.login);
app.post("/login/forgot-password",rateLimiter.adminLogin,rbacAuthController.forgotPassword);
app.get("/login/reset-password",rbacAuthController.showResetPassword);
app.post("/login/reset-password",rateLimiter.adminLogin,rbacAuthController.resetPassword);
app.get("/accept-tenant-invite",saasTenantController.renderAcceptInvitePage);
function resolveSaasLandingUrl(){
  for(const raw of [process.env.APP_BASE_URL,process.env.PUBLIC_APP_URL]){
    const val=String(raw||"").trim();
    if(!val)continue;
    try{
      const parsed=new URL(/^https?:\/\//i.test(val)?val:`https://${val}`);
      const h=parsed.hostname.toLowerCase();
      if(h&&h!=="faznetwork.com"&&h!=="www.faznetwork.com")return parsed.origin+"/";
    }catch(_){}
  }
  return "https://isp.faznetwork.com/";
}
app.get("/saas-pricing",(req,res)=>{
  if(req.hostMode==="isp_site")return res.redirect(302,resolveSaasLandingUrl());
  return saasTenantController.renderSaasPricingPage(req,res);
});
app.get("/reseller/accept-invite",resellerAuthController.showAcceptInvite);
app.get("/reseller/reset-password",resellerAuthController.showResetPassword);
app.get("/reseller/login",(req,res)=>res.set("Cache-Control","no-store").render("reseller-login",{title:(String((res.locals.brandSettings&&res.locals.brandSettings.company_name)||"").trim()+" Reseller Sign In").trim(),error:null}));
app.get("/reseller/dashboard",requireRole(["reseller"]),loadTenantScope,loadResellerBillingAccount,resellerPortalController.renderDashboard);
app.get("/reseller/vouchers/generate",requireRole(["reseller"]),loadTenantScope,loadResellerBillingAccount,(req,res)=>res.set("Cache-Control","no-store, no-cache, must-revalidate, private").render("reseller-vouchers",{title:"Generate Vouchers · Reseller Workspace",pageMode:"generate",resellerName:req.session.auth?.name||req.session.resellerName||"Reseller",activePath:req.path,currentPath:req.path}));
app.get("/reseller/vouchers/history",requireRole(["reseller"]),loadTenantScope,loadResellerBillingAccount,(req,res)=>res.set("Cache-Control","no-store, no-cache, must-revalidate, private").render("reseller-vouchers",{title:"Voucher History · Reseller Workspace",pageMode:"history",resellerName:req.session.auth?.name||req.session.resellerName||"Reseller",activePath:req.path,currentPath:req.path}));
app.get("/reseller/customers",requireRole(["reseller"]),loadTenantScope,loadResellerBillingAccount,(req,res)=>res.set("Cache-Control","no-store, no-cache, must-revalidate, private").render("reseller-customers",{title:"All Subscribers · Reseller Workspace",pageMode:"directory",resellerName:req.session.auth?.name||req.session.resellerName||"Reseller",activePath:req.path,currentPath:req.path}));
app.get("/reseller/customers/add",requireRole(["reseller"]),loadTenantScope,loadResellerBillingAccount,(req,res)=>res.set("Cache-Control","no-store, no-cache, must-revalidate, private").render("reseller-customers",{title:"Add New Customer · Reseller Workspace",pageMode:"add",resellerName:req.session.auth?.name||req.session.resellerName||"Reseller",activePath:req.path,currentPath:req.path}));
app.get("/reseller/payments",requireRole(["reseller"]),loadTenantScope,loadResellerBillingAccount,(req,res)=>res.set("Cache-Control","no-store, no-cache, must-revalidate, private").render("reseller-payments",{title:"Reports & Payments · Reseller Workspace",resellerName:req.session.auth?.name||req.session.resellerName||"Reseller",activePath:req.path,currentPath:req.path}));
app.get("/reseller/hotspot/voucher-batches/:batchKey/print",requireRole(["reseller"]),loadTenantScope,loadResellerBillingAccount,resellerHotspotController.printBatchPage);
app.get("/reseller/customers/:id",requireRole(["reseller"]),loadTenantScope,loadResellerBillingAccount,requireCustomerOwnership({notFoundStatus:403}),(req,res)=>res.set("Cache-Control","no-store, no-cache, must-revalidate, private").render("reseller-customer-profile",{title:brandTitle(req,res,"Reseller Customer Profile"),customerId:String(req.params.id||"")}));
app.get("/login/verify-otp",rbacAuthController.showOtp);
app.post("/login/verify-otp",rbacAuthController.verifyOtp);
app.get("/login/verify-2fa",rbacAuthController.showTotp);
app.post("/login/verify-2fa",rateLimiter.adminLogin,rbacAuthController.verifyTotpLogin);
app.get("/login/set-password",rbacAuthController.showSetPassword);
app.post("/login/set-password",rbacAuthController.setFirstPassword);
app.get("/invite/:token",rbacAuthController.showInvitation);
app.post("/invite/:token/accept",rbacAuthController.acceptInvitation);
app.post("/logout",async(req,res)=>{
  if(!req.session)return res.redirect("/");
  const staffUser={id:req.session.userId||null,username:req.session.adminUser||"unknown",role:req.session.role||(req.session.legacySuperAdmin?"super_admin":"staff")};
  if(staffUser.id&&["staff","admin","super_admin"].includes(String(staffUser.role).toLowerCase())){
    try{await rbacAuthController.sendSecurityNotification(staffUser,"logout",req);}
    catch(error){console.error("[RBAC logout alert] Email enqueue failed:",error.message);}
  }
  req.session.destroy(err=>{
    if(err)console.error("[Session Destroy Error]:",err);
    res.clearCookie("connect.sid",{path:"/"});
    return res.redirect("/");
  });
});
app.get("/portal",(req,res)=>res.render("portal",{title:brandTitle(req,res,"Hotspot Portal")}));
app.get("/self-care",(req,res)=>res.redirect(302,"/customer/dashboard"));

app.get("/customer/dashboard",(req,res)=>{res.set("Cache-Control","no-store, no-cache, must-revalidate, private");res.set("Pragma","no-cache");res.set("Expires","0");return res.render("customer-dashboard",{title:brandTitle(req,res,"Customer Self-Care")});});
// Normalize the trailing-slash admin entry point before the SPA router reads window.location.pathname.
const adminShellLocals=(req,title,extra={})=>({title,dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0,...extra});
app.get("/admin/live-logs",requireAdmin,requireRole(["super_admin"]),(req,res)=>{res.set("Cache-Control","no-store, no-cache, must-revalidate, private");return res.render("live-logs",adminShellLocals(req,brandTitle(req,res,"Live Server Console"),{deploymentInfo}));});
app.get("/admin/",requireAdmin,(req,res)=>res.redirect(302,"/admin/dashboard"));
app.get("/admin",requireAdmin,(req,res)=>res.render("admin",{title:brandTitle(req,res,"Enterprise Admin"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));

app.get("/admin/reports",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/reports/due"));
app.get("/admin/reports/usage",requireRole(["super_admin","tenant_admin","admin","staff"]),(req,res)=>res.render("admin",{title:brandTitle(req,res,"Data Usage Report"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
app.get("/admin/reports/collection",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/accounts#revenue"));
app.get("/reports/collection",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/accounts#revenue"));
app.get("/admin/reports/due",requireRole(["super_admin","admin"]),(req,res)=>res.render("reports",adminShellLocals(req,brandTitle(req,res,"Reports"))));
app.get("/admin/reports/hotspot-revenue",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/accounts#revenue"));
app.get("/admin/hotspot/sales",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/accounts#revenue"));
app.get("/admin/reports/expenses",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/accounts#expenses"));
app.get("/admin/reports/churn",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/reports/growth-churn"));
app.get("/admin/reports/growth-churn",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.render("reports",adminShellLocals(req,brandTitle(req,res,"Reports"))));
app.get("/admin/reports/vat-return",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/accounts#vat-return"));
app.get("/reports/vat-return",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/accounts#vat-return"));
app.get("/admin/billing-plan",requireRole(["super_admin","tenant_admin"]),(req,res)=>res.render("billing-plan",adminShellLocals(req,brandTitle(req,res,"Billing & Plan"))));
app.get("/admin/manage-customer-router",requireAdmin,requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.render("manage-customer-router",adminShellLocals(req,brandTitle(req,res,"Manage Router"))));
app.get("/admin/accounts",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.render("accounts",adminShellLocals(req,brandTitle(req,res,"Accounts & Expenses"))));
app.get("/admin/reports/ipdr",requireRole(["super_admin","admin","staff"]),(req,res)=>res.render("admin",{title:brandTitle(req,res,"IPDR & BTRC Reports"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
app.get("/admin/reports/cash-handovers",requireRole(["super_admin","admin","staff"]),(req,res)=>res.render("admin",{title:brandTitle(req,res,"Staff Cash Handover"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
app.get("/admin/operations/stock-inventory",requireRole(["super_admin","admin","staff"]),(req,res)=>res.render("admin",{title:brandTitle(req,res,"Stock Inventory"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
app.get("/admin/saas/tenants",requireRole(["super_admin"]),saasTenantController.requireRootTenant,(req,res)=>res.render("admin",{title:brandTitle(req,res,"SaaS Tenants"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
 // Legacy /admin/expenses/* URLs redirect cleanly into the unified Accounts & Expenses workspace.
 app.get("/admin/expenses",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/accounts#expenses"));
 app.get(/^\/admin\/expenses\/(add|all|report)\/?$/,requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,req.params[0]==="add"?"/admin/accounts?action=add#expenses":"/admin/accounts#expenses"));
app.get(/^\/admin\/hr\/.*/,requireRole(["super_admin","admin"]),(req,res)=>res.render("admin",{title:brandTitle(req,res,"Enterprise Admin"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
app.get("/admin/olt/overview",requireRole(["super_admin","admin"]),(req,res)=>res.redirect(302,"/admin/olt/dashboard"));
app.get(/^\/admin\/(?:devices\/olts|olt(?:\/(?:dashboard|pon-ports|onus|alarms|topology))?|network\/olt(?:\/(?:onts|topology))?)\/?$/,requireRole(["super_admin","admin"]),(req,res)=>res.render("admin",{title:brandTitle(req,res,"Enterprise Admin"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
app.get(/^\/admin\/(staff|resellers\/sub-staff)\/?$/,requireRole(["super_admin","admin"]),(req,res)=>res.render("admin",{title:brandTitle(req,res,"Enterprise Admin"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
app.get(/^\/admin\/account\/(dashboard|manage)\/?$/,requireRole(["super_admin","admin"]),(req,res)=>res.render("admin",{title:brandTitle(req,res,"Enterprise Admin"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
app.get(/^\/admin\/vpn(?:\/port-forwarding)?\/?$/,requireRole(["super_admin"]),(req,res)=>res.render("admin",{title:brandTitle(req,res,"Enterprise Admin"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
const renderAdminSettingsPage=(req,res)=>res.render("admin",{title:brandTitle(req,res,"Enterprise Admin"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0});
app.get("/admin/settings",requireRole(["super_admin","tenant_admin"]),(req,res)=>res.redirect(302,"/admin/settings/general"));
app.get("/admin/api-webhooks",requireRole(["super_admin","tenant_admin"]),(req,res)=>res.redirect(302,"/admin/api-webhooks/payment-webhooks"));
app.get(/^\/admin\/api-webhooks\/(payment-webhooks|api-keys|logs)\/?$/,requireRole(["super_admin","tenant_admin"]),renderAdminSettingsPage);
app.get("/admin/settings/automation-call",requireRole(["super_admin"]),saasTenantController.requireRootTenant,automationCallController.renderPage);
app.get("/admin/audit-logs",requireRole(["super_admin","tenant_admin"]),renderAdminSettingsPage);
app.get(/^\/admin\/settings\/(general|brand-identity|billing-expiry|payment-webhooks|sms-alerts|hotspot-portal|webhooks)\/?$/,requireRole(["super_admin","tenant_admin"]),renderAdminSettingsPage);
app.get(/^\/admin\/.*/,requireAdmin,(req,res,next)=>{
  const adminPath=String(req.path||"").replace(/\/+$/,"")||"/admin";
  const customerRoute=adminPath.match(/^\/admin\/customers\/([^/]+)$/);
  const customerSectionSlugs=new Set(["add","all","online","offline","active","expired","expiring-today-yesterday","expiring-next-7-days","new","due"]);
  if(customerRoute&&!customerSectionSlugs.has(decodeURIComponent(customerRoute[1]).toLowerCase())) return next();
  return res.render("admin",{title:brandTitle(req,res,"Enterprise Admin"),dbConnected:db.getStatus().connected,currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0});
});
app.get("/admin/customers/:id",requireRole(["super_admin","tenant_admin","admin","staff"]),loadTenantScope,requireCustomerOwnership,(req,res)=>res.render("customer-profile",{title:"Customer 360",customerId:String(req.tenantCustomer.id),currentRole:req.session.role||(req.session.legacySuperAdmin||!req.session.userId?"super_admin":"staff"),currentAdminUser:req.session.adminUser||"admin",currentAdminId:req.session.userId||0}));
app.get("/dashboard",requireAdmin,(req,res)=>res.redirect("/admin"));
app.get("/hotspot/webhook",requireRole(["super_admin","admin"]),(req,res)=>res.redirect(302,"/admin#hotspot-webhook"));

app.get("/",async (req,res)=>{
  if(req.tenantClassification?.kind==="saas_app"){
    return saasTenantController.renderSaasPricingPage(req,res);
  }
  try{
    const brand = res.locals.brandSettings || {};
    const officeAddress = String(brand.office_address || "");
    const helpline = String(brand.support_phone || "");
    const canonicalUrl = String(res.locals.portalBaseUrl || "").replace(/\/+$/, "");
    const isExcludedPublicPlan=value=>/(expired|ex-|disabled|block|default|vpn)/i.test(String(value??""));
    let packages=[];
    try{
      // SELECT * picks up optional tagline/features columns when present on packages.
      const pkgResult=await db.query("SELECT * FROM packages WHERE tenant_id=$1 AND price>0 ORDER BY price ASC",[Number(req.tenantId)||1]);
      packages=(Array.isArray(pkgResult.rows)?pkgResult.rows:[]).filter(pkg=>{
        const name=String(pkg.plan_name||pkg.profile_name||"").trim();
        return name&&!isExcludedPublicPlan(name)&&Number(pkg.price)>0;
      });
    }catch(dbErr){
      console.warn("[Home Route] DB package query warning:",dbErr.message);
    }
    return res.render("index",{title:brandTitle(req,res),officeAddress,helpline,canonicalUrl,packages,error:null,success:null,currentPath:req.path});
  }catch(err){
    console.error("[CRITICAL] Error rendering public homepage:",err);
    return res.status(500).send("Service is initializing. Please refresh in a moment.");
  }
});

app.get("/new-connection",connectionRequestController.renderNewConnectionPage);
app.get("/about",publicPagesController.renderAbout);
app.get("/coverage",publicPagesController.renderCoverage);
app.get("/contact",publicPagesController.renderContact);
app.get("/privacy",publicPagesController.renderPrivacy);
app.get("/terms",publicPagesController.renderTerms);
app.get("/refund",publicPagesController.renderRefund);
app.get("/packages",publicPagesController.renderPackages);
app.get("/support",publicPagesController.renderSupport);
app.get("/network",publicPagesController.renderNetwork);
app.get("/compliance",publicPagesController.renderCompliance);
app.get("/router",requireRole(["super_admin","tenant_admin"]),(req,res)=>res.render("settings",{title:"Router Settings",page:"router",routerHost:String(process.env.ROUTER_HOST||""),routerPort:Number.parseInt(process.env.ROUTER_PORT||"8728",10)}));
// Resolve the configured webhook path before other POST routes so an admin-selected
// custom endpoint remains usable even when its path overlaps an existing API path.
app.post("/api/pppoe/sync-sessions",require("./controllers/pppoeController").syncSessions);app.use("/api/admin/automation-call",requireAdmin,requireRole(["super_admin"]),saasTenantController.requireRootTenant,automationCallRoutes);app.use("/api/admin/hotspot-portal-settings",requireAdmin,requireRole(["super_admin","tenant_admin","admin"]),require("./routes/hotspotPortalSettingsRoutes"));app.get("/api/public/portal-config",require("./controllers/hotspotPortalSettingsController").publicPortalConfig);app.get("/api/hotspot/public-branding",require("./controllers/hotspotPortalSettingsController").publicBranding);app.get("/api/public/payment/settings",publicPaymentController.paymentSettings);app.post("/api/public/payment/check-bill",rateLimiter.publicPayment,publicPaymentController.checkSubscriber);app.post("/api/public/payment/session",rateLimiter.publicPayment,publicPaymentController.createPaymentSession);app.post("/api/public/payment/confirm",rateLimiter.publicPayment,publicPaymentController.confirmPayment);app.use("/api/resellers",resellerRoutes);app.use("/api/reseller",resellerPortalRoutes);app.use("/api/reseller-portal",resellerPortalRoutes);app.use("/api/saas",require("./routes/saasTenantRoutes"));app.use("/api/pgw",require("./routes/pgwRoutes"));app.post("*",paymentController.dynamicWebhook);app.use("/api/notifications",requireRole(["super_admin","admin"]),require("./routes/notificationRoutes"));app.use("/api/admin/live-logs",requireAdmin,requireRole(["super_admin"]),require("./routes/adminLiveLogsRoutes"));app.use("/api/admin/reseller-finance",requireAdmin,requireRole(["super_admin","tenant_admin","admin"]),resellerFinanceRoutes);app.use("/api/admin/users",requireAdmin,adminUserRoutes);app.use("/api/admin/security",requireAdmin,adminSecurityRoutes);app.use("/api/admin/connection-requests",requireAdmin,require("./routes/connectionRequestRoutes"));app.use("/api/hr",require("./routes/hrRoutes"));app.use("/api/router",requireRole(["super_admin","tenant_admin"]),routerRoutes);app.use("/api/vpn",requireRole(["super_admin"]),require("./routes/vpnRoutes"));app.post("/api/pppoe/check-subscriber",publicPaymentController.checkSubscriber);app.post("/api/pppoe/verify-renewal",publicPaymentController.verifyRenewal);app.use("/api/pppoe",requireRole(["super_admin","admin","staff"]),requireStaffReadOnly,pppoeRoutes);app.use("/api/customer",customerSelfCareRoutes);app.use("/api/hotspot-auth",require("./routes/hotspotAuthRoutes"));app.use("/api/payments-admin",requireRole(["super_admin","admin"]),paymentRoutes);app.use("/api",paymentRoutes);app.use("/api/pops",popRoutes);app.use("/api/zones",require("./routes/zoneRoutes"));app.use("/api/customers",requireRole(["super_admin","admin","staff"]),requireStaffReadOnly,customerRoutes);app.use("/api/billing",requireAdmin,requireRole(["super_admin","admin"]),require("./routes/billingRoutes"));app.use("/api/public",publicRoutes);app.use("/api/packages-admin",requireRole(["super_admin","admin"]),packageRoutes);app.use("/api/packages",requireRole(["super_admin","admin"]),packageRoutes);app.use("/api/ip-pools",requireRole(["super_admin","tenant_admin","admin"]),ipPoolRoutes);app.use("/api/mikrotik/network",requireRole(["super_admin","tenant_admin","admin"]),require("./routes/mikrotikNetworkRoutes"));app.use("/api/mikrotik",requireRole(["super_admin","tenant_admin","admin"]),require("./routes/routerDeviceRoutes"));app.use("/api/devices",requireRole(["super_admin","admin"]),devicesRoutes);app.use("/api/inventory",requireRole(["super_admin","admin","staff"]),requireStaffReadOnly,require("./routes/inventoryRoutes"));app.use("/api/network-map",requireRole(["super_admin","admin","staff"]),requireStaffReadOnly,require("./routes/networkMapRoutes"));app.use("/api/settings",requireRole(["super_admin","tenant_admin"]),settingsRoutes);app.use("/api/settings/brand-assets",requireRole(["super_admin","tenant_admin"]),require("./routes/brandAssetRoutes"));app.use("/api/admin/webhook-settings",requireRole(["super_admin","tenant_admin"]),require("./services/tenantEntitlementService").requireFeature("api"),require("./routes/webhookSettingsRoutes"));app.post("/api/reports/cash-handovers",requireRole(["super_admin","admin","staff"]),require("./controllers/reportController").createCashHandover);app.use("/api/reports",requireRole(["super_admin","admin","staff"]),requireStaffReadOnly,reportRoutes);app.use("/api/accounts",requireRole(["super_admin","tenant_admin","admin"]),require("./routes/glRoutes"));app.post("/api/admin/diagnostics/mikrotik-test",requireRole(["super_admin","tenant_admin"]),require("./controllers/adminDiagnosticsController").mikrotikTest);app.post("/forward",paymentController.webhook);app.use("/api/hotspot",requireRole(["super_admin","tenant_admin","admin","staff"]),requireStaffReadOnly,hotspotRoutes);
app.use("/api/entitlements",require("./routes/entitlementRoutes"));app.use("/api",require("./routes/remoteRouterRoutes"));app.use("/",require("./routes/remoteRouterRoutes"));
app.use("/api/olt",require("./services/tenantEntitlementService").requireFeature("olt"),oltRoutes); // Bare mount: auth is per-route inside the router (collector Bearer token vs admin session).
// Legacy standalone pages retired: /pppoe rendered a non-existent view (500),
// and /transactions + /hotspot were the only consumers of the dead
// layout.ejs/main.js/style.css shell. All three now redirect to their
// canonical Admin SPA routes (guards unchanged).
app.get("/pppoe",requireRole(["super_admin","admin"]),(req,res)=>res.redirect(302,"/admin/customers/all"));app.get("/transactions",requireRole(["super_admin","admin"]),(req,res)=>res.redirect(302,"/admin/payments/all"));app.get("/hotspot",requireRole(["super_admin","tenant_admin","admin"]),(req,res)=>res.redirect(302,"/admin/hotspot/vouchers/manage"));
app.use((req,res)=>res.status(404).send("Not Found"));
// Global error handler (must stay last): JSON for API paths instead of
// Express's default HTML 500; no stack traces in responses.
app.use((err,req,res,next)=>{
 const status=Number(err?.statusCode||err?.status)||500;
 console.error("[Server] Unhandled error",req.method,req.originalUrl,err);
 if(res.headersSent)return next(err);
 const message=status>=500?"Internal server error.":String(err?.message||"Request failed.");
 if(String(req.path||"").startsWith("/api/"))return res.status(status).json({success:false,message});
 return res.status(status).type("text/plain").send(message);
});
const httpServer=http.createServer(app);
const { Server: SocketIOServer }=require("socket.io");
// pingInterval 15s matches the FAZ Care app heartbeat/OkHttp ping so a
// mobile-data NAT drop is detected and reconnected quickly instead of
// surfacing as a dead session on page reload. maxHttpBufferSize must
// fit one tunnel response (router asset as base64 in a single packet):
// the old 1e6 cap silently killed the socket on assets over ~750KB,
// which looked like a session timeout / half-loaded router page.
const io=new SocketIOServer(httpServer,{serveClient:true,transports:["websocket","polling"],pingInterval:15000,pingTimeout:20000,maxHttpBufferSize:16e6});
androidGateway.attach(io,sessionMiddleware);
require("./services/remoteTunnelService").attach(io);
httpServer.listen(PORT,()=>{
  console.log("FAZ NETWORK Server running on port "+PORT);
  console.log("[Android Gateway] Socket.IO namespaces ready; device token "+(androidGateway.status().configured?"configured":"not configured"));
  if (deploymentInfo) {
    console.log("[DEPLOY] ========================================================");
    console.log("[DEPLOY] 🚀 DEPLOY LIVE: commit "+deploymentInfo.commitHash+" - \""+deploymentInfo.commitMessage+"\"");
    console.log("[DEPLOY] Deployed at: "+deploymentInfo.deployedAt+" (Asia/Dhaka)");
    console.log("[DEPLOY] Node/PM2 process restarted successfully");
    console.log("[DEPLOY] ========================================================");
  }
});
let shutdownStarted=false;
async function shutdown(signal){
  if(shutdownStarted)return;
  shutdownStarted=true;
  console.info("[Shutdown] Received "+signal+"; stopping background workers and HTTP server.");
  try{await require("./services/emailWorker").stopEmailWorker();}
  catch(error){console.error("[Shutdown] Email worker shutdown failed:",error.message);}
  io.close(async()=>{
    try{await db.getPool().end();}
    catch(dbError){console.error("[Shutdown] PostgreSQL pool shutdown failed:",dbError.message);}
    process.exitCode=0;
  });
  setTimeout(()=>{console.error("[Shutdown] Graceful shutdown timed out.");process.exit(1);},15000).unref();
}
process.on("SIGTERM",()=>{shutdown("SIGTERM").catch(error=>console.error("[Shutdown] Unexpected SIGTERM handler error:",error.message));});
process.on("SIGINT",()=>{shutdown("SIGINT").catch(error=>console.error("[Shutdown] Unexpected SIGINT handler error:",error.message));});
// Boot: ALL background jobs start exactly once via startAllJobs(), whether
// DB schema init succeeds, is skipped, or fails. Previously the failure
// path started only a subset, so a transient DB error silently disabled
// VPN/tenant/backup/discovery/auto-heal/reconciliation jobs until redeploy.
// Init is retried with backoff; if it still fails, jobs start anyway and
// init keeps retrying in the background (jobs tolerate missing tables via
// their own error handling and will succeed once schema is ready).
let allJobsStarted=false;
function startAllJobs(initResult){
  if(allJobsStarted)return;
  allJobsStarted=true;
  // Email worker stays skipped when schema init was skipped (no outbox
  // table guarantee); on init FAILURE it starts as before, since the
  // tables normally already exist from previous deploys.
  if(initResult?.skipped)console.warn("[EmailWorker] Not started because database schema initialization was skipped.");
  else require("./services/emailWorker").startEmailWorker();
  require("./controllers/broadcastController").resumePendingBroadcasts();
  startBillingCron();
  startUsageCollector();
  require("./jobs/fupEvaluator").startFupEvaluator();
  require("./jobs/hotspotUsageCollector").startHotspotUsageCollector();
  require("./jobs/vpnExpirationCron").startVpnExpirationCron();
  require("./jobs/tenantExpirationCron").startTenantExpirationCron();
  require("./jobs/tenantUsageMetering").startTenantUsageMetering();
  require("./jobs/routerBackupCron").startRouterBackupCron();
  startNetworkDiscovery();
  require("./services/routerStatusProber").startRouterStatusProber();
  let profileScriptSyncDone=false,profileScriptSyncRunning=false;
  const runStartupProfileScriptSync=async()=>{
    if(profileScriptSyncDone||profileScriptSyncRunning)return;
    profileScriptSyncRunning=true;
    try{
      const summary=await syncHotspotProfileScripts();
      const failedCount=Number(summary?.failed||0);
      if(failedCount===0){
        profileScriptSyncDone=true;
        if(profileScriptSyncRetryTimer){clearInterval(profileScriptSyncRetryTimer);profileScriptSyncRetryTimer=null;}
      }else{
        console.warn("[HOTSPOT PROFILE SYNC] Partial sync ("+failedCount+" failure(s)); will retry periodically.");
      }
    }catch(e){
      console.warn("[HOTSPOT PROFILE SYNC] Sync failed (router may be offline); will retry periodically:",e.message);
    }finally{
      profileScriptSyncRunning=false;
    }
  };
  let profileScriptSyncRetryTimer=setInterval(()=>{if(!profileScriptSyncDone)void runStartupProfileScriptSync();},15*60*1000);
  if(typeof profileScriptSyncRetryTimer.unref==="function")profileScriptSyncRetryTimer.unref();
  void runStartupProfileScriptSync();
  startHotspotAutoHeal();
  startHotspotExpirationCleanup();
  startHotspotRetentionCleanup();
  require("./jobs/hotspotRenewalReconciliation").start();
  require("./jobs/notificationHistoryCleanup").startNotificationHistoryCleanup();
  require("./jobs/rawSmsInboxCleanup").startRawSmsInboxCleanup();
  require("./jobs/dailyOwnerDigest").startDailyOwnerDigest();
  require("./jobs/customerStatusSnapshot").startCustomerStatusSnapshot();
  require("./jobs/remoteSessionCleanup").start();
  require("./jobs/routerTempForwardCleanup").startRouterTempForwardCleanup();
  require("./jobs/oltBackgroundSync").startOltBackgroundSync();
  // WhatsApp restore has its own bounded PostgreSQL retry policy.
  // (Skipped on the PC: only Render autostarts the WhatsApp socket.)
  if(WHATSAPP_AUTOSTART)require("./services/whatsappService").restoreSession().catch(e=>console.warn("[WhatsApp] Startup restore skipped:",e.message));
}
async function initializeDatabaseWithRetry(){
  const delaysMs=[5000,10000,20000,40000,60000];
  for(let attempt=0;;attempt++){
    try{
      const initResult=await initializeDatabase();
      startAllJobs(initResult);
      return;
    }catch(e){
      console.error("[Database] Startup initialization failed (attempt "+(attempt+1)+"):",e.message);
      if(attempt<delaysMs.length){
        await new Promise(resolve=>setTimeout(resolve,delaysMs[attempt]));
        continue;
      }
      // Give up blocking boot: start every job now, keep retrying init
      // every 60s in the background until it succeeds.
      startAllJobs(null);
      const retryTimer=setInterval(async()=>{
        try{
          await initializeDatabase();
          console.log("[Database] Background schema initialization succeeded.");
          clearInterval(retryTimer);
        }catch(retryError){
          console.error("[Database] Background schema initialization retry failed:",retryError.message);
        }
      },60000);
      if(retryTimer.unref)retryTimer.unref();
      return;
    }
  }
}
initializeDatabaseWithRetry();
module.exports=app;
