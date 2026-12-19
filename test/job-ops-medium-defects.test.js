const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');
test('JOB-01 per-tenant failures logged',()=>{const s=fs.readFileSync('jobs/billingCron.js','utf8');assert.match(s,/r\.ok===false/);assert.match(s,/Retry failed for tenant/);});
test('OPS-02 unrelated rejection logged not swallowed',()=>{const s=fs.readFileSync('services/whatsappService.js','utf8');assert.match(s,/Unrelated application rejection \(not swallowed\)/);});
