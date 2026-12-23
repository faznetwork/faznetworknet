'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const db = require('../db');
const { listNetworkIncidents } = require('../controllers/adminSecurityController');
const { scopeSqlForTenant } = require('../services/tenantSqlScope');

function response() {
  return { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test('Network Incidents URL dispatches the dedicated view and survives refresh/back-forward', () => {
  const source = fs.readFileSync('public/js/admin-app.js', 'utf8');
  const start = source.indexOf('(function installPersistentAdminRouting()');
  const end = source.indexOf('function initializeAdminRuntime()', start);
  const location = { pathname: '/admin/support/incidents', search: '', hash: '' };
  const history = [], calls = [], listeners = {};
  const window = {
    location, innerWidth: 1024,
    history: {
      replaceState(state, _, url) { history.push([state.fazAdminRoute.view, url]); location.pathname = url; },
      pushState(state, _, url) { history.push([state.fazAdminRoute.view, url]); location.pathname = url; }
    },
    addEventListener(name, handler) { listeners[name] = handler; },
    loadNetworkIncidents() { calls.push('incidents'); },
    loadSupportTickets() { calls.push('tickets'); }
  };
  const highlights = [];
  const document = { addEventListener() {}, getElementById: () => null, documentElement: { classList: { remove() {} } } };
  vm.runInNewContext(source.slice(start, end), { window, document, console, URLSearchParams, restoreActiveSidebarMenu() { highlights.push(location.pathname); } });
  window.__fazRestoreAdminRoute();
  assert.equal(location.pathname, '/admin/support/incidents');
  assert.deepEqual(calls, ['incidents']);
  assert.deepEqual(history.at(-1), ['network-incidents', '/admin/support/incidents']);
  location.pathname = '/admin/support/tickets';
  listeners.popstate();
  assert.deepEqual(calls, ['incidents', 'tickets']);
  location.pathname = '/admin/support/incidents';
  listeners.popstate();
  assert.deepEqual(calls, ['incidents', 'tickets', 'incidents']);
  assert.equal(highlights.at(-1), '/admin/support/incidents');
  assert.match(source, /window\.switchView\('network-incidents'\)/);
  const view = fs.readFileSync('views/admin.ejs', 'utf8');
  assert.match(view, /id="view-network-incidents" class="admin-view"/);
  assert.match(view, /admin-app\.js\?v=[^"]*network-incidents-v1-/);
  for (const file of ['views/admin.ejs', 'views/partials/admin-shell-open.ejs']) {
    assert.match(fs.readFileSync(file, 'utf8'), /href="\/admin\/support\/incidents"/);
  }
});

test('incidents fail closed before querying for missing, invalid or mismatched tenants', async t => {
  const query = t.mock.method(db, 'query', async () => { throw Error('must not query'); });
  for (const req of [{}, { tenantId: 0 }, { tenantId: -2 }, { tenantId: 2.5 },
    { tenantId: 3, session: { tenantId: 2 } },
    { tenantId: 2, session: { tenantId: 0 } },
    { tenantId: 2, auth: { role: 'staff' }, session: {} }]) {
    const res = response();
    await listNetworkIncidents(req, res);
    assert.equal(res.statusCode, 403);
  }
  assert.equal(query.mock.callCount(), 0);
});

test('incidents explicitly scope every table, match exact PON/splitter, and retain staff ticket visibility', async t => {
  const query = t.mock.method(db, 'query', async (sql, params) => {
    assert.deepEqual(params, [9, 21]);
    for (const alias of ['e', 'd', 'i', 'c', 't']) assert.match(sql, new RegExp(alias + '\\.tenant_id=\\$1'));
    assert.match(sql, /t\.assigned_to_user_id=\$2/);
    assert.match(sql, /t\.status IN \('open','in_progress'\)/);
    assert.match(sql, /TRIM\(i\.pon_port\)=e\.scope_key/);
    assert.match(sql, /TRIM\(i\.splitter_label\)=e\.scope_key/);
    assert.match(sql, /INTERVAL '7 days'/);
    assert.doesNotMatch(sql, /deleted_at/);
    const scoped = scopeSqlForTenant(sql, 9);
    for (const table of ['olt_outage_events', 'network_devices', 'olt_onu_inventory', 'customers', 'support_tickets']) {
      assert.match(scoped, new RegExp('FROM ' + table + ' WHERE tenant_id = 9'));
    }
    const base = { id: '1', scope_type: 'pon', scope_key: '1/1', status: 'active', affected_onus: 4, ticket_id: '5', customer_id: '8', ticket_title: 'LOS', ticket_status: 'open' };
    return { rows: [{ ...base, splitter_label: 'A' }, { ...base, splitter_label: 'B' },
      { ...base, id: '2', scope_type: 'splitter', scope_key: 'A', pon_port: '1/1', status: 'resolved', affected_onus: 0 }] };
  });
  const res = response();
  await listNetworkIncidents({tenantId: 9, session: {tenantId: 9, userId: 21}, auth: {role: 'staff'}}, res);
  assert.equal(query.mock.callCount(), 1);
  assert.deepEqual(res.body.summary, {active_outages: 1, affected_onus: 4, linked_open_tickets: 1, resolved_7d: 1});
  assert.deepEqual(res.body.active[0].pon_ports, ['1/1']);
  assert.deepEqual(res.body.active[0].splitter_labels, ['A', 'B']);
  assert.equal(res.body.active[0].linked_open_ticket_count, 1);
  assert.equal(res.body.recent[0].linked_tickets[0].customer_id, '8');
});
