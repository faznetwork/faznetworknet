'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const read = file => require('node:fs').readFileSync('public/js/' + file, 'utf8');
const routes = read('admin/230-router-and-init.js');
const devices = read('admin/040-mikrotik-devices.js');

test('router ID survives path parsing, normalization, history and dispatch', () => {
  for (const slug of ['servers','vlans-bridges','firewall']) {
    const pathname = '/admin/network/' + slug;
    const window = {location:{pathname, search:'?routerId=37'}};
    const code = routes.slice(routes.indexOf('function cleanRoute'), routes.indexOf('function commitRoute'));
    const dispatch = routes.slice(routes.indexOf('function dispatchRoute'),routes.indexOf('function showAdminNotFound'));
    const result = vm.runInNewContext(code + dispatch + '\n[routeUrl(readRoute()), dispatchRoute(readRoute())]', {
      URLSearchParams, window, callIfAvailable: (_,args)=>args[0]
    });
    assert.equal(result[0], pathname + '?routerId=37');
    assert.equal(result[1], '37');
  }
});

test('unavailable or ambiguous explicit gateway never selects primary', async () => {
  const js = read('mikrotik-network.js');
  const state = {};
  const load = vm.runInNewContext(js.slice(js.indexOf('async function ensureRoutersLoaded'),js.indexOf('async function loadRouterResources'))+';ensureRoutersLoaded',{
    state, URLSearchParams, window:{location:{search:''}}, api:async()=>({devices:[{id:3,is_active:true},{id:9}]})
  });
  await load('9');
  assert.equal(state.selectedRouterId,'9');
  for (const id of ['','0','32','3x']) {
    await assert.rejects(load(id),/unavailable/);
    assert.equal(state.selectedRouterId,'');
  }
});

test('first DR action only reviews the selected phases and their counts', async () => {
  const review = {querySelector:()=>({focus(){}})};
  const button = {};
  const code = devices.slice(devices.indexOf('applyBtn.onclick ='),devices.indexOf('await runPreview();'));
  vm.runInNewContext(code,{
    applyBtn:button,bodyEl:{querySelectorAll:()=>[{value:'a'}],after(){}},document:{createElement:()=>review},
    previewPhases:[{id:'a',label:'Bridges',counts:{create:2,update:3}},{id:'b',label:'Excluded',counts:{create:7}}],
    pending:null,esc:String,rePreviewBtn:{},target:{router_name:'Router A',host:'10.0.0.5'}
  });
  await button.onclick();
  for(const item of ['Router A','10.0.0.5','Bridges','Create: 2','Update: 3']) assert.ok(review.innerHTML.includes(item));
  assert.doesNotMatch(review.innerHTML,/Excluded/);
  assert.equal(button.textContent,'Confirm and apply');
});

test('action sheets have dedicated bodies, responsive labels and bounded discovery',()=>{
  assert.match(devices,/openRouterSheet\('mikrotikDiscoveryPanel', 'Router Discovery'/);
  assert.match(devices,/openRouterSheet\('mikrotikBackupsPanel', 'Backups & Config History'/);
  assert.match(devices,/\/discovery', \{ timeout: 35000/);
  assert.match(devices,/cell.dataset.label = headers/);
  assert.match(read('backup-history.js'),/data-close-diff/);
  assert.match(devices,/canRecover \? .*data-router-dr-sync/);
});
