'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');

const TEST_DB_URL = String(process.env.TEST_DATABASE_URL || '').trim();

function buildTempDbUrl(baseUrl, dbName) {
  const parsed = new URL(baseUrl);
  parsed.pathname = '/' + dbName;
  return parsed.toString();
}

function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

test('real PostgreSQL 16 bootstrap and core SQL flows', {
  skip: !TEST_DB_URL && 'Set TEST_DATABASE_URL to run real PostgreSQL integration tests'
}, async (t) => {
  const tempDbName = `fzn_pg_bootstrap_${process.pid}_${Date.now()}`;
  const adminClient = new Client({ connectionString: TEST_DB_URL });
  await adminClient.connect();
  await adminClient.query(`CREATE DATABASE ${quoteIdent(tempDbName)}`);

  const prevDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = buildTempDbUrl(TEST_DB_URL, tempDbName);

  // Require db and services only after DATABASE_URL points to the isolated temp DB.
  const db = require('../db');
  const { initDB } = require('../db/init');
  const tenantContext = require('../services/tenantContext');
  const billingCron = require('../jobs/billingCron');
  const resellerAuthController = require('../controllers/resellerAuthController');
  const customerWalletService = require('../services/customerWalletService');
  const mikrotikService = require('../services/mikrotikService');
  const renewalService = require('../services/renewalService');
  const notificationDispatcher = require('../services/notificationDispatcher');
  const invoicePdfNotification = require('../services/invoicePdfNotification');
  const whatsappService = require('../services/whatsappService');

  t.after(async () => {
    try {
      await db.getPool().end();
    } catch (_) {}
    if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDatabaseUrl;
    try {
      await adminClient.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [tempDbName]
      );
      await adminClient.query(`DROP DATABASE IF EXISTS ${quoteIdent(tempDbName)}`);
    } finally {
      await adminClient.end();
    }
  });

  await t.test('1. Empty DB bootstrap: initDB() returns connected=true and skipped=false', async () => {
    const res = await initDB();
    assert.equal(res.connected, true);
    assert.equal(res.skipped, false);

    // Verify DB-04 standalone migrations were applied on first boot
    const cols = await db.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema='public'
          AND ((table_name='customers' AND column_name='last_seen_at')
            OR (table_name='brand_assets' AND column_name='slot')
            OR (table_name='wallet_topup_requests' AND column_name='trx_id'))`
    );
    assert.equal(cols.rows.length, 3);
  });

  await t.test('2. Idempotent 2nd boot: calling initDB() a second time succeeds with 0 errors', async () => {
    const res = await initDB();
    assert.equal(res.connected, true);
    assert.equal(res.skipped, false);
  });

  await t.test('3. Legacy/dirty data survival: mixed-case status, Direct/POP customers, and static_ip survive initDB()', async () => {
    await tenantContext.runUnscoped(async () => {
      await db.query(
        `INSERT INTO tenants (id, name, slug, status, owner_email)
         VALUES (1, 'Default ISP', 'default', 'active', 'owner@example.invalid')
         ON CONFLICT (id) DO NOTHING`
      );
      const routerRes = await db.query(
        `INSERT INTO router_devices (tenant_id, router_name, host, api_port, username, password_encrypted, api_type, is_active)
         VALUES (1, 'Core-RB4011', '10.255.0.1', 8728, 'api', 'enc', 'native_api', TRUE)
         RETURNING id`
      );
      const routerId = routerRes.rows[0].id;

      const popRes = await db.query(
        `INSERT INTO public.pops (tenant_id, name, status, pop_type, router_id)
         VALUES (1, 'Mirpur-POP', 'active', 'own', $1)
         RETURNING id`,
        [routerId]
      );
      const popId = popRes.rows[0].id;

      // Simulate pre-constraint legacy rows: dirty statuses existed before
      // customers_status_check was added; initDB must normalize + re-add it.
      await db.query('ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_status_check');
      await db.query(
        `INSERT INTO customers (tenant_id, username, full_name, phone, package_name, profile, status, pop_id, router_id, static_ip, expiration_date, connection_date, password, monthly_bill)
         VALUES
           (1, 'dirty_direct_1', 'Dirty Direct', '01700000001', '10Mbps', '10Mbps', '  Active  ', NULL, NULL, '10.10.10.11', CURRENT_DATE - 2, CURRENT_DATE, 'secret', 500),
           (1, 'dirty_pop_1', 'Dirty POP', '01700000002', '10Mbps', '10Mbps', 'Disabled', $1, NULL, '10.10.10.12', CURRENT_DATE - 2, CURRENT_DATE, 'secret', 500)`,
        [popId]
      );
    });

    const reboot = await initDB();
    assert.equal(reboot.connected, true);
    assert.equal(reboot.skipped, false);

    await tenantContext.runWithTenant(1, async () => {
      const check = await db.query(
        `SELECT c.username, c.status, c.pop_id, c.router_id, c.static_ip, p.router_id AS pop_router_id
           FROM customers c
           LEFT JOIN public.pops p ON p.id = c.pop_id AND p.tenant_id = c.tenant_id
          WHERE c.username IN ('dirty_direct_1', 'dirty_pop_1')
          ORDER BY c.username ASC`
      );
      assert.equal(check.rows.length, 2);
      assert.equal(check.rows[0].username, 'dirty_direct_1');
      assert.equal(check.rows[0].status, 'active');
      assert.equal(check.rows[0].pop_id, null);
      assert.equal(check.rows[0].router_id, null);
      assert.equal(check.rows[0].static_ip, '10.10.10.11');

      assert.equal(check.rows[1].username, 'dirty_pop_1');
      assert.equal(check.rows[1].status, 'inactive');
      assert.ok(check.rows[1].pop_id !== null);
      assert.ok(check.rows[1].pop_router_id !== null);
      assert.equal(check.rows[1].static_ip, '10.10.10.12');
    });
  });

  await t.test('4. Real billingCron (runBillingExpiration): Direct + POP expired customers assert failed === 0', async (st) => {
    await tenantContext.runUnscoped(async () => {
      await db.query(
        `UPDATE customers SET status = 'active', expiration_date = CURRENT_DATE - 3
          WHERE tenant_id = 1 AND username IN ('dirty_direct_1', 'dirty_pop_1')`
      );
    });

    const stubRouterSvc = {
      fetchExistingSecrets: async () => [
        { name: 'dirty_direct_1', profile: '10Mbps', remoteAddress: '10.10.10.11' },
        { name: 'dirty_pop_1', profile: '10Mbps', remoteAddress: '10.10.10.12' }
      ],
      ensureExpiredProfile: async () => ({}),
      setSecretRemoteAddress: async () => ({}),
      toggleSecret: async () => ({}),
      changeSecretProfile: async () => ({}),
      kickActiveUser: async () => ({ kicked: true, count: 1 })
    };
    const origGetSvc=mikrotikService.getMikroTikService; mikrotikService.getMikroTikService=async () => stubRouterSvc; st.after(()=>{mikrotikService.getMikroTikService=origGetSvc;});
    st.mock.method(mikrotikService, 'fetchExistingSecrets', stubRouterSvc.fetchExistingSecrets);
    st.mock.method(notificationDispatcher, 'dispatchNow', async () => ({ success: true, results: [] }));
    st.mock.method(invoicePdfNotification, 'sendInvoicePdfNotification', async () => ({ sent: false }));
    st.mock.method(whatsappService, 'sendMessage', async () => ({ success: true, skipped: true }));

    const result = await tenantContext.runWithTenant(1, () => billingCron.runBillingExpiration());
    assert.equal(result.failed, 0);
    assert.ok(result.checked >= 2);
    assert.ok(result.expired >= 2);

    await tenantContext.runWithTenant(1, async () => {
      const updated = await db.query(
        `SELECT username, status, billing_status
           FROM customers
          WHERE username IN ('dirty_direct_1', 'dirty_pop_1')
          ORDER BY username ASC`
      );
      assert.equal(updated.rows[0].status, 'expired');
      assert.equal(updated.rows[0].billing_status, 'unpaid');
      assert.equal(updated.rows[1].status, 'expired');
      assert.equal(updated.rows[1].billing_status, 'unpaid');
    });
  });

  await t.test('5. Real Reseller Invite SQL (resellerAuthController): POP lock + customer check + invite creation', async (st) => {
    let eligiblePopId;
    await tenantContext.runUnscoped(async () => {
      const popInsert = await db.query(
        `INSERT INTO public.pops (tenant_id, name, status, pop_type)
         VALUES (1, 'Reseller-Eligible-POP', 'active', 'own')
         RETURNING id`
      );
      eligiblePopId = Number(popInsert.rows[0].id);
    });

    st.mock.method(whatsappService, 'sendMessage', async () => ({ success: true, skipped: true }));

    const req = {
      tenantId: 1,
      protocol: 'http',
      get: () => 'localhost:3000',
      body: {
        name: 'Integration Reseller',
        email: 'reseller-pg-int@example.invalid',
        phone: '01711112222',
        billing_mode: 'prepaid',
        assigned_pop_ids: [eligiblePopId],
        invite_channel: 'email'
      }
    };
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; }
    };

    await tenantContext.runWithTenant(1, () => resellerAuthController.invite(req, res));
    assert.equal(res.statusCode, 201, `Expected 201 from invite, got ${res.statusCode}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.success, true);

    await tenantContext.runWithTenant(1, async () => {
      const popCheck = await db.query('SELECT reseller_id, pop_type FROM public.pops WHERE id = $1', [eligiblePopId]);
      assert.ok(popCheck.rows[0].reseller_id !== null);
      assert.equal(popCheck.rows[0].pop_type, 'reseller');
    });
  });

  await t.test('6. Real Wallet Renewal & Replay (customerWalletService): locked renewal + idempotent replay', async (st) => {
    let customerId;
    await tenantContext.runUnscoped(async () => {
      await db.query(
        `INSERT INTO packages (tenant_id, plan_name, price, duration_months, profile_name, pool_name)
         VALUES (1, 'Gold-10M', 800.00, 1, '10Mbps', 'pppoe-pool')
         ON CONFLICT DO NOTHING`
      );
      const custRes = await db.query(
        `INSERT INTO customers (tenant_id, username, full_name, phone, package_name, profile, status, wallet_balance, expiration_date, connection_date, password, monthly_bill)
         VALUES (1, 'wallet_cust_1', 'Wallet Customer', '01722223333', 'Gold-10M', '10Mbps', 'active', 1500.00, '2026-12-01', CURRENT_DATE, 'secret', 800)
         RETURNING id`
      );
      customerId = custRes.rows[0].id;
    });

    const origGetSvc2=mikrotikService.getMikroTikService; mikrotikService.getMikroTikService=async () => ({}); st.after(()=>{mikrotikService.getMikroTikService=origGetSvc2;});
    st.mock.method(renewalService, 'applyRouterRenewal', async () => ({ updated: true }));

    const key = 'wallet-renew-pg-int-0001';
    const first = await tenantContext.runWithTenant(1, () =>
      customerWalletService.renewWithWallet({ customerId, idempotencyKey: key, createdBy: 'ci-test' })
    );
    assert.equal(first.replayed, false);
    assert.equal(first.balanceAfter, 700);
    assert.equal(first.price, 800);

    const replay = await tenantContext.runWithTenant(1, () =>
      customerWalletService.renewWithWallet({ customerId, idempotencyKey: key, createdBy: 'ci-test' })
    );
    assert.equal(replay.replayed, true);
    assert.equal(replay.balanceAfter, 700);
    assert.equal(replay.newExpiration, first.newExpiration);
    assert.equal(replay.ledgerId, first.ledgerId);

    await tenantContext.runWithTenant(1, async () => {
      const cust = await db.query('SELECT wallet_balance, expiration_date FROM customers WHERE id = $1', [customerId]);
      assert.equal(Number(cust.rows[0].wallet_balance), 700);
      const ledger = await db.query(
        'SELECT COUNT(*)::int AS cnt FROM customer_wallet_transactions WHERE customer_id = $1 AND idempotency_key = $2',
        [customerId, key]
      );
      assert.equal(ledger.rows[0].cnt, 1);
    });
  });

  await t.test('7. Six high SQL defects PAY-01 FIN-01 RES-01 RES-02 RES-03 NET-01 execute cleanly', async () => {
    await tenantContext.runWithTenant(1, async () => {
      // PAY-01: $4 cast consistency
      await db.query("UPDATE hotspot_vouchers SET validity=$1::varchar, time_limit=NULLIF($1::varchar,'') WHERE FALSE", ['1d']);
      // FIN-01: bigint=text join + TEXT details guard
      await db.query(`SELECT a.admin_id FROM audit_logs a LEFT JOIN admin_users u ON u.id::text=a.admin_id::text AND u.tenant_id=a.tenant_id WHERE a.tenant_id=1 AND LOWER(COALESCE(CASE WHEN a.details ~ '^\\s*\\{' THEN (a.details::jsonb)->>'method' END,''))='cash' LIMIT 1`);
      // RES-01 + NET-01 app_settings contract
      await db.query("SELECT value FROM app_settings WHERE key='hotspot_profile_metadata' LIMIT 1");
      await db.query('SELECT name, hotspot_address, dns_name, html_directory, login_by, mac_auth_password FROM hotspot_server_profiles WHERE tenant_id=1 ORDER BY name ASC LIMIT 1');
      // RES-02 canonical billing_account_id columns
      await db.query('SELECT billing_account_id FROM public.reseller_settlements LIMIT 1');
      await db.query('SELECT billing_account_id, customer_id FROM public.reseller_ledger_entries LIMIT 1');
      // RES-03 data_limit_bytes
      await db.query('SELECT data_limit_bytes, validity_seconds, is_active FROM public.pop_hotspot_packages LIMIT 1');
    });
  });

  await t.test('8. NET-02 OPS-01 IPAM-01 casts + notification outbox idempotent flush', async () => {
    await tenantContext.runWithTenant(1, async () => {
      await db.query(`INSERT INTO network_observations (observation_type,identity_type,identity_value,observed_value,match_status,evidence)
        SELECT 'pppoe_session','pppoe_username',$1::varchar,'{}'::jsonb,'unmatched','{}'::jsonb
        WHERE NOT EXISTS (SELECT 1 FROM network_observations WHERE LOWER(identity_value)=LOWER($1::varchar))`, ['cast_test_user']);
      await db.query("UPDATE connection_requests SET dispatch_status=$1::varchar, assigned_at=CASE WHEN $1::varchar IN ('assigned') THEN NOW() ELSE assigned_at END WHERE FALSE", ['assigned']);
      await db.query(`INSERT INTO ipam_address_history (tenant_id,ip_address,status,assigned_at,released_at)
        VALUES (1,'10.99.0.1'::inet,$1::varchar,CASE WHEN $1::varchar='released' THEN NULL ELSE NOW() END,CASE WHEN $1::varchar='released' THEN NOW() ELSE NULL END)`, ['assigned']);
      const outbox = require('../services/notificationOutboxService');
      const a = await outbox.enqueue({ tenantId: 1, channel: 'whatsapp', recipient: '01700000009', message: 'expired', event: 'pppoe_expired', idempotencyKey: 'test-expired-1:whatsapp' });
      const b = await outbox.enqueue({ tenantId: 1, channel: 'whatsapp', recipient: '01700000009', message: 'expired', event: 'pppoe_expired', idempotencyKey: 'test-expired-1:whatsapp' });
      assert.equal(a.queued, true); assert.equal(b.queued, false);
      await db.query("UPDATE notification_delivery_outbox SET next_retry_at=NOW() WHERE tenant_id=1 AND idempotency_key='test-expired-1:whatsapp'");
      let sends = 0;
      const flushed = await outbox.flush({ tenantId: 1, send: async () => { sends++; return { success: true }; } });
      assert.equal(flushed.sent, 1); assert.equal(sends, 1);
      const again = await outbox.flush({ tenantId: 1, send: async () => { sends++; return { success: true }; } });
      assert.equal(again.sent, 0); assert.equal(sends, 1);
    });
  });

  await t.test('9. DB-05 & DB-06: legacy pop_hotspot_packages, reseller_settlements, and reseller_ledger_entries survive initDB()', async () => {
    await tenantContext.runUnscoped(async () => {
      await db.query('DROP INDEX IF EXISTS public.idx_pop_hotspot_packages_pop_status');
      await db.query('DROP INDEX IF EXISTS public.idx_reseller_settlements_account_created');
      await db.query('DROP INDEX IF EXISTS public.idx_reseller_ledger_account_created');
      await db.query(
        `ALTER TABLE public.pop_hotspot_packages
           DROP COLUMN IF EXISTS display_order,
           DROP COLUMN IF EXISTS data_limit_bytes,
           DROP COLUMN IF EXISTS validity_seconds,
           DROP COLUMN IF EXISTS is_active`
      );
      await db.query(
        `ALTER TABLE public.reseller_settlements
           DROP CONSTRAINT IF EXISTS reseller_settlements_account_fk,
           DROP COLUMN IF EXISTS billing_account_id,
           ADD COLUMN IF NOT EXISTS account_id BIGINT REFERENCES public.reseller_billing_accounts(id) ON DELETE RESTRICT`
      );
      await db.query(
        `ALTER TABLE public.reseller_ledger_entries
           DROP CONSTRAINT IF EXISTS reseller_ledger_entries_account_fk,
           DROP COLUMN IF EXISTS billing_account_id,
           ADD COLUMN IF NOT EXISTS account_id BIGINT REFERENCES public.reseller_billing_accounts(id) ON DELETE RESTRICT`
      );
      await db.query(`
        DO $$ BEGIN
          ALTER TABLE public.reseller_voucher_batches DROP CONSTRAINT IF EXISTS reseller_voucher_batches_pop_fk;
          ALTER TABLE public.reseller_voucher_batches DROP CONSTRAINT IF EXISTS reseller_voucher_batches_binding_fk;
          ALTER TABLE public.reseller_voucher_batches DROP CONSTRAINT IF EXISTS reseller_voucher_batches_package_fk;
          ALTER TABLE public.reseller_voucher_batches ADD CONSTRAINT reseller_voucher_batches_pop_id_fkey FOREIGN KEY (pop_id) REFERENCES public.pops(id) ON DELETE SET NULL;
          ALTER TABLE public.reseller_voucher_batches ADD CONSTRAINT reseller_voucher_batches_binding_id_fkey FOREIGN KEY (binding_id) REFERENCES public.pop_hotspot_bindings(id) ON DELETE SET NULL;
          ALTER TABLE public.reseller_voucher_batches ADD CONSTRAINT reseller_voucher_batches_package_id_fkey FOREIGN KEY (package_id) REFERENCES public.pop_hotspot_packages(id) ON DELETE SET NULL;
          IF NOT EXISTS (
            SELECT 1 FROM pg_trigger
            WHERE tgrelid='public.reseller_ledger_entries'::regclass
              AND tgname='trg_reseller_ledger_no_update'
              AND NOT tgisinternal
          ) THEN
            CREATE TRIGGER trg_reseller_ledger_no_update
              BEFORE UPDATE OR DELETE ON public.reseller_ledger_entries
              FOR EACH ROW EXECUTE FUNCTION public.faz_reseller_ledger_reject_mutation();
          END IF;
        END $$;
      `);
    });

    const reboot1 = await initDB();
    assert.equal(reboot1.connected, true);
    assert.equal(reboot1.skipped, false);

    const reboot2 = await initDB();
    assert.equal(reboot2.connected, true);
    assert.equal(reboot2.skipped, false);

    await tenantContext.runUnscoped(async () => {
      const colCheck = await db.query(
        `SELECT table_name, column_name FROM information_schema.columns
          WHERE table_schema='public'
            AND ((table_name='pop_hotspot_packages' AND column_name IN ('display_order', 'data_limit_bytes', 'validity_seconds', 'is_active'))
              OR (table_name='reseller_settlements' AND column_name='billing_account_id')
              OR (table_name='reseller_ledger_entries' AND column_name='billing_account_id'))`
      );
      assert.equal(colCheck.rows.length, 6);

      const idxCheck = await db.query(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname='public'
            AND indexname IN (
              'idx_pop_hotspot_packages_pop_status',
              'idx_reseller_settlements_account_created',
              'idx_reseller_ledger_account_created'
            )`
      );
      assert.equal(idxCheck.rows.length, 3);
    });
  });

  await t.test('10. OLT overview and search use real tenant-scoped inventory and customer joins', async (st) => {
    const express = require('express');
    const app = express();
    // Supply only the session and tenant context. Exercise the real routes, role guard and SQL rewriter.
    app.use(express.json());
    app.use((req, res, next) => {
      req.session = { isAdmin: true, role: 'admin' };
      const id = req.get('X-Test-Tenant');
      if (!id) return next();
      req.tenantId = Number(id);
      req.session.tenantId = req.tenantId;
      return tenantContext.runWithTenant(req.tenantId, next);
    });
    app.use('/api/olt', require('../routes/oltRoutes'));
    app.use('/api/devices', require('../routes/devicesRoutes'));
    app.use('/api/zones', require('../routes/zoneRoutes'));
    const server = app.listen(0, '127.0.0.1');
    st.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
    await require('node:events').once(server, 'listening');

    const get = (path, tenantId, status) => request('olt/' + path, tenantId, status);
    async function request(path, tenantId, status = 200, method = 'GET', data) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/${path}`, {
        method, body: JSON.stringify(data),
        signal: AbortSignal.timeout(15000), headers: tenantId ? { 'X-Test-Tenant': String(tenantId), 'Content-Type': 'application/json' } : {}
      });
      const body = await response.json();
      assert.equal(response.status, status, path + ' ' + JSON.stringify(body));
      return body;
    }

    // The two tenants share ONU identifiers so an incorrect customer join changes the counts.
    const oltIds = await tenantContext.runUnscoped(async () => {
      const ids = [];
      for (const tid of [42, 43]) {
        await db.query(`INSERT INTO tenants (id, name, slug, status, owner_email)
          VALUES ($1, $2, $3, 'active', $4)`, [tid, 'ISP ' + tid, 'isp-' + tid, tid + '@example.invalid']);
        const olt = await db.query(`INSERT INTO network_devices (tenant_id, device_type, name, management_ip)
          VALUES ($1, 'olt', $2, $3) RETURNING id`, [tid, 'Test OLT ' + tid, '192.0.2.' + tid]);
        const oltId = Number(olt.rows[0].id);
        ids.push(oltId);
        const router = await db.query(`INSERT INTO router_devices
          (tenant_id, router_name, host, api_port, username, password_encrypted, api_type)
          VALUES ($1, $2, $3, 8728, 'test', 'test', 'native_api') RETURNING id`,
          [tid, 'Linked ' + tid, '198.51.100.' + tid]);
        await db.query(`INSERT INTO pops (tenant_id, name, status, olt_id, router_id)
          VALUES ($1, 'Linked POP', 'active', $2, $3),
                 ($1, 'Second POP', 'active', $2, NULL)`, [tid, oltId, router.rows[0].id]);
        await db.query(`INSERT INTO olt_onu_inventory
          (tenant_id, olt_device_id, onu_id, pon_port, onu_mac, onu_serial, status, rx_power_dbm, observed_at)
          VALUES ($1, $2, '1', 'PON1', '02:00:00:00:00:aa', 'SN-A', 'online', -15, NOW()),
                 ($1, $2, '2', 'PON1', NULL, 'SN-B', 'online', -22, NOW()),
                 ($1, $2, '3', 'PON1', NULL, NULL, 'online', -27, NOW()),
                 ($1, $2, '4', 'PON1', NULL, NULL, 'los', -15, NOW()),
                 ($1, $2, '5', 'PON1', NULL, NULL, 'online', -6, NOW()),
                 ($1, $2, '6', 'PON1', NULL, NULL, 'online', NULL, NOW())`, [tid, oltId]);
        await db.query(`INSERT INTO customers (tenant_id, username, full_name, phone, package_name, profile,
          connection_date, password, monthly_bill, onu_mac, static_ip)
          VALUES ($1, $2, 'Test Customer', $3, 'Plan', 'Profile', CURRENT_DATE, 'test', 500, '02:00:00:00:00:AA', $4)`,
          [tid, 'subscriber-' + tid, '017000001' + tid, '203.0.113.' + tid]);
      }
      return ids;
    });

    for (const [tid, oltId] of [[42, oltIds[0]], [43, oltIds[1]]]) {
      const overview = await get('overview', tid);
      assert.deepEqual(overview.devices.map(d => d.id), [oltId]);
      const [device] = overview.devices;
      assert.equal(device.router_name, 'Linked ' + tid);
      assert.equal(device.pppoe_count, 1);
      assert.equal(device.total_onus, 6);
      assert.deepEqual(device.buckets, { best_rx: 1, good_rx: 1, low_rx: 1, offline: 1, high_rx: 1, unknown: 1 });

      const search = await get('search?q=Test%20OLT', tid);
      assert.deepEqual(search.olts, [oltId]);
      assert.deepEqual(search.matches.map(m => m.rx_bucket), ['best_rx', 'good_rx', 'low_rx', 'offline', 'high_rx', 'unknown']);
      assert.ok(search.matches.every(m => m.olt_device_id === oltId));
      assert.equal(search.matches[0].pppoe_username, 'subscriber-' + tid);
      assert.equal(search.matches[0].ip_address, '203.0.113.' + tid);
      assert.equal(search.matches[1].pppoe_username, null);
    }
    for (const q of ['subscriber-42', '203.0.113.42', '02:00:00:00:00:aa']) {
      const result = await get('search?q=' + encodeURIComponent(q), 42);
      assert.equal(result.matches.length, 1);
      assert.equal(result.matches[0].pppoe_username, 'subscriber-42');
    }
    assert.deepEqual(await get('search?q=subscriber-43', 42), { success: true, olts: [], matches: [] });
    await get('overview', null, 400);
    await get('search?q=Test', null, 400);

    await st.test('two OLTs on distinct routers in one tenant share an ONU identifier safely', async (mt) => {
      const first = oltIds[0];
      const original = mikrotikService.getMikroTikService;
      const sessions = [];
      mikrotikService.getMikroTikService = async id => {
        sessions.push(String(id));
        return { getActiveSessionsSafe: async () => ({ sessions: [] }) };
      };
      mt.after(() => { mikrotikService.getMikroTikService = original; });
      mt.mock.method(require('../services/olt/vsolWebui'), 'setupOnuPppoe', () => {
        throw new Error('PPPoE setup must be rejected before device I/O');
      });
      const { routerA, routerB, zoneA, zoneB, foreignRouter, foreignZone, inventoryId } =
        await tenantContext.runUnscoped(async () => {
          const { syncOltAssignments } = require('../db/init');
          const routers = await db.query("SELECT id,tenant_id FROM router_devices WHERE tenant_id IN (42,43) ORDER BY tenant_id");
          const [routerA, foreignRouter] = routers.rows.map(r => r.id);
          const routerB = (await db.query(`INSERT INTO router_devices
            (tenant_id,router_name,host,api_port,username,password_encrypted,api_type)
            VALUES (42,'East router','198.51.100.80',8728,'test','test','native_api') RETURNING id`)).rows[0].id;
          const zones = await db.query(`INSERT INTO zones (tenant_id,name)
            VALUES (42,'West'),(42,'East'),(43,'Other') RETURNING id`);
          const [zoneA, zoneB, foreignZone] = zones.rows.map(z => z.id);
          await db.query("UPDATE pops SET router_id=$1 WHERE tenant_id=42 AND router_id IS NULL", [routerB]);
          await syncOltAssignments();
          const assigned = async () => (await db.query('SELECT router_id FROM network_devices WHERE id=$1', [first])).rows[0].router_id;
          assert.equal(await assigned(), null, 'ambiguous assignments stay unbound');
          await db.query('UPDATE pops SET router_id=NULL WHERE tenant_id=42 AND router_id=$1', [routerB]);
          await syncOltAssignments();
          await syncOltAssignments();
          assert.equal(await assigned(), routerA);
          await db.query('UPDATE pops SET router_id=$1 WHERE tenant_id=42', [routerB]);
          await syncOltAssignments();
          assert.equal(await assigned(), routerA, 'direct assignment wins over POP');
          await db.query("UPDATE customers SET router_id=$1 WHERE tenant_id=42 AND username='subscriber-42'", [routerA]);
          const inventoryId = (await db.query(`UPDATE olt_onu_inventory SET onu_id='EPON0/1:1', pon_port='EPON0/1'
            WHERE olt_device_id=$1 AND onu_id='1' RETURNING id`, [first])).rows[0].id;
          return { routerA, routerB, zoneA, zoneB, foreignRouter, foreignZone, inventoryId };
        });

      const base = { name: 'East OLT', deviceType: 'olt', routerId: routerB, zoneId: zoneB };
      await request('devices', 42, 400, 'POST', { ...base, routerId: foreignRouter });
      await request('devices', 42, 400, 'POST', { ...base, zoneId: foreignZone });
      const second = (await request('devices', 42, 201, 'POST', base)).device;
      assert.equal(second.routerId, routerB);
      assert.equal(second.zoneId, zoneB);
      const edit = { name: 'West OLT', zoneId: zoneA };
      const west = (await request('devices/' + first, 42, 200, 'PUT', edit)).device;
      assert.equal(west.routerId, routerA);
      assert.equal(west.zoneId, zoneA);
      assert.equal((await request('devices/' + first, 42)).device.zoneId, zoneA);
      await request('devices/' + first, 43, 404);
      assert.equal((await request('devices?type=olt', 42)).devices.length, 2);
      await tenantContext.runUnscoped(async () => {
        await db.query(`INSERT INTO olt_onu_inventory (tenant_id,olt_device_id,onu_id,pon_port,onu_mac,status,observed_at)
          VALUES (42,$1,'EPON0/1:1','EPON0/1','02:00:00:00:00:aa','online',NOW())`, [second.id]);
        await db.query(`INSERT INTO customers (tenant_id,username,full_name,phone,package_name,profile,
          connection_date,password,monthly_bill,onu_mac,router_id)
          VALUES (42,'east-user','East Customer','01700000180','Plan','Profile',CURRENT_DATE,'test',500,'02:00:00:00:00:AA',$1)`, [routerB]);
      });
      const cards = (await get('overview', 42)).devices;
      assert.deepEqual(cards.map(d => [d.id,d.router_id,d.router_name,d.zone_name,d.pppoe_count]),
        [[first,routerA,'Linked 42','West',1],[Number(second.id),routerB,'East router','East',1]]);
      const hits = (await get('search?q=east-user', 42)).matches;
      assert.deepEqual(hits.map(m => [m.olt_device_id,m.router_name,m.zone_name]), [[Number(second.id),'East router','East']]);
      for (const [id, username] of [[first,'subscriber-42'],[second.id,'east-user']]) {
        const match = await get(id + '/auto-match', 42);
        assert.deepEqual(match.matched.map(m => m.customer.username), [username]);
      }
      assert.deepEqual(sessions, [routerA, routerB]);
      const reading = { onuId: 'EPON0/1:1', onuMac: '02:00:00:00:00:AA', ponPort: 'EPON0/1', rxPowerDbm: -18 };
      await tenantContext.runWithTenant(42, async () => {
        const cache = await require('../controllers/oltController').rederiveCustomerCache(
          { id: first, tenantId: 42, routerId: routerA }, [reading], new Map([[reading.onuId, reading]]));
        assert.equal(cache.matched, 1);
        const updated = await db.query('SELECT username FROM customers WHERE onu_rx_power_source_device_id=$1', [first]);
        assert.deepEqual(updated.rows, [{ username: 'subscriber-42' }]);
      });
      const bind = await request('olt/bind', 42, 400, 'POST', { onuInventoryId: inventoryId, customerId: 'east-user' });
      assert.equal(bind.code, 'ROUTER_MISMATCH');
      const setup = await request('olt/' + first + '/onu/setup-pppoe', 42, 400, 'POST',
        { onuId:'EPON0/1:1', confirm:true, pppoeUsername:'east-user', pppoePassword:'test' });
      assert.equal(setup.code, 'ROUTER_MISMATCH');
      await request('olt/bind', 42, 200, 'POST', { onuInventoryId: inventoryId, customerId: 'subscriber-42' });
      const cleared = await request('devices/' + first, 42, 200, 'PUT', { ...edit, zoneId: '' });
      assert.equal(cleared.device.zoneId, null);
      await tenantContext.runWithTenant(42, async () => {
        await db.query('DELETE FROM zones WHERE id=$1', [zoneB]);
        await db.query('DELETE FROM router_devices WHERE id=$1', [routerB]);
      });
      const detached = (await request('devices/' + second.id, 42)).device;
      assert.equal(detached.zoneId, null);
      assert.equal(detached.routerId, null);

      // 2 Tenants x 2 MikroTiks x 2 OLTs: identical router names/IPs across tenants + zone delete with inactive customer
      await db.query("INSERT INTO tenants (id, slug, name, status, owner_email) VALUES (43, 't43', 'Tenant 43', 'active', 't43@example.com') ON CONFLICT (id) DO NOTHING");
      await tenantContext.runWithTenant(43, async () => {
        const r43 = await db.query(
          "INSERT INTO router_devices (tenant_id, router_name, host, api_type, api_port, username, password_encrypted) VALUES (43, 'Same Router', '192.168.88.1', 'native_api', 8728, 'admin', 'enc') RETURNING id"
        );
        const r42dup = await db.query(
          "INSERT INTO router_devices (tenant_id, router_name, host, api_type, api_port, username, password_encrypted) VALUES (42, 'Same Router', '192.168.88.1', 'native_api', 8728, 'admin', 'enc') RETURNING id"
        );
        assert.ok(r43.rows[0].id && r42dup.rows[0].id);
      });
      await tenantContext.runWithTenant(42, async () => {
        const z = await db.query("INSERT INTO zones (tenant_id, name) VALUES (42, 'InactiveZone') RETURNING id");
        await db.query(
          "INSERT INTO customers (tenant_id, full_name, phone, connection_date, username, password, package_name, profile, monthly_bill, status, zone_id) VALUES (42, 'Left User', '01799999999', CURRENT_DATE, 'left-z', 'p', 'Basic', 'Basic', 500, 'left', $1)",
          [z.rows[0].id]
        );
        const zRes = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        await require('../controllers/zoneController').remove({ tenantId: 42, params: { id: String(z.rows[0].id) }, query: {} }, zRes);
        assert.equal(zRes.statusCode, 200);
        assert.equal(zRes.body.success, true);
      });
    });

    await st.test('11. 1-Zone -> Many Sub-Zones backfill, CRUD, customer sync, and safe delete', async () => { await tenantContext.runWithTenant(42, async () => {
      // Seed a legacy zone + customer with text sub_zone and run initDB() backfill
      const zLeg = await db.query(
        "INSERT INTO zones (tenant_id, name, sub_zone) VALUES (42, 'Atwari', 'Uttarpara') RETURNING id"
      );
      const zoneId = zLeg.rows[0].id;
      const cLeg = await db.query(
        "INSERT INTO customers (tenant_id, full_name, phone, connection_date, username, password, package_name, profile, monthly_bill, status, zone_id, sub_zone) VALUES (42, 'Legacy Para User', '01788888881', CURRENT_DATE, 'para-user-1', 'p', 'Basic', 'Basic', 500, 'active', $1, 'Collegepara') RETURNING id",
        [zoneId]
      );
      const custId = cLeg.rows[0].id;

      const boot = await initDB();
      assert.equal(boot.connected, true);
      assert.equal(boot.skipped, false);

      const szRows = await db.query('SELECT id, name FROM sub_zones WHERE tenant_id=42 AND zone_id=$1 ORDER BY name', [zoneId]);
      assert.deepEqual(szRows.rows.map(r => r.name), ['Collegepara', 'Uttarpara']);
      const custAfter = await db.query('SELECT sub_zone_id, sub_zone FROM customers WHERE id=$1', [custId]);
      assert.equal(custAfter.rows[0].sub_zone, 'Collegepara');
      assert.ok(custAfter.rows[0].sub_zone_id > 0);

      // Add a 3rd sub-zone via zoneController and verify tenant isolation
      const mkRes = () => ({ statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
      const addRes = mkRes();
      await require('../controllers/zoneController').createSubZone({ tenantId: 42, params: { id: String(zoneId) }, body: { name: 'Bazarpara' } }, addRes);
      assert.equal(addRes.statusCode, 201);
      const bazarId = addRes.body.sub_zone.id;

      const isoRes = mkRes();
      await require('../controllers/zoneController').createSubZone({ tenantId: 99, params: { id: String(zoneId) }, body: { name: 'LeakPara' } }, isoRes);
      assert.equal(isoRes.statusCode, 404);

      // Delete Collegepara sub-zone and verify customer sub_zone_id is nullified cleanly
      const delRes = mkRes();
      const collegeId = szRows.rows.find(r => r.name === 'Collegepara').id;
      await require('../controllers/zoneController').removeSubZone({ tenantId: 42, params: { id: String(zoneId), subZoneId: String(collegeId) } }, delRes);
      assert.equal(delRes.statusCode, 200);
      const custUnlinked = await db.query('SELECT sub_zone_id FROM customers WHERE id=$1', [custId]);
      assert.equal(custUnlinked.rows[0].sub_zone_id, null);
      assert.ok(bazarId > 0);
    }); });

    await st.test('12. Sub-zone bulk assignment uses real PostgreSQL locks, tenant and POP eligibility', async () => {
      const fixture = await tenantContext.runUnscoped(async () => {
        const pops = await db.query("SELECT id FROM pops WHERE tenant_id=42 AND name IN ('Linked POP','Second POP') ORDER BY name");
        const [popId, wrongPop] = pops.rows.map(row => row.id);
        assert.ok(popId && wrongPop);
        const zones = await db.query("INSERT INTO zones (tenant_id,name,pop_id) VALUES (42,'Assignment target',$1),(42,'Other assignment zone',$1) RETURNING id", [popId]);
        const [zoneId, otherZone] = zones.rows.map(row => row.id);
        const areas = await db.query("INSERT INTO sub_zones (tenant_id,zone_id,name) VALUES (42,$1,'North'),(42,$1,'South'),(42,$2,'Elsewhere') RETURNING id", [zoneId, otherZone]);
        const [subId, otherSub, mismatchedSub] = areas.rows.map(row => row.id);
        const customers = [];
        for (const [i, tuple] of [
          [42, popId, zoneId, null, 'active'], [42, popId, null, null, 'active'],
          [42, wrongPop, null, null, 'active'], [42, popId, otherZone, null, 'active'],
          [42, popId, zoneId, otherSub, 'active'], [43, null, null, null, 'active'],
          [42, popId, zoneId, null, 'inactive']
        ].entries()) {
          const [tenant, pop, zone, sub, status] = tuple;
          const result = await db.query(`INSERT INTO customers (tenant_id,username,full_name,phone,connection_date,password,
            package_name,profile,monthly_bill,status,pop_id,zone_id,sub_zone_id)
            VALUES ($1,$2::text,$2::text,$3,CURRENT_DATE,'test','Basic','Basic',600,$4,$5,$6,$7) RETURNING id`,
            [tenant, 'subzone-assignment-' + i, '0170000270' + i, status, pop, zone, sub]);
          customers.push(Number(result.rows[0].id));
        }
        return { zoneId, subId, mismatchedSub, customers };
      });
      const { zoneId, subId, mismatchedSub, customers } = fixture;
      const base = 'zones/' + zoneId + '/sub-zones/' + subId;
      const snapshot = () => tenantContext.runUnscoped(async () => (await db.query(
        'SELECT id,tenant_id,zone_id,sub_zone_id,sub_zone,area_zone,pop_id,monthly_bill,status FROM customers WHERE id=ANY($1::bigint[]) ORDER BY id',
        [customers])).rows);
      const before = await snapshot();
      const list = await request(base + '/assignable-customers', 42);
      const eligible = new Set(list.customers.map(c => Number(c.id)));
      assert.ok(eligible.has(customers[0]) && eligible.has(customers[1]));
      assert.ok(customers.slice(2).every(id => !eligible.has(id)));
      await request(base + '/assignable-customers', 43, 404);
      await request('zones/' + zoneId + '/sub-zones/' + mismatchedSub + '/customers', 42, 404, 'POST', { customer_ids: [customers[0]] });
      for (const forbidden of customers.slice(2)) {
        await request(base + '/customers', 42, 409, 'POST', { customer_ids: [customers[0], forbidden] });
        assert.deepEqual(await snapshot(), before, 'invalid batch must roll back every assignment');
      }
      const response = await request(base + '/customers', 42, 200, 'POST', { customer_ids: customers.slice(0, 2) });
      assert.equal(response.assigned_count, 2);
      const after = await snapshot();
      for (let i = 0; i < 2; i++) {
        assert.equal(Number(after[i].zone_id), Number(zoneId));
        assert.equal(Number(after[i].sub_zone_id), Number(subId));
        assert.equal(after[i].sub_zone, 'North');
        assert.equal(after[i].area_zone, 'Assignment target');
        assert.equal(after[i].pop_id, before[i].pop_id);
        assert.equal(after[i].monthly_bill, before[i].monthly_bill);
        assert.equal(after[i].status, before[i].status);
      }
      assert.deepEqual(after.slice(2), before.slice(2));
    });
  });
});
