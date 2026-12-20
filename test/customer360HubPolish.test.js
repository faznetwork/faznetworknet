"use strict";
// Customer 360 Hub polish (built 2026-12-04):
// - Dedicated 7-tab workspace with tab-specific data loading.
// - Merged Phone / WhatsApp row: one row labelled "Phone / WhatsApp" with the
//   primary phone; a secondary WhatsApp note shows ONLY when a different
//   WhatsApp number is stored (digit-normalized comparison). The old page
//   rendered WhatsApp as its own row falling back to the primary phone, so
//   the same number appeared twice.
// - Universal Network Mapping hidden from the 360 page UI only: the section,
//   its loader, listener and 60s interval are gone from the frontend. The
//   backend discovery jobs, routes and tables are untouched.
// - Billing & Payment History retention: no scheduled/retention job may ever
//   delete transactions or audit rows (whole-customer deletion in
//   removeCustomer is deliberate and out of scope for this guard).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
const controller = fs.readFileSync(path.join(__dirname, "..", "controllers", "customerController.js"), "utf8");

test("workspace separates core overview from tab-specific loads and preserves modal links",()=>{
  const panel=key=>profile.slice(profile.indexOf('id="c360-panel-'+key+'"'),profile.indexOf('</section>\n<section id="c360-panel-',profile.indexOf('id="c360-panel-'+key+'"'))<0?profile.indexOf('</main>'):profile.indexOf('</section>\n<section id="c360-panel-',profile.indexOf('id="c360-panel-'+key+'"')));
  for(const id of ['overviewOptical','overviewFup','overviewComplaints','overviewActivity'])assert.ok(panel('overview').includes('id="'+id+'"'));
  assert.doesNotMatch(panel('overview'),/walletLedgerBody|billingCompactList|auditLedger|supportTicketsBody/);
  assert.match(profile,/profile\?view=summary/);assert.match(profile,/profile\?view=billing/);
  assert.match(profile,/if\(!force&&loadedTabs.has\(tab\)\)return true/);
  assert.match(profile,/tabRequests.has\(tab\)/);
  assert.match(profile,/if\(tab==='network'\)results=await Promise.all/);
  assert.match(profile,/else if\(tab==='billing'\)results=\[await loadBilling\(\)\]/);
  assert.match(profile,/else if\(tab==='wallet'\)results=\[await loadWalletTab\(\)\]/);
  assert.match(profile,/else if\(tab==='support'\)results=await Promise.all/);
  assert.match(profile,/else if\(tab==='activity'\)results=\[await loadAuditLogs\(\)\]/);
  assert.doesNotMatch(profile,/load\(\);loadLiveSession\(\);loadOltTelemetry\(\)/);
  assert.match(profile,/window.Customer360Workspace=\{getUsageData\}/);
  assert.match(profile,/if\(activeTab==='personal'\)\{nidThumb\(/);
  assert.match(profile,/id="c360Refresh"/);
  assert.match(profile,/href="\/admin\/support\/incidents"/);
  assert.match(profile,/href="\/admin\/support\/desk"/);
});
test("360 Personal & Compliance shows one merged Phone / WhatsApp row, not two duplicate rows", () => {
  assert.equal((profile.match(/Phone \/ WhatsApp/g) || []).length, 1, "exactly one merged row label");
  assert.doesNotMatch(profile, /<div class="label">WhatsApp<\/div>/, "no separate WhatsApp row");
  assert.doesNotMatch(profile, /contactWhatsapp/, "no WhatsApp fallback element");
  assert.doesNotMatch(profile, /c\.whatsapp_phone\|\|c\.phone/, "WhatsApp must not fall back to the primary phone");
  assert.match(profile, /id="phone2VerifiedBadge"/, "verified badge lives on the merged row");
  assert.match(profile, /id="whatsappSecondary"/, "secondary WhatsApp note container exists");
  assert.match(profile, /id="whatsappSecondaryNumber"/, "secondary WhatsApp number element exists");
  // The secondary note shows only when WhatsApp differs, compared digit-normalized (0-form vs 880-form).
  assert.match(profile, /waNorm\(c\.whatsapp_phone\)!==waNorm\(c\.phone\)/);
  assert.match(profile, /waNorm=v=>\{const d=waDigits\(v\);return d\.length===13&&d\.startsWith\('880'\)\?'0'\+d\.slice\(3\):d;\}/);
});

test("Universal Network Mapping is gone from the 360 page UI", () => {
  assert.doesNotMatch(profile, /Universal Network Mapping/);
  assert.doesNotMatch(profile, /loadNetworkMap/);
  assert.doesNotMatch(profile, /networkMap/);
  assert.doesNotMatch(profile, /\/api\/network-map/);
  assert.doesNotMatch(profile, /network-map-table-scroll/);
  // The shared router-identity render still works (it sets routerMac/liveIp/pool).
  assert.match(profile, /function renderRouterIdentity\(\)/);
  assert.match(profile, /\$\('routerMac'\)\.textContent/);
  assert.match(profile, /\$\('liveIp'\)\.textContent/);
});

test("network-mapping backend is intact (frontend-only removal)", () => {
  assert.ok(fs.existsSync(path.join(__dirname, "..", "jobs", "networkDiscovery.js")), "discovery job still present");
  const discovery = fs.readFileSync(path.join(__dirname, "..", "jobs", "networkDiscovery.js"), "utf8");
  assert.match(discovery, /network/i);
  const devicesRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "devicesRoutes.js"), "utf8");
  assert.match(devicesRoutes, /network-map/);
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /network-map/, "server still mounts the network-map routes");
});

