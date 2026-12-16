"use strict";
const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");
test("GL date filter, tenant, channel, Dhaka",async()=>{
  const s=fs.readFileSync("services/glService.js","utf8");
  assert.match(s,/SUM\(l\.debit_cents\) FILTER \(WHERE e\.id IS NOT NULL\)/);
  assert.match(s,/GL_TENANT_REQUIRED/); assert.match(s,/Asia\/Dhaka/); assert.match(s,/"1020", "Bank"/);
  const gl=require("../services/glService");
  await assert.rejects(()=>gl.postEntry(async()=>({rows:[]}),{lines:[{code:"1000",debitCents:100},{code:"4000",creditCents:100}]}),/tenant_id/);
  const rc=fs.readFileSync("controllers/reportController.js","utf8");
  assert.match(rc,/WHERE id=\$7 AND tenant_id=\$8/); assert.match(rc,/DELETE FROM expenses WHERE id=\$1 AND tenant_id=\$2/);
});
