'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const policy = require('../services/routerEndpointPolicy');
const devices = require('../controllers/routerDeviceController');
const network = require('../controllers/mikrotikNetworkController');
const service = require('../services/routerDeviceService');
const mt = require('../services/mikrotikService');
const creds = require('../services/deviceCredentials');
const cache = require('../services/routerResourceCacheService');
const backups = require('../services/routerBackupService');
const {requireRouterCapability} = require('../middleware/rbac');

const row = {id:42,tenant_id:7,router_name:'Test',host:'192.0.2.14',api_port:10872,api_type:'native_api',
  username:'fixture',password_encrypted:'opaque',timeout_ms:17400,use_ssl:true,is_active:false};
const req = (body={}, id=42) => ({body,tenantId:7,params:{id:String(id)},query:{},method:'GET'});
const response = () => ({statusCode:200,set(){return this;},status(n){this.statusCode=n;return this;},
  json(data){this.data=data;return this;}});
const rows = (...values) => ({rows:values,rowCount:values.length});
function mockConnection(t) {
  t.mock.method(db,'query',async (_sql,[id])=>rows({...row,id}));
  t.mock.method(creds,'decrypt',()=> 'fixture');
  t.mock.method(creds,'encrypt',()=> 'new-opaque');
  t.mock.method(mt.runtimePool,'replace',async()=>({}));
  t.mock.method(service,'testConnection',async input=>({host:input.host,api_port:input.api_port,
    use_ssl:input.use_ssl,api_type:'native_api',identity:'test'}));
}

for (const change of [{host:'192.0.2.22'},{api_port:8729},{username:'different'},{use_ssl:false}]) {
  test('blank password blocked before decrypt or probe for changed '+Object.keys(change)[0],async t=>{
    mockConnection(t);
    for(const action of [devices.testConnection,devices.updateDevice]){
      const res=response();
      await action(req({...change,router_id:42,password:''}),res);
      assert.equal(res.statusCode,400);
    }
    assert.equal(creds.decrypt.mock.callCount(),0);
    assert.equal(service.testConnection.mock.callCount(),0);
  });
}

test('blank edit preserves ciphertext, timeout and custom TLS and commits remote settings on the same client',async t=>{
  mockConnection(t);
  const calls=[];
  t.mock.method(db,'withTransaction',async fn=>fn({query:async(sql,p)=>{
    calls.push([sql,p]);
    if(sql.includes('FOR UPDATE')) return rows(row);
    if(sql.startsWith('UPDATE router_devices')) return rows(row);
    return rows();
  }}));
  const body={router_id:42,password:'',public_access_host:'',temp_forward_port_range:''};
  const probe=response(),save=response();
  await devices.testConnection(req(body),probe);
  assert.ok(probe.data.verification_token);
  await devices.updateDevice(req({...body,verification_token:probe.data.verification_token}),save);
  assert.equal(save.statusCode,200);
  assert.equal(service.testConnection.mock.callCount(),1);
  assert.equal(creds.encrypt.mock.callCount(),0);
  const updates=calls.filter(([sql])=>sql.startsWith('UPDATE router_devices'));
  assert.equal(updates.length,2);
  assert.deepEqual(updates[0][1].slice(4,7),['opaque',true,17400]);
  assert.deepEqual(updates[1][1],[null,null,42,7]);
});

test('remote settings error aborts router save before commit',async t=>{
  mockConnection(t);
  let committed=false,attempted=false;
  t.mock.method(db,'withTransaction',async fn=>{
    const saved=await fn({query:async sql=>{
      if(sql.includes('FOR UPDATE')) return rows(row);
      if(sql.includes('SET router_name=')){attempted=true;return rows(row);}
      return rows();
    }});
    committed=true;
    return saved;
  });
  const res=response();
  await devices.updateDevice(req({public_access_host:'invalid host',temp_forward_port_range:''}),res);
  assert.ok(attempted);
  assert.equal(res.statusCode,400);
  assert.equal(committed,false);
});

test('token cannot cross router IDs, transport or timeout even above five seconds',async t=>{
  mockConnection(t);
  for(const [id,change] of [[43,{}],[42,{timeout:17401}],[42,{use_ssl:false}]]){
    const probe=response(), save=response();
    await devices.testConnection(req({router_id:42,password:'new'}),probe);
    assert.ok(probe.data.verification_token);
    await devices.updateDevice(req({...change,password:'new',verification_token:probe.data.verification_token},id),save);
    assert.equal(save.statusCode,409);
    assert.equal(save.data.code,'CONNECTION_TEST_REQUIRED');
  }
});

