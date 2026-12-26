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

test('buildProxyUpstreamHeaders, rewriteProxyLocation, and rewriteProxySetCookie rewrite Host/Origin/Referer/Location/Cookies', () => {
  const entry = {
    publicPort: 26335,
    targetIp: '10.50.0.2',
    targetPort: 8443,
    upstreamProtocol: 'https'
  };

  // Same-origin proxy Referer + Origin -> rewritten to https://10.50.0.2:8443
  const subHeaders = dnatService.buildProxyUpstreamHeaders({
    url: '/js/libs/jquery.min.js?t=4410bc3b',
    headers: {
      origin: 'https://vpn.faznetwork.com:26335',
      referer: 'https://vpn.faznetwork.com:26335/',
      cookie: 'sysauth=abc',
      'cf-connecting-ip': '1.2.3.4',
      'sec-fetch-dest': 'script'
    }
  }, entry, 'vpn.faznetwork.com');
  assert.equal(subHeaders.host, '10.50.0.2:8443');
  assert.equal(subHeaders.connection, 'keep-alive');

  const httpEntry = { publicPort: 26931, targetIp: '10.20.0.236', targetPort: 80, upstreamProtocol: 'http' };
  const httpHeaders = dnatService.buildProxyUpstreamHeaders({ url: '/', headers: {} }, httpEntry, 'vpn.faznetwork.com');
  assert.equal(httpHeaders.host, '10.20.0.236');
  assert.equal(httpHeaders.connection, 'close');
  assert.equal(subHeaders.origin, 'https://10.50.0.2:8443');
  assert.equal(subHeaders.referer, 'https://10.50.0.2:8443/');
  assert.equal(subHeaders.cookie, 'sysauth=abc');
  assert.equal(subHeaders['cf-connecting-ip'], undefined);
  assert.equal(subHeaders['sec-fetch-dest'], undefined);

  // Foreign Referer on GET / -> stripped completely
  const rootForeign = dnatService.buildProxyUpstreamHeaders({
    url: '/',
    headers: { referer: 'https://faznetwork.com/admin' }
  }, entry, 'vpn.faznetwork.com');
  assert.equal(rootForeign.referer, undefined);

  // Foreign Referer on sub-resource -> replaced with upstreamOrigin/
  const subForeign = dnatService.buildProxyUpstreamHeaders({
    url: '/js/libs/jquery.min.js',
    headers: { referer: 'https://faznetwork.com/admin' }
  }, entry, 'vpn.faznetwork.com');
  assert.equal(subForeign.referer, 'https://10.50.0.2:8443/');

  // Location & Set-Cookie rewriting
  assert.equal(
    dnatService.rewriteProxyLocation('https://10.50.0.2:8443/webpages/login.html', entry, 'vpn.faznetwork.com'),
    'https://vpn.faznetwork.com:26335/webpages/login.html'
  );
  assert.equal(
    dnatService.rewriteProxyLocation('/cgi-bin/luci/', entry, 'vpn.faznetwork.com'),
    '/cgi-bin/luci/'
  );
  assert.deepEqual(
    dnatService.rewriteProxySetCookie(['sysauth=xyz; Path=/; Domain=10.50.0.2; HttpOnly']),
    ['sysauth=xyz; Path=/; HttpOnly']
  );
});

test('createOrReuseForward binds listener, syncs ephemeral_input, reuses TTL, and closes on expiry', async () => {
  dnatService.clearForwards();
  const syncedPayloads = [];
  let closedCount = 0;
  const helperRunner = async (payload) => {
    syncedPayloads.push(payload);
    return { ok: true, count: payload.ports.length };
  };
  const serverFactory = () => ({
    close() { closedCount++; },
    closeAllConnections() {}
  });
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
    { helperRunner, serverFactory, transport, now: t0 }
  );
  assert.equal(first.protocol, 'https');
  assert.equal(first.upstreamProtocol, 'https');
  assert.equal(first.targetPort, 8443);
  assert.ok(first.publicPort >= 26000 && first.publicPort <= 26999);
  assert.equal(first.dnatUrl, `https://vpn.faznetwork.com:${first.publicPort}/`);
  assert.deepEqual(syncedPayloads[0], { op: 'sync_input', ports: [first.publicPort] });

  const reused = await dnatService.createOrReuseForward(
    { tenantId: 1, customerId: 42, targetIp: '10.50.0.2', targetPort: 8888 },
    { helperRunner, serverFactory, transport, now: t0 + 60_000 }
  );
  assert.equal(reused.publicPort, first.publicPort);
  assert.ok(reused.expiresAt > first.expiresAt);
  assert.equal(syncedPayloads.length, 1);

  const removed = await dnatService.pruneExpired({ helperRunner, now: reused.expiresAt + 1 });
  assert.equal(removed, 1);
  assert.equal(closedCount, 1);
  assert.deepEqual(syncedPayloads[1], { op: 'sync_input', ports: [] });
});

test('proxyToUpstream enforces max 2 concurrent upstream requests per session', async () => {
  let active = 0;
  let maxActive = 0;
  const transport = {
    request(_opts, cb) {
      const req = new EventEmitter();
      req.end = () => {
        active++;
        if (active > maxActive) maxActive = active;
        setTimeout(() => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = { 'content-length': '2', 'content-type': 'text/plain' };
          cb(res);
          res.emit('data', Buffer.from('ok'));
          res.emit('end');
          active--;
        }, 20);
      };
      req.destroy = () => {};
      return req;
    }
  };
  const entry = { publicPort: 26335, targetIp: '10.50.0.2', targetPort: 8443, upstreamProtocol: 'https' };
  const makeRes = () => ({
    headersSent: false,
    writableEnded: false,
    writeHead() { this.headersSent = true; },
    end() { this.writableEnded = true; }
  });

  await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      dnatService.proxyToUpstream({ method: 'GET', url: `/a${i}.js`, headers: {} }, makeRes(), entry, 'vpn.faznetwork.com', { transport })
    )
  );
  assert.equal(maxActive, 2);
});

test('proxyToUpstream retries once when GET response truncates before Content-Length', async () => {
  let attempt = 0;
  const transport = {
    request(_opts, cb) {
      const req = new EventEmitter();
      req.end = () => {
        attempt++;
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-length': '10', 'content-type': 'application/javascript' };
        cb(res);
        if (attempt === 1) {
          res.emit('data', Buffer.from('1234'));
          res.emit('close');
        } else {
          res.emit('data', Buffer.from('1234567890'));
          res.emit('end');
        }
      };
      req.destroy = () => {};
      return req;
    }
  };
  const entry = { publicPort: 26335, targetIp: '10.50.0.2', targetPort: 8443, upstreamProtocol: 'https' };
  let status = 0;
  let body = null;
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(s) { status = s; this.headersSent = true; },
    end(b) { body = b; this.writableEnded = true; }
  };

  await dnatService.proxyToUpstream(
    { method: 'GET', url: '/js/su/widgets.js', headers: {} },
    res,
    entry,
    'vpn.faznetwork.com',
    { transport, retryDelayMs: 5 }
  );
  assert.equal(attempt, 2);
  assert.equal(status, 200);
  assert.equal(body.toString('utf8'), '1234567890');
});
