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

  assert.equal(res.statusCode, 403);
  assert.equal(res.payload.success, false);
  assert.match(res.payload.message, /another reseller/);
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
    /app\.use\("\/api\/admin\/reseller-finance",requireAdmin,requireRole\(\["super_admin","admin"\]\),resellerFinanceRoutes\)/,
    'reseller finance mount stays admin-only'
  );
  const portalRoutes = readFile('routes/resellerPortalRoutes.js');
  assert.doesNotMatch(portalRoutes, /topup/i, 'reseller portal exposes no topup route');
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
  assert.doesNotMatch(portalRoutes, /\/olt/i);
  assert.doesNotMatch(portalRoutes, /\/pgw/i);
  assert.doesNotMatch(portalRoutes, /\/admin/i);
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
