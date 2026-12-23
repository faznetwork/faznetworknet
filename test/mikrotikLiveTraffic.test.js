'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const db = require('../db');
const mikrotik = require('../services/mikrotikService');
const controller = require('../controllers/devicesController');
const { requireRole } = require('../middleware/rbac');

function response() {
  return {
    statusCode: 200,
    set(key, value) { this[key] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('live traffic inherits the authenticated devices mount', async () => {
  const server = fs.readFileSync(require.resolve('../server'), 'utf8');
  assert.match(server, /app\.use\("\/api\/devices",requireRole\(\["super_admin","admin"\]\),devicesRoutes\)/);
  const router = require('../routes/devicesRoutes');
  const route = router.stack.find(layer => layer.route?.path === '/:id/live-traffic').route;
  assert.equal(route.methods.get, true);
  assert.equal(route.stack[0].handle, controller.getLiveTraffic);
  const res = response();
  await requireRole(['super_admin','admin'])({originalUrl:'/api/devices/3/live-traffic'}, res, assert.fail);
  assert.equal(res.statusCode, 401);
});

test('traffic requires one interface and scoped router, reads only, uses monitor-traffic once', async t => {
  const commands = [];
  const reads = [];
  t.mock.method(db, 'query', async (sql, params) => {
    reads.push(sql);
    assert.match(sql, /^SELECT [^;]+ WHERE id=\$1 AND tenant_id=\$2 LIMIT 1$/);
    return {rows: params[0] === '3' && params[1] === 7 ? [{id:3,tenant_id:7,host:'192.168.1.1'}] : []};
  });
  const runtime = new mikrotik.MikroTikService('3');
  runtime._withConnection = async (_, run) => run({write: async (...args) => {
    commands.push(args);
    return [{'rx-bits-per-second':'12340000','tx-bits-per-second':'500000'}];
  }});
  t.mock.method(mikrotik.runtimePool, 'getRuntime', async router => {
    assert.equal(router.tenant_id, 7);
    return runtime;
  });
  const read = (tenantId, name) => controller.getLiveTraffic({
    params:{id:'3'}, tenantId, query:{interface:name, tenantId:7}
  },response());
  for (const name of ['', 'all','wan,lan',['wan','lan'],'wan\n']) {
    assert.equal((await read(7,name)).statusCode,400);
  }
  assert.equal((await read(null,'wan')).statusCode,400);
  assert.equal(reads.length,0);
  assert.equal((await read(8,'wan')).statusCode,404);
  assert.equal(commands.length,0);
  const res = await read(7,'wan');
  assert.equal(res['Cache-Control'],'no-store');
  assert.deepEqual(res.body,{success:true,rx_mbps:12.34,tx_mbps:0.5});
  assert.equal(reads.length,2);
  assert.deepEqual(commands,[['/interface/monitor-traffic',['=interface=wan','=once=']]]);
});
