"use strict";
const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");
test("hotspot counting: unused scratch never subscribers/sales, tenant explicit",()=>{
  const c=fs.readFileSync("controllers/hotspotController.js","utf8");
  assert.match(c,/status='unused' AND subscriber_type='scratch_voucher'/);
  assert.match(c,/FROM hotspot_vouchers WHERE tenant_id=\$1/);
  assert.ok(!c.includes("LIMIT 2000"),"no 2000 cap");
  assert.match(c,/filter==="subscribers"/);
  assert.ok(!c.includes("!row.is_online&&row.db_status"),"active includes online");
  assert.match(c,/seenMac/,"dedupe by MAC");
  const gen=fs.readFileSync("services/hotspotVoucherGenerator.js","utf8");
  assert.ok(!/recordHotspotVoucherSale|INSERT INTO transactions/.test(gen),"generate logs no sale");
  const auth=fs.readFileSync("controllers/hotspotAuthController.js","utf8");
  assert.match(auth,/recordHotspotVoucherSale/,"sale at claim");
});
test("expiry lifecycle + sidebar consolidation",()=>{
  const job=fs.readFileSync("jobs/hotspotExpirationCleanup.js","utf8");
  assert.match(job,/status='expired'/);
  for(const f of ["views/admin.ejs","views/partials/admin-shell-open.ejs"]){
    const s=fs.readFileSync(f,"utf8");
    for(const label of ["All Hotspot Users","Active Sessions","Profiles &amp; Packages","Server Profiles","Generate &amp; Print","Vouchers &amp; Cleanup","Hotspot Captive Portal"])assert.ok(s.includes(label),f+" "+label);
    assert.ok(!s.includes("/admin/hotspot/add-user"),f);
    assert.ok(!s.includes("/admin/hotspot/sales"),f);
    assert.ok(!s.includes("/admin/reports/hotspot-revenue"),f);
  }
});
