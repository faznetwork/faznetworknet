'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const db = require('../db');
const ctl = require('../controllers/oltController');
const olt = require('../services/olt');
const vsol = require('../services/olt/vsol');
const vsolCli = require('../services/olt/vsolCli');
const vsolWebui = require('../services/olt/vsolWebui');
const { sshShellSession } = require('../services/olt/transports/cli');
const { run } = require('../services/olt/coordinator');

const pilot = {
  id: 11,
  tenantId: 1,
  deviceType: 'olt',
  name: 'V-SOL',
  vendor: 'V-SOL',
  technology: 'epon',
  managementIp: '10.200.11.2',
  managementPort: 161,
  snmpPort: null,
  snmpVersion: 'v2c',
  connectionMode: 'direct',
  protocol: 'snmp',
  managementUsername: 'rabbi',
  encryptedManagementPassword: null,
  hasManagementPassword: true,
  hasSnmpCommunity: true,
  oidOverrides: {}
};

const res = () => ({
  statusCode: 200,
  status(code) { this.statusCode = code; return this; },
  set() { return this; },
  json(body) { this.body = body; return this; }
});
const req = { tenantId: 1, params: { id: '11' }, auth: { role: 'admin', id: 1 }, query: {} };

function makeFakeSshClient({ failCommand = null, hangOnCommand = null, destroyedRef = null } = {}) {
  const sent = [];
  class FakeClient extends EventEmitter {
    connect() {
      setImmediate(() => this.emit('ready'));
    }
    shell(_opts, cb) {
      const stream = new EventEmitter();
      stream.writable = true;
      let inEnablePass = false;
      let mode = 'user';
      stream.write = (data) => {
        const line = String(data).replace(/\r?\n$/, '');
        if (line === ' ') return true;
        sent.push(line);
        setImmediate(() => {
          if (hangOnCommand && line === hangOnCommand) return;
          if (line === 'enable') {
            inEnablePass = true;
            stream.emit('data', Buffer.from('Password: '));
            return;
          }
          if (inEnablePass) {
            inEnablePass = false;
            mode = 'priv';
            stream.emit('data', Buffer.from('\r\nRabbi_Atwari# '));
            return;
          }
          if (failCommand && line === failCommand) {
            stream.emit('data', Buffer.from('\r\n% Unknown command.\r\nRabbi_Atwari# '));
            return;
          }
          if (line === 'configure terminal') mode = 'config';
          else if (line.startsWith('interface epon ')) mode = 'pon';
          else if (line === 'end') mode = 'priv';
          const prompt = mode === 'user' ? 'Rabbi_Atwari> '
            : mode === 'config' ? 'Rabbi_Atwari(config)# '
            : mode === 'pon' ? 'Rabbi_Atwari(config-pon-0/1)# '
            : 'Rabbi_Atwari# ';
          stream.emit('data', Buffer.from('\r\n' + prompt));
        });
        return true;
      };
      stream.close = () => { stream.writable = false; };
      cb(null, stream);
      setImmediate(() => stream.emit('data', Buffer.from('Rabbi_Atwari> ')));
    }
    destroy() {
      if (destroyedRef) destroyedRef.count += 1;
    }
    end() {}
  }
  return { FakeClient, sent };
}

test('capabilities unlock verified V-SOL EPON SSH/SNMP controls', () => {
  assert.deepEqual(olt.capabilities(pilot), {
    instant_reboot: true,
    scheduled_reboot: true,
    enable_onu: true,
    disable_onu: true,
    reset_onu: true,
    deregister_onu: true,
    live_uplink_traffic: true
  });
  const noCreds = olt.capabilities({ ...pilot, hasManagementPassword: false, hasSnmpCommunity: false });
  assert.equal(noCreds.instant_reboot, false);
  assert.equal(noCreds.enable_onu, false);
  assert.equal(noCreds.disable_onu, false);
  assert.equal(noCreds.reset_onu, false);
  assert.equal(noCreds.deregister_onu, false);
  assert.equal(noCreds.live_uplink_traffic, false);
  assert.equal(noCreds.scheduled_reboot, true);
});

