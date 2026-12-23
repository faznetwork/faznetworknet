'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {execFileSync} = require('node:child_process');
const db = require('../db');
const vpn = require('../services/vpn/linuxVpnProvider');
const alloc = require('../services/vpn/vpnAddressAllocator');
const controller = require('../controllers/vpnController');
const {runVpnExpiration} = require('../jobs/vpnExpirationCron');
process.env.DEVICE_CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const base = {label:'Test', tenantId:7, realOltIp:'172.21.21.2'};
const key = () => Buffer.from(crypto.generateKeyPairSync('x25519').publicKey.export({format:'jwk'}).x,'base64url').toString('base64');
for (const routerOsVersion of [6,7]) {
  test('RouterOS '+routerOsVersion+' defaults to SSTP without automatic exposure', () => {
    const c = alloc.validateClient({...base,routerOsVersion});
    assert.equal(c.protocol,'sstp');
    assert.equal(c.autoApiPort,false);
    assert.equal(c.autoOltPort,false);
    assert.equal(c.autoSuspend,true);
  });
}

test('WireGuard requires v7 and a valid public key', () => {
  const input = {...base,protocol:'wireguard',wgPublicKey:key()};
  assert.throws(()=>alloc.validateClient({...input,routerOsVersion:6}));
  assert.throws(()=>alloc.validateClient({...input,routerOsVersion:7,wgPublicKey:'bad;key'}));
  assert.equal(alloc.validateClient({...input,routerOsVersion:7}).key,input.wgPublicKey);
});

test('pool stops before dynamic range, reserves manual addresses and OLT alias', () => {
  const rows = [];
  for(let i=12;i<=254;i++) {
    const ip = alloc.allocate(rows);
    assert.equal(ip,'10.190.0.'+i);
    rows.push({static_ip:ip});
  }
  assert.throws(()=>alloc.allocate(rows),/exhausted/);
  assert.equal(alloc.allocate(Array.from({length:9},(_,i)=>({virtual_olt_ip:'10.200.'+(i+2)+'.2'})),true),'10.200.12.2');
});

test('public and internal ports have separate policies and targets are client-bound', () => {
  for (const p of [1024,65535]) assert.equal(alloc.port(p,true),p);
  for (const p of [443,1023,65536,21102,21443,51820,'1234;exit','1234\n']) assert.throws(()=>alloc.port(p,true));
  for (const p of [80,443,161,22,1102,8291,8728,8729]) assert.equal(alloc.port(p),p);
  assert.throws(()=>alloc.port(23));
  assert.throws(()=>alloc.validateClient({...base,sstpUsername:'admin;exit'}));
  assert.throws(()=>alloc.validateForward({static_ip:'10.190.0.12'},{targetIp:'10.190.0.13',targetPort:443,publicPort:20443}));
});

test('Python helper accepts multi-prefix peers and commits a single validated batch', () => {
  execFileSync(process.platform==='win32'?'python':'python3',['-B','-c',String.raw`
import runpy, pathlib, io
from unittest.mock import patch
h=runpy.run_path('scripts/vps/linuxVpnHelper.py')
assert h['prefixes']('10.190.0.11/32 10.200.11.2/32,\t10.191.0.2/32')==['10.190.0.11/32','10.200.11.2/32','10.191.0.2/32']
assert h['prefixes']('(none)')==[]
c=dict(id='1',tenant='1',ip='10.190.0.12',key=None,alias='10.200.12.2',password='a'*48,username='vpn1',protocol='sstp',forwards=[])
f=dict(target=c['alias'],port=20443,destination=443,protocol='tcp')
c['forwards']=[f]
h['validate']([c])
for field,value in [('port',21102),('port',21443),('port',51820),('destination',23),('protocol','tcp;exit'),('target','10.200.11.2')]:
    try: h['validate']([dict(c,forwards=[dict(f,**{field:value})])])
    except ValueError: pass
    else: raise AssertionError(field)
rules=h['rules']([c],{c['ip']:'ppp3'})
assert '10.200.12.2:443' in rules and '21102' not in rules and '21443' not in rules
assert rules.count('flush chain inet faz faz_')==3
calls=[]
def run(*args):
    calls.append(args)
    if fail: raise ValueError()
h['nft_batch'].__globals__['run']=run
with patch('tempfile.NamedTemporaryFile') as tmp:
    batch=tmp.return_value.__enter__.return_value
    batch.name='test'
    fail=True
    try: h['nft_batch'](rules)
    except ValueError: pass
    assert len(calls)==1 and '-c' in calls[0]
    fail=False
    h['nft_batch'](rules)
    assert len(calls)==3 and '-c' in calls[1] and '-c' not in calls[2]
    batch.write.assert_called_with(rules)
`]);
});

