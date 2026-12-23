'use strict';

// OLT Management Hub: V-SOL Web UI parsers, write payloads, session
// logout cleanup, and route/RBAC/confirm wiring.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const vsolWebui = require('../services/olt/vsolWebui');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('parseSystemInfo extracts name/serial/HW/FW/MAC/model/uptime/CPU/memory', () => {
  // Realistic live V1601E04-DP layout: name is a hostname <input>, fields
  // share rows, Software Created Time follows the model.
  const html = `<table>
    <tr><td>System Name</td><td><input name="hostname" value="Rabbi_Atwari"></td><td>Serial Number</td><td>V2510310625</td></tr>
    <tr><td>Hardware Version</td><td>V1.1.4E</td><td>Firmware Version</td><td>V1.0.2R</td></tr>
    <tr><td>MAC Address</td><td>4C:46:D1:B8:6A:56</td><td>Device Model</td><td>V1601E04-DP</td></tr>
    <tr><td>Software Created Time</td><td>30/05/2025</td><td>System Time</td><td>2026-12-15 00:40:00</td></tr>
    <tr><td>Running Time</td><td>27 Days 04:12:33</td><td>CPU Usage</td><td>0%</td></tr>
    <tr><td>Memory Usage</td><td>39%</td></tr>
  </table>`;
  const info = vsolWebui.parseSystemInfo(html);
  assert.equal(info.name, 'Rabbi_Atwari');
  assert.equal(info.serialNumber, 'V2510310625');
  assert.equal(info.hardwareVersion, 'V1.1.4E');
  assert.equal(info.firmwareVersion, 'V1.0.2R');
  assert.equal(info.macAddress, '4c:46:d1:b8:6a:56');
  assert.equal(info.model, 'V1601E04-DP');
  assert.match(info.uptime, /27 Days/);
  assert.equal(info.cpuPercent, 0);
  assert.equal(info.memoryPercent, 39);
});

test('parseAlarms and parsePonPorts read header-driven rows', () => {
  const alarms = vsolWebui.parseAlarms(`<table>
    <tr><td>Alarm Log</td><td>Alarm Type</td><td>Search</td></tr>
    <tr><td>Time</td><td>Alarm Type</td><td>Level</td><td>Source</td><td>Description</td></tr>
    <tr><td>2026-12-15 00:01:02</td><td>ONU LOS</td><td>Major</td><td>EPON0/1:5</td><td>ONU offline</td></tr>
    <tr><td>No.</td><td>Time</td><td>Type</td><td>Level</td><td>Message</td></tr>
  </table>`);
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].time, '2026-12-15 00:01:02');
  assert.equal(alarms[0].type, 'ONU LOS');
  assert.equal(alarms[0].message, 'ONU offline');

  // Live poninfo: separate optical + link/traffic tables, merged by PON.
  const ports = vsolWebui.parsePonPorts(`
  <table>
    <tr><td>PON Port</td><td>Temperature</td><td>Voltage</td><td>Bias Current</td><td>TX Power</td></tr>
    <tr><td>EPON0/1</td><td>45.0</td><td>3.30</td><td>12.0</td><td>3.5</td></tr>
    <tr><td>EPON0/2</td><td>44.0</td><td>3.28</td><td>11.0</td><td>3.2</td></tr>
  </table>
  <table>
    <tr><td>PON Port</td><td>Link Status</td><td>TX Bytes</td><td>RX Bytes</td></tr>
    <tr><td>EPON0/1</td><td>Up</td><td>123456789</td><td>987654321</td></tr>
    <tr><td>EPON0/2</td><td>Down</td><td>0</td><td>0</td></tr>
  </table>`);
  assert.equal(ports.length, 2);
  assert.equal(ports[0].ponPort, 'EPON0/1');
  assert.equal(ports[0].temperatureC, 45);
  assert.equal(ports[0].voltageV, 3.3);
  assert.equal(ports[0].biasMa, 12);
  assert.equal(ports[0].txPowerDbm, 3.5);
  assert.equal(ports[0].linkStatus, 'Up');
  assert.equal(ports[1].linkStatus, 'Down');
});