test('sshShellSession handles enable prompt, paging disable, and CLI errors', async () => {
  const destroyedRef = { count: 0 };
  const { FakeClient, sent } = makeFakeSshClient({ destroyedRef });
  const result = await sshShellSession({
    host: '10.200.11.2',
    username: 'rabbi',
    password: 'secret',
    commands: ['configure terminal', 'interface epon 0/1', 'onu 3 ctc reset', 'end'],
    Client: FakeClient
  });
  assert.equal(result.supported, true);
  assert.deepEqual(sent, [
    'enable',
    'secret',
    'terminal length 0',
    'configure terminal',
    'interface epon 0/1',
    'onu 3 ctc reset',
    'end',
    'exit'
  ]);
  assert.ok(destroyedRef.count >= 1);

  const bad = makeFakeSshClient({ failCommand: 'bad cmd' });
  await assert.rejects(
    () => sshShellSession({
      host: '10.200.11.2',
      username: 'rabbi',
      password: 'secret',
      commands: ['bad cmd'],
      Client: bad.FakeClient
    }),
    /OLT CLI rejected "bad cmd"/
  );
});

test('vsolCli generates exact verified commands for instant reboot, reset, and deregister', async () => {
  const device = { ...pilot, managementPassword: 'secret' };
  const f1 = makeFakeSshClient();
  const r1 = await vsolCli.instantRebootOnu(device, 'EPON0/1:3', { Client: f1.FakeClient });
  assert.equal(r1.mode, 'instant');
  assert.equal(r1.command, 'onu 3 ctc reset');
  assert.ok(f1.sent.includes('interface epon 0/1'));
  assert.ok(f1.sent.includes('onu 3 ctc reset'));

  const f2 = makeFakeSshClient();
  const r2 = await vsolCli.resetOnu(device, 'EPON0/1:4', { Client: f2.FakeClient });
  assert.equal(r2.command, 'reset onu auth onuid 4');

  const f3 = makeFakeSshClient();
  const r3 = await vsolCli.deregisterOnu(device, 'EPON0/1:5', { Client: f3.FakeClient });
  assert.equal(r3.command, 'deregister onu auth onuid 5');

  const f4 = makeFakeSshClient();
  const r4 = await vsolCli.enableOnu(device, 'EPON0/1:6', { Client: f4.FakeClient });
  assert.equal(r4.command, 'onu 6 ctc eth all phy_ctrl enable');

  const f5 = makeFakeSshClient();
  const r5 = await vsolCli.disableOnu(device, 'EPON0/1:6', { Client: f5.FakeClient });
  assert.equal(r5.command, 'onu 6 ctc eth all phy_ctrl disable');
});

test('coordinator aborts hanging SSH session once with zero auto-retry', async () => {
  const destroyedRef = { count: 0 };
  const { FakeClient, sent } = makeFakeSshClient({ hangOnCommand: 'onu 7 ctc reset', destroyedRef });
  const device = { ...pilot, managementPassword: 'secret' };
  await assert.rejects(
    () => run(device, { timeoutMs: 40 }, (signal) =>
      vsolCli.instantRebootOnu(device, 'EPON0/1:7', { timeoutMs: 200, signal, Client: FakeClient })
    ),
    { statusCode: 504 }
  );
  assert.equal(sent.filter((c) => c === 'onu 7 ctc reset').length, 1);
  assert.ok(destroyedRef.count >= 1);
});

