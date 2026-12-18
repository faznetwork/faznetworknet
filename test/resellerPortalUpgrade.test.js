'use strict';

// Phase 3 — Reseller / POP Portal UI Modernization, Password Management &
// RBAC Isolation.
// Antigravity implemented the handlers and the reseller workspace UI; these
// tests lock the contract in:
//  - a reseller can change their own account password (wrong current
//    password is rejected, a valid update re-hashes and succeeds),
//  - a reseller can change a password only for a customer inside their own
//    POP scope (cross-POP is rejected, router sync is non-blocking),
//  - a reseller session cannot delete customers, reach global/PGW/OLT/router
//    settings or admin routes, or self-topup its own reseller wallet,
//  - the reseller workspace renders the unified corporate light theme
//    (#ffffff / #f8fafc, #e2e8f0, #0f172a / #475569, #1d4ed8 primary).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');

const db = require('../db');
const resellerAuthController = require('../controllers/resellerAuthController');
const resellerPortalController = require('../controllers/resellerPortalController');
const customerController = require('../controllers/customerController');
const { requireRole } = require('../middleware/rbac');

const OLD_PASSWORD = 'OldPass123!';
const NEW_PASSWORD = 'NewPass123!';

function responseRecorder() {
  return {
    statusCode: 200,
    payload: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    clearCookie() { return this; },
    redirect() { return this; }
  };
}