test('OPM parser now carries distance/temp/voltage/bias for ONU detail', () => {
  const rows = vsolWebui.parseOpmRows(`<table>
    <tr><td>ONU ID</td><td>MAC Address</td><td>Description</td><td>Distance(m)</td><td>Temperature</td><td>Supply Voltage</td><td>TX Bias Current</td><td>TX Power(dBm)</td><td>RX Power(dBm)</td></tr>
    <tr><td>EPON0/1:5</td><td>4C:46:D1:B1:49:91</td><td>10006</td><td>850</td><td>36.5</td><td>3.30</td><td>14.0</td><td>2.55</td><td>-11.97</td></tr>
  </table>`);
  assert.equal(rows[0].distanceM, 850);
  assert.equal(rows[0].temperatureC, 36.5);
  assert.equal(rows[0].voltageV, 3.3);
  assert.equal(rows[0].biasMa, 14);
});

test('write payloads match discovered form fields', () => {
  // Scheduled-reboot form, exact discovered fields, who=0.
  assert.equal(vsolWebui.buildOnuRebootPayload('EPON0/1:5'),
    'reboot_enable=1&port_id=1&add_onu_id_range=5&autoSave_enable=0&save_fix_time_day=1&save_fix_time_hour=0&save_fix_time_min=0&who=0');
  assert.equal(vsolWebui.buildSaveConfigPayload(), 'who=100');
  assert.equal(vsolWebui.buildRebootOltPayload(), 'who=0');
  assert.throws(() => vsolWebui.buildOnuRebootPayload('bogus'), /Invalid ONU ID/);
});

test('hub session always logs out (finally), even on error', async () => {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.method + ' ' + req.url);
    if (req.url === '/action/main.html') { res.end('<html>main</html>'); return; }
    if (req.url === '/action/systeminfo.html') { res.end('<table><tr><td>Model</td><td>V1601E04-DP</td></tr></table>'); return; }
    if (req.url === '/action/login.html') { res.end('<html>login</html>'); return; }
    res.statusCode = 500; res.end('boom');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const device = {
    oid_overrides: { webuiUrl: 'http://127.0.0.1:' + port },
    management_username: 'admin',
    management_password: 'secret'
  };
  try {
    const info = await vsolWebui.getSystemInfo(device, { timeoutMs: 3000 });
    assert.equal(info.model, 'V1601E04-DP');
    await assert.rejects(() => vsolWebui.getAlarms(device, { timeoutMs: 3000 }), /HTTP 500/);
  } finally {
    server.close();
  }
  assert.equal(hits.filter((h) => h === 'GET /action/login.html').length, 2);
});

test('hub routes are admin-only; destructive writes need typed confirm + audit', () => {
  const routes = read('routes/oltRoutes.js');
  for (const route of ['system-info', 'alarms', 'pon-ports', 'onu-detail', 'onu/reboot', 'onu/enabled', 'onu/deregister', 'save-config', 'reboot']) {
    assert.match(routes, new RegExp(route.replace('/', '\\/') + "'?, adminOnly|adminOnly, controller"));
  }
  const controller = read('controllers/oltController.js');
  assert.match(controller, /confirmWord: 'REBOOT'/);
  assert.match(controller, /confirmWord: 'RESET'/);
  assert.match(controller, /logAuditAction/);
  assert.match(controller, /getCurrentTenantId/);
  const ui = read('public/js/admin-app.js');
  assert.match(ui, /oltOnuDrawer/);
  assert.match(ui, /typedWord:'REBOOT'/);
  assert.match(ui, /typedWord:'RESET'/);
  assert.ok(read('views/admin.ejs').includes('admin-app.js?v=no-sync-expired-btn-20261219'));
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  for (const key of ['olt_system_info', 'olt_alarms', 'olt_pon_ports', 'olt_reboot_onu', 'olt_deregister_onu']) {
    assert.ok(en[key], 'en ' + key);
    assert.ok(bn[key], 'bn ' + key);
  }
});

