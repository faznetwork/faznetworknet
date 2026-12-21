'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const db = require('../db');
const tenants = require('../services/tenantContext');
const controller = require('../controllers/customerController');
const router = require('../services/mikrotikService');

const row = {
  id: 42, tenant_id: 7, username: 'user42', password: 'sensitive', nid: 'private',
  full_name: 'Example', phone: '01712345678', profile: 'HOME30', package_name: 'Home 30',
  monthly_bill: 500, expiration_date: '2099-02-06', status: 'active'
};
function response() {
  return { statusCode: 200, status(n) { this.statusCode = n; return this; }, json(body) { this.body = body; } };
}
function request(body = {}) {
  return { tenantId: 7, tenantScope: { global: true }, params: { id: '42' }, body, query: {} };
}

test('Direct POP intersects the ownership filter and staff responses omit credentials, identity and raw sessions', async t => {
  const seen = [];
  t.mock.method(db, 'query', async (sql, args) => {
    seen.push({sql, args});
    return {rows: [{...row, secret_token: 'private', pppoe_comment: 'private'}]};
  });
  t.mock.method(require('../services/routerStatusProber'), 'getRouterStatusSnapshot', () => ({
    state: 'online', data: {sessions: [{username: row.username, password: 'sensitive'}]}
  }));
  const staff = response();
  await controller.listCustomers({...request(), auth:{role:'staff'}}, staff);
  assert.equal(staff.body.users[0].password,undefined);
  for (const role of ['staff','admin','reseller']) {
    const req = {...request(), user:{role}, query:{pop_id:'direct'}, tenantScope:{popIds:[11]}};
    const res = response();
    await controller.listCustomers(req, res);
    assert.equal(res.statusCode, 200);
    assert.match(seen.at(-1).sql, /AND c\.pop_id IS NULL/);
    assert.deepEqual(seen.at(-1).args, [[11]]);
    for (const data of [res.body.users, res.body.customers]) {
      assert.equal(data[0].username, row.username);
      if (role === 'staff') assert.doesNotMatch(JSON.stringify(data), /private|sensitive|password|secret_token/);
      else assert.equal(data[0].password, row.password);
    }
    const detail = response();
    await controller.getCustomer(req, detail);
    assert.equal(detail.body.customer.password, role === 'staff' ? undefined : row.password);
  }
});

test('suspend and reactivate return the applied flag after the router update', async t => {
  const calls = [];
  t.mock.method(db,'query',async sql => ({rows: sql.startsWith('SELECT * FROM customers') ? [row] : []}));
  t.mock.method(require('../services/tenantBrand'),'getTenantCompanyName',async ()=>'Test');
  t.mock.method(require('../services/notificationDispatcher'),'dispatchNotification',()=>({}));
  const original = router.getMikroTikService;
  router.getMikroTikService = async () => ({
    updateSecret: async (_, options) => calls.push(options.disabled),
    kickActiveUser: async () => calls.push('kick')
  });
  t.after(() => {router.getMikroTikService = original;});
  for (const suspend of [true,false]) {
    const res = response();
    await tenants.runWithTenant(7, () => controller.toggleCustomerStatus(request({suspend}),res));
    assert.equal(res.statusCode,200);
    assert.equal(res.body.suspended,suspend);
  }
  assert.deepEqual(calls,[true,'kick',false]);
});

test('editing an expired customer quarantines without disabling and preserves a missing date', async t => {
  const customer = {...row};
  let mirror;
  t.mock.method(router,'testConnection',async()=>false);
  t.mock.method(db,'query', async (sql,args) => {
    if (sql.startsWith('SELECT * FROM customers') || sql.startsWith('UPDATE customers SET')) return {rows:[customer]};
    if (sql.includes('FROM packages')) return {rows:[{id:7,plan_name:'Home 30',profile_name:'HOME30',price:500}]};
    if (sql.includes('INSERT INTO pppoe_users')) mirror = args;
    return {rows:[]};
  });
  for (const [expiry,status,disabled] of [['2020-01-01','expired',false],['2020-01-01','suspended',true],[null,'active',false]]) {
    customer.expiration_date = expiry;
    customer.status = status;
    mirror = null;
    const res = response();
    await tenants.runWithTenant(7,()=>controller.updateCustomer(request({username:row.username}),res));
    assert.equal(res.statusCode,200,res.body.message);
    assert.deepEqual([mirror[2],mirror[3],mirror[7]],[expiry?'EXPIRED-PROFILE':'HOME30',disabled,expiry]);
  }
});

