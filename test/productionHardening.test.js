const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const read=p=>fs.readFileSync(p,"utf8");
test("no silent tenant fallback in public controllers",()=>{for(const f of ["controllers/publicPagesController.js","controllers/connectionRequestController.js","controllers/saasTenantController.js"])assert.ok(!read(f).includes("|| 1"),f);});
test("automation call routes explicit role guard",()=>assert.match(read("routes/automationCallRoutes.js"),/requireRole\(\['super_admin', 'tenant_admin'\]\)/));
test("cron advisory locks present",()=>{for(const f of ["jobs/hotspotAutoHeal.js","jobs/networkDiscovery.js","jobs/routerBackupCron.js"])assert.match(read(f),/pg_try_advisory_lock/,f);});