test('srvWan PPPoE payload matches discovered fields; validation enforced', () => {
  const body = new URLSearchParams(vsolWebui.buildSrvWanPppoePayload('EPON0/1:5', {
    pppoeUsername: '10006', pppoePassword: 'secret', vlanId: 100, vlanCos: 5
  }));
  assert.equal(body.get('connMode'), 'PPPOE');
  assert.equal(body.get('wanType'), 'route');
  assert.equal(body.get('natEnable'), 'Enable');
  assert.equal(body.get('pppoeUsername'), '10006');
  assert.equal(body.get('vlanMode'), 'Tag');
  assert.equal(body.get('vlanId'), '100');
  assert.equal(body.get('vlanCos'), '5');
  assert.equal(body.get('serviceMode'), 'Internet');
  assert.equal(body.get('who'), '100');
  const noVlan = new URLSearchParams(vsolWebui.buildSrvWanPppoePayload('EPON0/1:5', {
    pppoeUsername: 'u', pppoePassword: 'p', natEnable: false
  }));
  assert.equal(noVlan.get('vlanMode'), 'Disable');
  assert.equal(noVlan.get('natEnable'), 'Disable');
  assert.throws(() => vsolWebui.buildSrvWanPppoePayload('EPON0/1:5', { pppoeUsername: '', pppoePassword: 'p' }), /username/);
  assert.throws(() => vsolWebui.buildSrvWanPppoePayload('EPON0/1:5', { pppoeUsername: 'u', pppoePassword: '' }), /password/);
  assert.throws(() => vsolWebui.buildSrvWanPppoePayload('EPON0/1:5', { pppoeUsername: 'u', pppoePassword: 'p', vlanId: 4096 }), /VLAN ID/);
  assert.throws(() => vsolWebui.buildSrvWanPppoePayload('bogus', { pppoeUsername: 'u', pppoePassword: 'p' }), /Invalid ONU ID/);
});

test('setupOnuPppoe posts srvWan, verifies response, always logs out', async () => {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.method + ' ' + req.url);
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      if (req.url === '/action/srvWan.html') {
        hits.push('body:' + data);
        res.end('<form action="srvWan.html"><input name="pppoeUsername" value="10006"></form>');
        return;
      }
      res.end('<html>ok</html>');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const device = {
    oid_overrides: { webuiUrl: 'http://127.0.0.1:' + server.address().port },
    management_username: 'admin', management_password: 'x'
  };
  try {
    const result = await vsolWebui.setupOnuPppoe(device, 'EPON0/1:5',
      { pppoeUsername: '10006', pppoePassword: 'secret', vlanId: 100 }, { timeoutMs: 3000 });
    assert.equal(result.ok, true);
    assert.equal(result.verified, true);
  } finally { server.close(); }
  assert.ok(hits.includes('POST /action/srvWan.html'));
  assert.ok(hits.some((h) => h.startsWith('body:') && h.includes('connMode=PPPOE') && h.includes('pppoeUsername=10006')));
  assert.equal(hits.filter((h) => h === 'GET /action/login.html').length, 1);
});

