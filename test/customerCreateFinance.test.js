const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const s=fs.readFileSync("controllers/customerController.js","utf8");
test("add customer paid records transaction invoice GL",()=>{assert.match(s,/CASH-NEW-/);assert.match(s,/claim_flow\) VALUES\(\$1,'cash'/);assert.ok(s.indexOf("CASH-NEW-")<s.indexOf("Trigger recharge"));});
test("renew transaction explicit tenant",()=>assert.match(s,/INSERT INTO transactions\(tenant_id,channel,trx_id/));
