'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

const db = require('../db');
const rbacAuthController = require('../controllers/rbacAuthController');
const resellerAuthController = require('../controllers/resellerAuthController');

function makeSession(initial = {}) {
  const sess = {
    ...initial,
    regenerate(cb) {
      for (const k of Object.keys(this)) {
        if (!['regenerate', 'save', 'destroy'].includes(k)) delete this[k];
      }
      cb(null);
    },
    save(cb) { cb(null); },
    destroy(cb) { cb(null); }
  };
  return sess;
}

function makeRes() {
  return {
    statusCode: 200,
    redirectedTo: null,
    rendered: null,
    body: null,
    status(c) { this.statusCode = c; return this; },
    redirect(u) { this.redirectedTo = u; return this; },
    render(v, d) { this.rendered = { v, d }; return this; },
    json(b) { this.body = b; return this; }
  };
}

test('unified /login auto-detects Admin/Staff, clears stale reseller auth, and redirects to /admin', async (t) => {
  const hash = await bcrypt.hash('AdminPass#1', 4);
  t.mock.method(db, 'query', async (sql) => {
    const s = String(sql);
    if (s.includes('FROM admin_users u')) {
      return {
        rows: [{
          id: 15, username: 't2admin', email: 'admin@t2.example', password_hash: hash,
          role: 'tenant_admin', is_first_login: false, status: 'active', tenant_id: 2,
          totp_enabled: false, tenant_name: 'Tenant Two'
        }]
      };
    }
    if (s.includes('FROM resellers r')) return { rows: [] };
    if (s.includes('UPDATE admin_users SET last_login_at')) return { rows: [] };
    if (s.includes('FROM app_settings') || s.includes('FROM tenant_settings')) return { rows: [] };
    return { rows: [] };
  });

  const session = makeSession({ auth: { role: 'reseller', isReseller: true, resellerId: 99 } });
  const res = makeRes();
  await rbacAuthController.login({
    hostMode: 'saas_app',
    tenantId: 1,
    body: { username: 'admin@t2.example', password: 'AdminPass#1' },
    session
  }, res);

  assert.equal(res.redirectedTo, '/admin');
  assert.equal(session.isAdmin, true);
  assert.equal(session.tenantId, 2);
  assert.equal(session.auth, undefined);
});

test('unified /login auto-detects Reseller (email/phone/username), ensures billing account, and redirects to /reseller/dashboard', async (t) => {
  const hash = await bcrypt.hash('ResellerPass#1', 4);
  let ensuredFor = null;
  t.mock.method(resellerAuthController, 'ensureBillingAccount', async (id) => { ensuredFor = id; });
  t.mock.method(db, 'query', async (sql) => {
    const s = String(sql);
    if (s.includes('FROM admin_users u')) return { rows: [] };
    if (s.includes('FROM resellers r')) {
      return {
        rows: [{
          id: 42, name: 'Mirpur Reseller', email: 'reseller@t3.example', username: 'res42',
          password_hash: hash, status: 'active', tenant_id: 3, tenant_name: 'Tenant Three'
        }]
      };
    }
    return { rows: [] };
  });

  const session = makeSession({ isAdmin: true, userId: 1, role: 'super_admin' });
  const res = makeRes();
  await rbacAuthController.login({
    hostMode: 'saas_app',
    tenantId: 1,
    body: { username: '01712345678', password: 'ResellerPass#1' },
    session
  }, res);

  assert.equal(ensuredFor, 42);
  assert.equal(res.redirectedTo, '/reseller/dashboard');
  assert.deepEqual(session.auth, { role: 'reseller', resellerId: 42, isReseller: true, name: 'Mirpur Reseller' });
  assert.equal(session.tenantId, 3);
  assert.equal(session.isAdmin, undefined);
});

test('unified /login returns uniform 401 without leaking collisions when password is wrong', async (t) => {
  const adminHash = await bcrypt.hash('CorrectAdmin#1', 4);
  const resellerHash = await bcrypt.hash('CorrectReseller#1', 4);
  t.mock.method(db, 'query', async (sql) => {
    const s = String(sql);
    if (s.includes('FROM admin_users u')) {
      return {
        rows: [{
          id: 1, username: 'shared@example.com', email: 'shared@example.com',
          password_hash: adminHash, role: 'tenant_admin', is_first_login: false,
          status: 'active', tenant_id: 2, totp_enabled: false, tenant_name: 'ISP A'
        }]
      };
    }
    if (s.includes('FROM resellers r')) {
      return {
        rows: [{
          id: 8, name: 'Shared Reseller', email: 'shared@example.com', username: 'shared',
          password_hash: resellerHash, status: 'active', tenant_id: 2, tenant_name: 'ISP A'
        }]
      };
    }
    return { rows: [] };
  });

  const res = makeRes();
  await rbacAuthController.login({
    hostMode: 'saas_app',
    tenantId: 1,
    headers: { accept: 'application/json' },
    body: { username: 'shared@example.com', password: 'WrongPassword!' },
    session: makeSession()
  }, res);

  assert.equal(res.statusCode, 401);
  assert.equal(res.body.requires_tenant_selection, undefined);
});

test('unified /login disambiguates verified Admin + Reseller collision and completes on retry with selection', async (t) => {
  const sharedHash = await bcrypt.hash('SameSecret#99', 4);
  t.mock.method(resellerAuthController, 'ensureBillingAccount', async () => {});
  t.mock.method(db, 'query', async (sql) => {
    const s = String(sql);
    if (s.includes('FROM admin_users u')) {
      return {
        rows: [{
          id: 1, username: 'dual@example.com', email: 'dual@example.com',
          password_hash: sharedHash, role: 'tenant_admin', is_first_login: false,
          status: 'active', tenant_id: 2, totp_enabled: false, tenant_name: 'Alpha ISP'
        }]
      };
    }
    if (s.includes('FROM resellers r')) {
      return {
        rows: [{
          id: 9, name: 'Dual Reseller', email: 'dual@example.com', username: 'dual',
          password_hash: sharedHash, status: 'active', tenant_id: 2, tenant_name: 'Alpha ISP'
        }]
      };
    }
    return { rows: [] };
  });

  const firstRes = makeRes();
  await rbacAuthController.login({
    hostMode: 'saas_app',
    tenantId: 1,
    headers: { accept: 'application/json' },
    body: { username: 'dual@example.com', password: 'SameSecret#99' },
    session: makeSession()
  }, firstRes);

  assert.equal(firstRes.statusCode, 409);
  assert.equal(firstRes.body.requires_tenant_selection, true);
  assert.equal(firstRes.body.accounts.length, 2);

  const retrySession = makeSession();
  const retryRes = makeRes();
  await rbacAuthController.login({
    hostMode: 'saas_app',
    tenantId: 1,
    headers: { accept: 'application/json' },
    body: { username: 'dual@example.com', password: 'SameSecret#99', account_choice: '2:reseller' },
    session: retrySession
  }, retryRes);

  assert.equal(retryRes.body.success, true);
  assert.equal(retryRes.body.redirect, '/reseller/dashboard');
  assert.equal(retrySession.auth.resellerId, 9);
  assert.equal(retrySession.tenantId, 2);
});
