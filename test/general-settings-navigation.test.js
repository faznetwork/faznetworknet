const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const adminView = ['views/admin.ejs', 'public/js/admin-app-early.js','public/js/admin-app.js', 'public/css/admin-app.css'].map(read).join('\n');
const portalScript = read('public/js/hotspot-portal-settings.js');
const serverSource = read('server.js');
const settingsRoutes = read('routes/settingsRoutes.js');
const webhookRoutes = read('routes/webhookSettingsRoutes.js');

const settingsPaths = [
  ['/admin/settings/brand-identity', 'brand'],
  ['/admin/settings/billing-expiry', 'billing'],
  ['/admin/api-webhooks/payment-webhooks', 'payments'],
  ['/admin/settings/sms-alerts', 'sms'],
  ['/admin/settings/hotspot-portal', 'hotspot-portal'],
  ['/admin/api-webhooks/api-keys', 'webhooks'],
  ['/admin/api-webhooks/logs', 'webhook-logs']
];

test('every General Settings sidebar link has a client target and an Express page route', () => {
  for (const [url, target] of settingsPaths) {
    assert.ok(adminView.includes(`href="${url}" data-settings-nav="${target}"`), `sidebar link missing for ${url}`);
    assert.ok(adminView.includes(`'${url}': { view: 'settings', section: '${target}' }`), `client route missing for ${url}`);
  }
  assert.ok(serverSource.includes('hotspot-portal|webhooks'), 'shared settings route must include webhooks');
  assert.ok(serverSource.includes('renderAdminSettingsPage'), 'shared settings page renderer must exist');
});

test('settings submenu click and browser history keep route, panel, and active item synchronized', () => {
  // Admin EJS owns the canonical URL router for settings navigation
  // (the legacy layout/main.js shell was retired in P0-1).
  assert.match(adminView, /const validTargets = \['brand', 'billing', 'payments', 'sms', 'hotspot-portal', 'webhooks', 'webhook-logs', 'automation-call'\]/);
  assert.match(adminView, /replace \? 'replaceState' : 'pushState'/);
  assert.match(adminView, /addEventListener\('popstate'/);
  assert.match(adminView, /dataset\.settingsNav/);
  assert.doesNotMatch(adminView, /initializeGeneralSettingsRoute/);
  assert.doesNotMatch(adminView, /if \(window\.location\.hash === '#hotspot-webhook'\) switchView\('general-settings'\)/);
  assert.match(adminView, /function readRoute\(\)/);
  assert.match(adminView, /window\.__fazRestoreAdminRoute = function\(\)/);
  assert.match(adminView, /case 'settings':/);
  assert.match(adminView, /syncGeneralSettingsSidebar\(r\.section\)/);
});

test('unknown admin paths stay on their URL and render an explicit not-found view', () => {
  assert.match(adminView, /view: 'not-found', path/);
  assert.match(adminView, /if \(normalized\.view === 'not-found'\) return String\(normalized\.path \|\| window\.location\.pathname\)/);
  assert.match(adminView, /case 'not-found': return showAdminNotFound\(r\.path\)/);
  assert.match(adminView, /function showAdminNotFound\(path\)/);
});

test('settings save forms submit asynchronously and have matching API handlers', () => {
  for (const id of ['systemBrandForm', 'systemBillingForm', 'systemSmsForm', 'generalWebhookForm', 'generalMfsForm', 'webhookApiSettingsForm', 'hotspotPortalSettingsForm']) {
    assert.ok(adminView.includes(`id="${id}"`), `settings form missing: ${id}`);
  }
  assert.match(adminView, /function saveSystemSettings\(payload,buttonId,resultId\)/);
  assert.match(adminView, /generalSettingsPost\('\/api\/settings\/update'/);
  assert.match(adminView, /fetch\('\/api\/admin\/webhook-settings'/);
  assert.match(portalScript, /FazDirtySave\.attach\(\{container:f,button:\$\('hotspotPortalSaveBtn'\),onSave:save\}\)/);
  assert.match(portalScript, /req\(api,\{method:'PUT'/);
  assert.match(settingsRoutes, /router\.post\("\/update",controller\.updateSettings\)/);
  assert.match(webhookRoutes, /router\.put\("\/",controller\.save\)/);
});
