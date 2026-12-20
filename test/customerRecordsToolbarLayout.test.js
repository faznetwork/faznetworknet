'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const js = read('public/js/admin-app.js');
const css = read('public/css/admin-app.css');
const views = read('views/admin.ejs');
const toolbar = js.slice(js.indexOf('<div class="card-custom-header customer-enterprise-header">'), js.indexOf('<div class="card-body p-0 mt-2 table-responsive">', js.indexOf('<div class="card-custom-header customer-enterprise-header">')));
const styles = css.slice(css.indexOf('/* Customer Records: only the rendered records toolbar/filter layout. */'));

test('Customer Records template preserves original control IDs and handlers with independent layout groups', () => {
  assert.match(views, /<section id="view-customer-filter"/);
  for (const id of ['customerLiveSearch', 'customerImportFile', 'customerBillingTabs', 'customerPopFilter', 'customerZoneFilter']) {
    assert.equal((toolbar.match(new RegExp('id="' + id + '"', 'g')) || []).length, 1, id);
  }
  for (const handler of ['openCustomerImportWizard()', 'handleCustomerImportSelection(this)', 'exportAllCustomersCsv()', 'showAddCustomerForm()', 'syncPanelCustomersToMikroTik(this)', 'refreshCustomerSection()', 'scheduleCustomerSearch(this.value)']) {
    assert.ok(toolbar.includes(handler), handler);
  }
  for (const filter of ['all', 'paid', 'due', 'unpaid', 'offline', 'online']) {
    assert.ok(toolbar.includes('data-billing-filter="' + filter + '"'));
    assert.ok(toolbar.includes("setCustomerBillingFilter('" + filter + "',this)"));
  }
  assert.match(toolbar, /<input id="customerLiveSearch"[^>]*readonly[^>]*data-lpignore="true"[^>]*oninput="scheduleCustomerSearch\(this.value\)"/);
  assert.match(toolbar, /<input id="customerImportFile"[^>]*hidden[^>]*onchange="handleCustomerImportSelection\(this\)"/);
  assert.match(toolbar, /href="\/admin\/reports\/usage\?type=pppoe"/);
  assert.match(toolbar, /id="customerPopFilter" class="form-select form-select-sm" aria-label="Filter by assigned POP"/);
  assert.match(toolbar, /id="customerZoneFilter" class="form-select form-select-sm" aria-label="Filter by assigned Zone"/);
  assert.match(toolbar, /class="customer-geography-filters" role="group" aria-label="Filter customers by POP and zone"/);
  assert.doesNotMatch(toolbar, /ms-md-auto|min-width:170px|max-width:220px/);
  assert.ok(toolbar.indexOf('customer-toolbar-actions') < toolbar.indexOf('customer-record-filters'));
  assert.ok(toolbar.indexOf('customerLiveSearch') < toolbar.indexOf('customerBillingTabs'));
  assert.ok(toolbar.indexOf('customerBillingTabs') < toolbar.indexOf('customer-geography-filters'));
});

test('mobile layout keeps the four primary actions and six filters in equal two-column rows', () => {
  assert.match(styles, /grid-template-areas: "search" "status" "geography"/);
  assert.match(styles, /#view-customer-filter #customerBillingTabs \{[\s\S]*?grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);[\s\S]*?grid-auto-rows: minmax\(40px, 1fr\)/);
  assert.match(styles, /\.customer-geography-filters \{[\s\S]*?grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);[\s\S]*?gap: 8px;[\s\S]*?width: 100%;[\s\S]*?margin: 0 !important/);
  assert.match(styles, /\.customer-geography-filters > select \{[\s\S]*?min-width: 0 !important;[\s\S]*?max-width: none !important/);
  assert.match(styles, /@media \(max-width: 767\.98px\)[\s\S]*?\.customer-toolbar-actions \{[\s\S]*?grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);[\s\S]*?grid-auto-rows: minmax\(40px, 1fr\)/);
  assert.match(styles, /\.customer-toolbar-actions > \[hidden\] \{ display: none !important; \}/);
});

test('desktop header is compact, filter inputs are 36px and status pills are 34px in one row', () => {
  const desktop = styles.slice(styles.indexOf('@media (min-width: 992px)'));
  assert.match(desktop, /grid-template-columns: minmax\(130px, 1fr\) minmax\(0, max-content\)/);
  assert.match(desktop, /grid-template-areas: "search geography" "status status"/);
  assert.match(desktop, /grid-auto-flow: column/);
  assert.match(desktop, /height: 36px;/);
  assert.match(desktop, /#customerBillingTabs\.customer-filter-tabs \{[\s\S]*?flex-wrap: nowrap !important/);
  assert.match(desktop, /height: 34px !important;\s+min-height: 34px !important/);
  assert.match(views, /admin-app\.css\?v=[^"]*customer-toolbar-v1"/);
  assert.match(views, /admin-app\.js\?v=[^"]*customer-toolbar-v1-olt-noc-v4-20261220"/);
});
