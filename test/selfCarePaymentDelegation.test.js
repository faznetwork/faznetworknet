"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");

test("self-care PPPoE TrxID renewal delegates to the guarded manual-match path after identity and amount checks",()=>{
 const source=fs.readFileSync(path.join(__dirname,"../controllers/customerSelfCareController.js"),"utf8");
 const renew=source.slice(source.indexOf("async function renew(req,res)"),source.indexOf("\nmodule.exports="));
 assert.match(renew,/rawSms\.findByTrxId\(db\.query,trx\)/);
 assert.match(renew,/if\(sms\.claimed_at\)return res\.status\(409\)/);
 assert.match(renew,/referenceMatches/);
 assert.match(renew,/Math\.round\(Number\(tx\.amount\)\*100\)!==Math\.round\(expected\*100\)/);
 assert.match(renew,/return require\("\.\/paymentController"\)\.manualMatch\(req,res\)/);
});

test("manual PPPoE match uses a conditional atomic claim and preserves partial provisioning for reconciliation",()=>{
 const source=fs.readFileSync(path.join(__dirname,"../controllers/paymentController.js"),"utf8");
 const start=source.indexOf("async function manualMatch(req,res)");
 const end=source.indexOf("\nasync function forceProvisionHotspot",start);
 const handler=source.slice(start,end);
 const settle=source.slice(source.indexOf("async function settlePppoe("),source.indexOf("async function persistCustomerRenewal("));
 assert.match(handler,/await settlePppoe\(customer,tx,/);
 assert.match(settle,/db\.withTransaction[\s\S]*if \(!await rawSms\.claimSms\(client\.query,claim\)\) throw [^\n]*statusCode:409/);
 assert.match(handler,/errorResponse\(res,e,e\.statusCode\|\|500\)/);
 assert.match(require("node:fs").readFileSync(require.resolve("../services/rawSmsInbox"),"utf8"),/WHERE id=\$3 AND claimed_at IS NULL RETURNING/);
 assert.match(settle,/status='PAID'[\s\S]*await provisioning\.attempt\(customer\.id,token\)[\s\S]*provisioningPending:!synced/);
 assert.match(source,/pending_pgw_sync=\$7,pgw_retry_at=NOW\(\)/);
 assert.match(handler,/renewal\.provisioningPending/);
 const provision=fs.readFileSync(require.resolve("../services/pgwProvisioning"),"utf8");
 assert.match(provision,/await renewal\.applyRouterRenewal[\s\S]*pending_pgw_sync=NULL[^"]*pending_pgw_sync=\$3/);
 assert.match(provision,/pending_pgw_sync IS NOT NULL AND pgw_retry_at<=NOW\(\)/);
});
