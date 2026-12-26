'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const dnatService = require('../services/routerVpsDnatService');

test('validateDnatTarget enforces customer PPPoE subnets and allowed ports', () => {
  for (const ip of ['127.0.0.1', '10.190.0.11', '10.191.0.2', '10.200.11.2', '172.21.21.2', '192.168.1.1']) {
    assert.throws(
      () => dnatService.validateDnatTarget({ targetIp: ip, targetPort: 80 }),
      { code: 'ROUTER_DNAT_SUBNET_BLOCKED' }
    );
  }
  for (const port of [22, 23, 5432, 8728, 8729]) {
    assert.throws(
      () => dnatService.validateDnatTarget({ targetIp: '10.50.0.2', targetPort: port }),
      { code: 'ROUTER_DNAT_PORT_BLOCKED' }
    );
  }
  for (const ip of ['10.20.0.209', '10.50.0.2', '10.82.0.15', '100.65.96.10']) {
    assert.deepEqual(
      dnatService.validateDnatTarget({ targetIp: ip, targetPort: 8443 }),
      { targetIp: ip, targetPort: 8443 }
    );
  }
});

test('resolveRedirectTarget upgrades 307 http:8888 to https:8443 on same target IP', async () => {
  const transport = {
    request(_opts, cb) {
      const req = new EventEmitter();
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 307;
        res.headers = { location: 'https://10.50.0.2:8443' };
        res.resume = () => {};
        cb(res);
      };
      req.destroy = () => {};
      return req;
    }
  };
  const upgraded = await dnatService.resolveRedirectTarget('10.50.0.2', 8888, { transport });
  assert.deepEqual(upgraded, { protocol: 'https', targetPort: 8443 });

  const foreignTransport = {
    request(_opts, cb) {
      const req = new EventEmitter();
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 302;
        res.headers = { location: 'https://10.190.0.11:443' };
        res.resume = () => {};
        cb(res);
      };
      req.destroy = () => {};
      return req;
    }
  };
  const kept = await dnatService.resolveRedirectTarget('10.50.0.2', 80, { transport: foreignTransport });
  assert.deepEqual(kept, { protocol: 'http', targetPort: 80 });
});

test('createOrReuseForward reuses unexpired rule, extends TTL, and prunes expired rules', async () => {
  dnatService.clearForwards();
  const syncedPayloads = [];
  const helperRunner = async (payload) => {
    syncedPayloads.push(payload);
    return { ok: true, count: payload.rules.length };
  };
  const transport = {
    request(_opts, cb) {
      const req = new EventEmitter();
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 307;
        res.headers = { location: 'https://10.50.0.2:8443' };
        res.resume = () => {};
        cb(res);
      };
      req.destroy = () => {};
      return req;
    }
  };

  const t0 = 1_700_000_000_000;
  const first = await dnatService.createOrReuseForward(
    { tenantId: 1, customerId: 42, targetIp: '10.50.0.2', targetPort: 8888 },
    { helperRunner, transport, now: t0 }
  );
  assert.equal(first.protocol, 'https');
  assert.equal(first.targetPort, 8443);
  assert.ok(first.publicPort >= 26000 && first.publicPort <= 26999);
  assert.equal(first.dnatUrl, `https://72.62.245.143:${first.publicPort}/`);
  assert.equal(syncedPayloads.length, 1);
  assert.deepEqual(syncedPayloads[0], {
    op: 'sync',
    rules: [{ publicPort: first.publicPort, targetIp: '10.50.0.2', targetPort: 8443 }]
  });

  const reused = await dnatService.createOrReuseForward(
    { tenantId: 1, customerId: 42, targetIp: '10.50.0.2', targetPort: 8888 },
    { helperRunner, transport, now: t0 + 60_000 }
  );
  assert.equal(reused.publicPort, first.publicPort);
  assert.ok(reused.expiresAt > first.expiresAt);
  assert.equal(syncedPayloads.length, 1);

  const removed = await dnatService.pruneExpired({ helperRunner, now: reused.expiresAt + 1 });
  assert.equal(removed, 1);
  assert.equal(syncedPayloads.length, 2);
  assert.deepEqual(syncedPayloads[1], { op: 'sync', rules: [] });
});
