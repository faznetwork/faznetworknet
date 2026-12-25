'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const proxyService = require('../services/routerRemoteProxyService');
const remoteService = require('../services/routerRemoteService');
const controller = require('../controllers/routerRemoteController');

test('SSRF guard blocks internal management/metadata IPs and disallowed ports', () => {
  for (const ip of ['127.0.0.1', '169.254.169.254', '0.0.0.1', '10.190.0.1', '10.191.0.2', '10.200.11.2', '172.21.21.2']) {
    assert.throws(
      () => proxyService.validateProxyTarget({ targetIp: ip, targetPort: 80, protocol: 'http' }),
      { code: 'ROUTER_PROXY_SSRF_BLOCKED' }
    );
  }
  for (const port of [22, 23, 5432, 8728, 8729]) {
    assert.throws(
      () => proxyService.validateProxyTarget({ targetIp: '10.20.0.234', targetPort: port, protocol: 'http' }),
      { code: 'ROUTER_PROXY_PORT_BLOCKED' }
    );
  }
  const ok = proxyService.validateProxyTarget({ targetIp: '10.20.0.234', targetPort: 8080, protocol: 'http' });
  assert.deepEqual(ok, { targetIp: '10.20.0.234', targetPort: 8080, protocol: 'http' });
});

test('Proxy session enforces tenant isolation, expiry, and token format', () => {
  proxyService.clearProxySessions();
  const now = 1_700_000_000_000;
  const session = proxyService.createProxySession({
    tenantId: 1,
    customerId: 10,
    targetIp: '10.20.0.50',
    targetPort: 80,
    protocol: 'http',
    now
  });
  assert.match(session.token, /^[0-9a-f]{48}$/);
  assert.ok(proxyService.getProxySession(session.token, 1, now + 1000));
  assert.equal(proxyService.getProxySession(session.token, 2, now + 1000), null);
  assert.equal(proxyService.getProxySession('bad-token', 1, now + 1000), null);
  assert.equal(proxyService.getProxySession(session.token, 1, now + proxyService.PROXY_TTL_MS + 1), null);
});

test('Location, Set-Cookie, and HTML root-relative rewriting preserve proxy prefix', () => {
  const token = 'a'.repeat(48);
  const session = { targetIp: '10.20.0.50', targetPort: 80, protocol: 'http' };
  assert.equal(
    proxyService.rewriteLocationHeader('http://10.20.0.50/login.html?x=1', token, session),
    `/admin/router-proxy/${token}/login.html?x=1`
  );
  assert.equal(
    proxyService.rewriteLocationHeader('/user/home.asp', token, session),
    `/admin/router-proxy/${token}/user/home.asp`
  );
  const cookies = proxyService.rewriteSetCookieHeader(['SESSIONID=abc; Path=/; Domain=10.20.0.50; HttpOnly'], token);
  assert.ok(cookies[0].includes(`Path=/admin/router-proxy/${token}/`));
  assert.ok(!/Domain=/i.test(cookies[0]));

  const html = '<html><head><link href="/css/app.css"></head><body><form action="/login"><img src="/logo.png"><script src="//cdn.example/x.js"></script></form></body></html>';
  const rewritten = proxyService.rewriteHtmlBody(html, token);
  assert.ok(rewritten.includes(`<base href="/admin/router-proxy/${token}/">`));
  assert.ok(rewritten.includes(`href="/admin/router-proxy/${token}/css/app.css"`));
  assert.ok(rewritten.includes(`action="/admin/router-proxy/${token}/login"`));
  assert.ok(rewritten.includes(`src="/admin/router-proxy/${token}/logo.png"`));
  assert.ok(rewritten.includes('src="//cdn.example/x.js"'));
});

test('accessRouter mints proxyUrl alongside directUrl', async (t) => {
  proxyService.clearProxySessions();
  t.mock.method(remoteService, 'resolveAccessTarget', async () => ({
    customer: { id: 55 },
    liveIp: '10.20.0.234',
    liveIpSource: 'pppoe',
    directUrl: 'http://10.20.0.234:8080',
    port: 8080,
    protocol: 'http',
    portSource: 'detected',
    method: 'local',
    detected: false
  }));
  t.mock.method(remoteService, 'rememberAccess', () => {});

  const req = { params: { id: '55' }, session: { tenantId: 1, adminUser: 'rabbi' }, tenantId: 1, tenantCustomer: { id: 55 } };
  let payload = null;
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(p) { payload = p; return this; } };
  await controller.accessRouter(req, res);
  assert.equal(payload.success, true);
  assert.equal(payload.directUrl, 'http://10.20.0.234:8080');
  assert.match(payload.proxyUrl, /^\/admin\/router-proxy\/[0-9a-f]{48}\/$/);
});
