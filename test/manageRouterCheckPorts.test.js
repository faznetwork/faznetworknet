const test=require('node:test');const assert=require('node:assert');const fs=require('fs');
const routes=fs.readFileSync('routes/remoteRouterRoutes.js','utf8');
const js=fs.readFileSync('public/js/manage-customer-router.js','utf8');
test('check-ports admin tenant max8',()=>{assert.match(routes,/check-ports', adminOnly/);assert.match(routes,/ids\.length > 8/);assert.match(routes,/c\.tenant_id=\$1/);});
test('frontend batches of 5 anti-stuck',()=>{assert.match(js,/i \+= 5/);assert.match(js,/checkGen/);assert.match(js,/finally/);});
