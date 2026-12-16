"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const db=require("../db");
const mikrotik=require("../services/mikrotikService");
const controller=require("../controllers/paymentController");
const notifications=require("../services/notificationDispatcher");

function responseRecorder(){return {statusCode:200,body:null,status(code){this.statusCode=code;return this;},json(body){this.body=body;return this;}};}
// The claimable record is the raw-SMS inbox row, not a transactions row.
function transaction(){return {id:77,trx_id:"TX-MANUAL-77",channel:"bkash",sender_phone:"01712345678",amount:10,reference_user:null,service_type:null,raw_sms:"sms",claimed_at:null,claimed_by:null,claim_flow:null,transaction_id:null};}
function metadata(){return {"1-Hour":{id:"pkg-1-hour",profile_id:"pkg-1-hour",price:10,validityValue:1,validityUnit:"hours",validityLabel:"1 Hour",limitBytesTotal:0}};}

test("manual Hotspot assignment atomically claims transaction, stages phone voucher, and notifies",async()=>{
 const oldQuery=db.query,oldTransaction=db.withTransaction,oldProfiles=mikrotik.getHotspotProfiles,oldDispatch=notifications.dispatchNotification;
 const seen={claimSql:"",claimParams:[],voucherSql:"",voucherParams:[],associationParams:[],finalSql:"",notices:[],routerWrites:0};
 try{
  db.query=async(sql,params=[])=>{
   if(sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))"))return {rows:[transaction()]};
   if(sql.startsWith("SELECT * FROM transactions WHERE UPPER(TRIM(trx_id))"))return {rows:[]};
   if(sql.includes("key='hotspot_profile_metadata'"))return {rows:[{value:JSON.stringify(metadata())}]};
   if(sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()")){seen.claimSql=sql;seen.claimParams=params;return {rows:[{id:77}]};}
   if(sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NULL"))return {rows:[{id:77}]};
   throw new Error("Unexpected database query: "+sql);
  };
  db.withTransaction=async callback=>callback({query:async(sql,params=[])=>{
   if(sql.startsWith("SELECT pg_advisory_xact_lock"))return {rows:[]};
   if(sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user,sale_type)"))return {rows:[{id:702}]};
   if(sql.startsWith("UPDATE mfs_sms_inbox SET transaction_id=$1"))return {rows:[{id:77}]};
   if(sql.startsWith("SELECT * FROM hotspot_vouchers"))return {rows:[]};
   if(sql.startsWith("INSERT INTO hotspot_vouchers")){seen.voucherSql=sql;seen.voucherParams=params;return {rows:[{id:31,username:params[0],profile:params[2],profile_id:params[9],validity:params[3],price:params[4],status:"pending_claim",phone:params[6],mac_address:params[10]}]};}
   if(sql.startsWith("INSERT INTO hotspot_voucher_payments")){seen.associationParams=params;return {rows:[]};}
   if(sql.startsWith("UPDATE transactions SET status='processed'")){seen.finalSql=sql;return {rows:[{id:702}]};}
   throw new Error("Unexpected transactional query: "+sql);
  }});
  mikrotik.getHotspotProfiles=async()=>[{name:"1-Hour",sharedUsers:"1",sessionTimeout:"1h",raw:{}}];
  notifications.dispatchNotification=payload=>{seen.notices.push(payload);};
  const res=responseRecorder();
  await controller.manualMatch({body:{trxId:"TX-MANUAL-77",service_type:"hotspot",phone:"01712345678",package_id:"pkg-1-hour"},session:{userId:9}},res);
  assert.equal(res.statusCode,200);
  assert.equal(res.body.success,true);
  assert.equal(res.body.service_type,"hotspot");
  assert.equal(res.body.pending_activation,true);
  assert.match(seen.claimSql,/UPDATE mfs_sms_inbox SET claimed_at=NOW\(\), claimed_by=\$1, claim_flow=\$2 WHERE id=\$3 AND claimed_at IS NULL/);
  assert.equal(seen.claimParams[1],"manual_hotspot");
  assert.equal(seen.claimParams[2],77);
  assert.match(seen.voucherSql,/VALUES.*'pending_claim'/);
  assert.equal(seen.voucherParams[2],"1-Hour");
  assert.equal(seen.voucherParams[4],10);
  assert.equal(seen.voucherParams[6],"01712345678");
  assert.equal(seen.voucherParams[10],null,"manual assignment does not invent a device MAC");
  assert.equal(seen.voucherParams[11],702,"manual assignment links the voucher to the verified transactions row");
  assert.equal(seen.associationParams[0],702,"manual assignment persists the durable payment association");
  assert.match(seen.finalSql,/status='processed'/);
  assert.equal(seen.notices.length,2);
  assert.equal(seen.routerWrites,0);
 }finally{
  db.query=oldQuery;db.withTransaction=oldTransaction;mikrotik.getHotspotProfiles=oldProfiles;notifications.dispatchNotification=oldDispatch;
 }
});

test("manual Hotspot assignment rejects a package whose price differs from the transaction",async()=>{
 const oldQuery=db.query,oldProfiles=mikrotik.getHotspotProfiles;
 let claimed=false;
 try{
  db.query=async(sql)=>{
   if(sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))"))return {rows:[transaction()]};
   if(sql.startsWith("SELECT * FROM transactions WHERE UPPER(TRIM(trx_id))"))return {rows:[]};
   if(sql.includes("key='hotspot_profile_metadata'"))return {rows:[{value:JSON.stringify({"1-Hour":{...metadata()["1-Hour"],price:15}})}]};
   if(sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()")){claimed=true;return {rows:[{id:77}]};}
   throw new Error("Unexpected query: "+sql);
  };
  mikrotik.getHotspotProfiles=async()=>[{name:"1-Hour",sharedUsers:"1",sessionTimeout:"1h",raw:{}}];
  const res=responseRecorder();
  await controller.manualMatch({body:{trxId:"TX-MANUAL-77",service_type:"hotspot",phone:"01712345678",package_id:"pkg-1-hour",amount:15}},res);
  assert.equal(res.statusCode,400);
  assert.equal(res.body.success,false);
  assert.equal(claimed,false,"price validation must occur before claiming the transaction");
 }finally{db.query=oldQuery;mikrotik.getHotspotProfiles=oldProfiles;}
});

test("manual match modal exposes PPPoE and Hotspot fields and sends service_type",()=>{
 const fs=require("node:fs");
 const source=(fs.readFileSync(require("node:path").join(__dirname,"../views/admin.ejs"),"utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
 assert.match(source,/manualMatchTypePppoe/);
 assert.match(source,/manualMatchTypeHotspot/);
 assert.match(source,/manualMatchPhone/);
 assert.match(source,/manualMatchPackage/);
 assert.match(source,/service_type: serviceType/);
 assert.match(source,/\/api\/hotspot\/profiles/);
});

test("manual PPPoE match normalizes Date expiry before renewal validation and RouterOS update",async()=>{
 const oldQuery=db.query,oldTransaction=db.withTransaction,oldUpdate=mikrotik.updateSecret,oldKick=mikrotik.kickActiveUser,oldDispatchNow=notifications.dispatchNow,oldDispatch=notifications.dispatchNotification;
 const customer={id:9,username:"10006",full_name:"Test Customer",phone:"01712345678",package_name:"Pack 525",plan_name:"Pack 525",price:10,duration_months:1,profile_name:"default",pool_name:"pool1",password:"test-password",expiration_date:new Date("2030-10-25T00:00:00.000Z"),expiry_date:"2030-10-25T00:00:00.000Z"};
 const seen={updates:[],router:0};
 try{
  db.query=async(sql,params=[])=>{
   if(sql.includes("FROM mfs_sms_inbox WHERE UPPER(TRIM(trx_id))"))return {rows:[transaction()]};
   if(sql.startsWith("SELECT * FROM transactions WHERE UPPER(TRIM(trx_id))"))return {rows:[]};
   if(sql.startsWith("SELECT username FROM (SELECT username FROM pppoe_users"))return {rows:[{username:"10006"}]};
   if(sql.startsWith("SELECT c.*,p.plan_name"))return {rows:[customer]};
   if(sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NOW()"))return {rows:[{id:77}]};
   if(sql.startsWith("INSERT INTO transactions(channel,trx_id,sender_phone,amount,status,matched_username,raw_sms,used,claimed_at,claimed_by,claim_flow,service_type,reference_user,sale_type)"))return {rows:[{id:702}]};
   if(sql.startsWith("UPDATE mfs_sms_inbox SET transaction_id=$1"))return {rows:[{id:77}]};
   if(sql.startsWith("DELETE FROM transactions WHERE id=$1 AND status='processing'"))return {rows:[{id:702}]};
   if(sql.startsWith("UPDATE mfs_sms_inbox SET claimed_at=NULL"))return {rows:[{id:77}]};
   if(sql.startsWith("UPDATE transactions SET needs_reconciliation=true"))return {rows:[{id:702}]};
   if(sql.startsWith("INSERT INTO payment_reconciliation_audit"))return {rows:[]};
   throw new Error("Unexpected database query: "+sql);
  };
  db.withTransaction=async callback=>callback({query:async(sql,params=[])=>{
   if(sql.startsWith("UPDATE customers SET package_name")){seen.updates.push({sql,params});return {rows:[]};}
   if(sql.startsWith("UPDATE pppoe_users SET profile")){seen.updates.push({sql,params});return {rows:[]};}
   if(sql.startsWith("UPDATE transactions SET status='PAID'"))return {rows:[{id:702}]};
   throw new Error("Unexpected transactional query: "+sql);
  }});
  mikrotik.updateSecret=async()=>{seen.router++;};
  mikrotik.kickActiveUser=async()=>{};
  notifications.dispatchNow=async()=>({success:true,results:[]});
  notifications.dispatchNotification=()=>{};
  const res=responseRecorder();
  await controller.manualMatch({body:{trxId:"TX-MANUAL-77",service_type:"pppoe",username:"10006"},session:{userId:9}},res);
  assert.equal(res.statusCode,200,JSON.stringify(res.body));
  assert.equal(res.body.success,true);
  assert.match(res.body.expiration,/^2030-11-25$/);
  assert.equal(seen.router,1,"RouterOS secret should be updated after expiry normalization");
  assert.equal(seen.updates.length,2);
  assert.equal(seen.updates[0].params[3],"2030-11-25");
  assert.equal(seen.updates[1].params[1],"2030-11-25");
 }finally{
  db.query=oldQuery;db.withTransaction=oldTransaction;mikrotik.updateSecret=oldUpdate;mikrotik.kickActiveUser=oldKick;notifications.dispatchNow=oldDispatchNow;notifications.dispatchNotification=oldDispatch;
 }
});