test('installer transforms audited hooks once and rejects partial or public CLI layouts', () => {
  execFileSync(process.platform==='win32'?'python':'python3',['-B','-c',String.raw`
from pathlib import Path
src=Path('scripts/vps/install-faz-vpn-helper.sh').read_text().split("<<'PY'\n")[1].split('\ndef replace')[0]
exec(src)
fixture="""table inet faz {
 chain public_in {
 type nat hook prerouting priority dstnat; policy accept;
 tcp dport 21102 accept
 }
 chain public_out {
 type nat hook postrouting priority srcnat; policy accept;
 tcp dport 21443 accept
 }
 chain forward {
 type filter hook forward priority filter;
 policy drop;
 }
}"""
result=prepare(fixture)
assert prepare(result)==result and result.count('jump faz_')==3
assert '21102' in result and '21443' in result
assert cli(cli(''))==cli('')
for fn,arg in [(prepare,result.replace('jump faz_pre','')), (cli,'[cli]\ntcp=0.0.0.0:2001')]:
    try: fn(arg)
    except ValueError: pass
    else: raise AssertionError()
`]);
});

// Stateful transaction double. Unknown SQL fails the test, no database or gateway access.
function store(t) {
  const clients=[], rules=[];
  async function query(sql,p=[]) {
    const c=clients.find(r=>r.id===p[0]);
    const result=rows=>({rows,rowCount:rows.length});
    if(sql.includes('advisory')) return result([]);
    if(sql.includes('FROM tenants')) return result([{id:7}]);
    if(sql.startsWith('SELECT static_ip') || sql.includes('ORDER BY id FOR UPDATE')) return result(clients);
    if(sql.startsWith('INSERT INTO vpn_clients')) {
      const row={id:clients.length+1,tenant_id:p[0],sstp_username:p[2],encrypted_sstp_password:p[3],static_ip:p[4],
        expires_at:new Date(Date.now()+86400000),protocol:p[6],wg_public_key:p[7],virtual_olt_ip:p[8],real_olt_ip:p[9],
        auto_suspend:p[10],status:'provisioned',sync_pending:true};
      clients.push(row);
      return result([row]);
    }
    if(sql.includes('FROM vpn_clients WHERE id=')) return result(c?[c]:[]);
    if(sql.startsWith('SELECT public_port')) return result(rules);
    if(sql.startsWith('INSERT INTO vpn_port')) rules.push({id:rules.length+1,vpn_client_id:p[0],public_port:p[2],target_ip:p[3],target_port:p[4],protocol:p[5],enabled:true});
    else if(sql.startsWith('SELECT * FROM vpn_port')) return result(rules.filter(f=>f.enabled));
    else if(sql.includes('SET enabled=$3') || sql.startsWith('DELETE FROM vpn_port')) {
      const f=rules.find(x=>x.id===p[0] && x.vpn_client_id===p[1]);
      if(!f) return result([]);
      if(p.length===2) rules.splice(rules.indexOf(f),1);
      else f.enabled=p[2];
    } else if(sql.includes('SET expires_at=GREATEST')) { c.expires_at=new Date(+c.expires_at+p[1]*86400000); c.status='provisioned'; }
    else if(sql.includes('SET status=$2')) c.status=p[1];
    else if(sql.includes('SET sync_pending=true')) Object.assign(c,{sync_pending:true,delete_pending:p[1]});
    else if(sql.includes('SET sync_failed=true')) clients.forEach(x=>x.sync_failed=true);
    else if(sql.includes('SET sync_pending=false')) clients.forEach(x=>Object.assign(x,{sync_pending:false,sync_failed:false}));
    else if(sql.startsWith('DELETE FROM vpn_clients')) clients.splice(0,clients.length,...clients.filter(x=>!x.delete_pending));
    else if(sql.includes("SET status='expired'") && sql.includes('AND auto_suspend')) {
      const due=clients.filter(x=>x.auto_suspend && x.expires_at<=Date.now());
      due.forEach(x=>x.status='expired');
      return result(due);
    } else if(sql.includes('SET enabled=false')) rules.forEach(f=>{if(clients[f.vpn_client_id-1].status==='expired') f.enabled=false;});
    else if(sql.includes('SELECT 1 FROM vpn_clients')) return result(clients);
    else if(sql.includes('JOIN vpn_chr_config')) return result([]);
    else throw Error('Unexpected SQL '+sql);
    return result([{}]);
  }
  t.mock.method(db,'withTransaction',async fn=>fn({query}));
  const sync=()=>vpn.reconcile({run:async req=>req});
  return {clients,rules,query,sync};
}

test('SSTP credentials, truncated interface, both OLT protocols and opt-in HTTPS',async t=>{
  const {rules}=store(t);
  const row=await vpn.change('create',{...base,sstpUsername:'a'.repeat(48),autoOltPort:true,autoSuspend:false});
  assert.equal(row.auto_suspend,false);
  assert.equal(rules.length,1);
  assert.equal(rules[0].target_port,443);
  const {manual,script}=vpn.setup(row);
  assert.ok(manual.password && script.includes('verify-server-certificate=yes'));
  const name=script.match(/add name="([^"]+)"/)[1];
  assert.equal(name.length,48);
  assert.ok(script.includes('in-interface='+name+' ') && script.includes('udp dst-port=161') && script.includes('tcp dst-port=80,443,22'));
});

