'use strict';
process.env.SESSION_SECRET=process.env.SESSION_SECRET||'test-session-secret';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const totp=require('../services/totpService');
const auditSvc=require('../services/auditService');
test('RFC4226/6238 vectors',()=>{
  const key=Buffer.from('12345678901234567890');
  assert.equal(totp.hotp(key,0,8),'84755224');
  assert.equal(totp.hotp(key,1,8),'94287082');
  // RFC6238 SHA1 T=59s -> 94287082 (8 digits)
  assert.equal(totp.totp(totp.base32Encode(key),59000,8),'94287082');
  assert.equal(totp.base32Decode(totp.base32Encode(key)).toString(),'12345678901234567890');
});
test('verify window, replay step, backup single-use',async()=>{
  const secret=totp.generateSecret();const now=Date.now();const code=totp.totp(secret,now);
  assert.ok(totp.verifyTotp(secret,code,now)>=0);assert.equal(totp.verifyTotp(secret,'000000',now)===-1||code==='000000',true);
  const codes=totp.generateBackupCodes(3);
  const user={id:7,totp_enabled:true,totp_secret_encrypted:totp.encryptSecret(secret),totp_backup_code_hashes:codes.map(totp.hashBackupCode),totp_last_used_step:null};
  const queries=[];const query=async(sql,params)=>{queries.push([sql,params]);return{rows:[]};};
  const first=await totp.verifyUserCode(user,code,{query,nowMs:now});assert.equal(first.ok,true);
  user.totp_last_used_step=queries[0][1][0];
  const replay=await totp.verifyUserCode(user,code,{query,nowMs:now});assert.equal(replay.ok,false);assert.equal(replay.reason,'replay');
  const backup=await totp.verifyUserCode(user,codes[0],{query,nowMs:now});assert.equal(backup.ok,true);assert.equal(backup.remaining,2);
  // consumed: hashes updated in DB write exclude used code
  assert.ok(!JSON.parse(queries.at(-1)[1][0]).includes(totp.hashBackupCode(codes[0])));
  assert.equal(totp.decryptSecret(user.totp_secret_encrypted),secret);
  assert.match(totp.otpauthUri({secret,account:'a@b.c',issuer:'FAZ'}),/^otpauth:\/\/totp\//);
  assert.equal(totp.normalizePolicy('mandatory'),'mandatory');assert.equal(totp.normalizePolicy('x'),'optional');
});
test('audit helper shape, redaction, filters, csv',async()=>{
  const req={session:{userId:3,adminUser:'rabbi',role:'super_admin',tenantId:2},headers:{},ip:'1.2.3.4'};
  let captured;const ok=await auditSvc.audit(req,{action:'wallet_adjust',resourceType:'customer',resourceId:9,before:{balance:10,password:'x'},after:{balance:20}},{query:async(sql,params)=>{captured={sql,params};return{rows:[]};}});
  assert.equal(ok,true);assert.match(captured.sql,/INSERT INTO admin_audit_logs\(tenant_id/);
  assert.equal(captured.params[0],2);assert.equal(JSON.parse(captured.params[7]).password,'[redacted]');
  const f=auditSvc.parseAuditFilters({page:3,pageSize:500,actor:'rab',action:'wallet',resourceType:'customer',from:'2026-01-01'});
  assert.equal(f.pageSize,200);assert.equal(f.offset,400);assert.equal(f.where.length,4);
  const csv=auditSvc.auditRowsToCsv([{id:1,action:'a,"b"',details:{x:1}}]);assert.match(csv,/id,created_at/);assert.match(csv,/"a,""b""/);
  const {resourceFromPath}=require('../middleware/auditMutations');
  assert.deepEqual(resourceFromPath('/api/customers/9/wallet/adjust'),{resourceType:'customers',resourceId:'9',action:'customers_9_wallet_adjust'});
});
test('wiring: login 2FA, step-up routes, viewer pagination, i18n parity',()=>{
  const read=p=>fs.readFileSync(path.join(__dirname,'..',p),'utf8');
  assert.match(read('controllers/rbacAuthController.js'),/pendingTotpUserId/);
  assert.match(read('server.js'),/login\/verify-2fa/);
  assert.match(read('routes/saasTenantRoutes.js'),/delete\("\/tenants\/:id", requireStepUp/);
  assert.match(read('routes/customerRoutes.js'),/wallet\/adjust'.*requireStepUp/);
  assert.match(read('controllers/adminSecurityController.js'),/totalPages/);
  assert.doesNotMatch(read('controllers/adminSecurityController.js'),/Math\.min\(200,Math\.max\(1,Number\(req\.query\.limit\)/);
  assert.match(read('db/schema.sql'),/totp_secret_encrypted/);
  assert.match(read('db/init.js'),/syncTotpAuditColumns/);
  const en=JSON.parse(read('public/locales/en.json')),bn=JSON.parse(read('public/locales/bn.json'));
  assert.deepEqual(Object.keys(en).sort(),Object.keys(bn).sort());
  assert.ok(en.totp_title&&bn.totp_title&&en.audit_export_csv&&bn.audit_export_csv);
});
