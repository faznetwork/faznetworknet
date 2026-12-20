const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');
test('zone canvas toggle, bezier, collapse, visual-only drag',()=>{
 const js=fs.readFileSync('public/js/zone-canvas.js','utf8');
 assert.match(js,/C /);assert.match(js,/data-collapse/);assert.match(js,/localStorage/);
 assert.doesNotMatch(js,/re-parent|transfer/i);
 const pop=fs.readFileSync('public/js/pop-reseller-admin.js','utf8');
 assert.match(pop,/List View/);assert.match(pop,/Canvas View/);
});
