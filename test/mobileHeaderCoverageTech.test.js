"use strict";
const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");
test("mobile header drawer, coverage map, geo errors, technicians",()=>{
  const h=fs.readFileSync("views/partials/public-header.ejs","utf8");
  assert.match(h,/max-width:768px/);assert.match(h,/mobile-drawer-only/);
  assert.match(h,/#landingCtas \.online-payment-cta/);
  const c=fs.readFileSync("views/coverage.ejs","utf8");
  assert.match(c,/covMap/);assert.match(c,/Choose Package/);
  assert.match(c,/enableHighAccuracy:true,timeout:12000,maximumAge:0/);
  assert.match(c,/PERMISSION|permission is blocked/);
  const n=fs.readFileSync("views/new-connection.ejs","utf8");
  assert.match(n,/enableHighAccuracy:true,timeout:12000,maximumAge:0/);
  assert.match(fs.readFileSync("db/schema.sql","utf8"),/hr_employees ADD COLUMN IF NOT EXISTS is_technician/);
  assert.match(fs.readFileSync("services/dispatchService.js","utf8"),/is_technician=TRUE/);
  assert.match(fs.readFileSync("public/js/admin-app.js","utf8"),/hrEmployeeTechnician/);
});
