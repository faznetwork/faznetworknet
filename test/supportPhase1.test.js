const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');
test('support phase1 tenant isolation + sidebar',()=>{
 const d=fs.readFileSync('services/dispatchService.js','utf8');
 assert.doesNotMatch(d,/tenantId = 1|\|\| 1/);assert.match(d,/TENANT_CONTEXT_REQUIRED/);assert.match(d,/prev\.dispatch_status!==status/);
 const sb=fs.readFileSync('views/partials/admin-shell-open.ejs','utf8');
 assert.match(sb,/Support Desk/);assert.match(sb,/Network Incidents/);assert.match(sb,/Service Requests/);
 assert.doesNotMatch(sb,/Software Support Tickets/);
});
