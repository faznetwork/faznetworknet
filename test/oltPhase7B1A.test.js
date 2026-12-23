'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const db = require('../db');
const tenants = require('../services/tenantContext');
const devices = require('../controllers/devicesController');
const ctl = require('../controllers/oltController');
const olt = require('../services/olt');
const policy = require('../services/olt/endpointPolicy');
const { run } = require('../services/olt/coordinator');
const observation = require('../services/olt/observation');
const outage = require('../services/oltOutageService');
const mikrotik = require('../services/mikrotikService');

const pilot = { id:11, tenantId:1, deviceType:'olt', name:'Pilot', vendor:'VSOL', technology:'epon',
  managementIp:'10.200.11.2', managementPort:161, snmpPort:null, snmpVersion:'v2c',
  connectionMode:'direct', protocol:'snmp', managementUsername:'operator', revision:'1',
  hasManagementPassword:true, hasSnmpCommunity:true, oidOverrides:{webuiUrl:'https://192.0.2.9:443'} };
const res = () => ({
  statusCode:200,
  status(code) { this.statusCode = code; return this; },
  set() { return this; },
  json(body) { this.body = body; return this; }
});
const req = { tenantId:1, params:{id:'11'}, auth:{role:'admin'}, query:{} };
const row = () => ({onuId:'EPON0/1:1', ponPort:'EPON0/1', onuMac:'02:00:00:00:00:01',
  status:'online', observedAt:new Date(), rxPowerDbm:-18, txPowerDbm:2});

test('observation states, exact freshness boundary, future and missing input', () => {
  const now = Date.now();
  const state = (at, failed=false) => observation.state(at,'snmp',failed,now);
  assert.equal(state(now).connection_state,'fresh');
  assert.equal(state(now-1800000).connection_state,'stale');
  assert.equal(state(now-1799000,true).connection_state,'degraded');
  assert.equal(state(now-1800000).observation_age_seconds,1800);
  for (const at of [null,0,now+1,'bad']) assert.equal(state(at).connection_state,'unavailable');
});

test('successful historical test and old online ONU cannot fabricate Connected', async t => {
  const stamp = new Date(Date.now()-86400000);
  t.mock.method(db,'query',async sql => {
    if (sql.includes('SELECT d.id')) return {rows:[{id:11,last_test_status:'ok', last_test_at:new Date(), vendor:'VSOL'}]};
    if (sql.includes('SELECT olt_device_id, status')) return {rows:[{olt_device_id:11,status:'online',rx_power_dbm:-17,fetched_at:stamp}]};
    return {rows:[]};
  });
  const out = res();
  await ctl.oltOverview(req,out);
  const device = out.body.devices[0];
  assert.equal(device.connected,false);
  assert.equal(device.connection_state,'stale');
  assert.equal(device.last_live_observation_at,stamp.toISOString());
  assert.equal(device.capabilities.instant_reboot,false);
});

test('pilot exception only applies to unchanged owner records; managed endpoints require tenant binding', async () => {
  const sql = {query:async (text,[tid,host]) => {
    assert.match(text,/tenant_id=\$1/);
    return {rows:tid===2 && host==='10.200.22.2' ? [{id:22}] : []};
  }};
  await policy.verify(pilot,sql,pilot);
  await assert.rejects(policy.verify(pilot,sql,null),{statusCode:403});
  const other = {...pilot,tenantId:2};
  await assert.rejects(policy.verify(other,sql,other),{statusCode:403});
  await policy.verify({...other,managementIp:'10.200.22.2'},sql);
  await assert.rejects(policy.verify({...pilot,managementIp:'10.200.22.2'},sql),{statusCode:403});
  await assert.rejects(policy.verify({...pilot,oidOverrides:{webuiUrl:'https://10.190.7.2'}},sql,pilot),{statusCode:403});
});

