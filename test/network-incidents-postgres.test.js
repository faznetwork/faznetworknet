'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../db');
const { scopeSqlForTenant } = require('../services/tenantSqlScope');
const { listNetworkIncidents } = require('../controllers/adminSecurityController');

const databaseUrl = process.env.TEST_DATABASE_URL;
const embedded = process.env.INCIDENT_TEST_PGLITE_MODULE;
test('incident SQL isolates tenants, scopes, recent events and staff tickets in PostgreSQL', {
  skip: !databaseUrl && !embedded && 'Requires an isolated PostgreSQL test database'
}, async t => {
  // Use temporary tables only, and refuse remote database URLs.
  let client, setup;
  if (embedded) {
    const { PGlite } = require(embedded);
    client = new PGlite();
    setup = sql => client.exec(sql);
    t.after(() => client.close());
  } else {
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(databaseUrl).hostname), 'Only local test PostgreSQL is permitted');
    const { Client } = require('pg');
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
    setup = sql => client.query(sql);
    t.after(() => client.end());
  }
  await setup(`
    CREATE TEMP TABLE network_devices(id bigint, tenant_id int, name text);
    CREATE TEMP TABLE olt_outage_events(id bigint, tenant_id int, olt_device_id bigint, scope_type text, scope_key text,
      status text, offline_count int, total_count int, created_at timestamptz, resolved_at timestamptz);
    CREATE TEMP TABLE olt_onu_inventory(tenant_id int, olt_device_id bigint, pon_port text, splitter_label text, onu_mac macaddr, onu_serial text);
    CREATE TEMP TABLE customers(id bigint, tenant_id int, username text, onu_mac text, onu_serial text);
    CREATE TEMP TABLE support_tickets(id bigint, tenant_id int, customer_id bigint, customer_username text,
      title text, status text, priority text, assigned_to_user_id bigint);
    INSERT INTO network_devices VALUES (10,2,'Local OLT'),(20,3,'Other Tenant OLT');
    INSERT INTO olt_outage_events VALUES
      (1,2,10,'pon','1/1','active',3,8,now()-interval '2 hours',null),
      (2,2,10,'splitter','A','resolved',0,4,now()-interval '2 days',now()-interval '1 day'),
      (3,2,10,'pon','1/1','resolved',0,8,now()-interval '9 days',now()-interval '8 days'),
      (4,3,20,'pon','1/1','active',5,8,now(),null),
      (5,2,20,'pon','1/1','active',5,8,now(),null);
    INSERT INTO olt_onu_inventory VALUES
      (2,10,'1/1','A','00:00:00:00:00:01','serial-a'),
      (2,10,'1/2','B','00:00:00:00:00:02','serial-b'),
      (3,10,'1/1','A','00:00:00:00:00:03','serial-c'),
      (2,10,'1/1','A','00:00:00:00:00:04','serial-d');
    INSERT INTO customers VALUES
      (100,2,'local','00:00:00:00:00:01','serial-a'),
      (101,2,'wrong-port','00:00:00:00:00:02','serial-b'),
      (102,2,'wrong-inventory','00:00:00:00:00:03','serial-c'),
      (103,3,'wrong-customer','00:00:00:00:00:04','serial-d');
    INSERT INTO support_tickets VALUES
      (1000,2,100,'local','Correct ticket','open','high',5),
      (1001,2,null,'local','Legacy username ticket','in_progress','normal',6),
      (1002,2,100,'local','Closed ticket','closed','normal',5),
      (1003,2,101,'wrong-port','Wrong port','open','high',5),
      (1004,2,102,'wrong-inventory','Wrong inventory tenant','open','high',5),
      (1005,2,103,'wrong-customer','Wrong customer tenant','open','high',5),
      (1006,3,100,'local','Wrong ticket tenant','open','high',5);
  `);
  // Execute the real controller query including the DB layer's tenant rewrite.
  let queryTenant=2;
  t.mock.method(db, 'query', (sql, params) => client.query(scopeSqlForTenant(sql, queryTenant), params));
  const call = async (tenantId, role, userId) => {
    const res = { code: 200, status(code) {this.code=code;return this;}, json(body) {this.body=body;} };
    queryTenant=tenantId;
    await listNetworkIncidents({tenantId,session:{tenantId,userId},auth:{role}},res);
    assert.equal(res.code,200,JSON.stringify(res.body));
    return res.body;
  };
  const admin = await call(2,'admin');
  assert.deepEqual(admin.active.map(e=>String(e.id)),['1']);
  assert.deepEqual(admin.recent.map(e=>String(e.id)),['2']);
  assert.deepEqual(admin.recent[0].pon_ports,['1/1']);
  assert.deepEqual(admin.active[0].linked_tickets.map(t=>String(t.id)).sort(),['1000','1001']);
  assert.deepEqual(admin.summary,{active_outages:1,affected_onus:3,linked_open_tickets:2,resolved_7d:1});
  const staff = await call(2,'staff',5);
  assert.deepEqual(staff.active[0].linked_tickets.map(t=>String(t.id)),['1000']);
  const other = await call(3,'admin');
  assert.deepEqual(other.active.map(e=>String(e.id)),['4']);
  assert.equal(other.summary.linked_open_tickets,0);
});
