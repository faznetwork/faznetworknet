const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');
test('support phase2 diagnosis + field update',()=>{
 const c=fs.readFileSync('controllers/adminSecurityController.js','utf8');
 assert.match(c,/ticketDiagnosis/);assert.match(c,/Telemetry Unavailable/);assert.match(c,/fieldUpdate/);assert.match(c,/Not assigned to you/);
 const r=fs.readFileSync('routes/adminSecurityRoutes.js','utf8');
 assert.match(r,/diagnosis/);assert.match(r,/field-update/);
});
