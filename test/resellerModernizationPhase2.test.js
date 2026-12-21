'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const tenantContext = require('../services/tenantContext');
const tenantSqlScope = require('../services/tenantSqlScope');
const invitationService = require('../services/resellerInvitationService');
const resellerAuthController = require('../controllers/resellerAuthController');
const resellerController = require('../controllers/resellerController');
const resellerFinanceService = require('../services/resellerFinanceService');
const resellerAllowedPackagesService = require('../services/resellerAllowedPackagesService');
const resellerPortalController = require('../controllers/resellerPortalController');
const customerController = require('../controllers/customerController');
const popController = require('../controllers/popController');
const mikrotik = require('../services/mikrotikService');
const emailOutboxService = require('../services/emailOutboxService');
const whatsappService = require('../services/whatsappService');
const gl = require('../services/glService');

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    setHeader(k, v) { this.headers[k] = v; return this; }
  };
  return res;
}

// =========================================================================
// PART 1: Onboarding, Copyable Invite Link, HTTP Local Dev, Direct Create,
//         Unified 8+ Char Password, Pending Reseller POP Assignment
// =========================================================================

test('Phase 2 Part 1: invitationUrl supports http://localhost without 503 while preferring https://', () => {
  const prevApp = process.env.APP_BASE_URL;
  const prevPub = process.env.PUBLIC_APP_URL;
  const prevRender = process.env.RENDER_EXTERNAL_URL;
  try {
    delete process.env.APP_BASE_URL;
    delete process.env.PUBLIC_APP_URL;
    delete process.env.RENDER_EXTERNAL_URL;

    const localUrl = invitationService.invitationUrl('tok_abc', 'http://localhost:3000/');
    assert.equal(localUrl, 'http://localhost:3000/reseller/accept-invite?token=tok_abc');

    const fallbackUrl = invitationService.invitationUrl('tok_def', '');
    assert.match(fallbackUrl, /^http:\/\/localhost:\d+\/reseller\/accept-invite\?token=tok_def$/);

    const httpsUrl = invitationService.invitationUrl('tok_ghi', 'https://isp.example.com/');
    assert.equal(httpsUrl, 'https://isp.example.com/reseller/accept-invite?token=tok_ghi');
  } finally {
    if (prevApp !== undefined) process.env.APP_BASE_URL = prevApp;
    if (prevPub !== undefined) process.env.PUBLIC_APP_URL = prevPub;
    if (prevRender !== undefined) process.env.RENDER_EXTERNAL_URL = prevRender;
  }
});

test('Phase 2 Part 1: POST /api/resellers/invite always returns inviteUrl and supports optional WhatsApp', async () => {
  const origWithTx = db.withTransaction;
  const origEnqueue = emailOutboxService.enqueueEmail;
  const origWaSend = whatsappService.sendMessage;
  const origQuery = db.query;

  let waCalled = false;
  emailOutboxService.enqueueEmail = async () => ({ queued: true, id: 1 });
  whatsappService.sendMessage = async () => { waCalled = true; return { success: true }; };
  db.query = async (sql) => {
    if (/FROM\s+app_settings/i.test(sql)) return { rows: [{ value: 'Test ISP' }] };
    return { rows: [] };
  };
  db.withTransaction = async (fn) => {
    const client = {
      async query(sql) {
        if (/INSERT\s+INTO\s+(?:public\.)?resellers\b/i.test(sql)) {
          return { rows: [{ id: 88, name: 'Mirpur Partner', email: 'mirpur@isp.test', phone: '01711112222', status: 'inactive' }] };
        }
        if (/INSERT\s+INTO\s+public\.reseller_billing_accounts/i.test(sql)) return { rows: [] };
        if (/FROM\s+pops\s+p/i.test(sql)) return { rows: [{ id: 12, name: 'Mirpur POP', reseller_id: null, status: 'active', has_customers: false }] };
        if (/UPDATE\s+pops\s+SET\s+reseller_id/i.test(sql)) return { rows: [{ id: 12, name: 'Mirpur POP' }] };
        return { rows: [] };
      }
    };
    return fn(client);
  };

  try {
    const req = {
      tenantId: 7,
      protocol: 'http',
      get: (h) => (h.toLowerCase() === 'host' ? 'localhost:3000' : ''),
      ip: '127.0.0.1',
      session: { userId: 1, role: 'admin', tenantId: 7 },
      body: { name: 'Mirpur Partner', email: 'mirpur@isp.test', phone: '01711112222', assigned_pop_ids: [12], send_whatsapp: true }
    };
    const res = makeRes();
    await tenantContext.runWithTenant({ tenantId: 7, slug: 't7' }, () => resellerAuthController.invite(req, res));
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.match(String(res.body.inviteUrl || ''), /\/reseller\/accept-invite\?token=/);
    assert.equal(res.body.whatsappSent, true);
    assert.equal(waCalled, true);
  } finally {
    db.withTransaction = origWithTx;
    emailOutboxService.enqueueEmail = origEnqueue;
    whatsappService.sendMessage = origWaSend;
    db.query = origQuery;
  }
});

