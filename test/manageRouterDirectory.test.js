'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../services/routerRemoteService');
const worker = require('../jobs/remoteSessionCleanup');
const tunnel = require('../services/remoteTunnelService');
const routes = require('../routes/remoteRouterRoutes');
const db = require('../db');

async function call(path, body) {
  const route = routes.stack.find(layer => layer.route?.path === path).route;
  let result, status = 200;
  await route.stack.at(-1).handle({tenantId:7, params:{customerId:'1',id:'1',sessionId:'1'}, query:{page:2,limit:1,q:'ab'},body},{
    json(data) { result=data; }, status(n){ status=n; return this; }
  });
  return {status,...result};
}

test('session GETs are pure reads and expired sessions cannot open',async t=>{
  const cleanup=t.mock.method(tunnel,'cleanupExpired',()=>assert.fail('GET cleanup'));
  t.mock.method(db,'query',async sql=>{
    assert.match(sql,/^\s*SELECT/);
    assert.match(sql,/tenant_id/);
    if (sql.includes('FROM customers')) return {rows:[{id:1}]};
    if (sql.includes('LEFT JOIN customers')) {
      assert.match(sql,/END > NOW/);
      return {rows:[{id:2,status:'active'},{id:1,status:'pending'}]};
    }
    return {rows:[{id:1,status:'active',expires_at:new Date(0)}]};
  });
  for(const path of ['/customers/:id/remote-app-code/status','/remote-router/admin/code/:sessionId/status']){
    const out=await call(path);
    assert.equal(out.session.status,'expired');
    assert.equal(out.openPath,null);
    assert.equal(out.connected,false);
  }
  const list=await call('/remote-router/admin/sessions');
  assert.deepEqual([list.total,list.hasMore,list.sessions[0].id],[2,false,1]);
  assert.equal(cleanup.mock.callCount(),0);
});

test('worker skips overlapping runs and expires tenant tunnels',async()=>{
  let runs=0;
  const each=async fn=>{runs++;return [{ok:true,value:await fn(7)}];};
  const cleanup=({tenantId})=>tunnel.cleanupExpired({tenantId,query:async(sql,args)=>{
    assert.match(sql,/status='expired'/);
    assert.match(sql,/tenant_id=\$2/);
    assert.equal(args[1],7);
    return {rows:[{id:8123}]};
  }});
  tunnel.tunnels.set(8123,{pending:new Map()});
  await Promise.all([worker.run(each,cleanup),worker.run(each,cleanup)]);
  assert.equal(tunnel.tunnels.has(8123),false);
  assert.equal(runs,1);
});

test('search and online pages use tenant-scoped reads and count all matches',async t=>{
  t.mock.method(require('../services/routerStatusProber'),'getRouterStatusSnapshot',()=>null);
  const rows=[1,2,3].map(id=>({id,username:String(id),live_ip:'192.0.2.1',received_at:new Date(),matches:'3'}));
  t.mock.method(db,'query',async(sql,params)=>{
    assert.match(sql,/^\s*SELECT/);
    assert.equal(params[0],7);
    return {rows:sql.includes('ILIKE')?rows.slice(params[4],params[4]+params[3]):rows};
  });
  for(const [endpoint,key] of [['online','routers'],['search','customers']]){
    const out=await call('/remote-router/admin/'+endpoint);
    assert.deepEqual([out.total,out.hasMore,out[key][0].id],[3,true,2]);
  }
});

test('passive observations expire and never cross customer, tenant or IP',t=>{
  let now=1000;
  t.mock.method(Date,'now',()=>now);
  const ip='192.0.2.1';
  svc.rememberAccess(7,1,ip,{portStatus:'open',detectedPort:80,detectedProtocol:'http'});
  assert.equal(svc.observedAccess(7,1,ip).detectedPort,80);
  for (const args of [[8,1,ip],[7,2,ip],[7,1,'192.0.2.2']]) assert.equal(svc.observedAccess(...args).portStatus,'unknown');
  now+=180000;
  assert.equal(svc.observedAccess(7,1,ip).portStatus,'unknown');
});