test("Billing & Payment History still renders date, amount, method, TrxID and status", () => {
  assert.match(profile, /date\(x\.date\)/);
  assert.match(profile, /Number\(x\.amount\|\|0\)\.toFixed\(2\)/);
  assert.match(profile, /esc\(x\.method/);
  assert.match(profile, /esc\(x\.trxId/);
  assert.match(profile, /esc\(x\.status/);
});

test("no scheduled or retention job deletes billing or payment history", () => {
  const bad = /DELETE FROM (transactions|audit_logs)/i;
  // Sanity: the matcher must catch the forbidden statements.
  assert.ok(bad.test("DELETE FROM transactions WHERE id=1"));
  assert.ok(bad.test("delete from audit_logs where customer_id=2"));
  // Scope is deliberate: jobs/*.js + server.js (scheduled/retention work).
  // controllers/customerController.js is NOT scanned: removeCustomer deletes
  // a whole customer's rows on purpose when the customer itself is deleted.
  const scanned = fs.readdirSync(path.join(__dirname, "..", "jobs"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => path.join(__dirname, "..", "jobs", f));
  scanned.push(path.join(__dirname, "..", "server.js"));
  assert.ok(scanned.length >= 8, "expected the jobs directory plus server.js");
  for (const file of scanned) {
    const source = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(source, bad, path.basename(file) + " must never delete billing/payment history");
  }
  // The notification retention job is allow-listed to non-financial tables only.
  const retention = fs.readFileSync(path.join(__dirname, "..", "jobs", "notificationHistoryCleanup.js"), "utf8");
  assert.match(retention, /"sms_delivery_logs","email_outbox"/);
});

test("lazy tab controller fetches only the selected data and coalesces reopens",async()=>{
  const vm=require('node:vm');
  const calls=[],status={textContent:''};
  let finishNetwork;
  const networkWait=new Promise(resolve=>{finishNetwork=resolve;});
  const record=name=>async()=>{calls.push(name);return true;};
  const context=vm.createContext({
    activeTab:'overview',state:{customer:{id:42}},loadedTabs:new Set(),tabRequests:new Map(),
    $:()=>status,loadCore:record('core'),loadOltTelemetry:async()=>{calls.push('olt');await networkWait;return true;},
    loadLiveSession:record('live'),loadBilling:record('billing'),loadWalletTab:record('wallet'),
    loadSupportTickets:record('tickets'),loadPackageChangeRequests:record('package'),loadMacResetRequests:record('mac'),
    loadAuditLogs:record('audit'),window:{Customer360Fup:{load:record('fup')},Customer360Router:{load:record('router')}}
  });
  const source=profile.slice(profile.indexOf('async function loadTab(tab,force=false)'),profile.indexOf('const tabButtons='));
  vm.runInContext(source,context);
  await context.loadTab('overview');
  await context.loadTab('personal');
  assert.deepEqual(calls,[], 'core-loaded overview and Personal do not fetch any secondary endpoints');
  context.activeTab='network';
  const first=context.loadTab('network'),duplicate=context.loadTab('network');
  finishNetwork();await Promise.all([first,duplicate]);
  assert.deepEqual(calls,['olt','live','fup','router']);
  await context.loadTab('network');assert.equal(calls.length,4);
  for(const tab of ['billing','wallet','support','activity']){context.activeTab=tab;await context.loadTab(tab);}
  assert.deepEqual(calls.slice(4),['billing','wallet','tickets','package','mac','audit']);
  await context.loadTab('wallet',true);assert.equal(calls.filter(x=>x==='wallet').length,2);
});

test("summary fetch is tenant-bound and skips payment/ledger queries; billing fetch is independent",async t=>{
  const db=require('../db'),wallet=require('../services/customerWalletService');
  const customerController=require('../controllers/customerController');
  const calls=[];
  const row={id:42,tenant_id:7,username:'10042',full_name:'Test subscriber',wallet_balance:'123.50',status:'active',profile:'Home',package_name:'Home'};
  t.mock.method(wallet,'getHistory',async()=>{throw Error('summary must never load wallet history');});
  t.mock.method(db,'query',async(sql,params=[])=>{
    calls.push({sql,params});
    assert.doesNotMatch(sql,/\b(INSERT|UPDATE|DELETE)\b/i);
    if(sql.startsWith('SELECT * FROM customers')){
      assert.match(sql,/tenant_id=\$3/);assert.deepEqual(params,['42',null,7]);return {rows:[row]};
    }
    if(sql.includes('FROM support_tickets')){assert.match(sql,/tenant_id=\$1 AND customer_id=\$2/);assert.deepEqual(params,[7,42,19]);return {rows:[{count:2}]};}
    if(sql.includes('FROM audit_logs')){assert.deepEqual(params,[7,42]);return {rows:[]};}
    if(sql.includes('FROM transactions')){assert.match(sql,/tenant_id=\$3/);assert.equal(params[2],7);return {rows:[{trx_id:'TX1',amount:500,method:'cash',status:'PAID'}]};}
    return {rows:[]};
  });
  const response=()=>({code:200,status(n){this.code=n;return this;},json(data){this.data=data;return this;}});
  const req={tenantId:7,params:{id:'42'},tenantCustomer:{id:42},tenantScope:{global:true},auth:{role:'staff'},session:{userId:19},query:{view:'summary'}};
  const summary=response();await customerController.getCustomerProfileById(req,summary);
  assert.equal(summary.code,200);assert.equal(summary.data.wallet.balance,123.5);
  assert.equal(summary.data.wallet.history,undefined);assert.equal(summary.data.payments,undefined);
  assert.equal(summary.data.overview.openComplaints,2);
  assert.equal(summary.data.overview.optical.mappingVerified,false);
  assert.equal(summary.data.customer.password,'');
  assert.equal(calls.filter(x=>x.sql.includes('FROM transactions')).length,0);
  calls.length=0;const billing=response();await customerController.getCustomerProfileById({...req,query:{view:'billing'}},billing);
  assert.equal(billing.data.payments[0].trxId,'TX1');assert.equal(calls.length,2);
  calls.length=0;const invalid=response();await customerController.getCustomerProfileById({...req,tenantId:0},invalid);
  assert.ok([400,403].includes(invalid.code));assert.equal(calls.length,0);
});

test("overview optical and incident preview require unique identity on the assigned tenant/device",async()=>{
  const {loadOverview}=require('../services/customer360Overview');
  const customer={id:42,tenant_id:7,onu_rx_power_source_device_id:11,onu_mac:'AA:BB:CC:DD:EE:01',onu_serial:'SERIAL-1'};
  for(const [rows,verified] of [
    [[{mac:'AA:BB:CC:DD:EE:02',serial:'OTHER',pon_port:'PON1',rx_power_dbm:-17}],false],
    [[{mac:'AA:BB:CC:DD:EE:01',serial:'SERIAL-1',pon_port:'PON1'},{mac:'AA:BB:CC:DD:EE:01',serial:'SERIAL-1',pon_port:'PON2'}],false],
    [[{mac:'AA:BB:CC:DD:EE:01',serial:'SERIAL-1',pon_port:'PON1',splitter_label:'S1',rx_power_dbm:-19}],true]
  ]){
    let incidentQueries=0;
    const result=await loadOverview(async(sql,params)=>{
      if(sql.includes('FROM olt_onu_inventory')){
        assert.match(sql,/tenant_id=\$1 AND olt_device_id=\$2/);
        assert.doesNotMatch(sql,/WHERE.*pon_port=\$/);
        assert.deepEqual(params.slice(0,2),[7,11]);return {rows};
      }
      if(sql.includes('FROM olt_outage_events')){incidentQueries++;assert.match(sql,/e.tenant_id=\$1 AND e.olt_device_id=\$2/);assert.deepEqual(params,[7,11,'PON1','S1']);return {rows:[{id:1,status:'active'}]};}
      return {rows:[]};
    },customer,[],{tenantId:7,staffOnly:false});
    assert.equal(result.optical.mappingVerified,verified);
    assert.equal(incidentQueries,verified?1:0);
    assert.equal(result.incidents.length,verified?1:0);
    assert.equal(result.optical.rxPowerDbm,verified?-19:undefined);
  }
  await assert.rejects(()=>loadOverview(()=>{throw Error('query not allowed')},customer,[],{tenantId:8}),/tenant context/i);
});
