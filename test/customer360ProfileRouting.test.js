const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const express = require('express');
const { once } = require('node:events');
const db = require('../db');
const { requireCustomerOwnership } = require('../middleware/tenantScope');

async function fixture(t) {
  const customers = [
    { id: 42, username: 'alice', tenant: 7, pop_id: 5 },
    { id: 83, username: '42', tenant: 7, pop_id: 5 },
    { id: 84, username: '10001', tenant: 7, pop_id: 6 },
    { id: 85, username: '10002', tenant: 7, pop_id: 5 },
    { id: 91, username: 'other', tenant: 8, pop_id: 5 }
  ];
  t.mock.method(db, 'query', async (sql, [key, pops, tenant]) => {
    assert.ok(sql.includes('AND tenant_id=$3'));
    assert.ok(sql.includes('pop_id=ANY($2::bigint[])'));
    const byUsername = sql.includes('WHERE LOWER(username)=LOWER($1)');
    if (!byUsername) assert.ok(sql.includes("AND (id::text=$1 OR $1 !~ '^[0-9]+$')"));
    const rows = customers.filter(c => c.tenant === tenant && (!pops || pops.includes(c.pop_id)) &&
      (byUsername ? c.username === key : String(c.id) === key));
    return { rows };
  });
  const app = express();
  app.get(['/admin/customers/:id', '/api/customers/:id/profile'], (req, res, next) => {
    req.tenantId = 7;
    req.tenantScope = { global: false, popIds: [5] };
    next();
  }, requireCustomerOwnership, (req, res) => res.json({ id: req.tenantCustomer.id }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  return (path, accept = 'application/json') =>
    fetch('http://127.0.0.1:' + server.address().port + path, { headers: { accept } });
}

test('numeric username requires explicit mode even when an ID collides', async t => {
  const get = await fixture(t);
  assert.deepEqual(await (await get('/admin/customers/42')).json(), { id: 42 });
  assert.deepEqual(await (await get('/admin/customers/42?by=username')).json(), { id: 83 });
});

test('missing IDs, another tenant and an excluded POP return the same JSON 404', async t => {
  const get = await fixture(t);
  assert.deepEqual(await (await get('/admin/customers/10002?by=username')).json(), { id: 85 });
  for (const key of ['10002', '10001', '91', 'other?by=username', '84', '10001?by=username']) {
    const response = await get('/admin/customers/' + key);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { success: false, message: 'Customer not found.' });
  }
});

test('HTML is confined to admin page requests and never discloses the requested key', async t => {
  const get = await fixture(t);
  const page = await get('/admin/customers/99999999', 'text/html,application/xhtml+xml,*/*;q=0.8');
  assert.equal(page.status, 404);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const html = await page.text();
  assert.match(html, /<h1>Customer not found<\/h1>/);
  assert.match(html, /href="\/admin\/customers\/all">Back to Customers/);
  assert.ok(!html.includes('99999999'));
  for (const [path, accept] of [
    ['/api/customers/99999999/profile', 'text/html'],
    ['/admin/customers/99999999', '*/*'],
    ['/admin/customers/99999999', 'application/json, text/html;q=0.5']
  ]) {
    const response = await get(path, accept);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { success: false, message: 'Customer not found.' });
  }
});

test('both OLT views and direct navigation use typed Customer 360 links', () => {
  const source = file => fs.readFileSync(require.resolve('../public/js/admin/' + file), 'utf8');
  const core = source('010-core-recovery-i18n.js');
  const olt = source('050-olt-devices-and-hub.js');
  const context = { window: { location: { pathname: '/', search: '' } }, escapeHtml: String, purgeStuckBackdrops() {} };
  vm.runInNewContext(core.slice(core.indexOf('function customer360ProfileUrl'), core.indexOf('// Bootstrap should remove')) +
    olt.slice(olt.indexOf('function oltCustomerProfileLink'), olt.indexOf('async function renderOntInformationView')), context);
  for (const inline of [true, false]) {
    assert.ok(olt.includes('oltCustomerProfileLink(o.customer, ' + inline + ')'));
    const render = customer => context.oltCustomerProfileLink(customer, inline);
    assert.ok(render({ id: 83, username: '42' }).includes('href="/admin/customers/83"'));
    assert.ok(render({ id: 0, username: '42' }).includes('href="/admin/customers/42?by=username"'));
    assert.ok(render({ username: 'a+b' }).includes('href="/admin/customers/a%2Bb?by=username"'));
    assert.ok(!render({}).includes('href='));
  }
  context.window.navigateToCustomerProfile(undefined);
  assert.equal(context.window.location.href, undefined);
  context.window.navigateToCustomerProfile(null, '42');
  assert.equal(context.window.location.href, '/admin/customers/42?by=username');
});