test('Phase 2 Part 1: POST /api/resellers/direct-create creates active reseller with 8+ char password and fails closed without tenant', async () => {
  // Fail-closed check when tenant is missing
  {
    const req = {
      body: { name: 'NoTenant', phone: '01712345678', email: 'nt@isp.test', password: 'password123' },
      session: {}
    };
    const res = makeRes();
    await resellerAuthController.directCreate(req, res);
    assert.equal(res.statusCode, 400);
    assert.match(String(res.body.message || ''), /tenant/i);
  }

  // Happy path: active reseller + billing account + auto POP
  const origWithTx = db.withTransaction;
  const queries = [];
  db.withTransaction = async (fn) => {
    const client = {
      async query(sql, params) {
        queries.push({ sql, params });
        if (/INSERT\s+INTO\s+(?:public\.)?resellers\b/i.test(sql)) {
          return {
            rows: [{
              id: 92,
              name: 'Uttara Direct',
              email: 'uttara@isp.test',
              username: 'uttara_partner',
              phone: '01755556666',
              status: 'active'
            }]
          };
        }
        if (/INSERT\s+INTO\s+public\.reseller_billing_accounts/i.test(sql)) return { rows: [] };
        if (/FROM\s+pops\s+p/i.test(sql)) return { rows: [{ id: 33, name: 'Uttara Direct POP', reseller_id: null, status: 'active', has_customers: false }] };
        if (/UPDATE\s+pops\s+SET\s+reseller_id/i.test(sql)) return { rows: [{ id: 33, name: 'Uttara Direct POP' }] };
        return { rows: [] };
      }
    };
    return fn(client);
  };

  try {
    const req = {
      tenantId: 9,
      ip: '127.0.0.1',
      session: { userId: 2, role: 'tenant_admin', tenantId: 9 },
      body: {
        name: 'Uttara Direct',
        phone: '01755556666',
        email: 'uttara@isp.test',
        username: 'uttara_partner',
        password: 'simple88', // 8 chars, no forced special symbol
        billing_mode: 'postpaid',
        credit_limit: 50000,
        assigned_pop_ids: [33]
      }
    };
    const res = makeRes();
    await tenantContext.runWithTenant({ tenantId: 9, slug: 't9' }, () => resellerAuthController.directCreate(req, res));
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.reseller.status, 'active');
    assert.equal(res.body.billingMode, 'postpaid');
    assert.equal(res.body.creditLimit, '50000.00');
    assert.equal(res.body.assignedPops?.[0]?.id, 33);
    assert.ok(queries.some(q => /INSERT\s+INTO\s+public\.reseller_billing_accounts/i.test(q.sql)));
    assert.ok(queries.some(q => /UPDATE\s+pops\s+SET\s+reseller_id/i.test(q.sql)));
  } finally {
    db.withTransaction = origWithTx;
  }
});

test('Phase 2 Part 1: acceptInvite accepts unified 8-char password without 12-char symbol error', async () => {
  const origWithTx = db.withTransaction;
  db.withTransaction = async (fn) => {
    const client = {
      async query(sql) {
        if (/SELECT\s+id,email,tenant_id,invite_expires_at(?:,activated_at)?\s+FROM\s+resellers/i.test(sql)) {
          return {
            rows: [{
              id: 44,
              email: 'r44@isp.test',
              tenant_id: 1,
              invite_expires_at: new Date(Date.now() + 3600_000).toISOString()
            }]
          };
        }
        if (/UPDATE\s+resellers\s+SET\s+password_hash/i.test(sql)) {
          return { rows: [{ id: 44, name: 'Reseller 44', email: 'r44@isp.test' }] };
        }
        return { rows: [] };
      }
    };
    return fn(client);
  };

  try {
    const { token } = invitationService.createInvitationToken();
    const req = {
      ip: '127.0.0.1',
      body: { token, password: 'plain8ch', confirm_password: 'plain8ch' }
    };
    const res = makeRes();
    await resellerAuthController.acceptInvite(req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
  } finally {
    db.withTransaction = origWithTx;
  }
});

test('Phase 2 Part 1: POP creation allows assigning a pending invited reseller', async () => {
  const origWithTx = db.withTransaction;
  const origQuery = db.query;
  const mockQuery = async (sql) => {
    if (/router_devices|network_devices/i.test(sql)) return { rows: [{ id: 1 }] };
    if (/FROM\s+(?:public\.)?resellers\b/i.test(sql)) {
      return { rows: [{ id: 12, status: 'inactive', invite_token_hash: 'hash123', invite_expires_at: new Date(Date.now() + 3600_000).toISOString() }] };
    }
    if (/INSERT\s+INTO\s+(?:public\.)?pops\b/i.test(sql) || /FROM\s+(?:public\.)?pops\s+p\b/i.test(sql)) {
      return { rows: [{ id: 77, name: 'Pending Partner POP', pop_type: 'reseller', reseller_id: 12, status: 'active' }] };
    }
    return { rows: [] };
  };
  db.query = mockQuery;
  db.withTransaction = async (fn) => fn({ query: mockQuery });
  try {
    const req = {
      tenantId: 3,
      session: { userId: 1, role: 'admin', tenantId: 3 },
      body: { name: 'Pending Partner POP', pop_type: 'reseller', reseller_id: 12, commission_rate: 20, router_id: 2, olt_id: 3 }
    };
    const res = makeRes();
    await tenantContext.runWithTenant({ tenantId: 3, slug: 't3' }, () => popController.create(req, res));
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.success, true);
    assert.equal(res.body.pop.reseller_id, 12);
  } finally {
    db.withTransaction = origWithTx;
    db.query = origQuery;
  }
});

