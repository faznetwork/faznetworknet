const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('Monitor feature is removed from sidebar, routing and server', () => {
  for (const file of ['views/admin.ejs', 'views/partials/admin-shell-open.ejs', 'public/js/admin-app.js', 'server.js']) {
    const src = read(file);
    assert.ok(!src.includes('/admin/monitor/'), file);
    assert.ok(!src.includes('loadNetworkMonitor'), file);
  }
  assert.ok(!read('views/admin.ejs').includes('data-key="monitor"'));
});

test('shared active-session API stays for Dashboard/Online/Customer 360', () => {
  assert.ok(read('routes/pppoeRoutes.js').includes('router.get("/active",requireRole(["super_admin","admin"]),controller.active)'));
  const app = read('public/js/admin-app.js');
  assert.ok((app.match(/\/api\/pppoe\/active/g) || []).length >= 2);
});

test('Reports label is Data Usage Report in en/bn', () => {
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  assert.equal(en.usage_analytics, 'Data Usage Report');
  assert.equal(bn.usage_analytics, 'ডেটা ব্যবহার রিপোর্ট');
  assert.ok(!('monitor' in en) && !('monitor' in bn));
  assert.ok(read('views/admin.ejs').includes('<span data-key="usage_analytics">Data Usage Report</span>'));
});
