"use strict";
const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");
test("favicon never 410",()=>{
  const s=fs.readFileSync("server.js","utf8");
  assert.match(s,/app\.get\("\/favicon\.ico"/);
  assert.match(s,/Cache-Control","public, max-age=86400"/);
  assert.ok(!/favicon[\s\S]{0,400}410/.test(s));
});
