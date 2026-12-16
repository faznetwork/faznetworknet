"use strict";
const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");
test("portal tabs, ids, mikrotik form, toggles preserved",()=>{
  const s=fs.readFileSync("views/portal.ejs","utf8");
  for(const t of ["প্যাকেজ কিনুন","লগইন / রিকানেক্ট","ভাউচার / QR","panel-buy","panel-existing","panel-voucher","portal-error"])assert.ok(s.includes(t),t);
  for(const id of ["portal-mikrotik-login","portal-mt-user","portal-packages","verify-form","existing-phone","voucher-pin","claim-code","portal-pgw-pay-btn","status-pill","banner-area","custom-html-area"])assert.ok(s.includes('id="'+id+'"'),id);
  for(const api of ["/api/hotspot-auth/activate","/api/verify-trx","/api/hotspot-auth/claim-voucher","/api/pgw/initiate","link-login-only"])assert.ok(s.includes(api),api);
  assert.ok(s.indexOf('id="panel-buy"')<s.indexOf('class="promo"'),"buy tab before slideshow");
  assert.match(s,/Fast Fiber Wi-Fi/);assert.match(s,/Instant bKash\/Nagad Activation/);
});
