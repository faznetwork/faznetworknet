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

test('proxyHttpRequest strips cf/referer/origin headers, sets connection: close and agent: false, and skips GET body', async () => {
  const { EventEmitter } = require('node:events');
  let capturedOpts = null;
  let wroteBody = false;
  const transport = {
    request(opts, cb) {
      capturedOpts = opts;
      const req = new EventEmitter();
      req.write = () => { wroteBody = true; };
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-type': 'text/html' };
        res.complete = true;
        cb(res);
        res.emit('data', Buffer.from('<html><head></head><body>ok</body></html>'));
        res.emit('end');
      };
      req.destroy = () => {};
      return req;
    }
  };
  const session = { token: 'b'.repeat(48), targetIp: '10.20.0.209', targetPort: 80, protocol: 'http' };
  const req = {
    method: 'GET',
    body: Buffer.from('ignored'),
    headers: {
      accept: 'text/html',
      'cf-connecting-ip': '1.2.3.4',
      'cf-ray': 'abc',
      'cdn-loop': 'cloudflare',
      'sec-fetch-dest': 'document',
      origin: 'https://faznetwork.com',
      referer: 'https://faznetwork.com/admin',
      cookie: 'faz.sid=secret; router_lang=en'
    }
  };
  let sentBody = null;
  const res = {
    headersSent: false,
    statusCode: 200,
    headers: {},
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k] = v; },
    send(b) { this.headersSent = true; sentBody = b; }
  };

  await proxyService.proxyHttpRequest(req, res, session, '/', { transport });
  assert.equal(capturedOpts.agent, false);
  assert.equal(capturedOpts.headers.connection, 'close');
  assert.equal(capturedOpts.headers['accept-encoding'], 'identity');
  assert.equal(capturedOpts.headers.host, '10.20.0.209');
  assert.equal(capturedOpts.headers['cf-connecting-ip'], undefined);
  assert.equal(capturedOpts.headers.referer, undefined);
  assert.equal(capturedOpts.headers.origin, undefined);
  assert.equal(capturedOpts.headers['sec-fetch-dest'], undefined);
  assert.equal(capturedOpts.headers['content-length'], undefined);
  assert.equal(capturedOpts.headers.cookie, 'router_lang=en');
  assert.equal(wroteBody, false);
  assert.equal(res.statusCode, 200);
  assert.ok(sentBody.toString('utf8').includes(`<base href="/admin/router-proxy/${session.token}/">`));
});

test('proxyHttpRequest handles upstreamRes close without end and flushes collected body', async () => {
  const { EventEmitter } = require('node:events');
  const transport = {
    request(_opts, cb) {
      const req = new EventEmitter();
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-type': 'text/plain' };
        res.complete = false;
        cb(res);
        res.emit('data', Buffer.from('router-ok'));
        res.emit('close');
      };
      req.destroy = () => {};
      return req;
    }
  };
  const session = { token: 'c'.repeat(48), targetIp: '10.20.0.209', targetPort: 80, protocol: 'http' };
  let sentBody = null;
  const res = {
    headersSent: false,
    statusCode: 0,
    headers: {},
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k] = v; },
    send(b) { this.headersSent = true; sentBody = b; }
  };

  await proxyService.proxyHttpRequest({ method: 'GET', headers: {} }, res, session, '/', { transport });
  assert.equal(res.statusCode, 200);
  assert.equal(sentBody.toString('utf8'), 'router-ok');
});

test('proxyHttpRequest enforces total deadline and responds 504 when upstream hangs', async () => {
  const { EventEmitter } = require('node:events');
  let destroyed = false;
  const transport = {
    request() {
      const req = new EventEmitter();
      req.end = () => {};
      req.destroy = () => { destroyed = true; };
      return req;
    }
  };
  const session = { token: 'd'.repeat(48), targetIp: '10.20.0.209', targetPort: 80, protocol: 'http' };
  let sentBody = null;
  const res = {
    headersSent: false,
    statusCode: 0,
    status(c) { this.statusCode = c; return this; },
    setHeader() {},
    send(b) { this.headersSent = true; sentBody = b; }
  };

  await proxyService.proxyHttpRequest({ method: 'GET', headers: {} }, res, session, '/', { transport, deadlineMs: 40 });
  assert.equal(destroyed, true);
  assert.equal(res.statusCode, 504);
  assert.match(String(sentBody), /timed out/i);
});

test('rewriteHtmlBody rewrites absolute target URLs, meta refresh, and inline JS redirects', () => {
  const token = 'e'.repeat(48);
  const target = { targetIp: '10.20.0.188', targetPort: 80, protocol: 'http' };
  const html = [
    '<html><head>',
    '<meta http-equiv="refresh" content="0; url=http://10.20.0.188/cgi-bin/luci/">',
    '<meta http-equiv="refresh" content="1; url=/status.html">',
    '</head><body>',
    '<a href="http://10.20.0.188/home.asp">Home</a>',
    '<form action="http://10.20.0.188:80/login"></form>',
    '<script>window.location.href = "http://10.20.0.188/index.html";</script>',
    '</body></html>'
  ].join('');
  const out = proxyService.rewriteHtmlBody(html, token, target);
  assert.ok(!out.includes('http://10.20.0.188'), 'raw target origin must not remain in rewritten HTML');
  assert.ok(out.includes(`url=/admin/router-proxy/${token}/cgi-bin/luci/`));
  assert.ok(out.includes(`url=/admin/router-proxy/${token}/status.html`));
  assert.ok(out.includes(`href="/admin/router-proxy/${token}/home.asp"`));
  assert.ok(out.includes(`action="/admin/router-proxy/${token}/login"`));
  assert.ok(out.includes(`window.location.href = "/admin/router-proxy/${token}/index.html"`));
});

test('rewriteLocationHeader keeps both root-relative and absolute 10.20.x.x redirects inside proxy', () => {
  const token = 'f'.repeat(48);
  const target = { targetIp: '10.20.0.221', targetPort: 8888, protocol: 'http' };
  assert.equal(
    proxyService.rewriteLocationHeader('http://10.20.0.221:8888/webpages/login.html', token, target),
    `/admin/router-proxy/${token}/webpages/login.html`
  );
  assert.equal(
    proxyService.rewriteLocationHeader('/index.html?ok=1', token, target),
    `/admin/router-proxy/${token}/index.html?ok=1`
  );
});
