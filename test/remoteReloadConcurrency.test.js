'use strict';
// Remote-router reload fixes: concurrent asset relay, hop-by-hop/gzip
// header normalization, router-cookie round-trip, reconnect grace.
// No database: session lookup is stubbed; the proxy runs through a real
// express app on loopback with a mock tunnel.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const svc = require('../services/remoteTunnelService');
const remoteRoutes = require('../routes/remoteRouterRoutes');

test('header normalization: hop-by-hop/gzip stripped, panel cookies only', () => {
  const clean = svc.sanitizeRelayHeaders({
    'content-type': 'text/css', 'content-encoding': 'gzip',
    'transfer-encoding': 'chunked', 'content-length': '9999',
    connection: 'keep-alive', 'keep-alive': 'timeout=5', upgrade: 'h2c',
    te: 'trailers', trailers: 'x', 'set-cookie': ['a=1'],
  });
  assert.deepEqual(Object.keys(clean).sort(), ['content-type', 'set-cookie']);
  // Router login cookie survives; panel session cookies never forward.
  assert.equal(
    svc.stripPanelCookies('connect.sid=panel; sid=router123; faz_customer_session=x; theme=dark'),
    'sid=router123; theme=dark');
  assert.equal(svc.stripPanelCookies('connect.sid=panel'), undefined);
  assert.equal(svc.stripPanelCookies(''), undefined);
  // Cookie isolation by Path scoping: exact router cookie names are
  // preserved (router JS reads document.cookie); panel/Cloudflare/
  // analytics cookies are stripped; legacy v2.2 rr_<id>_ names are
  // un-namespaced on the way through.
  assert.equal(
    svc.forwardableRouterCookies('connect.sid=p; cf_clearance=c; __cf_bm=b; _ga=g; sid=abc; rr_7_theme=dark'),
    'sid=abc; theme=dark');
  assert.equal(svc.forwardableRouterCookies('connect.sid=p; cf_clearance=c'), undefined);
  assert.match(svc.rewriteSetCookie('sid=abc; Path=/; Secure', '/remote-router/session/7'),
    /^sid=abc; Path=\/remote-router\/session\/7\/$/);
  // Header whitelist: nothing but the minimal set reaches the router.
  const whitelisted = svc.buildRouterHeaders({
    method: 'GET', gatewayIp: '192.168.0.1', sessionId: 7,
    headers: {
      host: 'faznetwork.com', 'user-agent': 'Mozilla/5.0', accept: 'text/html',
      'accept-language': 'en', 'accept-encoding': 'gzip, br, zstd',
      cookie: 'connect.sid=p; cf_clearance=c; sid=abc',
      'x-forwarded-for': '1.2.3.4', 'cf-connecting-ip': '1.2.3.4',
      'sec-fetch-mode': 'navigate', 'upgrade-insecure-requests': '1',
      origin: 'https://faznetwork.com', referer: 'https://faznetwork.com/remote-router/session/7/',
      'content-length': '0', 'content-type': 'text/plain',
    },
  });
  assert.deepEqual(whitelisted, {
    host: '192.168.0.1', 'user-agent': 'Mozilla/5.0', accept: 'text/html',
    'accept-language': 'en', origin: 'http://192.168.0.1',
    referer: 'http://192.168.0.1/', cookie: 'sid=abc',
  });
  assert.equal(svc.REQUEST_TIMEOUT_MS, 30000);
  assert.equal(svc.KEEPALIVE_MS, 15000);
});

