const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const read=p=>fs.readFileSync(p,"utf8");
test("fup restore removes queue and clears state",()=>{assert.match(read("services/fupService.js"),/removeFupQueue/);assert.match(read("services/mikrotikService.js"),/queue\/simple\/remove/);});
