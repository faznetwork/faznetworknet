"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const db=require("../db");
const controller=require("../controllers/smsHistoryController");
test("SMS history validates date filters and bounds pagination",()=>{
 assert.equal(controller.validDate("2026-10-23","start"),"2026-10-23");
 assert.equal(controller.validDate("","start"),null);
 assert.throws(()=>controller.validDate("2026-02-31","start"),/Invalid start date/);
 assert.equal(controller.boundedInt("999",25,1,100),100);
 assert.equal(controller.boundedInt("-2",25,1,100),1);
 assert.equal(controller.boundedInt("nope",25,1,100),25);
});
test("SMS history API applies filters, returns status totals, and never interpolates search input",async()=>{
 const original=db.query,calls=[];
 db.query=async(sql,params)=>{calls.push({sql,params});if(sql.includes("COUNT(*)"))return {rows:[{total:1,sent:1,failed:0,skipped:0}]};return {rows:[{id:8,recipient_phone:"01712345678",message:"Hello",event_key:"manual",status:"sent"}]};};
 const req={query:{userType:"pppoe",search:"0171%_ OR true",status:"sent",event:"manual",from:"2026-10-01",to:"2026-10-23",limit:"200",offset:"-5"}};
 const headers={};const res={statusCode:200,status(n){this.statusCode=n;return this;},set(k,v){headers[k]=v;return this;},json(body){this.body=body;return this;}};
 try{
  await controller.list(req,res);
  assert.equal(res.statusCode,200);assert.equal(headers["Cache-Control"],"no-store");
  assert.equal(res.body.total,1);assert.equal(res.body.stats.sent,1);assert.equal(res.body.logs[0].recipient_phone,"01712345678");
  assert.equal(calls[0].params[0],1);assert.equal(calls[0].params[1],"pppoe");assert.equal(calls[0].params[2],"%0171%_ OR true%");assert.equal(calls[0].params[3],"sent");assert.equal(calls[1].params.at(-2),100);assert.equal(calls[1].params.at(-1),0);
  assert.match(calls[0].sql,/tenant_id=\$1/);assert.match(calls[0].sql,/user_type=\$2/);assert.match(calls[0].sql,/recipient_phone ILIKE \$3 OR message ILIKE \$3/);
 }finally{db.query=original;}
});
test("SMS history rejects unsupported filters without querying database",async()=>{
 const original=db.query;let queried=false;db.query=async()=>{queried=true;return {rows:[]};};
 const res={statusCode:200,status(n){this.statusCode=n;return this;},set(){return this;},json(body){this.body=body;return this;}};
 try{await controller.list({query:{status:"sent; DROP TABLE sms_delivery_logs"}},res);assert.equal(res.statusCode,400);assert.equal(queried,false);}
 finally{db.query=original;}
});

test("All customer type filter does not restrict user_type",async()=>{
 const original=db.query,calls=[];
 db.query=async(sql,params)=>{calls.push({sql,params});if(sql.includes("COUNT(*)"))return {rows:[{total:2,sent:2,failed:0,skipped:0}]};return {rows:[{id:2,user_type:"pppoe",status:"sent"},{id:1,user_type:null,status:"sent"}]};};
 const res={statusCode:200,status(n){this.statusCode=n;return this;},set(){return this;},json(body){this.body=body;return this;}};
 try{await controller.list({query:{userType:"all"}},res);assert.equal(res.statusCode,200);assert.equal(calls[0].sql.includes("user_type="),false);assert.equal(res.body.total,2);}
 finally{db.query=original;}
});
test("PPPoE and Unclassified filters remain separate",async()=>{
 const original=db.query;
 const run=async(userType)=>{const calls=[];db.query=async(sql,params)=>{calls.push({sql,params});if(sql.includes("COUNT(*)"))return {rows:[{total:0,sent:0,failed:0,skipped:0}]};return {rows:[]};};const res={statusCode:200,status(n){this.statusCode=n;return this;},set(){return this;},json(body){this.body=body;return this;}};await controller.list({query:{userType}},res);return {calls,res};};
 try{const pppoe=await run("pppoe"),legacy=await run("unclassified");assert.ok(pppoe.calls[0].sql.includes("user_type=$2"));assert.equal(pppoe.calls[0].sql.includes("IS NULL"),false);assert.ok(legacy.calls[0].sql.includes("user_type IS NULL"));}
 finally{db.query=original;}
});
test("SMS history never lists staff or admin notification events",async()=>{
 const original=db.query,calls=[];
 db.query=async(sql,params)=>{calls.push({sql,params});if(sql.includes("COUNT(*)"))return {rows:[{total:0,sent:0,failed:0,skipped:0}]};return {rows:[]};};
 const res={statusCode:200,status(n){this.statusCode=n;return this;},set(){return this;},json(body){this.body=body;return this;}};
 try{
  await controller.list({query:{userType:"all"}},res);
  assert.equal(res.statusCode,200);
  assert.equal(calls.length,2);
  for(const call of calls)assert.ok(call.sql.includes(controller.STAFF_EVENT_EXCLUSION),call.sql);
  // Explicit tenant_id=$1 is the sole parameter when no filters are supplied.
  assert.equal(calls[0].params.length,1);assert.equal(calls[0].params[0],1);
  // Customer events are not allowlisted away: manual and broadcast stay visible.
  assert.equal(calls[0].sql.includes("event_key IN"),false);
  // The email-channel filter still hides staff and admin emails.
  calls.length=0;
  await controller.list({query:{userType:"all",channel:"email"}},res);
  assert.ok(calls[0].sql.includes(controller.STAFF_EVENT_EXCLUSION));
  assert.match(calls[0].sql,/channel=\$2/);
 }finally{db.query=original;}
});
test("History UI uses one selected Delete action and defaults to All customers",()=>{
 const fs=require("node:fs"),path=require("node:path"),source=(fs.readFileSync(path.join(__dirname,"../views/admin.ejs"),"utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
 assert.match(source,/option value="all" selected>All customers/);
 assert.doesNotMatch(source,/id="smsHistoryDeleteFilteredBtn"/);
 assert.match(source,/id="smsHistoryDeleteSelectedBtn"[^>]*disabled/);
 assert.match(source,/smsHistorySelectPage/);
 assert.match(source,/smsHistoryUpdateSelection\(\)/);
 assert.match(source,/Delete '\+ids\.length\+' selected history record/);
});