test('oltController routes instant vs scheduled reboot, reset, deregister, and enable/disable', async t => {
  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes('FROM network_devices')) return { rows: [{ ...pilot, managementUsername: 'rabbi' }] };
    return { rows: [], rowCount: 1 };
  });
  const cliReboot = t.mock.method(vsolCli, 'instantRebootOnu', async () => ({ ok: true, mode: 'instant' }));
  const webReboot = t.mock.method(vsolWebui, 'rebootOnu', async () => ({ ok: true, mode: 'scheduled' }));
  const cliReset = t.mock.method(vsolCli, 'resetOnu', async () => ({ ok: true }));
  const cliDereg = t.mock.method(vsolCli, 'deregisterOnu', async () => ({ ok: true }));
  const cliEnable = t.mock.method(vsolCli, 'enableOnu', async () => ({ ok: true, enable: true }));
  const cliDisable = t.mock.method(vsolCli, 'disableOnu', async () => ({ ok: true, enable: false }));

  const outInstant = res();
  await ctl.oltRebootOnu({ ...req, body: { onuId: 'EPON0/1:3', mode: 'instant' } }, outInstant);
  assert.equal(outInstant.statusCode, 200);
  assert.equal(cliReboot.mock.calls.length, 1);
  assert.equal(webReboot.mock.calls.length, 0);

  const outSched = res();
  await ctl.oltRebootOnu({ ...req, body: { onuId: 'EPON0/1:3', mode: 'scheduled' } }, outSched);
  assert.equal(outSched.statusCode, 200);
  assert.equal(webReboot.mock.calls.length, 1);

  const outReset = res();
  await ctl.oltResetOnu({ ...req, body: { onuId: 'EPON0/1:3', confirm: 'RESET' } }, outReset);
  assert.equal(outReset.statusCode, 200);
  assert.equal(cliReset.mock.calls.length, 1);

  const outDereg = res();
  await ctl.oltDeregisterOnu({ ...req, body: { onuId: 'EPON0/1:3', confirm: 'RESET' } }, outDereg);
  assert.equal(outDereg.statusCode, 200);
  assert.equal(cliDereg.mock.calls.length, 1);

  const outEnable = res();
  await ctl.oltSetOnuEnabled({ ...req, body: { onuId: 'EPON0/1:3', enable: true } }, outEnable);
  assert.equal(outEnable.statusCode, 200);
  assert.equal(cliEnable.mock.calls.length, 1);

  const outDisable = res();
  await ctl.oltSetOnuEnabled({ ...req, body: { onuId: 'EPON0/1:3', enable: false } }, outDisable);
  assert.equal(outDisable.statusCode, 200);
  assert.equal(cliDisable.mock.calls.length, 1);
});

test('pollUplinkTraffic computes bps from IF-MIB counters and returns Unavailable on failure', async () => {
  let step = 0;
  const walkFn = async ({ oid }) => {
    if (oid === vsol.IF_MIB_OIDS.ifDescr) {
      return [
        { oid: oid + '.5', value: Buffer.from('GE0/5') },
        { oid: oid + '.9', value: Buffer.from('EPON0/1') }
      ];
    }
    if (oid === vsol.IF_MIB_OIDS.ifHCInOctets) {
      const val = step === 0 ? Buffer.from('00000000000003e8', 'hex') : Buffer.from('0000000000000898', 'hex');
      return [{ oid: oid + '.5', value: val }, { oid: oid + '.9', value: val }];
    }
    if (oid === vsol.IF_MIB_OIDS.ifHCOutOctets) {
      const val = step === 0 ? Buffer.from('0000000000000100', 'hex') : Buffer.from('0000000000000200', 'hex');
      return [{ oid: oid + '.5', value: val }, { oid: oid + '.9', value: val }];
    }
    return [];
  };
  const first = await vsol.pollUplinkTraffic(pilot, { now: 10000, walkFn });
  assert.equal(first.available, true);
  assert.equal(first.interfaces[0].status, 'awaiting_next_sample');

  step = 1;
  const second = await vsol.pollUplinkTraffic(pilot, { now: 12000, walkFn });
  assert.equal(second.available, true);
  assert.equal(second.interfaces[0].status, 'live');
  assert.equal(second.interfaces[0].rxBps, 4800);
  assert.equal(second.interfaces[0].txBps, 1024);

  const failed = await vsol.pollUplinkTraffic(pilot, {
    now: 14000,
    walkFn: async () => { throw new Error('SNMP timeout'); }
  });
  assert.equal(failed.available, false);
  assert.equal(failed.status, 'Unavailable');
});

test('oltOverview projects hasSnmpCommunity so live_uplink_traffic is true without leaking secrets', async t => {
  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes('SELECT d.id')) {
      assert.match(sql, /snmp_community_encrypted IS NOT NULL/i);
      return {
        rows: [{
          id: 11,
          tenant_id: 1,
          name: 'V-SOL',
          vendor: 'V-SOL',
          technology: 'epon',
          management_ip: '10.200.11.2',
          management_port: 161,
          hasSnmpCommunity: true,
          last_test_status: 'ok'
        }]
      };
    }
    return { rows: [] };
  });
  const out = res();
  await ctl.oltOverview(req, out);
  assert.equal(out.statusCode, 200);
  const dev = out.body.devices[0];
  assert.equal(dev.capabilities.live_uplink_traffic, true);
  assert.equal(dev.snmp_community, undefined);
  assert.equal(dev.snmp_community_encrypted, undefined);
});