test('connection identity includes host, both ports, username, transport and Web UI target', () => {
  for (const change of [{managementIp:'192.0.2.1'},{managementPort:162},{snmpPort:1161},
    {managementUsername:'new'},{connectionMode:'collector'},{protocol:'ssh'},{snmpVersion:'v3'},
    {oidOverrides:{webuiHost:'192.0.2.9',webuiPort:444}}]) {
    const updated = {...pilot,...change};
    for (const partial of [{},{managementPassword:'x'},{snmpCommunity:'x'},{managementPassword:' ',snmpCommunity:' '}]) {
      assert.throws(()=>policy.requireCredentials(updated,pilot,partial),{statusCode:400});
    }
    policy.requireCredentials(updated,pilot,{managementPassword:'x',snmpCommunity:'y'});
  }
});

function deviceDb(t, conflict=false) {
  const writes = [];
  t.mock.method(db,'withTransaction',fn=>fn(db));
  t.mock.method(db,'query',async (sql,params) => {
    if (sql.includes('xmin::text AS revision')) return {rows:[pilot],rowCount:1};
    if (sql.includes('FROM router_devices')) return {rows:[{id:3}],rowCount:1};
    if (sql.includes('lower(trim(name))')) {
      assert.match(sql,/tenant_id=\$1/);
      assert.match(sql,/management_ip=\$4/);
      assert.equal(params[0],1);
      return {rows:conflict ? [{id:12}] : []};
    }
    if (/UPDATE network_devices|INSERT INTO network_devices/.test(sql)) {
      writes.push(sql);
      return {rows:[{id:11}],rowCount:1};
    }
    return {rows:[],rowCount:0};
  });
  return writes;
}

test('blank password/community on same pilot endpoint never overwrites either encrypted field', async t => {
  const writes = deviceDb(t);
  const out = res();
  await tenants.runWithTenant(1,()=>devices.update({...req,body:{name:'Renamed',managementPassword:'',snmpCommunity:''}},out));
  assert.equal(out.statusCode,200);
  assert.equal(writes.length,1);
  assert.doesNotMatch(writes[0].split('RETURNING')[0],/encrypted_management_password|snmp_community_encrypted/);
  const bad = res();
  await tenants.runWithTenant(1,()=>devices.update({...req,body:{name:'Renamed',managementUsername:'changed'}},bad));
  assert.equal(bad.statusCode,400);
  assert.equal(writes.length,1);
});

test('both create and edit reject tenant duplicate before writes', async t => {
  const writes = deviceDb(t,true);
  for (const action of [devices.create,devices.update]) {
    const out = res();
    await tenants.runWithTenant(1,()=>action({...req,body:{name:'Taken',deviceType:'olt',managementIp:'192.0.2.1',routerId:3}},out));
    assert.equal(out.statusCode,409);
    assert.equal(out.body.code,'DEVICE_DUPLICATE');
  }
  assert.equal(writes.length,0);
});

test('one active session, shared reads, independent tenants, ordered writes', async () => {
  let active=0, peak=0, reads=0;
  const sequence=[];
  const task = name => async () => {
    active++; peak=Math.max(peak,active); sequence.push(name);
    await delay(8); active--; return name;
  };
  const read = () => run(pilot,{readKey:'info'},async()=>{reads++;return task('read')();});
  const a=read(), b=read();
  assert.equal(a,b);
  const c=run(pilot,{},task('write1')), d=run(pilot,{},task('write2'));
  assert.equal(await run({...pilot,tenantId:2},{readKey:'info'},async()=>active),1);
  await Promise.all([a,b,c,d]);
  assert.equal(peak,1);
  assert.equal(reads,1);
  assert.deepEqual(sequence,['read','write1','write2']);
});

test('timeout aborts once, holds lane through async cleanup, queue is bounded', async () => {
  let calls=0,clean=false;
  const first=run(pilot,{timeoutMs:15},signal=>new Promise(resolve=>{
    calls++;
    signal.addEventListener('abort',async()=>{await delay(15);clean=true;resolve();});
  }));
  const queued=Array.from({length:8},()=>run(pilot,{},async()=>assert.equal(clean,true)));
  await assert.rejects(run(pilot,{},async()=>{}),{statusCode:429});
  await assert.rejects(first,{statusCode:504});
  await Promise.all(queued);
  assert.equal(calls,1);
});

