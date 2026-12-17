const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");
test("no early FUP notice before limit",()=>{const s=fs.readFileSync("services/fupService.js","utf8");assert.match(s,/warnOnly && pct >= warnPercent/);assert.ok(!s.includes("warnOnly || pct < 100"));});
