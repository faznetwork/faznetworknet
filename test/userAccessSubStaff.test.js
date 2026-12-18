const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('staff and HR loaders use jsonFetchStrict (errors never render as empty)', () => {
  const app = read('public/js/admin-app.js');
  for (const url of ['/api/admin/users', '/api/admin/users/invitations', '/api/hr/employees?sort=', '/api/hr/departments']) {
    assert.ok(app.includes(`window.jsonFetchStrict('${url}`), url + ' must use jsonFetchStrict');
    assert.ok(!app.includes(`window.jsonFetch('${url}`), url + ' must not use non-throwing jsonFetch');
  }
});

test('User Access sidebar parity: All Accounts + Sub-Staff in both files', () => {
  for (const f of ['views/admin.ejs', 'views/partials/admin-shell-open.ejs']) {
    const html = read(f);
    assert.ok(html.includes('href="/admin/account/manage"'), f + ' All Accounts link');
    assert.ok(html.includes('data-key="all_accounts"'), f + ' all_accounts key');
    assert.ok(html.includes('href="/admin/resellers/sub-staff"'), f + ' Sub-Staff link');
    assert.ok(html.indexOf('/admin/account/manage') < html.indexOf('/admin/resellers/sub-staff') || html.includes('user_access'), f);
  }
  const en = JSON.parse(read('public/locales/en.json'));
  const bn = JSON.parse(read('public/locales/bn.json'));
  assert.equal(en.all_accounts, 'All Accounts');
  assert.ok(bn.all_accounts && bn.all_accounts !== en.all_accounts, 'bn all_accounts translated');
});

test('HR employees cross-link to panel login by email with Invite as Sub-Staff', () => {
  const app = read('public/js/admin-app.js');
  assert.ok(app.includes('Has Panel Login'));
  assert.ok(app.includes('Invite Pending'));
  assert.ok(app.includes('Invite as Sub-Staff'));
  assert.ok(app.includes("body:JSON.stringify({email, role:'staff'})"), 'invite reuses POST /api/admin/users role staff');
  assert.ok(app.includes('panelLoginByEmail') && app.includes('invitePendingByEmail'));
});

test('Sub-Staff invite focus button + cache buster', () => {
  const admin = read('views/admin.ejs');
  assert.ok(admin.includes('id="rbacInviteFocusBtn"'));
  assert.ok(admin.includes('admin-app.js?v=user-access-20261218'));
  const app = read('public/js/admin-app.js');
  assert.ok(app.includes("'Invite / Create Sub-Staff'"));
});