test('OLT sidebar sub-menus, routes, RBAC guard, setup-pppoe wiring, i18n', () => {
  const admin = read('views/admin.ejs');
  assert.ok(admin.includes('id="device-list-submenu"'));
  assert.ok(admin.includes('href="/admin/olt/dashboard"'));
  assert.ok(admin.includes('id="deviceContextRightRail"'));
  const uiForRail = read('public/js/admin-app.js');
  for (const href of ['/admin/olt/dashboard', '/admin/olt/pon-ports', '/admin/olt/onus', '/admin/olt/alarms', '/admin/olt/topology']) {
    assert.ok(uiForRail.includes("href: '" + href + "'"), href);
  }
  assert.match(admin, /data-rbac-roles="super_admin,tenant_admin,admin"/);
  const server = read('server.js');
  assert.match(server, /admin\\\/\(\?:devices\\\/olts\|olt/);
  assert.match(server, /requireRole\(\["super_admin","admin"\]\)/);
  const ui = read('public/js/admin-app.js');
  for (const mode of ["'pon-ports'", "'alarms'"]) assert.ok(ui.includes(mode), mode);
  assert.match(ui, /\/admin\/olt\/onus/);
  assert.match(ui, /renderOltHubListView/);
  assert.match(ui, /oltSetupPppoeModal/);
  assert.match(ui, /onu\/setup-pppoe/);
  assert.match(ui, /router-remote\/'\+kind|router-remote\//);
  assert.match(ui, /olt_access_needs_customer/);
  const routes = read('routes/oltRoutes.js');
  assert.match(routes, /onu\/setup-pppoe', adminOnly, controller\.oltSetupOnuPppoe/);
  const controller = read('controllers/oltController.js');
  assert.match(controller, /OLT_ONU_SETUP_PPPOE/);
  assert.match(controller, /Never audit the PPPoE password/);
  assert.ok(!/auditDetails:[\s\S]{0,200}pppoePassword/.test(controller));
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  for (const key of ['olt_overview', 'olt_onu_list', 'olt_alarms_logs', 'olt_setup_pppoe', 'olt_access_onu', 'olt_temp_link', 'olt_pppoe_username', 'olt_vlan_id']) {
    assert.ok(en[key], 'en ' + key);
    assert.ok(bn[key], 'bn ' + key);
  }
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
});

test('ONU drawer overflow wrap + Access ONU error wording en/bn', () => {
  const ui = read('public/js/admin-app.js');
  assert.match(ui, /id="oltOnuDrawer" style="width:min\(480px,100vw\)/);
  assert.match(ui, /offcanvas-body px-3 px-sm-4" style="overflow-x:hidden;word-break:break-word;overflow-wrap:anywhere"/);
  assert.match(ui, /oltOnuDrawerStatus" class="small mt-3 text-break"/);
  assert.match(ui, /alert alert-danger py-2 mb-0 text-break/);
  assert.match(ui, /flex-shrink-0.*text-end text-break|text-end text-break/);
  assert.match(ui, /olt_access_no_port/);
  assert.match(ui, /ONU \/ router/);
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  assert.match(en.olt_access_no_port, /ONU \/ router/);
  assert.doesNotMatch(en.olt_access_no_port, /customer router/);
  assert.match(bn.olt_access_no_port, /ONU \/ রাউটারে/);
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.ok(read('views/admin.ejs').includes('admin-app.js?v=no-sync-expired-btn-20261219'));
});

test('assertVsolSuccess throws on login/alert/failure/missing marker, never blind ok', () => {
  assert.equal(vsolWebui.assertVsolSuccess('<form action="srvWan.html">ok</form>', 'srvWan.html', { expect: /srvWan/ }), true);
  assert.throws(() => vsolWebui.assertVsolSuccess('', 'srvWan.html'), /empty response/);
  assert.throws(
    () => vsolWebui.assertVsolSuccess('<form name="lgform"><input name="pass" type="password">login_check</form>', 'srvWan.html'),
    (e) => e.code === 'OLT_SESSION_REJECTED'
  );
  assert.throws(
    () => vsolWebui.assertVsolSuccess('<script>alert("Set failed!")</script><form action="srvWan.html">', 'srvWan.html'),
    (e) => e.code === 'OLT_ACTION_REJECTED' && /Set failed/.test(e.message)
  );
  assert.throws(
    () => vsolWebui.assertVsolSuccess('<html>Operation failed, invalid VLAN value</html>', 'vlan.html'),
    (e) => e.code === 'OLT_ACTION_REJECTED'
  );
  assert.throws(
    () => vsolWebui.assertVsolSuccess('<html>some other page</html>', 'srvWan.html', { expect: /srvWan/ }),
    (e) => e.code === 'OLT_RESPONSE_UNCONFIRMED'
  );
});

test('enable/disable/deregister throw OLT_ACTION_UNSUPPORTED (no fake Done)', async () => {
  const device = { oid_overrides: { webuiUrl: 'http://127.0.0.1:1' }, management_username: 'a', management_password: 'b' };
  await assert.rejects(() => vsolWebui.setOnuEnabled(device, 'EPON0/1:5', '4C:46:D1:B1:49:91', false),
    (e) => e.code === 'OLT_ACTION_UNSUPPORTED' && /not supported/.test(e.message));
  await assert.rejects(() => vsolWebui.setOnuEnabled(device, 'EPON0/1:5', '', true),
    (e) => e.code === 'OLT_ACTION_UNSUPPORTED');
  await assert.rejects(() => vsolWebui.deregisterOnu(device, 'EPON0/1:5', ''),
    (e) => e.code === 'OLT_ACTION_UNSUPPORTED' && /Nothing was changed/.test(e.message));
  const controller = read('controllers/oltController.js');
  assert.match(controller, /OLT_ACTION_UNSUPPORTED' \? 501/);
  const ui = read('public/js/admin-app.js');
  assert.match(ui, /oltOnuEnableBtn/);
  assert.doesNotMatch(ui, /olt_unsupported_note/);
  assert.match(ui, /olt_reboot_onu_msg/);
});

test('rejected V-SOL write response throws instead of returning ok (mock OLT)', async () => {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.method + ' ' + req.url);
    req.resume();
    req.on('end', () => {
      if (req.url === '/action/onuReboot.html') {
        res.end('<script>alert("Invalid ONU range, set failed!")</script><form action="onuReboot.html">');
        return;
      }
      res.end('<html>ok</html>');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const device = {
    oid_overrides: { webuiUrl: 'http://127.0.0.1:' + server.address().port },
    management_username: 'admin', management_password: 'x'
  };
  try {
    await assert.rejects(() => vsolWebui.rebootOnu(device, 'EPON0/1:5', { timeoutMs: 3000 }),
      (e) => e.code === 'OLT_ACTION_REJECTED');
  } finally { server.close(); }
  assert.equal(hits.filter((h) => h === 'GET /action/login.html').length, 1);
});

test('VLAN parse + payloads + create/set re-read verification (mock OLT)', async () => {
  const vlans = vsolWebui.parseVlans(`<table>
    <tr><td>VLAN ID</td><td>Description</td><td>Action</td></tr>
    <tr><td>1</td><td>default</td><td>Delete</td></tr>
    <tr><td>400</td><td>PPPoE</td><td>Delete</td></tr>
    <tr><td>500</td><td>Hotspot</td><td>Delete</td></tr>
    <tr><td>600</td><td>Management</td><td>Delete</td></tr>
  </table>`);
  assert.deepEqual(vlans.map((v) => v.vlanId), [1, 400, 500, 600]);
  assert.equal(vlans[1].description, 'PPPoE');

  const create = new URLSearchParams(vsolWebui.buildCreateVlanPayload({ vlanId: 700, description: 'Test' }));
  assert.equal(create.get('addMode'), '0');
  assert.equal(create.get('add_vlan_id'), '700');
  assert.equal(create.get('add_vlan_des'), 'Test');
  assert.equal(create.get('who'), '0');
  assert.throws(() => vsolWebui.buildCreateVlanPayload({ vlanId: 4095 }), /VLAN ID/);

  const onuVlan = new URLSearchParams(vsolWebui.buildOnuVlanPayload('EPON0/1:5', { vlanId: 400, vlanCos: 5, mode: 'tag', profileId: 2, ethId: 1 }));
  assert.equal(onuVlan.get('profid'), '2');
  assert.equal(onuVlan.get('ethid'), '1');
  assert.equal(onuVlan.get('vlanCheckbox'), '1');
  assert.equal(onuVlan.get('mode'), 'tag');
  assert.equal(onuVlan.get('default_vlan'), '400');
  assert.equal(onuVlan.get('pvid_prio_srv_value'), '5');
  assert.equal(onuVlan.get('who'), '0');
  assert.throws(() => vsolWebui.buildOnuVlanPayload('EPON0/1:5', { vlanId: 5000 }), /VLAN ID/);

  let created = false;
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.method + ' ' + req.url);
    req.resume();
    req.on('end', () => {
      if (req.url === '/action/vlan.html' && req.method === 'POST') {
        created = true;
        res.end('<form action="vlan.html"><input name="add_vlan_id"></form>');
      } else if (req.url === '/action/vlan.html') {
        res.end('<table><tr><td>1</td><td>default</td></tr>' + (created ? '<tr><td>700</td><td>Test</td></tr>' : '') + '</table>');
      } else if (req.url === '/action/srvVlan.html' && req.method === 'POST') {
        res.end('<form action="srvVlan.html"><input name="default_vlan" value="400"></form>');
      } else if (req.url === '/action/srvVlan.html') {
        res.end('<form><input name="profid" value="1"><input name="ethid" value="1"><input name="default_vlan" value="400"><input name="pvid_prio_srv_value" value="5"></form>');
      } else {
        res.end('<html>ok</html>');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const device = {
    oid_overrides: { webuiUrl: 'http://127.0.0.1:' + server.address().port },
    management_username: 'admin', management_password: 'x'
  };
  try {
    const made = await vsolWebui.createVlan(device, { vlanId: 700, description: 'Test' }, { timeoutMs: 3000 });
    assert.equal(made.verified, true);
    assert.ok(made.vlans.some((v) => v.vlanId === 700));
    const set = await vsolWebui.setOnuVlan(device, 'EPON0/1:5', { vlanId: 400, vlanCos: 5 }, { timeoutMs: 3000 });
    assert.equal(set.verified, true);
    assert.equal(set.current.defaultVlan, 400);
    const listed = await vsolWebui.getVlans(device, { timeoutMs: 3000 });
    assert.ok(listed.some((v) => v.vlanId === 700));
  } finally { server.close(); }
  assert.equal(hits.filter((h) => h === 'GET /action/login.html').length, 3);
});

test('VLAN routes admin-only + audit + UI drawer/PON wiring + i18n parity', () => {
  const routes = read('routes/oltRoutes.js');
  assert.match(routes, /\/:id\/vlans', adminOnly, controller\.oltVlans/);
  assert.match(routes, /\/:id\/vlans', adminOnly, controller\.oltCreateVlan/);
  assert.match(routes, /\/:id\/onu\/vlan', adminOnly, controller\.oltSetOnuVlan/);
  const controller = read('controllers/oltController.js');
  assert.match(controller, /OLT_VLAN_CREATE/);
  assert.match(controller, /OLT_ONU_VLAN_SET/);
  const ui = read('public/js/admin-app.js');
  assert.match(ui, /oltVlanModal/);
  assert.match(ui, /onu\/vlan/);
  assert.match(ui, /oltLoadVlans/);
  assert.match(ui, /oltCreateVlanBtn-/);
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  for (const key of ['olt_vlan_setup', 'olt_vlans', 'olt_create_vlan', 'olt_vlan_mode', 'olt_unsupported_note', 'olt_reboot_onu_msg']) {
    assert.ok(en[key], 'en ' + key);
    assert.ok(bn[key], 'bn ' + key);
  }
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.ok(read('views/admin.ejs').includes('admin-app.js?v=no-sync-expired-btn-20261219'));
});
