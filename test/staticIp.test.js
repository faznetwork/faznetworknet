const test=require("node:test");const assert=require("node:assert/strict");const c=require("../controllers/customerController");
test("ipv4 validation",()=>{assert.ok(c.isIpv4("10.0.0.5"));assert.ok(!c.isIpv4("999.1.1.1"));assert.ok(!c.isIpv4("pool1"));});
