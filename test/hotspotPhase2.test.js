const test=require("node:test");
const assert=require("node:assert/strict");
const read=f=>require("node:fs").readFileSync(f,"utf8");
const db=require("../db"),router=require("../services/mikrotikService");
const hs=require("../controllers/hotspotController");
const {runWithTenant}=require("../services/tenantContext");
async function get(handler,query={}){
  const res={set(){return this;},status(n){this.code=n;return this;},json(value){this.data=value;}};
  await runWithTenant(1,()=>handler({query},res));
  assert.equal(res.data?.success,true);
  return res.data;
}
test("bare hotspot maps and canonicalizes to dashboard",()=>{
  const src=read("public/js/admin/230-router-and-init.js");
  assert.match(src,/'\/admin\/hotspot': \{ view: 'hotspot', section: 'dashboard' \}/);
  assert.match(src,/path === '\/admin\/hotspot'.*replaceState.*'\/admin\/hotspot\/dashboard'/);
});
test("live router failure is unknown across both dashboards and active sessions",async t=>{
  t.mock.method(db,"query",async()=>({rows:[]}));
  router.getActiveHotspotSessions=async()=>{throw new Error("offline");};
  router.getHotspotUsers=async()=>[];
  t.after(()=>{delete router.getActiveHotspotSessions;delete router.getHotspotUsers;});
  const metrics=await get(hs.dashboardMetrics);
  assert.equal(metrics.routerAvailable,false);
  assert.equal(metrics.onlineNow,null);
  assert.equal((await get(hs.active)).routerAvailable,false);
  const overview=await get(require("../controllers/dashboardController").hotspotOverview);
  assert.equal(overview.routerAvailable,false);
  assert.equal(overview.counts.onlineNow,null);
});
test("server profiles, portal defaults and legacy list perform SELECT only",async t=>{
  const sql=[];
  t.mock.method(db,"query",async text=>{sql.push(text);return {rows:[]};});
  router.getHotspotServerProfiles=async()=>[{name:"Day",id:"*3",macAuthPassword:"dummy"}];
  router.getActiveHotspotSessions=async()=>[];
  t.after(()=>{delete router.getHotspotServerProfiles;delete router.getActiveHotspotSessions;});
  const profiles=await get(hs.listServerProfiles);
  assert.equal(profiles.profiles[0].name,"Day");
  assert.equal(profiles.profiles[0].macAuthPassword,"");
  await get(require("../controllers/hotspotPortalSettingsController").getSettings);
  await get(hs.list);
  assert.ok(sql.some(q=>q.includes("hotspot_portal_settings")));
  assert.ok(sql.some(q=>q.includes("hotspot_vouchers")));
  for(const statement of sql)assert.match(statement,/^SELECT /i);
});
test("batches group issued rows before unused filtering and both pagers bind offsets",async t=>{
  const calls=[];
  t.mock.method(db,"query",async (sql,params)=>{
    calls.push({sql,params});
    return {rows:[{total:11,batches:[{total_count:6,unused_count:2}],matched_transactions:11}]};
  });
  const query={page:2,limit:5};
  const data=await get(hs.voucherBatches,query);
  assert.deepEqual(calls[0].params,[1,5,5]);
  assert.match(calls[0].sql,/COUNT\(\*\)::int AS total_count/);
  assert.doesNotMatch(calls[0].sql.split("FROM hotspot_vouchers")[1].split("GROUP BY")[0],/status=/);
  assert.equal(data.batches[0].unused_count,2);
  assert.equal(data.totalPages,3);
  const sales=await get(hs.voucherSales,query);
  assert.equal(sales.totalPages,3);
  assert.deepEqual(calls.at(-1).params.slice(-2),[5,5]);
});
test("CSV controls and formulas escaped, amounts and BOM retained",()=>{
  const source=read("public/js/hotspot-users-clean.js");
  const safe=Function(source.split("\n").find(l=>l.includes("const safe=v=>"))+";return safe")();
  for(const p of ["=","+","-","@","\t","\r"])assert.equal(safe(p+'a"b'),'"'+"'"+p+'a""b"');
  assert.equal(safe(-10.5),'"-10.5"');
  assert.ok(source.includes('"\\uFEFF"'));
});
test("fixed month from first login, Dhaka midnight and quota exhaustion",()=>{
  const {parseFirstLoginAt,parseValidityMs,routerUserExpired}=require("../jobs/hotspotExpirationCleanup");
  const {normalizeProfileValidity}=require("../services/hotspotProfileConfig");
  const start=parseFirstLoginAt("FIRST_LOGIN=2026-01-31 00:00:00");
  assert.equal(start.toISOString(),"2026-01-30T18:00:00.000Z");
  assert.equal(parseFirstLoginAt("EXP=PENDING"),null);
  const ms=parseValidityMs(normalizeProfileValidity(1,"month").validity);
  assert.equal(new Date(+start+ms).toISOString(),"2026-03-01T18:00:00.000Z");
  const exp={comment:"Exp: 2026-01-31 00:00:00"};
  assert.equal(routerUserExpired(exp,[],+start-1),false);
  assert.equal(routerUserExpired(exp,[],+start),true);
  const data={comment:"FAZ|DATA_ONLY",limitBytesTotal:100,bytesIn:70,bytesOut:29};
  assert.equal(routerUserExpired(data,[]),false);
  assert.equal(routerUserExpired({...data,bytesOut:30},[]),true);
});