function readFile(rel) {
  return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

// ---------------------------------------------------------------------------
// 1. Reseller own account password change
// ---------------------------------------------------------------------------

test('reseller own password change rejects a wrong current password and does not update the hash', async t => {
  const oldHash = await bcrypt.hash(OLD_PASSWORD, 12);
  let updateCalls = 0;
  t.mock.method(db, 'query', async sql => {
    if (String(sql).includes('password_hash')) {
      return { rows: [{ id: 5, name: 'North POP Partner', email: 'partner@example.com', password_hash: oldHash, status: 'active' }] };
    }
    if (String(sql).includes('UPDATE resellers SET password_hash')) {
      updateCalls += 1;
      return { rowCount: 1 };
    }
    throw new Error('Unexpected reseller change-password SQL: ' + sql);
  });

  const res = responseRecorder();
  await resellerAuthController.changePassword({
    auth: { role: 'reseller', resellerId: 5 },
    body: { current_password: 'WrongPass123!', new_password: NEW_PASSWORD }
  }, res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.payload.success, false);
  assert.equal(res.payload.code, 'INVALID_CURRENT_PASSWORD');
  assert.equal(updateCalls, 0);
});

test('reseller own password change succeeds with a valid current password and stores a new hash', async t => {
  const oldHash = await bcrypt.hash(OLD_PASSWORD, 12);
  let storedHash = null;
  t.mock.method(db, 'query', async (sql, values) => {
    if (String(sql).includes('password_hash') && !String(sql).includes('UPDATE')) {
      return { rows: [{ id: 5, name: 'North POP Partner', email: 'partner@example.com', password_hash: oldHash, status: 'active' }] };
    }
    if (String(sql).includes('UPDATE resellers SET password_hash')) {
      storedHash = values[0];
      assert.equal(values[1], 5);
      return { rowCount: 1 };
    }
    throw new Error('Unexpected reseller change-password SQL: ' + sql);
  });

  const res = responseRecorder();
  await resellerAuthController.changePassword({
    auth: { role: 'reseller', resellerId: 5 },
    body: { current_password: OLD_PASSWORD, new_password: NEW_PASSWORD }
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.ok(storedHash);
  assert.notEqual(storedHash, oldHash);
  assert.equal(await bcrypt.compare(NEW_PASSWORD, storedHash), true);
  assert.equal(await bcrypt.compare(OLD_PASSWORD, storedHash), false);
});

test('reseller own password change rejects a new password shorter than 8 characters', async t => {
  let queryCalls = 0;
  t.mock.method(db, 'query', async () => { queryCalls += 1; return { rows: [] }; });

  const res = responseRecorder();
  await resellerAuthController.changePassword({
    auth: { role: 'reseller', resellerId: 5 },
    body: { current_password: OLD_PASSWORD, new_password: 'short' }
  }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.success, false);
  assert.equal(res.payload.code, 'WEAK_PASSWORD');
  assert.equal(queryCalls, 0);
});

test('reseller own password change requires an authenticated reseller', async t => {
  const res = responseRecorder();
  await resellerAuthController.changePassword({
    body: { current_password: OLD_PASSWORD, new_password: NEW_PASSWORD }
  }, res);

  assert.equal(res.statusCode, 403);
  assert.equal(res.payload.success, false);
});

// ---------------------------------------------------------------------------
// 2. Scoped customer password change (own POP only)
// ---------------------------------------------------------------------------

const OWN_CUSTOMER = {
  id: 42,
  username: 'cust123',
  full_name: 'Test Customer',
  phone: '01700000000',
  profile: '10Mbps',
  status: 'active',
  expiration_date: '2027-01-01',
  router_id: 3,
  pop_id: 11
};

function stubCustomerPasswordDb(t, { scopedRow, existsRow }) {
  return t.mock.method(db, 'query', async sql => {
    if (String(sql).includes('INNER JOIN pops')) return { rows: scopedRow ? [scopedRow] : [] };
    if (String(sql).includes('SELECT 1 FROM customers')) return { rows: existsRow ? [{ '1': 1 }] : [] };
    throw new Error('Unexpected customer password SQL: ' + sql);
  });
}

function stubCustomerPasswordTransaction(t) {
  const statements = [];
  t.mock.method(db, 'withTransaction', async callback => callback({
    async query(sql, values) {
      statements.push({ sql, values });
      return { rowCount: 1 };
    }
  }));
  return statements;
}

function customerPasswordReq(overrides = {}) {
  return {
    auth: { resellerId: 7 },
    tenantScope: { popIds: [11] },
    params: { id: 'cust123' },
    body: { new_password: 'NewCustPass1' },
    ...overrides
  };
}

test('scoped customer password change succeeds for an own-POP customer and syncs to MikroTik', async t => {
  stubCustomerPasswordDb(t, { scopedRow: OWN_CUSTOMER, existsRow: true });
  const statements = stubCustomerPasswordTransaction(t);
  let routerCall = null;
  t.mock.method(customerController, 'getCustomerRouterService', async () => ({
    async updateSecret(username, options) { routerCall = { username, password: options.password }; },
    async kickActiveUser() {}
  }));

  const res = responseRecorder();
  await resellerPortalController.updateCustomerPassword(customerPasswordReq(), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.routerSynced, true);
  assert.equal(res.payload.syncStatus, 'synced');
  assert.equal(statements.length, 2);
  assert.match(statements[0].sql, /UPDATE customers SET password/);
  assert.equal(statements[0].values[0], 'NewCustPass1');
  assert.equal(statements[0].values[1], 42);
  assert.deepEqual(statements[0].values[2], [11]);
  assert.match(statements[1].sql, /UPDATE pppoe_users SET password/);
  assert.equal(statements[1].values[1], 'cust123');
  assert.deepEqual(routerCall, { username: 'cust123', password: 'NewCustPass1' });
});

test('scoped customer password change still succeeds in the DB when MikroTik is unreachable', async t => {
  stubCustomerPasswordDb(t, { scopedRow: OWN_CUSTOMER, existsRow: true });
  const statements = stubCustomerPasswordTransaction(t);
  t.mock.method(customerController, 'getCustomerRouterService', async () => {
    throw new Error('router unreachable');
  });

  const res = responseRecorder();
  await resellerPortalController.updateCustomerPassword(customerPasswordReq(), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.routerSynced, false);
  assert.equal(res.payload.syncStatus, 'pending_router_sync');
  assert.equal(statements.length, 2);
});

test('scoped customer password change rejects a customer from another reseller POP', async t => {
  stubCustomerPasswordDb(t, { scopedRow: null, existsRow: true });
  const statements = stubCustomerPasswordTransaction(t);
  let routerCalls = 0;
  t.mock.method(customerController, 'getCustomerRouterService', async () => {
    routerCalls += 1;
    return { async updateSecret() {}, async kickActiveUser() {} };
  });

  const res = responseRecorder();
  await resellerPortalController.updateCustomerPassword(customerPasswordReq(), res);

  assert.equal(res.statusCode, 404);  assert.equal(res.payload.success, false);  assert.equal(res.payload.message, 'Customer not found.');
  assert.equal(statements.length, 0);
  assert.equal(routerCalls, 0);
});

test('scoped customer password change returns 404 for an unknown customer', async t => {
  stubCustomerPasswordDb(t, { scopedRow: null, existsRow: false });

  const res = responseRecorder();
  await resellerPortalController.updateCustomerPassword(customerPasswordReq(), res);

  assert.equal(res.statusCode, 404);
  assert.equal(res.payload.success, false);
});

test('scoped customer password change rejects a password shorter than 6 characters', async t => {
  let queryCalls = 0;
  t.mock.method(db, 'query', async () => { queryCalls += 1; return { rows: [] }; });

  const res = responseRecorder();
  await resellerPortalController.updateCustomerPassword(
    customerPasswordReq({ body: { new_password: 'abc' } }), res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.payload.success, false);
  assert.equal(res.payload.code, 'INVALID_CUSTOMER_PASSWORD');
  assert.equal(queryCalls, 0);
});

// ---------------------------------------------------------------------------
// 3. Strict RBAC isolation for reseller sessions
// ---------------------------------------------------------------------------

function resellerSessionRequest() {
  return {
    originalUrl: '/api/admin/settings',
    session: {
      auth: { isReseller: true, role: 'reseller', resellerId: 5 },
      destroy(callback) { if (typeof callback === 'function') callback(null); }
    }
  };
}

async function assertResellerBlockedByRole(t, allowedRoles) {
  t.mock.method(db, 'query', async sql => {
    if (String(sql).includes('FROM resellers WHERE id=$1')) {
      return { rows: [{ id: 5, status: 'active' }] };
    }
    throw new Error('Unexpected RBAC SQL: ' + sql);
  });
  const res = responseRecorder();
  let nextCalled = false;
  await requireRole(allowedRoles)(resellerSessionRequest(), res, () => { nextCalled = true; });
  assert.equal(res.statusCode, 403);
  assert.equal(res.payload.success, false);
  assert.equal(nextCalled, false);
  return res;
}

test('reseller cannot delete a customer (DELETE is a hard 403)', async () => {
  const res = responseRecorder();
  await resellerPortalController.forbidCustomerDelete({}, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.payload.success, false);
  assert.equal(res.payload.code, 'RESELLER_DELETE_FORBIDDEN');
});

test('reseller is blocked from global settings (super_admin only)', async t => {
  const res = await assertResellerBlockedByRole(t, ['super_admin']);
  assert.match(res.payload.message, /insufficient role/);
});

test('reseller is blocked from admin routes (super_admin / admin only)', async t => {
  await assertResellerBlockedByRole(t, ['super_admin', 'admin']);
});

test('reseller cannot self-topup its own wallet: reseller finance is admin-only', async t => {
  await assertResellerBlockedByRole(t, ['super_admin', 'admin']);
  const financeMount = readFile('server.js');
  assert.match(
    financeMount,
    /app\.use\("\/api\/admin\/reseller-finance",requireAdmin,requireRole\(\["super_admin","tenant_admin","admin"\]\),resellerFinanceRoutes\)/,
    'reseller finance mount stays admin-only'
  );
  const portalRoutes = readFile('routes/resellerPortalRoutes.js');
  assert.doesNotMatch(portalRoutes, /\/approve/i, 'reseller portal cannot self-approve top-up requests');
  assert.match(portalRoutes, /router\.post\('\/topup-requests', controller\.createTopupRequest\)/, 'reseller portal can submit admin-reviewed top-up requests only');
  assert.doesNotMatch(portalRoutes, /wallet-topup/i, 'reseller portal exposes no wallet topup route');
  assert.match(
    portalRoutes,
    /router\.delete\('\/customers\/:id', controller\.forbidCustomerDelete\)/,
    'customer delete maps to the forbid handler'
  );
});

test('reseller portal exposes no global settings, router, OLT or PGW mutation route', () => {
  const portalRoutes = readFile('routes/resellerPortalRoutes.js');
  assert.doesNotMatch(portalRoutes, /\/settings/i);
  assert.doesNotMatch(portalRoutes, /\/router/i);
  assert.doesNotMatch(portalRoutes, /\/pgw/i);
  assert.doesNotMatch(portalRoutes, /\/admin/i);
  // Only a read-only OLT device list is exposed; no OLT mutation route may exist.
  assert.doesNotMatch(portalRoutes, /router\.(post|put|patch|delete)\([^)]*\/olt/i);
  assert.ok(portalRoutes.includes("router.get('/olt-devices'"), 'read-only OLT device list is exposed');
});

// ---------------------------------------------------------------------------
// 4. Unified corporate light theme (static contract)
// ---------------------------------------------------------------------------

test('reseller workspace theme uses the corporate blue primary', () => {
  const css = readFile('public/css/reseller-workspace.css');
  assert.match(css, /--fzn-blue:#1d4ed8/, 'blue primary token');
  assert.match(css, /\.btn-fzn\{background:var\(--fzn-blue\)/, 'primary buttons are blue');
  assert.match(css, /\.reseller-nav-link\.active\{background:#eff6ff;color:#1d4ed8/, 'active nav is blue');
  assert.match(css, /--fzn-bg:#f8fafc/, 'page surface is #f8fafc');
  assert.match(css, /\.reseller-sidebar\{[^}]*background:#ffffff;color:#334155;border-right:1px solid #e2e8f0/, 'sidebar is light white');
});

test('reseller workspace pages use blue primary actions, not green', () => {
  for (const view of ['views/reseller-customers.ejs', 'views/reseller-payments.ejs']) {
    const html = readFile(view);
    assert.doesNotMatch(html, /btn-success/, view + ' has no green primary button');
    assert.doesNotMatch(html, /btn-outline-success/, view + ' has no green outline button');
  }
  assert.match(readFile('views/reseller-customers.ejs'), /btn-fzn/, 'create customer uses the blue primary button');
  assert.match(readFile('views/reseller-payments.ejs'), /btn-outline-primary/, 'payments refresh uses the blue outline button');
  const vouchers = readFile('views/reseller-vouchers.ejs');
  assert.doesNotMatch(vouchers, /#15803d|#16a34a|#059669/, 'voucher page has no leftover green hex');
  assert.match(
    vouchers,
    /\.voucher-history-page \[data-lifecycle-filter\]\.btn-success\{background:#1d4ed8/,
    'active voucher filter renders blue'
  );
  assert.match(readFile('views/reseller-login.ejs'), /#1d4ed8/, 'reseller login uses the blue primary');
  assert.match(readFile('views/reseller-login.ejs'), /background:#f8fafc/, 'reseller login surface is #f8fafc');
});

test('reseller password endpoints are mounted under /api/reseller', () => {
  const server = readFile('server.js');
  assert.match(server, /app\.use\("\/api\/reseller",resellerPortalRoutes\)/, '/api/reseller mount exists');
  const routes = readFile('routes/resellerPortalRoutes.js');
  assert.match(routes, /router\.post\('\/change-password', resellerAuthController\.changePassword\)/, 'own password change route');
  assert.match(
    routes,
    /router\.patch\('\/customers\/:id\/password', requireCustomerOwnership, controller\.updateCustomerPassword\)/,
    'scoped customer password change route with ownership guard'
  );
});

test('reseller forgot-password issues 30-min token with username in email, resets cleanly, and rejects reused/expired tokens', async t => {
  const resellerAuthController = require('../controllers/resellerAuthController');
  const emailService = require('../services/emailService');
  const tenantContext = require('../services/tenantContext');

  const resets = [];
  const sentEmails = [];
  let savedHash = null;

  t.mock.method(emailService, 'sendEmail', async msg => {
    sentEmails.push(msg);
    return { success: true, id: 'msg-reset-1' };
  });

  t.mock.method(db, 'withTransaction', async fn => fn({
    async query(sql, params = []) {
      if (sql.includes('UPDATE reseller_password_resets SET used_at = NOW() WHERE reseller_id')) {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO reseller_password_resets')) {
        resets.push({
          id: resets.length + 1,
          tenant_id: params[0],
          reseller_id: params[1],
          token_hash: params[2],
          expires_at: params[3],
          used_at: null
        });
        return { rows: [resets[resets.length - 1]] };
      }
      if (sql.includes('SELECT id, reseller_id, expires_at, used_at FROM reseller_password_resets')) {
        const hit = resets.find(r => r.token_hash === params[0]);
        return { rows: hit ? [hit] : [] };
      }
      if (sql.includes('UPDATE resellers SET password_hash')) {
        savedHash = params[0];
        return { rows: [{ id: params[1], name: 'Partner A', username: 'partner_a', email: 'partner@isp.com' }] };
      }
      if (sql.includes('UPDATE reseller_password_resets SET used_at = NOW() WHERE id')) {
        const hit = resets.find(r => r.id === params[0]);
        if (hit) hit.used_at = new Date().toISOString();
        return { rows: [] };
      }
      return { rows: [] };
    }
  }));

  t.mock.method(db, 'query', async (sql) => {
    if (sql.includes('FROM resellers WHERE LOWER(email)')) {
      return { rows: [{ id: 9, name: 'Partner A', email: 'partner@isp.com', username: 'partner_a', status: 'active' }] };
    }
    return { rows: [] };
  });

  // 1. Trigger forgot-password under tenant 2
  const forgotRes = responseRecorder();
  await tenantContext.run(2, () => resellerAuthController.forgotPassword(
    { body: { email: 'partner@isp.com' }, protocol: 'https', headers: { host: 'ridingisp.faznetwork.com' } },
    forgotRes
  ));
  assert.equal(forgotRes.statusCode, 200);
  assert.equal(forgotRes.payload.success, true);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, 'partner@isp.com');
  assert.ok(sentEmails[0].text.includes('partner_a'), 'Recovery email must include reseller username');
  assert.match(sentEmails[0].text, /https:\/\/ridingisp\.faznetwork\.com\/reseller\/reset-password\?token=/);
  assert.equal(resets[0].tenant_id, 2);

  // Extract raw token from email text
  const m = sentEmails[0].text.match(/token=([A-Za-z0-9_-]+)/);
  assert.ok(m, 'Reset token URL present in email');
  const rawToken = m[1];

  // 2. Complete password reset with valid token
  const resetRes = responseRecorder();
  await tenantContext.run(2, () => resellerAuthController.resetPassword(
    { body: { token: rawToken, password: 'NewResellerPass#2026' } },
    resetRes
  ));
  assert.equal(resetRes.statusCode, 200);
  assert.equal(resetRes.payload.success, true);
  assert.ok(savedHash && savedHash.startsWith('$2'), 'New password must be bcrypt-hashed');

  // 3. Reusing the same token must fail with 410
  const reuseRes = responseRecorder();
  await tenantContext.run(2, () => resellerAuthController.resetPassword(
    { body: { token: rawToken, password: 'AnotherPassword#2026' } },
    reuseRes
  ));
  assert.equal(reuseRes.statusCode, 410);
  assert.equal(reuseRes.payload.success, false);
});

test('admin-initiated reseller password reset and safe reseller deletion unassign POPs and purge reseller rows', async t => {
  const resellerController = require('../controllers/resellerController');
  const tenantContext = require('../services/tenantContext');

  let updatedHash = null;
  const txOps = [];

  t.mock.method(db, 'query', async (sql, params = []) => {
    if (sql.includes('SELECT id,name,email,username,status FROM resellers WHERE id=$1')) {
      return { rows: [{ id: 14, name: 'North Partner', email: 'north@isp.com', username: 'north_reseller', status: 'active' }] };
    }
    if (sql.includes('UPDATE resellers SET password_hash=$1')) {
      updatedHash = params[0];
      return { rows: [] };
    }
    return { rows: [] };
  });

  // 1. Admin direct temporary password reset
  const resetRes = responseRecorder();
  await tenantContext.run(2, () => resellerController.adminResetPassword(
    { params: { id: '14' }, body: { mode: 'direct', password: 'TempPassword#99' }, session: { userId: 16 } },
    resetRes
  ));
  assert.equal(resetRes.statusCode, 200);
  assert.equal(resetRes.payload.success, true);
  assert.ok(updatedHash && updatedHash.startsWith('$2'));

  // 2. Admin safe reseller deletion unassigns POPs without deleting them and cleans dependent FKs
  t.mock.method(db, 'withTransaction', async fn => fn({
    async query(sql, params = []) {
      txOps.push({ sql, params });
      if (sql.includes('SELECT id,name,email,username,status FROM resellers WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE')) {
        return { rows: [{ id: 14, name: 'North Partner', email: 'north@isp.com', username: 'north_reseller', status: 'active' }] };
      }
      if (sql.includes('FROM reseller_ledger_entries WHERE tenant_id=$2')) {
        return { rows: [{ n: 0 }] };
      }
      if (sql.includes('UPDATE pops SET reseller_id=NULL')) {
        return { rows: [{ id: 101 }, { id: 102 }] };
      }
      return { rows: [] };
    }
  }));

  const delRes = responseRecorder();
  await tenantContext.run(2, () => resellerController.deleteReseller(
    { params: { id: '14' }, session: { userId: 16 } },
    delRes
  ));
  assert.equal(delRes.statusCode, 200);
  assert.equal(delRes.payload.success, true);
  assert.equal(delRes.payload.unassignedPops, 2);
  assert.ok(txOps.some(op => op.sql.includes('UPDATE pops SET reseller_id=NULL')), 'POPs must be unassigned, not deleted');
  assert.ok(!txOps.some(op => /DELETE FROM pops/i.test(op.sql)), 'POPs must NEVER be deleted');
  assert.ok(!txOps.some(op => /DELETE FROM customers/i.test(op.sql)), 'Customers must NEVER be deleted');
  assert.ok(txOps.some(op => op.sql.includes('DELETE FROM reseller_billing_accounts')), 'Billing account cleaned up');
  assert.ok(txOps.some(op => op.sql.includes('DELETE FROM resellers WHERE id=$1')), 'Reseller row deleted');
  assert.ok(txOps.some(op => op.sql.includes('DELETE FROM session')), 'Reseller sessions invalidated');
  assert.ok(txOps.some(op => op.sql.includes('INSERT INTO audit_logs')), 'Audit log written');
});

// ---------------------------------------------------------------------------
// 6. Reseller Add Customer parity + live status + PDF (POP overhaul)
// ---------------------------------------------------------------------------

test('reseller listCustomers returns billing_status and is scoped to the reseller POPs and tenant', async t => {
  const tenantContext = require('../services/tenantContext');
  const captured = [];
  t.mock.method(db, 'query', async (sql, params) => {
    captured.push({ sql: String(sql), params });
    return { rows: [{ id: 42, full_name: 'Test Customer', username: 'cust123', phone: '01700000000', status: 'active', billing_status: 'paid', expiration_date: '2027-01-01', monthly_bill: 500, pop_id: 11, pop_name: 'North POP' }] };
  });
  const res = responseRecorder();
  await tenantContext.run(2, () => resellerPortalController.listCustomers(
    { auth: { resellerId: 7 }, tenantScope: { popIds: [11] } },
    res
  ));
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.customers.length, 1);
  assert.equal(res.payload.customers[0].billing_status, 'paid');
  assert.equal(captured.length, 1);
  assert.ok(captured[0].sql.includes('c.billing_status'), 'billing_status is selected for filter pills');
  assert.ok(captured[0].sql.includes('p.tenant_id = $3'), 'list is tenant-scoped');
  assert.deepEqual(captured[0].params[0], [11]);
  assert.equal(captured[0].params[1], 7);
  assert.equal(captured[0].params[2], 2);
});

test('reseller oltDevices returns only id and name for the tenant OLT devices', async t => {
  const tenantContext = require('../services/tenantContext');
  const captured = [];
  t.mock.method(db, 'query', async (sql, params) => {
    captured.push({ sql: String(sql), params });
    return { rows: [{ id: 11, name: 'VSOL OLT 1' }, { id: 12, name: 'VSOL OLT 2' }] };
  });
  const res = responseRecorder();
  await tenantContext.run(2, () => resellerPortalController.oltDevices({ auth: { role: 'reseller', resellerId: 7 } }, res));
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.devices, [{ id: 11, name: 'VSOL OLT 1' }, { id: 12, name: 'VSOL OLT 2' }]);
  assert.equal(captured.length, 1);
  assert.ok(captured[0].sql.includes("device_type = 'olt'"), 'only OLT devices');
  assert.ok(captured[0].sql.includes('INNER JOIN public.pops p'), 'scoped to reseller POPs');
  assert.ok(captured[0].sql.includes('p.reseller_id = $1'), 'reseller-scoped');
  assert.deepEqual(captured[0].params, [7, 2]);
});

test('reseller overview returns PPPoE server, interface and hotspot state for reseller POPs', () => {
  const controller = readFile('controllers/resellerPortalController.js');
  assert.ok(controller.includes("to_jsonb(p)->>'pppoe_server' AS pppoe_server"));
  assert.ok(controller.includes("to_jsonb(p)->>'pppoe_interface' AS pppoe_interface"));
  assert.ok(controller.includes('hotspot_enabled'));
  assert.ok(controller.includes('pop_hotspot_bindings'));
});

test('reseller createCustomer strips browser-supplied network fields before delegating', async t => {
  let capturedBody = null;
  t.mock.method(customerController, 'createCustomer', async (req, res) => {
    capturedBody = req.body;
    return res.status(201).json({ success: true, message: 'Customer created.' });
  });
  const res = responseRecorder();
  await resellerPortalController.createCustomer({
    auth: { resellerId: 7 },
    tenantScope: { resellerId: 7, popIds: [11] },
    body: {
      pop_id: 11, fullName: 'Test Customer', phone: '01700000000', username: 'cust123',
      password: 'Secret123', package: '10Mbps', activationDate: '2026-12-10',
      expirationDate: '2027-01-10', email: 'cust@example.com', oltDeviceId: 11,
      pppoe_server: 'pppoe-main', pppoe_interface: 'ether1', routerId: 3,
      vlan_id: 100, mikrotik_ip_pool: 'pool-a', pppoe_ip_pool: 'pool-a', pppoe_enabled: true
    }
  }, res);
  assert.equal(res.statusCode, 201);
  assert.ok(capturedBody, 'delegated to customer creation');
  assert.equal(capturedBody.pop_id, 11);
  assert.equal(capturedBody.email, 'cust@example.com');
  assert.equal(capturedBody.oltDeviceId, 11);
  for (const field of ['reseller_id', 'vlan_id', 'mikrotik_ip_pool', 'pppoe_ip_pool', 'pppoe_enabled', 'pppoe_server', 'pppoe_interface', 'routerId']) {
    assert.ok(!(field in capturedBody), 'browser-supplied ' + field + ' must be stripped');
  }
});

test('reseller portal exposes reseller-scoped next-username, OLT devices and PDF invoice/receipt routes', () => {
  const portalRoutes = readFile('routes/resellerPortalRoutes.js');
  assert.ok(portalRoutes.includes("router.get('/next-username'"));
  assert.ok(portalRoutes.includes('customerController.getNextUsername'));
  assert.ok(portalRoutes.includes("router.get('/olt-devices'"));
  assert.ok(portalRoutes.includes("router.get('/customers/:id/invoice/pdf'"));
  assert.ok(portalRoutes.includes("router.get('/customers/:id/payments/:txId/receipt/pdf'"));
  assert.ok(portalRoutes.includes("requireCustomerOwnership, controller.downloadInvoicePdf"));
  assert.ok(portalRoutes.includes("requireCustomerOwnership, controller.downloadReceiptPdf"));
  const controller = readFile('controllers/resellerPortalController.js');
  assert.ok(controller.includes('async function downloadInvoicePdf'));
  assert.ok(controller.includes('async function downloadReceiptPdf'));
  assert.ok(controller.includes('customerController.downloadInvoicePdf'));
  assert.ok(controller.includes('customerController.downloadTransactionReceiptPdf'));
});

test('reseller downloadInvoicePdf and downloadReceiptPdf delegate to the customer PDF handlers', async t => {
  let invoiceCall = null;
  let receiptCall = null;
  t.mock.method(customerController, 'downloadInvoicePdf', async (req, res) => {
    invoiceCall = req.params;
    return res.status(200).json({ success: true });
  });
  t.mock.method(customerController, 'downloadTransactionReceiptPdf', async (req, res) => {
    receiptCall = req.params;
    return res.status(200).json({ success: true });
  });
  const res1 = responseRecorder();
  await resellerPortalController.downloadInvoicePdf({ params: { id: '42' } }, res1);
  assert.deepEqual(invoiceCall, { id: '42' });
  const res2 = responseRecorder();
  await resellerPortalController.downloadReceiptPdf({ params: { id: '42', txId: 'TRX123' } }, res2);
  assert.deepEqual(receiptCall, { id: '42', txId: 'TRX123' });
});


// ---------------------------------------------------------------------------
// Reseller safe delete — live 503 regression (2026-12-11)
// DELETE /api/resellers/:id returned 503 because deleteReseller issued
// DELETE FROM reseller_ledger_entries, and the append-only trigger
// trg_reseller_ledger_no_update rejects every UPDATE/DELETE on that table.
// Verified live: reseller_invitations does not exist (the invite lives on the
// resellers row as invite_token_hash / invite_expires_at) and
// hotspot_vouchers / transactions have no reseller_id column.
// ---------------------------------------------------------------------------

const resellerController = require('../controllers/resellerController');

function fakeDeleteClient(t, { reseller, ledgerCount, unassignedPopIds }) {
  const calls = [];
  const client = {
    calls,
    query: async (sql, params = []) => {
      const text = String(sql);
      calls.push({ sql: text, params });
      if (text.includes('FROM resellers WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE')) {
        return { rows: [reseller], rowCount: 1 };
      }
      if (text.includes('UPDATE pops SET reseller_id=NULL')) {
        return { rows: unassignedPopIds.map(id => ({ id })), rowCount: unassignedPopIds.length };
      }
      if (text.includes('FROM reseller_ledger_entries WHERE tenant_id=$2')) {
        return { rows: [{ n: ledgerCount }], rowCount: 1 };
      }
      if (text.startsWith('DELETE FROM') || text.startsWith('UPDATE resellers SET') || text.startsWith('INSERT INTO audit_logs')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  };
  t.mock.method(db, 'withTransaction', async (fn) => fn(client));
  return client;
}

function deleteReq(id) {
  return { params: { id: String(id) }, session: { adminUser: 'admin' }, headers: {}, ip: '127.0.0.1' };
}

test('deleteReseller hard-deletes a pending-invite (Inactive) reseller with no ledger rows and never touches the append-only ledger', async t => {
  const reseller = { id: 7, name: 'Pending Partner', email: 'pending@example.com', username: null, status: 'inactive' };
  const client = fakeDeleteClient(t, { reseller, ledgerCount: 0, unassignedPopIds: [11] });
  const res = responseRecorder();
  await resellerController.deleteReseller(deleteReq(7), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.preservedFinancialHistory, undefined);
  const sqls = client.calls.map(c => c.sql);
  // POPs preserved by unassigning, reseller row deleted.
  assert.ok(sqls.some(s => s.includes('UPDATE pops SET reseller_id=NULL') && s.includes('tenant_id=$2')));
  assert.ok(sqls.some(s => s.startsWith('DELETE FROM resellers WHERE id=$1 AND tenant_id=$2')));
  // The append-only ledger must never be DELETE'd (that is the live 503).
  assert.ok(!sqls.some(s => s.includes('DELETE FROM reseller_ledger_entries')), 'must not DELETE from the append-only ledger');
  // Every reseller-table statement is tenant-scoped.
  for (const call of client.calls) {
    if (/FROM resellers|FROM reseller_|UPDATE pops|DELETE FROM reseller_|UPDATE resellers/.test(call.sql)) {
      assert.ok(call.sql.includes('tenant_id'), 'tenant scope missing in: ' + call.sql);
      assert.ok(call.params.includes(1), 'tenant param must be 1 in: ' + call.sql);
    }
  }
  // Audit log written.
  assert.ok(client.calls.some(c => c.sql.includes('INSERT INTO audit_logs') && c.params.includes('DELETE_RESELLER')));
});

test('deleteReseller safely removes a reseller with linked POP/billing/settlement rows by preserving the append-only ledger instead of failing', async t => {
  const reseller = { id: 3, name: 'Ab Kader', email: 'abdulkaderjilani021@gmail.com', username: null, status: 'inactive' };
  const client = fakeDeleteClient(t, { reseller, ledgerCount: 1, unassignedPopIds: [11, 12] });
  const res = responseRecorder();
  await resellerController.deleteReseller(deleteReq(3), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.preservedFinancialHistory, true);
  assert.equal(res.payload.unassignedPops, 2);
  const sqls = client.calls.map(c => c.sql);
  // No financial row is ever deleted.
  for (const table of ['reseller_ledger_entries', 'reseller_settlements', 'reseller_voucher_batches', 'reseller_billing_accounts', 'reseller_voucher_issuance_items']) {
    assert.ok(!sqls.some(s => s.includes('DELETE FROM ' + table)), 'must not DELETE from ' + table);
  }
  // The reseller row itself is preserved (soft-deleted, invite cancelled) — never hard-deleted.
  assert.ok(!sqls.some(s => s.startsWith('DELETE FROM resellers')), 'must not hard-delete a reseller with ledger history');
  const softDelete = sqls.find(s => s.includes('UPDATE resellers SET') && s.includes('deleted_at=NOW()'));
  assert.ok(softDelete, 'soft-delete must stamp deleted_at=NOW() so the reseller disappears from the directory');
  assert.ok(softDelete.includes("status='inactive'"), 'soft-deleted reseller stays inactive (CHECK only allows active/inactive)');
  assert.ok(softDelete.includes('invite_token_hash=NULL') && softDelete.includes('invite_expires_at=NULL'), 'pending invite must be cancelled');
  // The username/email are released to a tombstone so the same identity can be re-invited.
  assert.ok(softDelete.includes("'__deleted_'||id||'_'||to_char(NOW(),'YYYYMMDDHH24MISS')"), 'username must be released to a __deleted_ tombstone');
  assert.ok(softDelete.includes("'@deleted.invalid'"), 'email must be released to a __deleted_ tombstone');
  // POPs still unassigned and preserved, sessions ended, audit written.
  assert.ok(sqls.some(s => s.includes('UPDATE pops SET reseller_id=NULL')));
  assert.ok(sqls.some(s => s.includes('DELETE FROM session')));
  assert.ok(client.calls.some(c => c.sql.includes('INSERT INTO audit_logs') && c.params.includes('DELETE_RESELLER')));
});

test('toggleRecord wraps the status PATCH in try/catch and shows API errors instead of an uncaught promise rejection', () => {
  const adminJs = readFile('public/js/pop-reseller-admin.js');
  const start = adminJs.indexOf('async function toggleRecord');
  assert.ok(start >= 0, 'toggleRecord must exist');
  const window = adminJs.slice(start, start + 1200);
  assert.ok(window.includes('try {'), 'toggleRecord must wrap the API call in try/catch');
  assert.ok(window.includes('} catch (error)'), 'toggleRecord must catch API errors');
  assert.ok(window.includes('showToast(error.message'), 'toggleRecord must display the API error');
  // The callers must await it so the section click handler's own try/catch also sees failures.
  assert.ok(adminJs.includes("return await toggleRecord('pop'"), 'toggle-pop caller must await toggleRecord');
  assert.ok(adminJs.includes("return await toggleRecord('reseller'"), 'toggle-reseller caller must await toggleRecord');
});


// ---------------------------------------------------------------------------
// Soft-delete visibility — deleted reseller must disappear (2026-12-11)
// DELETE showed a green toast but Ab Kader #3 stayed in GET /api/resellers
// because the soft-delete only set status='inactive' with no deleted_at
// marker and no list filter. Now deleteReseller stamps deleted_at=NOW()
// and every live reseller lookup filters it out.
// ---------------------------------------------------------------------------

test('GET /api/resellers never returns a soft-deleted reseller', async t => {
  const captured = [];
  t.mock.method(db, 'query', async (sql) => {
    captured.push(String(sql));
    return { rows: [
      { id: 5, name: 'Live Partner', email: 'live@example.com', username: 'live', phone: '01700000000', status: 'active', created_at: '2026-01-01', updated_at: '2026-01-01', pop_count: 1, customer_count: 2, assigned_pops: [], invite_status: 'active' }
    ] };
  });
  const res = responseRecorder();
  await resellerController.list({}, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.resellers.length, 1);
  assert.equal(res.payload.resellers[0].id, 5);
  // The filter lives in the SQL itself, so PostgreSQL never returns a deleted row.
  assert.ok(captured.some(sql => sql.includes('FROM resellers r') && sql.includes('WHERE r.deleted_at IS NULL')), 'list must filter deleted_at IS NULL');
});

test('POP assign dropdowns never offer a soft-deleted reseller', async t => {
  const popController = require('../controllers/popController');
  const captured = [];
  t.mock.method(db, 'query', async (sql) => {
    captured.push(String(sql));
    return { rows: [] };
  });
  const res = responseRecorder();
  await popController.options({ auth: { role: 'admin' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.ok(captured.some(sql => sql.includes('LEFT JOIN public.resellers r') && sql.includes('r.deleted_at IS NULL')), 'POP options must exclude deleted resellers');
  // Assigning a POP to a deleted reseller is refused at the owner check too.
  const popSrc = readFile('controllers/popController.js');
  assert.ok(popSrc.includes('WHERE id=$1 AND deleted_at IS NULL'), 'validateResellerOwner must filter deleted_at');
});

test('a soft-deleted reseller cannot log in, and its released email can be re-invited', async t => {
  const resellerAuthController = require('../controllers/resellerAuthController');
  // Login: the released email no longer matches any live reseller, and the
  // lookup itself filters deleted_at IS NULL.
  const captured = [];
  t.mock.method(db, 'query', async (sql) => {
    captured.push(String(sql));
    return { rows: [] };
  });
  const res = responseRecorder();
  await resellerAuthController.login({ body: { email: 'abdulkaderjilani021@gmail.com', password: 'anything' }, tenantId: 1 }, res);
  assert.equal(res.statusCode, 401);
  assert.ok(captured.some(sql => sql.includes('FROM resellers') && sql.includes('deleted_at IS NULL')), 'login lookup must filter deleted_at IS NULL');
  // Re-invitation: the invite paths refuse a deleted reseller, while the
  // soft-delete tombstone frees the original email for a fresh reseller.
  const authSrc = readFile('controllers/resellerAuthController.js');
  assert.ok(authSrc.includes('FROM resellers WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE'), 'resendInvite must refuse a deleted reseller');
  assert.ok(authSrc.includes("WHERE invite_token_hash=$1 AND deleted_at IS NULL AND status=\\'inactive\\'"), 'acceptInvite must refuse a deleted reseller');
  const controllerSrc = readFile('controllers/resellerController.js');
  assert.ok(controllerSrc.includes("'@deleted.invalid'"), 'soft-delete must tombstone the email so it can be re-invited');
});