test('read-only customer GET ignores legacy refresh query, even for admin', async t => {
  const sqls=[];
  t.mock.method(db,'query',async sql=>{
    sqls.push(sql);
    return {rows:sql.includes('FROM customers')?[{id:11,sourceDeviceId:11}]:[]};
  });
  const poll=t.mock.method(olt,'pollDevice',async()=>{throw Error('not called');});
  const out=res();
  await ctl.customerTelemetry({...req,method:'GET',query:{refresh:'1'}},out);
  assert.equal(out.statusCode,200);
  assert.ok(sqls.length && sqls.every(sql=>/^\s*SELECT/i.test(sql)));
  assert.equal(poll.mock.calls.length,0);
  const route=require('../routes/oltRoutes').stack.find(layer=>layer.route?.path==='/customers/:id/telemetry/refresh');
  assert.ok(route.route.methods.post && route.route.stack.length===2);
});

test('unsupported ONU actions fail closed before Web UI and mismatched tenant gets 404', async t => {
  const noSshPilot = { ...pilot, managementUsername: null, hasManagementPassword: false };
  t.mock.method(db,'query',async()=>({rows:[noSshPilot]}));
  const web=require('../services/olt/vsolWebui');
  const calls=['rebootOnu','setOnuEnabled','deregisterOnu'].map(key=>t.mock.method(web,key,async()=>assert.fail()));
  for (const action of [ctl.oltRebootOnu,ctl.oltSetOnuEnabled,ctl.oltResetOnu,ctl.oltDeregisterOnu]) {
    const out=res();
    await action({...req,body:{onuId:row().onuId}},out);
    assert.equal(out.statusCode,501);
  }
  assert.ok(calls.every(call=>!call.mock.calls.length));
  const out=res();
  await ctl.oltSystemInfo({...req,tenantId:2},out);
  assert.equal(out.statusCode,404);
  assert.equal(olt.capabilities({vendor:'unknown'}).scheduled_reboot,false);
});

test('direct VPN sync polls; timeout, incomplete and stale observations never evaluate outages', async t => {
  const device={...pilot,oidOverrides:{}};
  const known=[row(),{...row(),onuId:'EPON0/1:2',onuMac:'02:00:00:00:00:02'}];
  t.mock.method(db,'query',async sql=>{
    if (sql.includes('FROM network_devices')) return {rows:[device]};
    if (sql.includes('FROM olt_onu_inventory WHERE')) return {rows:known};
    return {rows:[],rowCount:1};
  });
  t.mock.method(mikrotik,'getActiveSessionsSafe',async()=>({sessions:[]}));
  const evaluate=t.mock.method(outage,'evaluateOltOutages',async()=>{});
  let input;
  const poll=t.mock.method(olt,'pollDevice',async (d,opts)=>{
    assert.equal(d.managementIp,pilot.managementIp);
    assert.ok(opts.signal);
    if (!input) throw Error('timeout');
    return input;
  });
  for (input of [null,{readings:known.slice(0,1),fullSnapshot:true},{readings:known,fullSnapshot:false},
    {readings:known.map(r=>({...r,observedAt:new Date(1)})),fullSnapshot:true}]) {
    const out=res();
    await ctl.syncOlt(req,out);
    assert.equal(out.statusCode,input?200:503);
    if(input) assert.equal(out.body.connected,false);
    assert.equal(evaluate.mock.calls.length,0);
  }
  assert.equal(poll.mock.calls.length,4);
  input={readings:known,fullSnapshot:true};
  await ctl.syncOlt(req,res());
  assert.equal(evaluate.mock.calls.length,1);
});

test('customer optical formatter preserves zero and hides blank input',()=>{
  const src=fs.readFileSync('public/js/admin/170-customer-360.js','utf8');
  const fmt=require('node:vm').runInNewContext('('+src.match(/function oltDbm[^\n]+/)[0]+')');
  for (const val of [null,undefined,'','  ']) assert.equal(fmt(val),'—');
  assert.equal(fmt(0),'0.0 dBm');
});
