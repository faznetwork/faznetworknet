const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const read=p=>fs.readFileSync(p,"utf8");
test("duplicate tax section removed from settings",()=>{const s=read("views/admin.ejs");assert.ok(!s.includes("taxSettingsMount"));assert.ok(!s.includes("tax-settings.js"));});
test("shared save helper exists",()=>assert.match(read("public/js/accounts.js"),/withSaveButtonState/));
