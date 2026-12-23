'use strict';

// Tests for MikroTik CHR Multi-Tenant SSTP VPN Hub & Port Forwarding:
//  1. getVpnInventory() enabled:"false" bug fix
//  2. Dynamic Static IP & Public Port allocation
//  3. Encrypted credentials (never leaked in API responses)
//  4. Pending CHR mode -> Provision All Pending sync
//  5. 30-day auto-expiry & auto-suspend cron
//  6. Renew +30d re-enables secret on CHR
//  7. RouterOS client script generation (<CHR_PUBLIC_IP> vs live public_host)

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

if (!process.env.DEVICE_CREDENTIALS_ENCRYPTION_KEY) {
  process.env.DEVICE_CREDENTIALS_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
}

const db = require('../db');
const deviceCredentials = require('../services/deviceCredentials');
const mikrotikService = require('../services/mikrotikService');
const vpnChrService = require('../services/vpnChrService');
const vpnController = require('../controllers/vpnController');
const { runVpnExpiration } = require('../jobs/vpnExpirationCron');

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    payload: null,
    set(k, v) { this.headers[k] = v; return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

test('getVpnInventory checks item.enabled ("true"/"false") for L2TP, SSTP, and OpenVPN servers', async (t) => {
  const instance = new mikrotikService.MikroTikService();
  t.mock.method(instance, '_withConnection', async (_label, fn) => fn({
    write: async (path) => {
      if (path === '/interface/l2tp-server/server/print') return [{ enabled: 'false', 'default-profile': 'default' }];
      if (path === '/interface/sstp-server/server/print') return [{ enabled: 'true', port: '443', certificate: 'sstp-cert' }];
      if (path === '/interface/ovpn-server/server/print') return [{ enabled: 'false', port: '1194' }];
      return [];
    }
  }));
  const inv = await instance.getVpnInventory();
  assert.equal(inv.sections.l2tp[0].enabled, false, 'L2TP enabled:"false" must map to false');
  assert.equal(inv.sections.sstp[0].enabled, true, 'SSTP enabled:"true" must map to true');
  assert.equal(inv.sections.openvpn[0].enabled, false, 'OpenVPN enabled:"false" must map to false');
});

test('allocateNextStaticIp and allocateNextPublicPort allocate sequentially without collisions', () => {
  const ip1 = vpnChrService.allocateNextStaticIp({
    poolStartIp: '10.99.0.10',
    poolEndIp: '10.99.0.12',
    localAddress: '10.99.0.10',
    usedIps: ['10.99.0.11']
  });
  assert.equal(ip1, '10.99.0.12');
  assert.throws(() => vpnChrService.allocateNextStaticIp({
    poolStartIp: '10.99.0.10',
    poolEndIp: '10.99.0.11',
    usedIps: ['10.99.0.10', '10.99.0.11']
  }), /exhausted/);

  const port = vpnChrService.allocateNextPublicPort({
    portForwardStart: 10000,
    usedPorts: [10000, 10001]
  });
  assert.equal(port, 10002);
});

test('buildSstpClientScript uses <CHR_PUBLIC_IP> when pending and live host:port when configured', () => {
  const pending = vpnChrService.buildSstpClientScript({
    publicHost: '',
    sstpPort: 443,
    username: 'isp-alpha',
    password: 'SecretPassword123',
    label: 'Alpha ISP'
  });
  assert.match(pending, /connect-to="<CHR_PUBLIC_IP>:443"/);
  assert.match(pending, /user="isp-alpha"/);
  assert.match(pending, /password="SecretPassword123"/);

  const live = vpnChrService.buildSstpClientScript({
    publicHost: '203.0.113.55',
    sstpPort: 8443,
    username: 'isp-alpha',
    password: 'SecretPassword123'
  });
  assert.match(live, /connect-to="203\.0\.113\.55:8443"/);
});

test('Pending CHR mode stages client + API/OLT port forwards with encrypted password and provisions all once CHR is configured', async (t) => {
  const configRow = {
    id: 1, name: 'Primary CHR Hub', public_host: null, api_port: 8728,
    api_username: null, encrypted_api_password: null, use_tls: false,
    sstp_port: 443, ip_pool_name: 'vpn-sstp-pool', ip_pool_cidr: '10.99.0.0/24',
    pool_start_ip: '10.99.0.10', pool_end_ip: '10.99.0.250', local_address: '10.99.0.1',
    ppp_profile_name: 'vpn-sstp-profile', certificate_name: 'sstp-server-cert',
    port_forward_start: 10000, status: 'pending_chr'
  };
  const clients = [];
  const forwards = [];
  let secretPushes = 0;
  let natPushes = 0;

  t.mock.method(vpnChrService, 'upsertChrSecret', async () => { secretPushes += 1; return { chrSecretId: '*S1' }; });
  t.mock.method(vpnChrService, 'upsertChrNatRule', async () => { natPushes += 1; return { chrNatRuleId: '*N1' }; });
  t.mock.method(db, 'query', async (sql, params = []) => {
    if (sql.includes('SELECT * FROM vpn_chr_config')) return { rows: [configRow] };
    if (sql.includes('SELECT static_ip FROM vpn_clients')) return { rows: clients.map((c) => ({ static_ip: c.static_ip })) };
    if (sql.includes('SELECT public_port FROM vpn_port_forwards')) return { rows: forwards.map((f) => ({ public_port: f.public_port })) };
    if (sql.includes('INSERT INTO vpn_clients')) {
      const row = {
        id: clients.length + 1, chr_config_id: params[0], label: params[3],
        sstp_username: params[4], encrypted_sstp_password: params[5], static_ip: params[6],
        validity_days: params[7], expires_at: params[8], auto_suspend: params[9], status: 'pending_chr'
      };
      clients.push(row);
      return { rows: [row] };
    }
    if (sql.includes('INSERT INTO vpn_port_forwards')) {
      const row = {
        id: forwards.length + 1, chr_config_id: params[0], vpn_client_id: params[1],
        purpose: params[2], public_port: params[3], target_ip: params[4], target_port: params[5],
        protocol: 'tcp', comment: params[6], enabled: true, status: 'pending_chr'
      };
      forwards.push(row);
      return { rows: [row] };
    }
    if (sql.includes("FROM vpn_clients") && sql.includes("status='pending_chr'")) {
      return { rows: clients.filter((c) => c.status === 'pending_chr') };
    }
    if (sql.includes("FROM vpn_port_forwards") && sql.includes("status='pending_chr'")) {
      return { rows: forwards.filter((f) => f.status === 'pending_chr') };
    }
    if (sql.includes("UPDATE vpn_clients SET status='provisioned'")) {
      const c = clients.find((x) => x.id === params[0]);
      if (c) c.status = 'provisioned';
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("UPDATE vpn_port_forwards SET status='provisioned'")) {
      const f = forwards.find((x) => x.id === params[0]);
      if (f) f.status = 'provisioned';
      return { rows: [], rowCount: 1 };
    }
    return { rows: [] };
  });

  // 1. Create client while in Pending CHR mode
  const createRes = mockRes();
  await vpnController.createClient({ body: { label: 'North POP', provider: 'chr', autoApiPort: true, autoOltPort: true, sstpUsername: 'north-pop', sstpPassword: 'MyPlainPassword99' } }, createRes);
  assert.equal(createRes.statusCode, 201);
  assert.equal(createRes.payload.client.status, 'pending_chr');
  assert.equal(createRes.payload.client.staticIp, '10.99.0.10');
  assert.equal(createRes.payload.client.portForwards.length, 2);
  assert.equal(createRes.payload.client.portForwards[0].publicPort, 10000);
  assert.equal(createRes.payload.client.portForwards[1].publicPort, 10001);
  assert.equal(secretPushes, 0);
  assert.notEqual(clients[0].encrypted_sstp_password, 'MyPlainPassword99');
  assert.equal(deviceCredentials.decrypt(clients[0].encrypted_sstp_password), 'MyPlainPassword99');
  assert.match(createRes.payload.script, /<CHR_PUBLIC_IP>:443/);

  // 2. Configure CHR Public IP + credentials and run Provision All Pending
  configRow.public_host = '203.0.113.10';
  configRow.api_username = 'admin';
  configRow.encrypted_api_password = deviceCredentials.encrypt('ChrSecret!');
  const provRes = mockRes();
  await vpnController.provisionAllPending({}, provRes);
  assert.equal(provRes.statusCode, 200);
  assert.equal(provRes.payload.clientsProvisioned, 1);
  assert.equal(provRes.payload.forwardsProvisioned, 2);
  assert.equal(secretPushes, 1);
  assert.equal(natPushes, 2);
  assert.equal(clients[0].status, 'provisioned');
});

test('30-day auto-expiry cron expires due VPN clients and disables secret on CHR', async () => {
  const updated = [];
  const disabledOnChr = [];
  const fakeQuery = async (sql, params = []) => {
    if (sql.includes('FROM vpn_clients vc')) {
      return {
        rows: [{
          id: 9, sstp_username: 'expired-isp', status: 'provisioned',
          public_host: '203.0.113.10', api_username: 'admin',
          encrypted_api_password: deviceCredentials.encrypt('ChrSecret!')
        }]
      };
    }
    if (sql.includes("UPDATE vpn_clients SET status='expired'")) {
      updated.push(params[0]);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [] };
  };
  const fakeChr = {
    isChrConfigured: vpnChrService.isChrConfigured,
    setChrSecretDisabled: async (_cfg, client, disabled) => {
      disabledOnChr.push({ id: client.id, disabled });
      return { updated: true, dropped: 1 };
    }
  };
  const res = await runVpnExpiration({ query: fakeQuery, chrService: fakeChr, skipLock: true });
  assert.equal(res.expired, 1);
  assert.equal(res.suspendedOnChr, 1);
  assert.deepEqual(updated, [9]);
  assert.deepEqual(disabledOnChr, [{ id: 9, disabled: true }]);
});

test('renewClient extends expiry by +30 days and re-enables secret on CHR', async (t) => {
  let reenabled = null;
  t.mock.method(vpnChrService, 'upsertChrSecret', async (_cfg, client) => {
    reenabled = client.status;
    return { chrSecretId: '*S9' };
  });
  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes('FROM vpn_clients vc')) {
      return {
        rows: [{
          id: 9, sstp_username: 'expired-isp', status: 'expired',
          expires_at: new Date('2026-01-01T00:00:00Z'),
          public_host: '203.0.113.10', api_username: 'admin',
          encrypted_api_password: deviceCredentials.encrypt('ChrSecret!'),
          encrypted_sstp_password: deviceCredentials.encrypt('Pass1234!')
        }]
      };
    }
    return { rows: [], rowCount: 1 };
  });
  const res = mockRes();
  await vpnController.renewClient({ params: { id: '9' }, body: { days: 30 } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.status, 'provisioned');
  assert.equal(res.payload.chrSynced, true);
  assert.equal(reenabled, 'provisioned');
  assert.ok(new Date(res.payload.expiresAt).getTime() > Date.now() + 29 * 86400000);
});