test('Linux lifecycle, tenant rejection, toggle and delete, interrupted revocation retry',async t=>{
  const {clients,sync}=store(t);
  const c=await vpn.change('create',{...base,protocol:'wireguard',routerOsVersion:7,wgPublicKey:key()});
  const serverKey=key();
  assert.equal(vpn.setup(c,serverKey).manual.serverKey,serverKey);
  assert.equal((await sync()).clients[0].forwards.length,0);
  await assert.rejects(vpn.change('suspend',{tenantId:9},1));
  const before=+c.expires_at;
  await vpn.change('renew',{...base,days:30},1);
  assert.equal(+c.expires_at-before,30*86400000);
  await vpn.change('forward',{...base,targetIp:c.virtual_olt_ip,targetPort:443},1);
  assert.equal((await sync()).clients[0].forwards[0].destination,443);
  for (const enabled of [false,true]) {
    await vpn.change('toggle',{...base,enabled,forwardId:1},1);
    assert.equal((await sync()).clients[0].forwards.length,Number(enabled));
  }
  await vpn.change('removeForward',{...base,forwardId:1},1);
  assert.equal((await sync()).clients[0].forwards.length,0);
  await vpn.change('suspend',base,1);
  assert.equal((await sync()).clients.length,0);
  await vpn.change('resume',base,1);
  assert.equal((await sync()).clients.length,1);
  await vpn.change('delete',base,1);
  await assert.rejects(vpn.reconcile({run:async()=>{throw Error();}}));
  assert.ok(c.sync_pending && c.delete_pending && c.sync_failed);
  assert.equal((await sync()).clients.length,0);
  assert.equal(clients.length,0);
});

test('cron revokes expired SSTP and WireGuard, retaining opt-out clients',async t=>{
  const {clients,rules,query,sync}=store(t);
  for(const config of [{},{protocol:'wireguard',routerOsVersion:7,wgPublicKey:key()},{autoSuspend:false}]) {
    const c=await vpn.change('create',{...base,...config,autoApiPort:true});
    c.expires_at=new Date(0);
  }
  const report=await runVpnExpiration({query,skipLock:true,linux:{expire:q=>vpn.expire(q,sync)}});
  assert.equal(report.failed,0);
  assert.equal(report.expired,2);
  assert.deepEqual(rules.map(f=>f.enabled),[false,false,true]);
  assert.equal((await sync()).clients[0].ip,clients[2].static_ip);
});

test('forward controller requires explicit provider and passes validated client context',async t=>{
  const res={set(){return this;},status(n){this.code=n;return this;},json(body){return body;}};
  const req={method:'PATCH',params:{id:'9'},body:{vpnClientId:'3',tenantId:7,enabled:true}};
  await controller.togglePortForward(req,res);
  assert.equal(res.code,400);
  t.mock.method(vpn,'change',async(action,b,id)=>{
    assert.equal(action,'toggle');assert.equal(b.forwardId,'9');assert.equal(id,'3');return {id};
  });
  t.mock.method(vpn,'reconcile',async()=>{throw Error();});
  req.body.provider='linux_hybrid';
  assert.equal((await controller.togglePortForward(req,res)).pending,true);
  assert.equal(res.code,202);
});

test('inventory distinguishes offline, failed, pending, inactive and unavailable without leaking credentials',async t=>{
  const rows=[{}, {sync_pending:true}, {sync_failed:true}, {status:'suspended'}, {status:'expired'}]
    .map((r,i)=>({id:i+1,tenant_id:7,protocol:'sstp',static_ip:'10.190.0.'+(12+i),auto_suspend:false,
      status:'provisioned',encrypted_sstp_password:'fixture',...r}));
  t.mock.method(db,'query',async sql=>{
    assert.match(sql,/^SELECT/);
    return {rows:sql.includes('FROM vpn_clients') ? rows : []};
  });
  let available=false;
  t.mock.method(vpn,'helper',async ({op})=>{
    assert.equal(op,'status');
    if (!available) throw Error();
    return {online:[]};
  });
  const res={set(){return this;},json(data){return data;}};
  const read=()=>controller.listClients({method:'GET',query:{provider:'linux_hybrid'}},res);
  const data=await read();
  assert.deepEqual(data.clients.map(c=>c.status),['gateway_unavailable','sync_pending','sync_failed','suspended','expired']);
  assert.equal(data.clients[0].autoSuspend,false);
  assert.equal(data.clients[0].online,null);
  assert.ok(!JSON.stringify(data).includes('fixture'));
  available=true;
  const current=(await read()).clients[0];
  assert.equal(current.status,'provisioned');
  assert.equal(current.online,false);
});

test('Legacy client and forward listings do not initialize CHR on GET',async t=>{
  t.mock.method(db,'query',async sql=>{
    assert.match(sql,/^SELECT/);
    return {rows:[]};
  });
  const res={set(){return this;},json(data){return data;}};
  for (const handler of [controller.listClients,controller.listPortForwards]) {
    const data=await handler({method:'GET',query:{provider:'chr'}},res);
    assert.equal(data.success,true);
    assert.deepEqual(data.clients,[]);
  }
});