test('managed IP authorization uses tenant, active assignment, lock and root exception',async t=>{
  mockConnection(t);
  db.query.mock.mockImplementation(async(sql,p)=>{
    assert.match(sql,/tenant_id=\$1/);
    assert.match(sql,/NOT delete_pending/);
    return p[0]===9 ? rows({id:82}) : rows();
  });
  for(const host of ['10.190.0.12','10.200.12.2','10.190.0.11']){
    const res=response();
    await devices.testConnection(req({...row,host,password:'test'}),res);
    assert.equal(res.statusCode,403);
  }
  assert.equal(service.testConnection.mock.callCount(),0);
  assert.throws(() => require('../services/routerDeviceService').validateConfig({host:'[10.190.0.11]'}), /Host must/);
  assert.equal(await policy.binding('10.190.0.11',1,db),null);
  assert.equal(await policy.binding('10.190.0.12',9,db,true),'82');
  assert.match(db.query.mock.calls.at(-1).arguments[0],/FOR SHARE/);
  await assert.rejects(policy.verifySaved({host:'10.190.0.12',vpn_client_id:81},9,db),{statusCode:403});
  await assert.rejects(policy.dialHost('alias.example',async()=>({address:'10.200.12.2'})),{statusCode:403});
  assert.throws(()=>policy.tenant({}),{statusCode:403});
});

test('native TLS round trip respects explicit transport, custom ports and timeouts',async t=>{
  let received;
  t.mock.method(mt.MikroTikService.prototype,'testConnection',async config=>{received=config;return {};});
  for(const [port,ssl,expected] of [[8728,undefined,false],[8729,undefined,true],[10872,true,true],[8729,false,false]]){
    const result=await service.testConnection({...row,api_port:port,password:'test',use_ssl:ssl,timeout:30000});
    assert.equal(received.use_ssl,expected);
    assert.equal((await new mt.MikroTikService()._getConfig(received)).use_ssl,expected);
    assert.equal(result.use_ssl,expected);
  }
  for(const n of [0,499,30001,NaN]) assert.throws(()=>policy.timeout(n));
  for(const n of [500,30000]) assert.equal(policy.timeout(n),n);
});

test('inactive duplicate on Add returns conflict without update',async t=>{
  mockConnection(t);
  t.mock.method(require('../services/tenantQuotaService'),'checkTenantQuota',async()=>({allowed:true}));
  const calls=[];
  t.mock.method(db,'withTransaction',async fn=>fn({query:async sql=>{calls.push(sql);return rows(row);}}));
  const res=response();
  await devices.addDevice(req({...row,password:'test'}),res);
  assert.equal(res.statusCode,409);
  assert.equal(res.data.code,'ROUTER_DUPLICATE');
  assert.equal(calls.length,1);
  assert.match(calls[0],/^SELECT/);
});

test('privileged actions reject tenant role widening and missing context',()=>{
  for (const capability of ['backup.read','backup.create','backup.download','history.read','panel.sync','config.restore']){
    const guard=requireRouterCapability(capability);
    for (const role of ['admin','staff','reseller','tenant_admin','super_admin']){
      const res=response();
      let ok=false;
      guard({auth:{role},tenantId:7},res,()=>{ok=true;});
      assert.equal(ok,role==='super_admin');
      if(!ok) assert.equal(res.statusCode,403);
    }
    const res=response();
    guard({auth:{role:'super_admin'}},res,()=>assert.fail());
    assert.equal(res.statusCode,403);
  }
});

test('nested backup lookup enforces device and tenant before decryption',async t=>{
  const query=async(sql,p)=>{
    assert.match(sql,/tenant_id = \$2/);
    assert.match(sql,/router_device_id = \$3/);
    assert.deepEqual(p,[8,7,'42']);
    return rows();
  };
  assert.equal(await backups.getDecryptedBackup(8,{query,tenantId:7,routerId:'42'}),null);
  t.mock.method(backups,'getDecryptedBackup',async(id,opts)=>{
    assert.equal(String(id),'8');
    assert.deepEqual(opts,{tenantId:7,routerId:'42'});
    return null;
  });
  const request=req(),res=response();
  request.params.backupId='8';
  await devices.downloadDeviceBackup(request,res);
  assert.equal(res.statusCode,404);
});

test('forced resource and telemetry GETs perform no writes, explicit POST persists',async t=>{
  const writes=[];
  const old='2020-01-01T00:00:00Z';
  t.mock.method(db,'query',async sql=>{
    if(!sql.startsWith('SELECT')) writes.push(sql);
    return rows({...row,resource_cached_at:old,resource_cache_json:{}});
  });
  t.mock.method(mt.runtimePool,'getRuntime',async()=>({
    collectManageableResources:async()=>({syncedAt:new Date().toISOString(),firewall:{},interfaces:[]}),
    getLiveTelemetrySnapshot:async()=>({checkedAt:new Date().toISOString(),cpuLoad:null})
  }));
  const stale=await cache.getCachedResources({tenantId:7,routerId:42});
  assert.equal(stale.stale,true);
  assert.equal(stale.lastSuccessfulSync,old);
  const r=req();
  r.params.routerId='42';r.query={force:'1',refresh:'1'};
  for(const fn of [devices.getDeviceTelemetry,network.getResources]){
    const res=response();await fn(r,res);assert.equal(res.statusCode,200);
    assert.equal(res.data.offline,false);
  }
  assert.equal(writes.length,0);
  await devices.getDeviceTelemetry({...r,method:'POST'},response());
  await cache.syncAndCacheResources({tenantId:7,routerId:42});
  assert.equal(writes.length,2);
});

