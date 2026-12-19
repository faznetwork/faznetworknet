'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const controller = require('../controllers/customerController');
const db = require('../db');
const mikrotikService = require('../services/mikrotikService');

const root = path.join(__dirname, '..');
const profileView = fs.readFileSync(path.join(root, 'views', 'customer-profile.ejs'), 'utf8');

function mockRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

test('Customer 360 Edit Customer Information modal uses Zone / Area dropdown + Sub-Zone (no #eArea or #cpAreaZone)', () => {
  assert.doesNotMatch(profileView, /id="eArea"|id="cpAreaZone"|name="areaZone"/);
  assert.match(profileView, /id="eZoneSelect"/);
  assert.match(profileView, /name="zone_id" id="eZoneSelect"/);
  assert.match(profileView, /id="eQuickAddZoneBtn"/);
  assert.match(profileView, /id="eQuickZoneBox"/);
  assert.match(profileView, /id="eSubZone"/);
  assert.match(profileView, /name="sub_zone_id" id="eSubZone"/);
  assert.match(profileView, /fetch\('\/api\/zones'/);
  assert.match(profileView, /payload\.zone_id=\$\('eZoneSelect'\)\?\.value\|\|null/);
});

test('Customer 360 Edit Customer Information modal has clean POP (Optional) with Direct (No POP) and no search/retry/helper noise', () => {
  assert.doesNotMatch(profileView, /id="ePopSearch"|Search active POPs/);
  assert.doesNotMatch(profileView, /id="ePopRetry"|Retry POP list/);
  assert.doesNotMatch(profileView, /Active POPs loaded\. The current assignment is selected/);
  assert.match(profileView, /<label class="form-label fw-semibold" for="ePop">POP <span class="text-muted fw-normal">\(Optional\)<\/span><\/label>/);
  assert.match(profileView, /<option value="">Direct \(No POP\)<\/option>/);
  assert.match(profileView, /new Option\('Direct \(No POP\)',''\)/);
  assert.match(profileView, /id="ePopStatus" class="form-text text-danger mt-1 d-none"/);
});

test('Customer 360 Edit Customer Information OTP verification boxes stay hidden until Verify is clicked', () => {
  assert.match(profileView, /id="profilePhoneVerifyBox" class="mt-2 d-none"/);
  assert.match(profileView, /id="profileEmailVerifyBox" class="mt-2 d-none"/);
  assert.match(profileView, /const state=\{verified:false,codeSent:false,/);
  assert.match(profileView, /showCodeBox=!showVerified&&state\.codeSent&&Boolean\(state\.target\)&&state\.target===t/);
  assert.match(profileView, /if\(box\)box\.classList\.toggle\('d-none',!showCodeBox\)/);
  assert.match(profileView, /state\.codeSent=true;render\(\)/);
});

test('Customer 360 Edit Customer Information removes Remote port, Protocol, and Router brand inputs', () => {
  assert.doesNotMatch(profileView, /id="eRemotePort"|name="router_remote_port"/);
  assert.doesNotMatch(profileView, /id="eRemoteProtocol"|name="router_remote_protocol"/);
  assert.doesNotMatch(profileView, /id="eRouterBrand"|name="router_brand"/);
  assert.doesNotMatch(profileView, /Router brand \(optional\)/);
});

test('updateCustomer preserves existing router_remote_port, router_remote_protocol, router_brand when omitted and scopes zone lookup by tenant_id', async () => {
  const origQuery = db.query;
  const origGetPppoeSecret = mikrotikService.getPppoeSecret;
  const origUpdatePppoeSecret = mikrotikService.updatePppoeSecret;
  const updates = [];
  const zoneQueries = [];

  db.query = async (sql, params = []) => {
    const s = String(sql);
    if (s.startsWith('SELECT * FROM customers WHERE')) {
      return {
        rows: [{
          id: 42, username: '10042', full_name: 'Old Name', phone: '01712345678',
          email: 'old@example.com', password: 'secret', profile: '45 Mbps',
          package_name: '45 Mbps', billing_cycle: 'monthly', billing_status: 'paid',
          expiration_date: '2027-01-03', connection_date: '2026-12-03',
          billing_expiry_override: false, billing_duration_days: null, pop_id: null,
          tenant_id: 7, status: 'active', router_remote_port: 8443,
          router_remote_protocol: 'https', router_brand: 'TP-Link'
        }]
      };
    }
    if (s.includes('FROM public.zones WHERE')) {
      zoneQueries.push({ sql: s, params });
      return { rows: [{ id: 15, name: 'Uttara Sector 10' }] };
    }
    if (s.includes('FROM packages WHERE LOWER(plan_name)')) {
      return { rows: [{ id: 1, plan_name: '45 Mbps', profile_name: '45 Mbps', pool_name: '100 Mbps', rate_limit: '', price: 500, duration_months: 1 }] };
    }
    if (s.startsWith('UPDATE customers SET full_name=$1')) {
      updates.push({ sql: s, params });
      return { rows: [{ id: 42, username: '10042', tenant_id: 7 }] };
    }
    return { rows: [] };
  };
  mikrotikService.getPppoeSecret = async () => ({ name: '10042', profile: '45 Mbps', password: 'secret', disabled: false, comment: '' });
  mikrotikService.updatePppoeSecret = async () => {};

  try {
    const req = {
      params: { id: '42' },
      tenantId: 7,
      auth: { role: 'super_admin' },
      session: { adminId: 1, role: 'super_admin' },
      body: {
        fullName: 'Updated Name',
        phone: '01712345678',
        zone_id: '15',
        subZone: 'Road 5'
      }
    };
    const res = mockRes();
    await controller.updateCustomer(req, res);

    assert.equal(res.statusCode, 200, JSON.stringify(res.payload));
    assert.equal(zoneQueries.length, 1);
    assert.match(zoneQueries[0].sql, /tenant_id=\$2/);
    assert.deepEqual(zoneQueries[0].params, [15, 7]);

    assert.equal(updates.length, 1);
    const params = updates[0].params;
    assert.equal(params[8], 'Uttara Sector 10', 'area_zone synced from zone');
    assert.equal(params[40], 8443, 'router_remote_port preserved');
    assert.equal(params[41], 'https', 'router_remote_protocol preserved');
    assert.equal(params[42], 'TP-Link', 'router_brand preserved');
    assert.equal(params[43], 15, 'zone_id updated');
    assert.equal(params[44], 'Road 5', 'sub_zone updated');
  } finally {
    db.query = origQuery;
    mikrotikService.getPppoeSecret = origGetPppoeSecret;
    mikrotikService.updatePppoeSecret = origUpdatePppoeSecret;
  }
});