test('Dhaka midnight is the first expired instant, with consistent desktop and mobile labels', () => {
  const js = fs.readFileSync(require.resolve('../public/js/admin/160-customer-list-and-import.js'),'utf8');
  const dates = js.slice(js.indexOf('const customerCalendar'),js.indexOf('let customerSearchDebounceTimer'));
  const renderer = js.slice(js.indexOf('function customerRowHtml('),js.indexOf('// Offline duration for the Customer 360 pill'));
  const factory = new Function('Date','escapeHtml','parseCustomerMetadata','formatDhakaExpiration',
    dates + renderer + '\nreturn {customerExpiry,isCustomerPaidCurrentCycle,customerRowHtml};');
  class Midnight extends Date { constructor(...args) { super(...(args.length ? args : ['2026-12-20T18:00:00Z'])); } }
  const ui = factory(Midnight,String,()=>({displayName:'Example',displayPhone:''}),String);
  for(const date of ['2026-12-21','21/12/2026','2026-12-20T18:00:00Z']) {
    const user={...row,expiration_date:date,paid_until:date,billing_status:'paid',online:true};
    assert.equal(ui.customerExpiry(user).days,0);
    assert.equal(ui.isCustomerPaidCurrentCycle(user),false);
    const html=ui.customerRowHtml(user,0,{});
    assert.doesNotMatch(html,/1 day left|>Active</);
    assert.match(html,/days-expired">Expired/);
  }
  for(const status of ['suspended','inactive']) {
    const html=ui.customerRowHtml({...row,status,expiration_date:'2026-12-22'},0,{});
    assert.doesNotMatch(html,/>Active</);
    assert.match(html,/1 day left/);
  }
});

test('billing and FUP skip their workers when the lease store throws', async () => {
  const src=fs.readFileSync(require.resolve('../jobs/billingCron'),'utf8');
  const acquireJobLease=async()=>{throw Error('unavailable');};
  const lock=new Function('acquireJobLease','db',src.slice(src.indexOf('const BILLING_LEASE_TTL_MS'),src.indexOf('let expiryWarningInterval'))+';return withBillingLock;')(acquireJobLease,{});
  let ran=false;
  const worker=()=>{ran=true;};
  assert.equal((await lock(1,'billing',worker)).reason,'lease-unavailable');
  const result=await require('../jobs/fupEvaluator').runFupEvaluation({acquireJobLease,evaluateFup:worker});
  assert.equal(result.reason,'lease-unavailable');
  assert.equal(ran,false);
});

test('FUP routes each restore to the assigned router and rejects malformed ids', async () => {
  const hits=[];
  const result=await require('../services/fupService').evaluateFup({
    tenantId:7,companyName:'Test',today:'2026-12-21',audit:async()=>{},
    query:async sql=>{
      if (!sql.includes('FROM customers c')) return {rows:[]};
      assert.match(sql,/pop\.tenant_id=c\.tenant_id/);
      assert.match(sql,/c\.router_id::text.*pop\.router_id::text.*target_router_id/);
      return {rows:['2','3','4bad'].map((id,i)=>({...row,id:i+1,username:'u'+i,target_router_id:id,fup_throttled:true,fup_enabled:false}))};
    },
    router:{getMikroTikService:async id=>({
      changeSecretProfile:async user=>hits.push([id,user]),
      kickActiveUser:async user=>hits.push([id,user,'kick'])
    })}
  });
  assert.equal(result.failed,1);
  assert.deepEqual(hits,[[2,'u0'],[2,'u0','kick'],[3,'u1'],[3,'u1','kick']]);
});