test('syncOlt falls back to refreshFromWebui when SNMP returns 0 readings without calling evaluateOltOutages', async t => {
  const now = new Date();
  const outage = require('../services/oltOutageService');
  const evaluate = t.mock.method(outage, 'evaluateOltOutages', async () => { throw new Error('must not evaluate'); });
  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes('FROM network_devices')) return { rows: [{ ...pilot, oidOverrides: { webuiUrl: 'https://192.0.2.9:443' } }] };
    if (sql.includes('FROM olt_onu_inventory WHERE')) {
      return {
        rows: [{
          id: 1,
          olt_device_id: 11,
          onu_id: 'EPON0/1:1',
          pon_port: 'EPON0/1',
          onu_mac: '02:00:00:00:00:01',
          status: 'online',
          rx_power_dbm: -19.5,
          observed_at: now
        }]
      };
    }
    return { rows: [], rowCount: 1 };
  });
  t.mock.method(olt, 'pollDevice', async () => ({ supported: true, readings: [], fullSnapshot: false }));
  t.mock.method(vsolWebui, 'fetchWebuiTelemetry', async () => ({
    readings: [{ onuId: 'EPON0/1:1', ponPort: 'EPON0/1', onuMac: '02:00:00:00:00:01', status: 'online', rxPowerDbm: -19.5, observedAt: now }],
    macRows: [],
    macPages: 1,
    notes: []
  }));
  const out = res();
  await ctl.syncOlt(req, out);
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.success, true);
  assert.equal(out.body.connection_state, 'fresh');
  assert.equal(out.body.telemetry_source, 'webui');
  assert.equal(out.body.processed, 1);
  assert.equal(evaluate.mock.calls.length, 0);
});

test('devicesController persists webuiUrl, sshPort, technology, model on OLT create and edit', async t => {
  const devicesCtl = require('../controllers/devicesController');
  const tenants = require('../services/tenantContext');
  const writes = [];
  t.mock.method(db, 'withTransaction', (fn) => fn(db));
  t.mock.method(db, 'query', async (sql, params) => {
    if (sql.includes('xmin::text AS revision')) {
      return {
        rows: [{
          ...pilot,
          managementPort: null,
          snmpPort: 161,
          oidOverrides: { webuiUrl: 'https://10.200.11.2' },
          revision: '1'
        }],
        rowCount: 1
      };
    }
    if (sql.includes('FROM router_devices')) return { rows: [{ id: 3 }], rowCount: 1 };
    if (sql.includes('FROM vpn_clients')) return { rows: [{ id: 22 }], rowCount: 1 };
    if (sql.includes('lower(trim(name))')) return { rows: [] };
    if (/INSERT INTO network_devices|UPDATE network_devices/.test(sql)) {
      writes.push({ sql, params });
      return { rows: [{ id: 11 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const outCreate = res();
  await tenants.runWithTenant(1, () => devicesCtl.create({
    body: {
      deviceType: 'olt',
      name: 'V-SOL',
      vendor: 'VSOL',
      technology: 'gpon',
      model: 'V1601E04-DP',
      routerId: 3,
      managementIp: '10.200.11.2',
      snmpPort: 161,
      sshPort: 2222,
      webuiUrl: 'https://10.200.11.2'
    }
  }, outCreate));
  assert.equal(outCreate.statusCode, 201);
  assert.equal(writes[0].params[3], 'V1601E04-DP');
  assert.equal(writes[0].params[17], 'gpon');
  assert.deepEqual(JSON.parse(writes[0].params[18]), { webuiUrl: 'https://10.200.11.2', sshPort: 2222 });

  const outUpdate = res();
  await tenants.runWithTenant(1, () => devicesCtl.update({
    params: { id: '11' },
    body: {
      name: 'V-SOL',
      routerId: 3,
      managementIp: '10.200.11.2',
      snmpPort: 161,
      sshPort: 22,
      webuiUrl: 'https://10.200.11.2',
      managementPassword: '',
      snmpCommunity: ''
    }
  }, outUpdate));
  assert.equal(outUpdate.statusCode, 200);
  assert.doesNotMatch(writes[1].sql.split('RETURNING')[0], /encrypted_management_password|snmp_community_encrypted/);
});