test('custom port saves and clears are explicit and tenant scoped',async t=>{
  const path='/remote-router/admin/customers/:customerId/mgmt-port';
  const writes=[];
  t.mock.method(db,'query',async(sql,args)=>{
    assert.match(sql,/WHERE id=\$2 AND tenant_id=\$3/);
    writes.push(args);
    return {rows:[{id:1}]};
  });
  for(const port of [0,1.5,65536,undefined,true]) assert.equal((await call(path,{port})).status,400);
  for(const port of [1,65535,null]) assert.equal((await call(path,{port})).status,200);
  assert.deepEqual(writes,[[1,1,7],[65535,1,7],[null,1,7]]);
});

test('directory sorts observed results, disables unavailable actions and filters locally',()=>{
  const source=require('node:fs').readFileSync('public/js/manage-customer-router.js','utf8');
  const start=source.indexOf('  var currentList');
  const end=source.indexOf('  async function loadOnline',start);
  function el(tag,cls,text){
    return {tag,cls,text,children:[],appendChild(child){this.children.push(child);},
      replaceChildren(...nodes){this.children=nodes;},setAttribute(name,value){this[name]=value;},
      addEventListener(name,handler){this[name]=handler;},querySelector(){return {focus(){}};}};
  }
  const nodes={mcrOnline:el(),mcrFilters:el()};
  const ui={el,document:{getElementById:id=>nodes[id]},pager(){},clearTimeout(){},onlinePage:1,loadOnline(){},buildDirectIpUrl:c=>'http://'+(c.liveIp||'')};
  require('node:vm').runInNewContext(source.slice(start,end),ui);
  ui.currentList={limit:100,routers:['closed','checking','open'].map(portStatus=>({
    portStatus,detectedPort:8888,username:'Fixture',liveIp:'192.0.2.3'
  }))};
  ui.drawList();
  const rows=()=>nodes.mcrOnline.children[0].children[1].children;
  const buttons=rows().map(row=>row.children[5].children[0].children);
  assert.equal(rows()[0].children[4].children[0].text,':8888');
  assert.equal(buttons[0][0].disabled,false);
  assert.equal(buttons[1][0].disabled,false);
  assert.equal(buttons[2][0]['aria-disabled'],'false');
  assert.equal(buttons[2][1].text,'Set Port');
  nodes.mcrFilters.children.find(b=>b.text==='Open (1)').click();
  assert.equal(rows().length,1);
});

test('resolveCustomer resolves numeric usernames (e.g. 10006) within tenant and Generate Code uses c.id',async()=>{
  const queries=[];
  const row={id:34,tenant_id:1,username:'10006'};
  const resolved=await tunnel.resolveCustomer({
    tenantId:1,
    customerKey:'10006',
    query:async(sql,params)=>{
      queries.push({sql,params});
      return {rows:[row]};
    }
  });
  assert.deepEqual(resolved,row);
  assert.match(queries[0].sql,/LOWER\(username\)=LOWER\(\$1\)/);
  assert.doesNotMatch(queries[0].sql,/WHEN \$1 ~ '\^\[0-9\]\+\$' THEN id::text=\$1/);
  assert.deepEqual(queries[0].params,['10006',1,false]);
  const uiSrc=require('node:fs').readFileSync('public/js/manage-customer-router.js','utf8');
  assert.ok(uiSrc.includes('var custKey = c.id != null ? c.id : c.username;'), 'Generate Code must pass canonical c.id when present');
  const sessStart=uiSrc.indexOf('async function loadSessions');
  const sessEnd=uiSrc.indexOf('function success(',sessStart);
  assert.doesNotMatch(uiSrc.slice(sessStart,sessEnd),/\bc\.liveIp\b/, 'loadSessions must not reference undefined c.liveIp');
});