// --- Fake socket.io namespace + app socket -------------------------------
function fakeSocket(token) {
  const handlers = {};
  return {
    handshake: { auth: { sessionToken: token } },
    handlers,
    sent: [],
    on(ev, fn) { handlers[ev] = fn; },
    emit(ev, msg) { this.sent.push({ ev, msg }); },
    disconnect() { this.disconnected = true; },
  };
}
function fakeIo() {
  let onConnection = null;
  return {
    io: { of: () => ({ on: (ev, fn) => { if (ev === 'connection') onConnection = fn; } }) },
    connect: (socket) => onConnection(socket),
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test('tunnel: concurrent reload assets resolve in parallel, headers sanitized', async () => {
  const token = 'tok-concurrent';
  const session = { id: 501, tenant_id: 1, status: 'active', gateway_ip: '192.168.0.1',
    session_token: svc.sha(token), expires_at: new Date(Date.now() + 10 * 60000) };
  const query = async () => ({ rows: [session] });
  const { io, connect } = fakeIo();
  svc.attach(io, { query });
  const app = fakeSocket(token);
  await connect(app);
  assert.ok(app.sent.some((m) => m.ev === 'ready'));

  const paths = ['/', '/css/main.css', '/js/app.js', '/js/vendor.js',
    '/images/logo.png', '/css/theme.css', '/api/status', '/favicon.ico',
    '/js/i18n.js', '/images/bg.jpg', '/css/print.css', '/api/menu'];
  const started = Date.now();
  const promises = paths.map((p) =>
    svc.tunnelRequest(session, { method: 'GET', path: p, headers: {}, body: null }));
  await tick();
  const requests = app.sent.filter((m) => m.ev === 'tunnel:request');
  assert.equal(requests.length, paths.length, 'all assets dispatched without queueing');
  // Answer out of order, each after a delay: sequential handling would
  // take paths.length * delay, parallel takes ~one delay.
  for (const { msg } of [...requests].reverse()) {
    setTimeout(() => app.handlers['tunnel:response']({
      reqId: msg.reqId, status: 200,
      headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip',
        'content-length': '9999', 'transfer-encoding': 'chunked', connection: 'keep-alive' },
      body: Buffer.from('ok:' + msg.path).toString('base64'),
    }), 60);
  }
  const results = await Promise.all(promises);
  assert.ok(Date.now() - started < 500, 'parallel, not serialized');
  results.forEach((r, i) => {
    assert.equal(r.status, 200);
    assert.equal(Buffer.from(r.body, 'base64').toString(), 'ok:' + paths[i]);
    assert.deepEqual(Object.keys(r.headers), ['content-type'], 'gzip/length headers stripped');
  });
  svc.closeTunnel(session.id);
});

test('tunnel: reload during brief disconnect reuses session; form post not resent', async () => {
  const token = 'tok-reconnect';
  const session = { id: 502, tenant_id: 1, status: 'active', gateway_ip: '192.168.1.1',
    session_token: svc.sha(token), expires_at: new Date(Date.now() + 10 * 60000) };
  const query = async () => ({ rows: [session] });
  const { io, connect } = fakeIo();
  svc.attach(io, { query });
  const app1 = fakeSocket(token);
  await connect(app1);

  // Form post sent, then the app socket drops before answering.
  const post = svc.tunnelRequest(session, { method: 'POST', path: '/cgi-bin/login', headers: {}, body: Buffer.from('u=a') });
  const postCheck = assert.rejects(post, /please retry/);
  app1.handlers.disconnect();

  // Admin reloads while the app is mid-reconnect: the GET queues in the
  // grace window instead of failing as a dead session.
  const reload = svc.tunnelRequest(session, { method: 'GET', path: '/', headers: {}, body: null });
  await tick();

  const app2 = fakeSocket(token);
  await connect(app2);
  await postCheck;
  const resent = app2.sent.filter((m) => m.ev === 'tunnel:request');
  assert.equal(resent.length, 1, 'only the queued GET is sent on reconnect');
  assert.equal(resent[0].msg.path, '/');
  app2.handlers['tunnel:response']({ reqId: resent[0].msg.reqId, status: 200,
    headers: { 'content-type': 'text/html' }, body: Buffer.from('<html>router</html>').toString('base64') });
  const out = await reload;
  assert.equal(out.status, 200);
  svc.closeTunnel(session.id);
});

// --- Express proxy: concurrent page + CSS/JS reload ----------------------
test('proxy: concurrent reload returns 200s with exact length and router cookies', async () => {
  const session = { id: 7, tenant_id: 2, status: 'active', gateway_ip: '192.168.0.1',
    expires_at: new Date(Date.now() + 60000) };
  const seen = [];
  const tunnelRequest = async (sess, req) => {
    seen.push(req);
    await new Promise((r) => setTimeout(r, 40));
    const reply = (headers, body) => ({ status: 200, headers, body: Buffer.from(body).toString('base64') });
    // Simulate an older app build still relaying gzip-era headers.
    const stale = { 'content-encoding': 'gzip', 'content-length': '99999',
      'transfer-encoding': 'chunked', connection: 'keep-alive' };
    if (req.path === '/') return reply({ 'content-type': 'text/html', ...stale,
      'set-cookie': ['sid=router123; Path=/; Secure', 'theme=dark; Path=/'] },
      '<head></head><link href="/css/main.css"><script src="/js/app.js"></script>');
    if (req.path.startsWith('/css/')) return reply({ 'content-type': 'text/css', ...stale }, 'body{color:red}');
    if (req.path.startsWith('/js/')) return reply({ 'content-type': 'application/javascript', ...stale }, 'console.log(1)');
    return { status: 404, headers: {}, body: '' };
  };
  const app = express();
  app.use(express.raw({ type: () => true, limit: '1mb' }));
  app.use((req, res, next) => { req.tenantId = 2; req.session = { role: 'tenant_admin', tenantId: 2 }; next(); });
  app.use(remoteRoutes.createRemoteRefererFallback({
    adminOnly: (req, res, next) => next(), session, tunnelRequest,
  }));
  app.use((req, res) => res.status(418).send('panel'));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (pathName, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathName, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    const referer = `http://127.0.0.1:${port}/remote-router/session/7/`;
    const cookie = 'connect.sid=panel-secret; cf_clearance=cf-secret; sid=router123';
    const junk = { referer, cookie, 'x-forwarded-for': '1.2.3.4',
      'cf-connecting-ip': '1.2.3.4', 'sec-fetch-mode': 'navigate',
      'accept-encoding': 'gzip, br, zstd' };
    const [page, css, js] = await Promise.all([
      call('/', junk),
      call('/css/main.css', junk),
      call('/js/app.js', junk),
    ]);
    for (const res of [page, css, js]) {
      assert.equal(res.status, 200);
      assert.equal(res.headers['content-encoding'], undefined, 'no stale gzip header');
      assert.equal(res.headers['transfer-encoding'], undefined);
      assert.equal(Number(res.headers['content-length']), res.body.length, 'exact final length');
    }
    assert.match(page.body.toString(), /\/remote-router\/session\/7\/css\/main\.css/);
    const setCookie = [].concat(page.headers['set-cookie'] || []);
    assert.equal(setCookie.length, 2, 'both router cookies preserved');
    assert.ok(setCookie.every((c) => /Path=\/remote-router\/session\/7\//.test(c) && !/Secure/.test(c)));
    // Router cookie round-trips with its exact name; panel and
    // Cloudflare cookies/headers never reach the mock router (the
    // 400 Bad Request cause on embedded router servers).
    assert.ok(seen.every((r) => r.headers.cookie === 'sid=router123'));
    assert.ok(seen.every((r) => r.headers.host === '192.168.0.1'));
    for (const name of ['x-forwarded-for', 'cf-connecting-ip', 'sec-fetch-mode', 'accept-encoding', 'content-length']) {
      assert.ok(seen.every((r) => r.headers[name] === undefined), name + ' stripped');
    }
    assert.ok(!JSON.stringify(seen.map((r) => r.headers)).includes('panel-secret'));
    assert.ok(!JSON.stringify(seen.map((r) => r.headers)).includes('cf-secret'));
    assert.ok(setCookie.some((c) => c.startsWith('sid=router123; Path=/remote-router/session/7/')));
    assert.ok(setCookie.some((c) => c.startsWith('theme=dark; Path=/remote-router/session/7/')));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('wiring: 15s keepalive, 16MB socket buffer, Android v2.4 concurrency + logo icon', () => {
  const root = path.join(__dirname, '..');
  const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.match(server, /pingInterval:15000/);
  assert.match(server, /maxHttpBufferSize:16e6/);
  const tunnel = fs.readFileSync(path.join(root,
    'android-remote-app/app/src/main/java/com/faznetwork/remote/TunnelService.kt'), 'utf8');
  assert.match(tunnel, /CoroutineScope\(SupervisorJob\(\) \+ Dispatchers\.IO\)/);
  assert.match(tunnel, /scope\.launch \{ handleRequest/);
  assert.match(tunnel, /reconnectionAttempts = Int\.MAX_VALUE/);
  assert.match(tunnel, /RELAY_DROP_HEADERS/);
  assert.match(tunnel, /RELAY_ALLOWED_HEADERS/);
  const main = fs.readFileSync(path.join(root,
    'android-remote-app/app/src/main/java/com/faznetwork/remote/MainActivity.kt'), 'utf8');
  for (const marker of ['MaterialCardView', 'MaterialButton', '#18181B', '#27272A',
    '#FAFAF9', 'Connect Support', 'সংযোগ করুন', 'Disconnect', 'সংযোগ বিচ্ছিন্ন করুন',
    'Network diagnostics', 'Privacy & trust', 'ic_header_logo']) {
    assert.ok(main.includes(marker), 'UI marker: ' + marker);
  }
  assert.match(fs.readFileSync(path.join(root,
    'android-remote-app/app/src/main/res/values/themes.xml'), 'utf8'), /Theme\.Material3/);
  assert.match(tunnel, /JSONArray\(cookies\)/);
  const net = fs.readFileSync(path.join(root,
    'android-remote-app/app/src/main/java/com/faznetwork/remote/NetworkHelper.kt'), 'utf8');
  assert.match(net, /\.pingInterval\(15, TimeUnit\.SECONDS\)/);
  assert.match(net, /\.connectTimeout\(15, TimeUnit\.SECONDS\)/);
  assert.match(net, /\.readTimeout\(25, TimeUnit\.SECONDS\)/);
  assert.match(net, /ConnectionPool\(16/);
  assert.match(net, /maxRequestsPerHost = 32/);
  const gradle = fs.readFileSync(path.join(root, 'android-remote-app/app/build.gradle'), 'utf8');
  assert.match(gradle, /^\s*versionCode (?:9|1[0-9])$/m);
  assert.match(gradle, /versionName '(?:2\.5|3\.\d+)'/);
  assert.match(gradle, /kotlinx-coroutines-android/);
  // v2.4: clean typography (no monospace), dynamic helpline dial,
  // header logo fitCenter + adjustViewBounds.
  assert.ok(!main.includes('MONOSPACE'), 'no monospace typography');
  for (const marker of ['#0F172A', '#475569', 'R.font.inter', 'R.font.hind_siliguri', 'adjustViewBounds = true',
    'Helpline', 'হেল্পলাইন', 'ACTION_DIAL', 'helplineCard']) {
    assert.ok(main.includes(marker), 'v2.4 marker: ' + marker);
  }
  assert.ok(fs.existsSync(path.join(root,
    'android-remote-app/app/src/main/res/drawable/ic_phone.xml')));
  for (const font of ['inter.xml', 'inter_regular.ttf', 'hind_siliguri.xml',
    'hind_siliguri_regular.ttf', 'hind_siliguri_medium.ttf', 'hind_siliguri_semibold.ttf']) {
    assert.ok(fs.existsSync(path.join(root,
      'android-remote-app/app/src/main/res/font', font)), 'bundled font: ' + font);
  }
  assert.match(fs.readFileSync(path.join(root,
    'android-remote-app/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml'), 'utf8'),
    /<inset[^>]*android:inset="12\.5%"/);
  // FM + Wi-Fi mark cropped from the supplied logo (wordmark removed),
  // centered inside the 66dp adaptive-icon safe zone (264px of 432).
  assert.ok(fs.existsSync(path.join(root,
    'android-remote-app/app/src/main/res/drawable-nodpi/ic_launcher_foreground.png')));
  assert.ok(!fs.existsSync(path.join(root,
    'android-remote-app/app/src/main/res/drawable/ic_launcher_foreground.xml')));
});