test('failed reads remain null while successful empty Hotspot sessions equal zero',async()=>{
  const runtime=new mt.MikroTikService();
  runtime._withConnection=async(_,fn)=>fn({write:async command=>{
    if(command.includes('hotspot')) return [];
    throw Error('unavailable');
  }});
  const data=await runtime.getLiveTelemetrySnapshot();
  assert.equal(data.cpuLoad,null);
  assert.equal(data.memoryUsagePercent,null);
  assert.equal(data.activePppoeSessions,null);
  assert.equal(data.activeHotspotSessions,0);
  assert.equal(data.activeSessionsTotal,null);
});

test('simultaneous live reads are bounded to four',async t=>{
  let running=0,peak=0;
  t.mock.method(db,'query',async(_,p)=>rows({...row,id:p[0]}));
  t.mock.method(mt.runtimePool,'getRuntime',async()=>({getLiveTelemetrySnapshot:async()=>{
    peak=Math.max(peak,++running);
    await new Promise(resolve=>setImmediate(resolve));
    running--;
    return {cpuLoad:0};
  }}));
  const result=await Promise.all(Array.from({length:12},(_,i)=>cache.getLiveTelemetry({tenantId:7,routerId:i+1,force:true})));
  assert.equal(peak,4);
  assert.ok(result.every(r=>r.telemetry.cpuLoad===0));
});

test('dead heartbeat destroys half-open transport and next queued read reconnects without waiting for logout',async t=>{
  const runtime=new mt.MikroTikService();
  const config={host:'192.0.2.8',port:8728,user:'fixture'};
  const timers=[];
  t.mock.method(global,'setInterval',fn=>{timers.push(fn);return {unref(){}};});
  t.mock.method(global,'clearInterval',()=>{});
  const hanging=new Promise(()=>{});
  let destroyed=0, connects=0;
  runtime._getConfig=async()=>config;
  runtime._createConnection=()=>{
    const first=++connects===1;
    return {connected:true,connect:async()=>{},connector:{socket:{setTimeout(){},destroy(){destroyed++;}}},
      write:()=>first?hanging:Promise.resolve(['online']),close:()=>first?hanging:Promise.resolve()};
  };
  const timeout=runtime._executeWithTimeout.bind(runtime);
  runtime._executeWithTimeout=(p,ms,label)=>timeout(p,/heartbeat|closing/.test(label)?10:ms,label);
  const old=await runtime._getPersistentConnection(config);
  await timers[0]();
  assert.equal(old.__fazHeartbeatTimer,null);
  assert.equal(destroyed,1);
  assert.deepEqual(await runtime._withConnection('sessions',c=>c.write('/ppp/active/print')),['online']);
  assert.equal(connects,2);
  await runtime.close();
});

test('status probe releases a hung tenant slot and ignores late results after recovery',async t=>{
  const tenants=require('../services/tenantContext');
  const prober=require('../services/routerStatusProber');
  t.mock.method(tenants,'forEachActiveTenant',async()=>{});
  t.mock.method(require('../services/routerHealthAlertService'),'evaluateRouterHealth',async()=>{});
  let finish, expire, hung=true;
  const fake={getSystemResources:async()=>({}),getInterfaces:async()=>[],testConnection:async()=>({}),
    getActiveSessions:()=>hung?new Promise(resolve=>{finish=resolve;}):Promise.resolve([])};
  const schedule=global.setTimeout;
  t.mock.method(global,'setTimeout',(fn,ms,...args)=>ms===7000?(expire=fn,schedule(fn,ms)):schedule(fn,ms,...args));
  prober.startRouterStatusProber({client:fake,timeoutMs:1000});
  try {
    await tenants.run(7,async()=>{
      const pending=prober.probeOnce();
      expire();
      await pending;
      assert.equal(prober.getRouterStatusSnapshot().state,'offline');
      hung=false;
      await prober.probeOnce();
      finish(null);
      await new Promise(resolve=>setImmediate(resolve));
      const recovered=prober.getRouterStatusSnapshot();
      assert.equal(recovered.state,'online');
      assert.deepEqual(recovered.data.sessions,[]);
    });
  } finally {await prober.stopRouterStatusProber();}
});

test('explicit VPN selection must agree with the authoritative tenant IP binding',async t=>{
  mockConnection(t);
  db.query.mock.mockImplementation(async()=>rows({id:82}));
  const res=response();
  await devices.testConnection(req({...row,host:'10.190.0.12',vpn_client_id:83,password:'fixture'}),res);
  assert.equal(res.statusCode,403);
  assert.equal(service.testConnection.mock.callCount(),0);
});
