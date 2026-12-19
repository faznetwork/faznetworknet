'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const tenantContext = require('../services/tenantContext');
const whatsappService = require('../services/whatsappService');
const customerImportService = require('../services/customerImportService');
const emailWorker = require('../services/emailWorker');
const outbox = require('../services/emailOutboxService');
const rbacAuthController = require('../controllers/rbacAuthController');
const remoteRouterRoutes = require('../routes/remoteRouterRoutes');
const saasTenantService = require('../services/saasTenantService');

const root = path.resolve(__dirname, '..');

test('TEN-01 static audit: zero || 1 tenant fallbacks remain in the 6 audited files', () => {
  const audited = [
    'services/whatsappService.js',
    'controllers/rbacAuthController.js',
    'routes/remoteRouterRoutes.js',
    'services/customerImportService.js',
    'services/emailWorker.js',
    'controllers/customerController.js',
    'services/saasTenantService.js'
  ];
  for (const rel of audited) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.doesNotMatch(src, /tenant_?[iI]d\s*\|\|\s*1\b/, `${rel} must not contain tenant || 1 fallback`);
  }
});

test('whatsappService fails closed when tenant_id is missing/invalid and never falls back to 1', async () => {
  await assert.rejects(
    () => tenantContext.runUnscoped(() => whatsappService.sendMessage({ to: '01700000000', message: 'hello' })),
    err => err.code === 'TENANT_CONTEXT_REQUIRED'
  );
  await assert.rejects(
    () => whatsappService.sendMessage({ to: '01700000000', message: 'hello', tenantId: 0 }),
    err => err.code === 'TENANT_CONTEXT_REQUIRED'
  );
});

test('customerImportService fails closed when tenantId is missing and accepts explicit tenantId', async () => {
  await assert.rejects(
    () => customerImportService.validateRows([], { query: async () => ({ rows: [] }) }),
    err => err.statusCode === 400 && /tenantId is required/i.test(err.message)
  );
  const valid = await customerImportService.validateRows([], {
    tenantId: 2,
    query: async () => ({ rows: [] })
  });
  assert.equal(valid.total, 0);
});

test('emailWorker fails closed when queued job lacks a valid tenant_id', async (t) => {
  const scheduled = [];
  t.mock.method(outbox, 'scheduleRetry', async (id, info) => {
    scheduled.push({ id, info });
    return { terminal: true };
  });
  await emailWorker.processJob({ id: 99, event_key: 'test', tenant_id: null });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].info.code, 'TENANT_CONTEXT_REQUIRED');
});

test('rbacAuthController login and forgotPassword fail closed without a resolved tenant', async () => {
  const makeRes = () => ({
    statusCode: 200,
    rendered: null,
    body: null,
    status(c) { this.statusCode = c; return this; },
    render(v, d) { this.rendered = { v, d }; return this; },
    json(b) { this.body = b; return this; }
  });

  const loginRes = makeRes();
  await rbacAuthController.login({ body: { username: 'admin', password: 'secret' } }, loginRes);
  assert.equal(loginRes.statusCode, 400);
  assert.match(loginRes.rendered.d.error, /tenant/i);

  const forgotRes = makeRes();
  await rbacAuthController.forgotPassword({ body: { identifier: 'admin@example.invalid' } }, forgotRes);
  assert.equal(forgotRes.statusCode, 400);
  assert.equal(forgotRes.body.success, false);
});

test('remoteRouterRoutes fails closed with 400 when request has no tenant context', async () => {
  const layer = remoteRouterRoutes.stack.find(l => l.route && l.route.path === '/customers/:id/remote-app-code' && l.route.methods.post);
  assert.ok(layer);
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; }
  };
  await tenantContext.runUnscoped(async () => {
    await handler({ params: { id: '1' }, session: {} }, res);
  });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /Tenant context is required/i);
});

test('saasTenantService.getTenantWorkspaceStatus fails closed without falling back to tenant 1', async () => {
  let queries = 0;
  const fakeDb = { query: async () => { queries++; return { rows: [] }; } };
  await assert.rejects(
    () => saasTenantService.getTenantWorkspaceStatus(null, { db: fakeDb }),
    err => err.code === 'INVALID_TENANT_ID' && err.statusCode === 400
  );
  await assert.rejects(
    () => saasTenantService.getTenantWorkspaceStatus(0, { db: fakeDb }),
    err => err.code === 'INVALID_TENANT_ID' && err.statusCode === 400
  );
  assert.equal(queries, 0);
});
