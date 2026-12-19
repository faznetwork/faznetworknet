const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');
test('cf challenge detection + loop-safe reload wired',()=>{
 const h=fs.readFileSync('public/js/cf-challenge.js','utf8');
 assert.match(h,/challenges\\.cloudflare\\.com/);assert.match(h,/60000/);
 for(const f of ['public/js/admin-app-early.js','public/js/saas-billing.js','public/js/reseller-workspace.js'])
  assert.match(fs.readFileSync(f,'utf8'),/isCloudflareChallenge/);
});
