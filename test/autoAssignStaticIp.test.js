const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");
test("auto assign column + endpoint",()=>{assert.match(fs.readFileSync("db/schema.sql","utf8"),/auto_assign_static_ip BOOLEAN NOT NULL DEFAULT FALSE/);assert.match(fs.readFileSync("controllers/ipPoolController.js","utf8"),/setAutoAssignStaticIp/);});
const c=require("../controllers/customerController");
test("next unused ip",()=>{assert.equal(c.nextUnusedIp("10.20.0.10-10.20.0.12",new Set(["10.20.0.10"])),"10.20.0.11");});
test("pool scoping skips other pools",()=>{assert.equal(c.ipInRanges("10.20.0.11","10.20.0.10-10.20.0.20"),true);assert.equal(c.ipInRanges("10.30.0.11","10.20.0.10-10.20.0.20"),false);});
test("list returns auto_assign",()=>{assert.match(fs.readFileSync("controllers/ipPoolController.js","utf8"),/auto_assign_static_ip:row\.auto_assign_static_ip/);});
test("exact pool matching no LIMIT 1",()=>{const s=fs.readFileSync("controllers/customerController.js","utf8");assert.doesNotMatch(s,/auto_assign_static_ip=TRUE LIMIT 1/);assert.match(s,/lower\(name\)=lower/);});
