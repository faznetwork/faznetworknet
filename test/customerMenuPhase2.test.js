'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {createRequire} = require('node:module');
const express = require('express');
const db = require('../db');
const importer = require('../services/customerImportService');
const {requireRole, requireStaffReadOnly} = require('../middleware/rbac');
const read = path => fs.readFileSync(require.resolve('../' + path), 'utf8');
const ui = read('public/js/admin/160-customer-list-and-import.js');
const actions = read('public/js/admin/180-customer-actions-and-sync.js');
function section(src, start, end) {
  const a = src.indexOf(start), b = src.indexOf(end,a);
  assert.ok(a >= 0 && b > a, start);
  return src.slice(a,b);
}

// Supply a controlled multi-router report without opening a router connection.
function isolated(path, mocks) {
  const local = createRequire(require.resolve('../' + path));
  const mod = {exports:{}};
  new Function('module','require',read(path))(mod, key => mocks[key] || local(key));
  return mod.exports;
}

test('partial polls preserve confirmed sessions, unknown is never offline, staff can only read', async t => {
  const users = [{username:'A'},{username:'B'}];
  let liveSync = 'partial';
  const controller = isolated('controllers/pppoeController.js', {
    '../db': {query:async()=>({rows:users})},
    '../services/mikrotikService': {getAllActiveSessionsWithStatus:async()=>({
      liveSync, sessions:[{name:'a',address:'192.0.2.1',secret:'private'}],
      failedRouters:[{message:'private'}]
    })}
  });
  const routes = isolated('routes/pppoeRoutes.js',{'../controllers/pppoeController':controller});
  const app = express();
  app.use((req,res,next)=>{
    req.tenantId=7;
    req.session={isAdmin:true,tenantId:7,role:req.headers['x-test-role']};
    next();
  });
  app.use('/api/pppoe', requireRole(['super_admin','admin','staff']), requireStaffReadOnly, routes);
  const server = app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await require('node:events').once(server,'listening');
  const request = (role, path='active', method='GET') =>
    fetch('http://127.0.0.1:'+server.address().port+'/api/pppoe/'+path,{method,headers:{'x-test-role':role}});
  const admin = await (await request('admin')).json();
  assert.equal(admin.sessions.length,1);
  assert.deepEqual(admin.users.map(u=>u.session_status),['Online','Unknown']);
  const staff = await request('staff');
  assert.equal(staff.status,200);
  const result = await staff.json();
  assert.equal(result.liveSync,'partial');
  assert.equal(result.sessions[0].username,'a');
  assert.doesNotMatch(JSON.stringify(result),/private|failedRouters|password/);
  for (const path of ['kick-user','toggle-user','update-user','create-user','provision']) {
    assert.equal((await request('staff',path,'POST')).status,403);
  }
  assert.equal((await request('staff','users/1','DELETE')).status,403);
  const filter = new Function(section(actions,'function filterLiveCustomers','async function loadCustomerSection')+';return filterLiveCustomers')();
  const select = (sync,type) => filter(users,result.sessions,sync,type).map(u=>u.username);
  assert.deepEqual(select('partial','online'),['A']);
  assert.deepEqual(select('partial','offline'),[]);
  assert.deepEqual(select('ok','offline'),['B']);
  liveSync='unavailable';
  assert.deepEqual((await (await request('staff')).json()).sessions,[]);
  assert.deepEqual(select(liveSync,'online'),[]);
  assert.deepEqual(select(liveSync,'offline'),[]);
});

test('staff rows omit mutation actions and unavailable sessions stay unknown on both layouts',()=>{
  const build = new Function('customerActorRole','escapeHtml','parseCustomerMetadata','formatDhakaExpiration',
    section(ui,'const customerCalendar','let customerSearchDebounceTimer') +
    section(ui,'function customerBillingCounts','function setCustomerBillingFilter') +
    ui.slice(ui.indexOf('function customerRowHtml')) +
    ';return {customerRowHtml,customerBillingCounts}');
  const user={id:1,username:'u1',online:false,liveSync:'unavailable'};
  for(const role of ['staff','admin','reseller']){
    const {customerRowHtml,customerBillingCounts}=build(role,String,()=>({displayName:'Example'}),String);
    const html=customerRowHtml(user,1,{});
    assert.match(html,/data-online="unknown"/);
    assert.doesNotMatch(html,/router offline/i);
    assert.match(html,/Unknown/);
    assert.match(html,/action-view-btn/);
    for(const action of ['action-edit-btn','action-delete-btn','action-renew-btn','action-paid-btn','mc-sync']){
      assert.equal(html.includes(action),role!=='staff');
    }
    const counts=customerBillingCounts([user,{...user,liveSync:'partial',online:true},{...user,liveSync:'ok'}]);
    assert.deepEqual([counts.online,counts.offline],[1,1]);
  }
});