// =========================================================================
// PART 2: Billing Mode Switch, Reseller Edit, Top-Up Requests, Allowed
//         Packages & Wholesale Rates Enforcement (PPPoE + Hotspot)
// =========================================================================

test('Phase 2 Part 2: updateBillingMode switches prepaid<->postpaid and blocks switching to prepaid with receivable > 0', async () => {
  const origWithTx = db.withTransaction;

  // Case 1: Block postpaid -> prepaid when receivable_balance > 0
  db.withTransaction = async (fn) => {
    const client = {
      async query(sql) {
        if (/FROM\s+public\.reseller_billing_accounts\s+WHERE\s+reseller_id=\$1/i.test(sql)) {
          return { rows: [{ id: 99, reseller_id: 10, billing_mode: 'postpaid', wallet_balance: '0.00', receivable_balance: '1500.00', credit_limit: '5000.00', currency: 'BDT', account_status: 'active' }] };
        }
        return { rows: [] };
      }
    };
    return fn(client);
  };
  try {
    await assert.rejects(
      () => resellerFinanceService.updateBillingMode({ resellerId: 10, billingMode: 'prepaid', actorUserId: 1 }),
      (err) => err.statusCode === 409 && err.code === 'OUTSTANDING_RECEIVABLE_EXISTS'
    );
  } finally {
    db.withTransaction = origWithTx;
  }

  // Case 2: Allow prepaid -> postpaid with credit limit
  db.withTransaction = async (fn) => {
    const client = {
      async query(sql) {
        if (/FROM\s+public\.reseller_billing_accounts\s+WHERE\s+reseller_id=\$1/i.test(sql)) {
          return { rows: [{ id: 99, reseller_id: 10, billing_mode: 'prepaid', wallet_balance: '200.00', receivable_balance: '0.00', credit_limit: '0.00', currency: 'BDT', account_status: 'active' }] };
        }
        if (/UPDATE\s+public\.reseller_billing_accounts\s+SET\s+billing_mode/i.test(sql)) {
          return { rows: [{ id: 99, reseller_id: 10, billing_mode: 'postpaid', wallet_balance: '200.00', receivable_balance: '0.00', credit_limit: '25000.00', currency: 'BDT', account_status: 'active' }] };
        }
        return { rows: [] };
      }
    };
    return fn(client);
  };
  try {
    const out = await resellerFinanceService.updateBillingMode({
      resellerId: 10, billingMode: 'postpaid', creditLimit: 25000, actorUserId: 1
    });
    assert.equal(out.account.billing_mode, 'postpaid');
    assert.equal(out.account.credit_limit, '25000.00');
  } finally {
    db.withTransaction = origWithTx;
  }
});

