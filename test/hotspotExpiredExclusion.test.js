const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const read=p=>fs.readFileSync(p,"utf8");
test("all hotspot users excludes expired immediately",()=>{const s=read("controllers/hotspotController.js");assert.match(s,/user\.status!=="expired"&&user\.status!=="archived"/);});
test("vouchers sidebar opens All Vouchers",()=>{for(const f of ["views/admin.ejs","views/partials/admin-shell-open.ejs"])assert.ok(read(f).includes('href="/admin/hotspot/vouchers/manage"'),f);});
