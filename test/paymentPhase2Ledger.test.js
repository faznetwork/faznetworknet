"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const db = require("../db");
const tenants = require("../services/tenantContext");
const controller = require("../controllers/paymentController");
const read = path => fs.readFileSync(require.resolve("../"+path), "utf8");
const ledger = read("public/js/admin/150-payment-ledger-and-matching.js");
const query = { gateway:"cash", service_type:"pppoe", status:"PaId", q:"A%_O'Neil", from:"2026-01-31", to:"2026-02-01", page:2 };
function response() {
  return {
    code:200, status(n){this.code=n;return this;}, json(x){this.data=x;},
    attachment(name){this.name=name;return this;}, type(value){this.mime=value;return this;},
    set(){return this;}, send(x){this.body=x;}
  };
}

test("ledger count, page, totals and export share bound filters and inclusive Dhaka dates",async t=>{
  const calls=[];
  t.mock.method(db,"query",async (sql,args)=>{
    calls.push({sql,args});
    if(sql.startsWith("SELECT COUNT")) return {rows:[{count:52}]};
    if(sql.includes("AS total_received")) return {rows:[{total_received:"100.00",total_transactions:52}]};
    return {rows:[]};
  });
  const res=response();
  await controller.list({query},res);
  assert.equal(res.data.total_pages,2);
  assert.equal(res.data.summary.total_transactions,52);
  await controller.list({query:{...query,format:"csv"}},res);
  assert.equal(calls.length,4);
  const predicates = calls.map(({sql,args},i)=>{
    assert.deepEqual(args,["cash","paid",query.from,query.to,query.q,...(i===1?[50,50]:[])]);
    assert.ok(!sql.includes(query.q));
    assert.match(sql,/STRPOS\(LOWER\(t\.trx_id::text\)/);
    assert.match(sql,/LOWER\(t\.status\)=\$2/);
    assert.match(sql,/created_at >= .*Asia\/Dhaka.*created_at < .*\$4::date \+ 1/);
    assert.match(sql,/pppoe_users/);
    return sql.split("FROM transactions t WHERE ")[1].split(" ORDER BY")[0];
  });
  assert.equal(new Set(predicates).size,1);
  assert.doesNotMatch(calls[3].sql,/LIMIT|OFFSET|raw_sms/i);
  assert.match(calls[2].sql,/FILTER \(WHERE LOWER\(t.status\) IN \('processed','paid'\)\)/);
});

test("unverified status, malformed or reversed dates fail before SQL",async t=>{
  const sql=t.mock.method(db,"query",async()=>({rows:[]}));
  for(const input of [{status:"unmatched"},{from:"2026-02-29"},{from:"2026-02-02",to:"2026-02-01"},{q:"x".repeat(151)}]){
    const res=response();
    await controller.list({query:input},res);
    assert.equal(res.code,400);
  }
  assert.equal(sql.mock.calls.length,0);
});

test("CSV includes every filtered row, UTF-8 BOM, escaped quotes and inert formula prefixes",async t=>{
  const prefixes=["=","+","-","@","\t","\r"];
  t.mock.method(db,"query",async()=>({rows:Array.from({length:205},(_,i)=>({
    trx_id:prefixes[i%6]+'test,"a"',matched_username:"বাংলা",amount:"10.00",raw_sms:"PRIVATE"
  }))}));
  const res=response();
  await controller.list({query:{format:"csv",limit:1}},res);
  assert.equal(res.name,"payments.csv");
  assert.ok(res.body.startsWith("\uFEFF"));
  assert.equal(res.body.split("\r\n").length,206);
  for(const prefix of prefixes)assert.ok(res.body.includes('"'+ "'" +prefix+'test,""a"""'));
  assert.ok(res.body.includes("বাংলা") && !res.body.includes("PRIVATE"));
});

test("Hotspot price hint reads only an unclaimed amount in the current tenant",async t=>{
  const sql=t.mock.method(db,"query",async()=>({rows:[{amount:"20.00"}]}));
  const res=response();
  await tenants.runWithTenant(8,()=>controller.matchAmount({query:{trxId:" abc "}},res));
  const [text,args]=sql.mock.calls[0].arguments;
  assert.deepEqual(args,[8,"ABC"]);
  assert.match(text,/SELECT amount FROM mfs_sms_inbox WHERE tenant_id=\$1 .*claimed_at IS NULL AND transaction_id IS NULL/);
  assert.deepEqual(res.data,{success:true,amount:"20.00"});
  assert.match(read("routes/paymentRoutes.js"),/manual-match\/amount",requireAdmin,requireRole\(\["super_admin","admin"\]\)/);
  assert.match(read("controllers/paymentController.js"),/moneyCents\(metadata.price\)!==moneyCents\(amount\)/);
});

function client(values={}) {
  const sandbox={emergencyUiUnfreeze(){},window:{__fazManualMatchClickBound:true},document:{getElementById:id=>values[id]},
    URLSearchParams, currentPaymentGateway:"bkash",currentPaymentPage:3,currentPaymentServiceType:"hotspot",
    escapeHtml:String, jsonFetch:async()=>({profiles:[{name:"Basic",price:10},{name:"Plus",price:30},{name:"Free",price:0}]})};
  vm.runInNewContext(ledger,sandbox);
  return sandbox;
}

test("unknown amount shows priced choices without a zero match, known amount selects only an exact price",async()=>{
  const select={isConnected:true,value:""};
  const ui=client({manualMatchPackage:select});
  await ui.loadManualMatchHotspotPackages(null);
  assert.match(select.innerHTML,/Basic.*Plus/);
  assert.doesNotMatch(select.innerHTML,/Free|amount matches/);
  assert.equal(select.value,"");
  await ui.loadManualMatchHotspotPackages(30);
  assert.equal(select.value,"Plus");
  assert.match(select.innerHTML,/Plus.*amount matches.*Basic/);
});

test("ledger refresh and export retain search, gateway, service, dates and status without local row hiding",()=>{
  const ui=client({paymentSearch:{value:"a+b"},paymentFrom:{value:query.from},paymentTo:{value:query.to},paymentStatus:{value:"paid"}});
  for(const csv of [true,false]){
    const params=new URL(ui.paymentLedgerUrl(csv),"https://example.test").searchParams;
    assert.deepEqual(Object.fromEntries(params),{gateway:"bkash",service_type:"hotspot",q:"a+b",from:query.from,to:query.to,status:"paid",...(csv?{format:"csv"}:{page:"3",limit:"50"})});
  }
  assert.doesNotMatch(ledger,/row\.style\.display/);
  assert.match(ledger,/id="paymentSearch"[^>]*autocomplete="off" readonly/);
  assert.match(read("public/js/admin/230-router-and-init.js"),/'\/admin\/payments': \{ view: 'payments', filter: 'all'/);
  assert.equal(ui.paymentRowHtml({amount:5},1,{}).match(/<td\b/g).length,9);
  assert.match(read("public/css/admin/050-traffic-and-shared-components.css"),/max-width: 767\.98px[\s\S]*#paymentLedgerBody \[data-payment-row\] \{\s*display: grid/);
});

test("cash renewals and voucher sales persist canonical service tags, reports admit mixed-case paid",()=>{
  for(const file of ["controllers/resellerPortalController.js","services/directRenewal.js"]){
    const inserts=read(file).match(/INSERT INTO transactions\([^)]*\)\s+VALUES\([^)]*\)/gi);
    assert.ok(inserts?.length);
    for(const sql of inserts)assert.match(sql,/service_type[^)]*\)\s+VALUES\([^)]*'pppoe'/);
  }
  const cash=read("controllers/customerController.js").match(/INSERT INTO transactions\([^\n]+?VALUES\([^)]+\)/g);
  assert.equal(cash.length,2);
  for(const sql of cash)assert.match(sql,/claim_flow\) VALUES\([^)]+,'pppoe'\)/);
  assert.match(read("db/schema.sql"),/NEW.service_type := CASE NEW.claim_flow\s+WHEN 'pppoe' THEN 'pppoe'\s+WHEN 'manual_hotspot' THEN 'hotspot'[\s\S]*BEFORE INSERT ON transactions[\s\S]*NEW.service_type IS NULL/);
  assert.match(read("controllers/reportController.js"),/LOWER\(status\) IN \('processed','paid'\) AND matched_username IS NOT NULL AND amount > 0/);
  assert.match(read("controllers/resellerPortalController.js"),/LOWER\(t.status\) IN \('processed','paid','processing'\)/);
});