test('Phase 2 Part 2: top-up request submit, approve (credits wallet), and reject work cleanly', async () => {
  const origQuery = db.query;
  const origWithTx = db.withTransaction;
  const origPostSafely = gl.postSafely;

  const glCalls = [];
  gl.postSafely = async (entry) => { glCalls.push(entry); return { posted: true }; };

  db.query = async (sql, params) => {
    if (/SELECT\s+billing_mode,\s+account_status\s+FROM\s+public\.reseller_billing_accounts/i.test(sql)) {
      return { rows: [{ billing_mode: 'prepaid', account_status: 'active' }] };
    }
    if (/INSERT\s+INTO\s+public\.reseller_topup_requests/i.test(sql)) {
      return {
        rows: [{
          id: 501,
          tenant_id: params[0],
          reseller_id: params[1],
          request_type: params[2],
          amount: params[3],
          payment_method: params[4],
          reference_code: params[5],
          notes: params[6],
          status: 'pending'
        }]
      };
    }
    if (/UPDATE\s+public\.reseller_topup_requests\s+SET\s+status='rejected'/i.test(sql)) {
      return { rows: [{ id: 501, status: 'rejected', admin_note: params[0] }] };
    }
    return { rows: [] };
  };

  db.withTransaction = async (fn) => {
    const client = {
      async query(sql, params) {
        if (/SELECT\s+id,\s+reseller_id,\s+request_type,\s+amount,\s+payment_method,\s+reference_code,\s+notes,\s+status\s+FROM\s+public\.reseller_topup_requests/i.test(sql)) {
          assert.match(sql, /FOR UPDATE/);
          assert.deepEqual(params, [501, 6]);
          return {
            rows: [{
              id: 501,
              reseller_id: 19,
              request_type: 'wallet_topup',
              amount: '3000.00',
              payment_method: 'bkash',
              reference_code: 'TRX9988',
              notes: 'Wallet topup',
              status: 'pending'
            }]
          };
        }
        if (/UPDATE\s+public\.reseller_topup_requests\s+SET\s+status='approved'/i.test(sql)) {
          assert.match(sql, /AND status='pending'/);
          assert.deepEqual(params.slice(3), [501, 6]);
          return { rows: [{ id: 501, status: 'approved', ledger_entry_id: params[2] }] };
        }
        if (/SELECT\s+pg_advisory_xact_lock/i.test(sql)) return { rows: [] };
        if (/FROM\s+public\.reseller_ledger_entries\s+WHERE\s+idempotency_key/i.test(sql)) return { rows: [] };
        if (/FROM\s+public\.reseller_billing_accounts\s+WHERE\s+reseller_id=\$1/i.test(sql)) {
          return { rows: [{ id: 88, reseller_id: 19, billing_mode: 'prepaid', wallet_balance: '1000.00', receivable_balance: '0.00', credit_limit: '0.00', currency: 'BDT', account_status: 'active' }] };
        }
        if (/INSERT\s+INTO\s+public\.reseller_settlements/i.test(sql)) {
          return { rows: [{ id: 801 }], rowCount: 1 };
        }
        if (/UPDATE\s+public\.reseller_billing_accounts\s+SET\s+wallet_balance/i.test(sql)) {
          return { rows: [{ id: 88, reseller_id: 19, billing_mode: 'prepaid', wallet_balance: '4000.00', receivable_balance: '0.00', credit_limit: '0.00', currency: 'BDT', account_status: 'active' }], rowCount: 1 };
        }
        if (/INSERT\s+INTO\s+public\.reseller_ledger_entries/i.test(sql)) {
          return { rows: [{ id: 701 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
    return fn(client);
  };

  try {
    const created = await tenantContext.runWithTenant({ tenantId: 6, slug: 't6' }, () =>
      resellerFinanceService.createTopupRequest({
        tenantId: 6,
        resellerId: 19,
        amount: 3000,
        paymentMethod: 'bkash',
        referenceCode: 'TRX9988',
        notes: 'Wallet topup'
      })
    );
    assert.equal(created.status, 'pending');
    assert.equal(created.amount, '3000.00');

    const approved = await tenantContext.runWithTenant({ tenantId: 6, slug: 't6' }, () =>
      resellerFinanceService.approveTopupRequest({
        tenantId: 6,
        requestId: 501,
        actorUserId: 1,
        adminNote: 'Verified TRX9988'
      })
    );
    assert.equal(approved.request.status, 'approved');
    assert.equal(approved.finance.ledgerEntryId, '701');
    assert.equal(glCalls.length, 1);

    const rejected = await tenantContext.runWithTenant({ tenantId: 6, slug: 't6' }, () =>
      resellerFinanceService.rejectTopupRequest({
        tenantId: 6,
        requestId: 501,
        adminNote: 'Unmatched TrxID'
      })
    );
    assert.equal(rejected.request.status, 'rejected');
  } finally {
    db.query = origQuery;
    db.withTransaction = origWithTx;
    gl.postSafely = origPostSafely;
  }
});

test('Phase 2 Part 2: resellerController.update edits name, phone, email, username, status', async () => {
  const origQuery = db.query;
  db.query = async (sql, params) => {
    if (/UPDATE\s+resellers\s+SET/i.test(sql)) {
      return {
        rows: [{
          id: 15,
          name: params[0],
          username: params[1],
          email: params[2],
          phone: params[3],
          status: params[4]
        }]
      };
    }
    return { rows: [] };
  };
  try {
    const req = {
      tenantId: 2,
      params: { id: '15' },
      session: { userId: 1, role: 'admin', tenantId: 2 },
      body: { name: 'New Partner', username: 'new_partner', email: 'new@isp.test', phone: '01811112222', status: 'inactive' }
    };
    const res = makeRes();
    await tenantContext.runWithTenant({ tenantId: 2, slug: 't2' }, () => resellerController.update(req, res));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.reseller.name, 'New Partner');
    assert.equal(res.body.reseller.username, 'new_partner');
    assert.equal(res.body.reseller.status, 'inactive');
  } finally {
    db.query = origQuery;
  }
});

test('Phase 2 Part 2: Allowed Packages & Wholesale Rates enforced on PPPoE & Hotspot catalog, create, and renew', async () => {
  const fakeQuery = async (sql) => {
    if (/FROM\s+public\.reseller_allowed_packages/i.test(sql)) {
      return {
        rows: [
          { id: 1, service_type: 'pppoe', package_key: '20Mbps', is_enabled: true, wholesale_price: '650.00' },
          { id: 2, service_type: 'pppoe', package_key: '100Mbps', is_enabled: false, wholesale_price: null },
          { id: 3, service_type: 'hotspot', package_key: 'hs-1day', is_enabled: true, wholesale_price: '12.00' },
          { id: 4, service_type: 'hotspot', package_key: 'hs-30day', is_enabled: false, wholesale_price: null }
        ]
      };
    }
    if (/FROM\s+public\.pops/i.test(sql)) {
      return { rows: [{ commission_type: 'percentage', commission_rate: 10 }] };
    }
    return { rows: [] };
  };

  const allowed20 = await resellerAllowedPackagesService.resolveResellerPppoePackagePricing(fakeQuery, {
    tenantId: 1,
    resellerId: 5,
    packageDef: { name: '20Mbps', profile_name: '20Mbps', price: 1000 }
  });
  assert.equal(allowed20.allowed, true);
  assert.equal(allowed20.retailPrice, 1000);
  assert.equal(allowed20.wholesalePrice, 650);

  const blocked100 = await resellerAllowedPackagesService.resolveResellerPppoePackagePricing(fakeQuery, {
    tenantId: 1,
    resellerId: 5,
    packageDef: { name: '100Mbps', profile_name: '100Mbps', price: 2500 }
  });
  assert.equal(blocked100.allowed, false);
  assert.equal(blocked100.code, 'PACKAGE_NOT_ALLOWED_FOR_RESELLER');

  const hsFiltered = await resellerAllowedPackagesService.filterHotspotPackagesForReseller(fakeQuery, {
    tenantId: 1,
    resellerId: 5,
    packages: [
      { profile_key: 'hs-1day', retail_price: '20.00', wholesale_price: '16.00' },
      { profile_key: 'hs-30day', retail_price: '300.00', wholesale_price: '240.00' }
    ]
  });
  assert.equal(hsFiltered.length, 1);
  assert.equal(hsFiltered[0].profile_key, 'hs-1day');
  assert.equal(hsFiltered[0].wholesale_price, '12.00');

  // Reseller Portal GET /packages only returns enabled packages with wholesalePrice
  const origQuery = db.query;
  db.query = async (sql) => {
    if (/FROM\s+packages/i.test(sql)) {
      return {
        rows: [
          { id: 1, name: '20Mbps', profile_name: '20Mbps', price: '1000.00', duration_months: 1 },
          { id: 2, name: '100Mbps', profile_name: '100Mbps', price: '2500.00', duration_months: 1 }
        ]
      };
    }
    return fakeQuery(sql);
  };
  try {
    const req = {
      tenantId: 1,
      auth: { role: 'reseller', resellerId: 5, popIds: [9] },
      session: { role: 'reseller', resellerId: 5, tenantId: 1 }
    };
    const res = makeRes();
    await tenantContext.runWithTenant({ tenantId: 1, slug: 'root' }, () => resellerPortalController.packages(req, res));
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.packages.length, 1);
    assert.equal(res.body.packages[0].name, '20Mbps');
    assert.equal(res.body.packages[0].price, 1000);
    assert.equal(res.body.packages[0].wholesalePrice, 650);
  } finally {
    db.query = origQuery;
  }

  // Reseller Portal renewCustomer blocks disallowed package with 403
  const origWithTx = db.withTransaction;
  db.withTransaction = async (fn) => {
    const client = {
      async query(sql) {
        if (/FROM\s+customers\s+c/i.test(sql)) {
          return {
            rows: [{
              id: 300,
              tenant_id: 1,
              reseller_id: 5,
              pop_id: 9,
              username: 'res_u1',
              full_name: 'R Customer',
              package_name: '100Mbps',
              monthly_bill: '2500.00',
              charge: '2500.00',
              router_profile: '100Mbps',
              profile: '100Mbps',
              duration_months: 1,
              expiration_date: new Date().toISOString()
            }]
          };
        }
        return fakeQuery(sql);
      }
    };
    return fn(client);
  };
  try {
    const req = {
      tenantId: 1,
      auth: { role: 'reseller', resellerId: 5 },
      tenantScope: { popIds: [9] },
      params: { id: '300' },
      headers: { 'idempotency-key': 'renew-test-key-300' },
      session: { role: 'reseller', resellerId: 5, tenantId: 1 },
      body: { months: 1 }
    };
    const res = makeRes();
    await tenantContext.runWithTenant({ tenantId: 1, slug: 'root' }, () => resellerPortalController.renewCustomer(req, res));
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.code, 'PACKAGE_NOT_ALLOWED_FOR_RESELLER');
  } finally {
    db.withTransaction = origWithTx;
  }
});

// =========================================================================
// PART 3: Reseller Portal Scoped Edit Contact, Kick Session, Wallet/Ledger,
//         Uniform 404 on Foreign Customer, Clean Modern UI Contracts
// =========================================================================

test('Phase 2 Part 3: updateCustomerContact & kickCustomerSession enforce strict reseller scope with uniform 404', async () => {
  const origQuery = db.query;
  const origGetRouter = customerController.getCustomerRouterService;
  let kickedUser = null;
  customerController.getCustomerRouterService = async () => ({
    kickActiveUser: async (username) => { kickedUser = username; return { kicked: 1 }; }
  });

  db.query = async (sql, params) => {
    if (/FROM\s+customers\s+c[\s\S]*INNER\s+JOIN\s+pops\s+p/i.test(sql)) {
      if (String(params[0]) === '999') return { rows: [] };
      return {
        rows: [{
          id: 101,
          username: 'res_cust_1',
          full_name: 'Own Customer',
          phone: '01711111111',
          email: 'own@test.com',
          installation_address: 'Old Rd',
          zone_id: null,
          area_zone: '',
          pop_id: 7,
          router_id: null
        }]
      };
    }
    if (/SELECT\s+id,\s+name\s+FROM\s+public\.zones/i.test(sql)) return { rows: [{ id: 22, name: 'Block A' }] };
    if (/SELECT\s+id\s+FROM\s+customers\s+WHERE\s+id<>\$1\s+AND\s+phone=\$2/i.test(sql)) return { rows: [] };
    if (/UPDATE\s+customers\s+SET\s+full_name=\$1/i.test(sql)) {
      return {
        rows: [{
          id: 101,
          username: 'res_cust_1',
          full_name: params[0],
          phone: params[1],
          email: params[2],
          installation_address: params[3],
          zone_id: params[4],
          area_zone: params[5],
          pop_id: 7
        }]
      };
    }
    return { rows: [] };
  };

  try {
    // Foreign edit -> uniform 404
    const resForeignEdit = makeRes();
    await tenantContext.runWithTenant({ tenantId: 3, slug: 't3' }, () =>
      resellerPortalController.updateCustomerContact({
        tenantId: 3,
        auth: { role: 'reseller', resellerId: 5 },
        tenantScope: { popIds: [7] },
        params: { id: '999' },
        session: { role: 'reseller', resellerId: 5, tenantId: 3 },
        body: { full_name: 'Hacker', phone: '01799999999' }
      }, resForeignEdit)
    );
    assert.equal(resForeignEdit.statusCode, 404);

    // Own customer edit -> 200
    const resOwnEdit = makeRes();
    await tenantContext.runWithTenant({ tenantId: 3, slug: 't3' }, () =>
      resellerPortalController.updateCustomerContact({
        tenantId: 3,
        auth: { role: 'reseller', resellerId: 5 },
        tenantScope: { popIds: [7] },
        params: { id: '101' },
        session: { role: 'reseller', resellerId: 5, tenantId: 3 },
        body: { full_name: 'Updated Name', phone: '01722223333', address: 'Road 5', zone_id: 22 }
      }, resOwnEdit)
    );
    assert.equal(resOwnEdit.statusCode, 200);
    assert.equal(resOwnEdit.body.customer.full_name, 'Updated Name');
    assert.equal(resOwnEdit.body.customer.zone_id, 22);

    // Foreign kick -> uniform 404
    const resForeignKick = makeRes();
    await tenantContext.runWithTenant({ tenantId: 3, slug: 't3' }, () =>
      resellerPortalController.kickCustomerSession({
        tenantId: 3,
        auth: { role: 'reseller', resellerId: 5 },
        tenantScope: { popIds: [7] },
        params: { id: '999' },
        session: { role: 'reseller', resellerId: 5, tenantId: 3 }
      }, resForeignKick)
    );
    assert.equal(resForeignKick.statusCode, 404);
    assert.equal(kickedUser, null);

    // Own customer kick -> 200
    const resOwnKick = makeRes();
    await tenantContext.runWithTenant({ tenantId: 3, slug: 't3' }, () =>
      resellerPortalController.kickCustomerSession({
        tenantId: 3,
        auth: { role: 'reseller', resellerId: 5 },
        tenantScope: { popIds: [7] },
        params: { id: '101' },
        session: { role: 'reseller', resellerId: 5, tenantId: 3 }
      }, resOwnKick)
    );
    assert.equal(resOwnKick.statusCode, 200);
    assert.equal(kickedUser, 'res_cust_1');
  } finally {
    db.query = origQuery;
    customerController.getCustomerRouterService = origGetRouter;
  }
});

test('Phase 2 Tenant Scope + Modern UI Contracts (Admin & Reseller Portal)', () => {
  // Both new Phase 2 tables registered in TENANT_SCOPED_TABLES
  assert.ok(tenantSqlScope.TENANT_SCOPED_TABLES.has('reseller_allowed_packages'));
  assert.ok(tenantSqlScope.TENANT_SCOPED_TABLES.has('reseller_topup_requests'));

  // Admin UI contract: modern bright layout, zero window.prompt, FazDirtySave wired
  const adminJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  assert.doesNotMatch(adminJs, /\bwindow\.prompt\s*\(/, 'Admin UI must not use raw window.prompt()');
  assert.match(adminJs, /fprDirectResellerModal/);
  assert.match(adminJs, /fprInviteLinkModal/);
  assert.match(adminJs, /fprResellerDetailDrawer/);
  assert.match(adminJs, /\/resellers\/direct-create/);
  assert.match(adminJs, /\/allowed-packages/);
  assert.match(adminJs, /\/billing-mode/);
  assert.match(adminJs, /\/topup-requests/);
  assert.match(adminJs, /FazDirtySave\.attach/);
  assert.match(adminJs, /FazDirtySave\.runAction/);

  // Reseller Portal Add Customer: clean form without unused VLAN / Pool / Hotspot / OLT clutter
  const resCustEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'reseller-customers.ejs'), 'utf8');
  const resCustJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'reseller-customers.js'), 'utf8');
  assert.doesNotMatch(resCustEjs, /id="newCustomerVlan"/);
  assert.doesNotMatch(resCustEjs, /id="newCustomerIpPool"/);
  assert.doesNotMatch(resCustEjs, /id="newCustomerOltDevice"/);
  assert.doesNotMatch(resCustEjs, /id="newCustomerHotspot"/);
  assert.doesNotMatch(resCustEjs, /id="newCustomerPppoeServer"/);
  assert.match(resCustEjs, /id="newCustomerZone"/);
  assert.match(resCustJs, /wholesalePrice/);
  assert.doesNotMatch(resCustJs, /window\.alert\s*\(/);

  // Reseller Dashboard: working Top-Up Request form + Wallet Ledger section
  const resDashEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'reseller-dashboard.ejs'), 'utf8');
  const resDashJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'reseller-dashboard.js'), 'utf8');
  assert.match(resDashEjs, /id="resellerTopupRequestForm"/);
  assert.match(resDashEjs, /id="resellerWalletSection"/);
  assert.match(resDashJs, /\/topup-requests/);
  assert.match(resDashJs, /\/wallet/);

  // Reseller Customer Profile: Kick Session + Edit Contact
  const resProfEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'reseller-customer-profile.ejs'), 'utf8');
  assert.match(resProfEjs, /id="kickProfileCustomer"/);
  assert.match(resProfEjs, /id="resellerEditContactForm"/);
  assert.match(resProfEjs, /\/contact/);
  assert.match(resProfEjs, /\/kick/);

  // Unified 8-char password hint on accept-invite view
  const acceptEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'reseller-accept-invite.ejs'), 'utf8');
  assert.match(acceptEjs, /minlength="8"/);
  assert.doesNotMatch(acceptEjs, /minlength="12"/);
});

