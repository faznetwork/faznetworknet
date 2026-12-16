"use strict";
const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");
test("reports stage2",()=>{
  const c=fs.readFileSync("controllers/reportController.js","utf8");
  assert.match(c,/t\.matched_username IS NOT NULL/);
  assert.ok(!c.includes("OR t.matched_username IS NULL"));
  assert.match(c,/CEIL\(GREATEST\(1/); assert.match(c,/Asia\/Dhaka/);
  assert.ok(!/LIMIT (2000|3000|1000)/.test(c.split("async function ipdr")[0]));
  assert.match(c,/c\.tenant_id=\$1/); assert.match(c,/t\.tenant_id=\$1/);
  const a=fs.readFileSync("views/admin.ejs","utf8");
  assert.equal((a.match(/hotspot_captive_portal/g)||[]).length,1);
  assert.ok(a.indexOf("hotspot_captive_portal")<a.indexOf("menu_reports"));
  assert.match(fs.readFileSync("server.js","utf8"),/app\.get\("\/admin\/reports\/usage"/);
});