const good = n => ({fullName:'Test '+n,username:'u'+n,phone:'017'+(10000000+n),password:'example',package:'Basic'});
function lookup(sql) {
  if(sql.includes('FROM packages'))return {rows:[{plan_name:'Basic',profile_name:'Basic',duration_months:1,price:100}]};
  if(sql.includes('FROM pops')||sql.includes('FROM customers'))return {rows:[]};
  throw Error('unexpected query');
}

test('CSV dates clamp to February and expiry day starts at Dhaka midnight', async()=>{
  const rows=await importer.validateRows(['2027-01-31','2028-01-31'].map((connectionDate,i)=>({...good(i),connectionDate})),{query:lookup,tenantId:7});
  assert.deepEqual(rows.rows.map(r=>r.expirationDate),['2027-02-28','2028-02-29']);
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka'}).format(new Date());
  let status;
  await importer.commitRows([{...good(1),connectionDate:'2020-01-01',expirationDate:today}],{
    tenantId:7,query:async(sql,args)=>{
      if(!sql.includes('INSERT INTO customers'))return lookup(sql);
      status=args[16];
      return {rows:[{username:'u1'}]};
    }
  });
  assert.equal(status,'expired');
});

test('import uses one scoped transaction and rolls back the first batch when the second fails', async t=>{
  let transactions=0,batches=0,committed=0;
  t.mock.method(db,'withTransaction',async callback=>{
    transactions++;
    let pending=0;
    await callback({query:async(sql,args)=>{
      if(!sql.includes('INSERT INTO customers'))return lookup(sql);
      assert.equal(args[0],7);
      if(++batches===2)throw Error('second insert failed');
      pending+=args.length/22;
      return {rows:[]};
    }});
    committed+=pending;
  });
  await assert.rejects(importer.commitRows(Array.from({length:201},(_,i)=>good(i)),{tenantId:7}),/second insert failed/);
  assert.deepEqual([transactions,batches,committed],[1,2,0]);
});

test('export applies pending search, billing tab, POP, zone and sub-zone and quotes formula cells after BOM',async()=>{
  const rows=[{}, {search:'different'}, {popId:'2'}, {zoneId:'3'}, {subZoneId:'4'}, {billingStatus:'paid'}].map((override,i)=>({
    dataset:{customerId:String(i+1),search:'match',popId:'1',zoneId:'2',subZoneId:'3',billingStatus:'due',...override},
    style:{},getAttribute:()=>override.billingStatus||'due'
  }));
  const users=rows.map((_,i)=>({id:i+1,username:i?'hidden'+i:'=A1',full_name:'+x',phone:'-2',profile:'@SUM(1)',session_ip:'\tcode',caller_id:'\rquoted"cell'}));
  const document={
    querySelector:()=>({getAttribute:()=>'due'}),querySelectorAll:()=>rows,
    getElementById:id=>({value:{customerLiveSearch:'match',customerPopFilter:'1',customerZoneFilter:'2'}[id]}),
    body:{appendChild(){}},createElement:()=>({click(){},remove(){}})
  };
  let blob;
  const run=new Function('document','currentCustomerUsers','customerCoverageScope','syncCustomerListQuery','parseCustomerMetadata','URL',
    section(ui,'function filterCustomerRows','async function openCustomerEditModal')+
    section(ui,'function exportAllCustomersCsv','// ---- P0-4')+';exportAllCustomersCsv();');
  run(document,users,()=>({subZoneId:'3'}),()=>{},()=>({}),{createObjectURL:b=>{blob=b;},revokeObjectURL(){}});
  const bytes=Buffer.from(await blob.arrayBuffer());
  assert.equal(bytes.subarray(0,3).toString('hex'),'efbbbf');
  const csv=bytes.toString();
  assert.doesNotMatch(csv,/hidden/);
  for(const value of ['=A1','+x','-2','@SUM(1)','\tcode','\rquoted""cell'])assert.ok(csv.includes('"'+ "'" +value+'"'),value);
});