test('Phase 2 Hotfix Runtime: pop-reseller-admin.js executes loadPopManagement & loadResellerAccess cleanly with zero ReferenceError/TypeError', async () => {
  const vm = require('node:vm');
  const scriptSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'pop-reseller-admin.js'), 'utf8');

  const elementsById = new Map();
  function makeEl(tag, id) {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      id: id || '',
      className: '',
      innerHTML: '',
      textContent: '',
      style: {},
      dataset: {},
      children: [],
      attributes: {},
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() { return false; }
      },
      setAttribute(k, v) { this.attributes[k] = String(v); },
      getAttribute(k) { return this.attributes[k] ?? null; },
      removeAttribute(k) { delete this.attributes[k]; },
      appendChild(child) {
        this.children.push(child);
        if (child && child.id) elementsById.set(child.id, child);
        return child;
      },
      remove() {
        if (this.id) elementsById.delete(this.id);
      },
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      closest() { return null; },
      insertAdjacentElement() {}
    };
    if (el.id) elementsById.set(el.id, el);
    return el;
  }

  const dynamicHost = makeEl('div', 'dynamicPageContent');
  const body = makeEl('body', '');

  const documentStub = {
    body,
    getElementById(id) { return elementsById.get(id) || null; },
    createElement(tag) { return makeEl(tag, ''); },
    querySelector(sel) {
      if (sel && sel.startsWith('#')) return elementsById.get(sel.slice(1)) || null;
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {}
  };

  const samplePops = [
    { id: 1, name: 'FAZ Main (Direct)', pop_type: 'own', reseller_id: null, status: 'active', area_zone: 'Central', customer_count: 0, online_count: 0, expired_count: 0, zone_count: 1, pppoe_enabled: true, hotspot_enabled: false },
    { id: 2, name: 'Uttara Spare POP', pop_type: 'own', reseller_id: null, status: 'active', area_zone: 'Uttara', customer_count: 0, online_count: 0, expired_count: 0, zone_count: 1, pppoe_enabled: true, hotspot_enabled: false },
    { id: 3, name: 'Mirpur Partner POP', pop_type: 'reseller', reseller_id: 10, reseller_name: 'Mirpur Telecom', status: 'active', area_zone: 'Mirpur 10', customer_count: 14, online_count: 11, expired_count: 2, zone_count: 2, pppoe_enabled: true, hotspot_enabled: true, commission_type: 'percentage', commission_rate: 20 }
  ];
  const sampleZones = [
    { id: 101, pop_id: 2, pop_name: 'Uttara Spare POP', pop_type: 'own', name: 'Sector 7', code: 'U-07', notes: 'Main road', is_active: true, customer_count: 0 },
    { id: 102, pop_id: 3, pop_name: 'Mirpur Partner POP', pop_type: 'reseller', name: 'Block C', code: 'M-C', notes: '', is_active: true, customer_count: 9 }
  ];
  const sampleResellers = [
    {
      id: 10, name: 'Mirpur Telecom', email: 'mirpur@isp.test', username: 'mirpur_tel', phone: '01711112222',
      status: 'active', invite_status: 'active', billing_mode: 'prepaid',
      wallet_balance: '4500.00', receivable_balance: '0.00', credit_limit: '0.00',
      billing_account_status: 'active', customer_count: 14, pending_topup_count: 1,
      assigned_pops: [{ id: 3, name: 'Mirpur Partner POP' }]
    },
    {
      id: 11, name: 'Banani Pending', email: 'banani@isp.test', username: null, phone: '01822223333',
      status: 'inactive', invite_status: 'pending', billing_mode: 'postpaid',
      wallet_balance: '0.00', receivable_balance: '1200.00', credit_limit: '15000.00',
      billing_account_status: 'active', customer_count: 0, pending_topup_count: 0,
      assigned_pops: []
    }
  ];
  const sampleTopups = [
    {
      id: 501, reseller_id: 10, reseller_name: 'Mirpur Telecom', request_type: 'wallet_topup',
      amount: '3000.00', payment_method: 'bKash', reference_code: 'TRX8899', notes: 'Bkash merchant', status: 'pending'
    }
  ];

  const fetchStub = async (url) => {
    const u = String(url);
    let data = { success: true };
    if (u.includes('/api/pops')) data = { success: true, pops: samplePops };
    else if (u.includes('/api/zones')) data = { success: true, zones: sampleZones };
    else if (u.includes('/api/resellers')) data = { success: true, resellers: sampleResellers };
    else if (u.includes('/api/admin/reseller-finance/topup-requests')) data = { success: true, requests: sampleTopups };
    return {
      ok: true,
      status: 200,
      async json() { return data; }
    };
  };

  const sandbox = {
    window: null,
    document: documentStub,
    fetch: fetchStub,
    console,
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    Number, String, Boolean, Array, Object, Date, Math, JSON, Error, Promise, Set, Map, RegExp
  };
  sandbox.window = sandbox;
  sandbox.switchView = () => {};
  sandbox.setPageTitleSafe = () => {};
  sandbox.FazDirtySave = { attach() {}, runAction: (_btn, fn) => fn() };

  vm.createContext(sandbox);
  vm.runInContext(scriptSrc, sandbox, { filename: 'public/js/pop-reseller-admin.js' });

  assert.equal(typeof sandbox.loadPopManagement, 'function');
  assert.equal(typeof sandbox.loadResellerAccess, 'function');

  // Execute POP Management load + render (must not throw ReferenceError/TypeError)
  await sandbox.loadPopManagement();
  const popView = elementsById.get('view-pop-management');
  assert.ok(popView && popView.innerHTML.length > 200, 'POP Management view must render HTML');
  assert.match(popView.innerHTML, /Uttara Spare POP/);
  assert.match(popView.innerHTML, /Mirpur Partner POP/);
  assert.match(popView.innerHTML, /Unassigned/);
  assert.match(popView.innerHTML, /Reseller POP/);

  // Execute Reseller Access load + render (runs renderResellerAccess + resellerModalHtml + directCreateResellerModalHtml + all modals/drawer)
  await sandbox.loadResellerAccess();
  const resellerView = elementsById.get('view-reseller-accounts');
  assert.ok(resellerView && resellerView.innerHTML.length > 200, 'Reseller Management view must render HTML');
  assert.match(resellerView.innerHTML, /Mirpur Telecom/);
  assert.match(resellerView.innerHTML, /Banani Pending/);
  assert.match(resellerView.innerHTML, /TRX8899/, 'Pending Top-Up Request card must render');
  assert.match(resellerView.innerHTML, /id="fprResellerModal"/);
  assert.match(resellerView.innerHTML, /id="fprDirectResellerModal"/);
  assert.match(resellerView.innerHTML, /id="fprResellerDetailDrawer"/);

  // Verify Direct POP ("FAZ Main (Direct)") is excluded from eligible POP dropdowns while "Uttara Spare POP" IS offered
  const inviteSelectMatch = resellerView.innerHTML.match(/id="fprInvitePops"[\s\S]*?<\/select>/);
  assert.ok(inviteSelectMatch, 'Invite POP dropdown must render');
  assert.match(inviteSelectMatch[0], /Uttara Spare POP/);
  assert.doesNotMatch(inviteSelectMatch[0], /FAZ Main \(Direct\)/);

  const directSelectMatch = resellerView.innerHTML.match(/id="fprDirectPops"[\s\S]*?<\/select>/);
  assert.ok(directSelectMatch, 'Direct Create POP dropdown must render');
  assert.match(directSelectMatch[0], /Uttara Spare POP/);
  assert.doesNotMatch(directSelectMatch[0], /FAZ Main \(Direct\)/);
});
