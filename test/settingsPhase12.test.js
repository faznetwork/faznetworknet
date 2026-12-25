'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const tenantContext = require('../services/tenantContext');
const settingsController = require('../controllers/settingsController');
const smsHistoryController = require('../controllers/smsHistoryController');
const whatsappService = require('../services/whatsappService');
const messageHistoryService = require('../services/messageHistoryService');

test('Settings Phase 1: olt_collector_token is redacted in sanitizeSettingsOutput and email_apps_script_token is encrypted', () => {
  const safe = settingsController.sanitizeSettingsOutput({
    olt_collector_token: 'super-secret-collector-token-1234',
    company_name: 'Demo ISP'
  });
  assert.equal('olt_collector_token' in safe, false);
  assert.equal(safe.has_olt_collector_token, true);
  assert.ok(safe.olt_collector_token_masked);
  assert.equal(String(safe.olt_collector_token_masked).includes('super-secret-collector-token-1234'), false);

  const src = fs.readFileSync(path.join(__dirname, '..', 'controllers', 'settingsController.js'), 'utf8');
  assert.match(src, /email_apps_script_token:\{secret:true,encrypt:true,max:1000\}/);
  assert.match(src, /"expired","suspension"/);
});

test('Settings Phase 1: RBAC & multi-tenant route guards in server.js, automationCallRoutes, and webhookSettingsService', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(serverSrc, /app\.use\("\/api\/settings\/brand-assets",requireRole\(\["super_admin","tenant_admin"\]\)/);
  assert.match(serverSrc, /app\.get\("\/admin\/settings\/automation-call",requireRole\(\["super_admin"\]\),saasTenantController\.requireRootTenant/);
  assert.match(serverSrc, /app\.use\("\/api\/admin\/automation-call",requireAdmin,requireRole\(\["super_admin"\]\),saasTenantController\.requireRootTenant/);
  assert.match(serverSrc, /app\.get\("\/admin\/audit-logs",requireRole\(\["super_admin","tenant_admin"\]\)/);
  assert.match(serverSrc, /app\.get\("\/admin\/billing-plan",requireRole\(\["super_admin","tenant_admin"\]\)/);

  const autoRouteSrc = fs.readFileSync(path.join(__dirname, '..', 'routes', 'automationCallRoutes.js'), 'utf8');
  assert.match(autoRouteSrc, /requireRole\(\['super_admin'\]\)/);

  const whSrc = fs.readFileSync(path.join(__dirname, '..', 'services', 'webhookSettingsService.js'), 'utf8');
  assert.doesNotMatch(whSrc, /::smallint/);
});

test('Settings Phase 2: whatsappService logs disconnected enabled sends as failed (WhatsApp session disconnected)', async (t) => {
  const recorded = [];
  t.mock.method(messageHistoryService, 'recordMessage', async (entry) => {
    recorded.push(entry);
    return { recorded: true };
  });

  const res = await tenantContext.run(2, () =>
    whatsappService.sendMessage({
      to: '01712345678',
      message: 'Renewal notice',
      event: 'pppoe_renewal',
      failWhenDisconnected: true
    })
  );

  assert.equal(res.success, false);
  assert.equal(res.error, 'WhatsApp session disconnected');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].status, 'failed');
  assert.equal(recorded[0].error, 'WhatsApp session disconnected');
});

test('Settings Phase 2: smsHistoryController.retry is tenant-scoped and retries legacy skipped not-linked rows', async (t) => {
  const queries = [];
  t.mock.method(db, 'query', async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes('FROM sms_delivery_logs WHERE id=$1 AND tenant_id=$2')) {
      return {
        rows: [{
          id: 55,
          channel: 'whatsapp',
          recipient_address: '01712345678',
          recipient_phone: '01712345678',
          message: 'Test resend',
          event_key: 'manual',
          status: 'skipped',
          error: 'WhatsApp is not linked for this tenant.'
        }]
      };
    }
    return { rows: [] };
  });
  t.mock.method(messageHistoryService, 'recordMessage', async () => ({ recorded: true }));

  const headers = {};
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    set(k, v) { headers[k] = v; return this; },
    json(p) { this.body = p; return this; }
  };

  await smsHistoryController.retry({ tenantId: 3, params: { id: '55' } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.success, false);
  assert.match(res.body.message, /WhatsApp session disconnected/i);
  assert.equal(queries[0].params[0], 55);
  assert.equal(queries[0].params[1], 3);
});

test('Settings Phase 1+2 UI: disconnected banner, pppoe_suspended option, Resend button, and CSV formula guard', () => {
  const notifEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin-sections', '090-settings-notifications.ejs'), 'utf8');
  assert.match(notifEjs, /id="whatsappDisconnectedBanner"/);
  assert.match(notifEjs, /id="whatsappBannerReconnectBtn"/);
  assert.match(notifEjs, /value="pppoe_suspended"/);

  const settingsJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', '070-view-state-and-settings.js'), 'utf8');
  assert.match(settingsJs, /csvCellSafe/);
  assert.match(settingsJs, /link\.download='message-history\.csv'/);
  assert.match(settingsJs, />Resend</);
  assert.match(settingsJs, /\['suspension','Suspension'\]/);
});
