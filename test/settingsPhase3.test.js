'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SLATE_RE = /#(?:0f172a|1e293b|334155|475569|64748b|94a3b8|cbd5e1|e2e8f0|f1f5f9|f8fafc)\b/i;

test('Settings Phase 3: Billing, Automation Call, and Live Console CSS contain zero forbidden slate hex colors', () => {
  const billingCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'admin', '020-billing-settings.css'), 'utf8');
  assert.doesNotMatch(billingCss, SLATE_RE);
  assert.match(billingCss, /#121d17/);
  assert.match(billingCss, /#52c496/);
  assert.match(billingCss, /#e8c87e/);

  const autoCallEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'automation-call.ejs'), 'utf8');
  assert.doesNotMatch(autoCallEjs, SLATE_RE);

  const liveLogsCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'live-logs.css'), 'utf8');
  assert.doesNotMatch(liveLogsCss, SLATE_RE);
  assert.match(liveLogsCss, /#0d1511/);
  assert.match(liveLogsCss, /#121d17/);

  const fazTokens = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'faz-tokens.css'), 'utf8');
  const gatewaySlice = fazTokens.slice(fazTokens.indexOf('/* Dark mode round 4:'), fazTokens.indexOf('html[data-theme="dark"] .btn-outline-dark'));
  assert.doesNotMatch(gatewaySlice, SLATE_RE);
});

test('Settings Phase 3: General Settings, PGW label typo, Live Console duplicate heading, and Billing Plan CSS sync', () => {
  const genEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin-sections', '080-settings-general.ejs'), 'utf8');
  assert.doesNotMatch(genEjs, /style="background:#fff;border:1px solid #e5e7eb!important"/);

  const pgwEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin-sections', '100-settings-payments-webhooks.ejs'), 'utf8');
  assert.doesNotMatch(pgwEjs, /cabel"/);
  assert.match(pgwEjs, /<label class="form-label" for="pgwBkashUsername">/);

  const liveLogsEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'live-logs.ejs'), 'utf8');
  assert.doesNotMatch(liveLogsEjs, /<h1>Live Server Console<\/h1>/);

  const billingPlanEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'billing-plan.ejs'), 'utf8');
  assert.match(billingPlanEjs, /settings-p3-20261225.*-customer-toolbar-v1/);
});

test('Settings Phase 3: SMS History, Notification Rules, and Audit Logs mobile card classes and data-labels', () => {
  const notifEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin-sections', '090-settings-notifications.ejs'), 'utf8');
  assert.match(notifEjs, /settings-mobile-stack-table[^>]*id="smsHistoryTable"/);
  assert.match(notifEjs, /settings-mobile-stack-table[^>]*><thead class="table-light"><tr><th>Subscriber Type<\/th>/);

  const secEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'admin-sections', '070-security-staff-mikrotik.ejs'), 'utf8');
  assert.match(secEjs, /settings-mobile-stack-table[^>]*><thead class="table-light"><tr><th>Time<\/th><th>Actor<\/th>/);

  const smsCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'admin', '200-modals-and-sms.css'), 'utf8');
  assert.match(smsCss, /#notificationHubTabs\{flex-wrap:nowrap!important;overflow-x:auto/);
  assert.match(smsCss, /\.settings-mobile-stack-table td::before/);
  assert.match(smsCss, /#121d17/);

  const settingsJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', '070-view-state-and-settings.js'), 'utf8');
  assert.match(settingsJs, /data-label="Recipient"/);
  assert.match(settingsJs, /data-label="Details"/);
  assert.match(settingsJs, /tdType\.dataset\.label='Subscriber Type'/);

  const rbacJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'rbac-sidebar.js'), 'utf8');
  assert.match(rbacJs, /data-label="Time"/);
  assert.match(rbacJs, /data-label="Change"/);
});
