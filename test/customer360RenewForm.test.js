const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const s=fs.readFileSync("views/customer-profile.ejs","utf8");
test("360 renew form shows inline error, no silent confirm",()=>{assert.match(s,/id="renewError"/);assert.ok(!s.includes("confirm('Confirm exact payment"));});
