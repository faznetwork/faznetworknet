const fs = require("fs");
const path = require("path");
const db = require("../db");

// Startup cleanup: remove every `unmatched` (and dead `duplicate`) row from
// transactions BEFORE the schema is applied, so the narrowed status CHECK in
// db/schema.sql validates against a clean table. PR #310 narrowed the CHECK
// but the schema is applied as one all-or-nothing query: a single surviving
// `unmatched` row fails the ADD CONSTRAINT and rolls the whole schema
// application back, leaving the old CHECK (which admits 'unmatched') in
// place while the app boots anyway.
//
// Order matters — same as migrations/20261207_remove_unmatched_transactions.sql:
//   (1) migrate every claimable unmatched row INTO mfs_sms_inbox first, so a
//       TrxID + amount that could still be claimed survives as a raw-SMS row
//       (ON CONFLICT (trx_id) DO NOTHING — an SMS recorded by the webhook
//       already wins);
//   (2) delete `duplicate` rows;
//   (3) delete `unmatched` rows, guarded so a row linked to a voucher
//       payment or a reconciliation audit row is never removed.
// Verified rows ('processed', 'PAID'), in-flight rows ('processing'),
// admin cash rows and wallet ledger rows are never touched.
// Idempotent: a no-op once the rows are gone. Never fails the boot: any
// error is logged and the schema application still runs. Fail closed: if
// the migrate step fails, the deletes do not run, so no claimable TrxID
// is ever destroyed by a half-finished cleanup.
//
// The DELETEs live here and in the one-off migration file, never in
// db/schema.sql (test/unmatchedRemoval.test.js forbids DELETEs there:
// schema.sql is declarative re-run DDL, and a DELETE inside its single
// implicit transaction would roll back with everything else on failure).

// Same DDL as db/schema.sql — only used when the inbox table does not exist
// yet (a fresh database, or one that predates the inbox), so a claimable
// unmatched row is never deleted without somewhere to migrate to first.
const CREATE_INBOX_SQL = [
  "CREATE TABLE IF NOT EXISTS mfs_sms_inbox (",
  "  id BIGSERIAL PRIMARY KEY,",
  "  trx_id VARCHAR(100) NOT NULL UNIQUE,",
  "  channel VARCHAR(20),",
  "  sender_phone VARCHAR(40),",
  "  amount NUMERIC(12,2) NOT NULL,",
  "  reference_user VARCHAR(100),",
  "  service_type VARCHAR(20),",
  "  raw_sms TEXT,",
  "  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),",
  "  claimed_at TIMESTAMPTZ,",
  "  claimed_by VARCHAR(100),",
  "  claim_flow VARCHAR(40),",
  "  transaction_id BIGINT REFERENCES transactions(id) ON DELETE SET NULL",
  ");",
  "CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_phone_lookup",
  "  ON mfs_sms_inbox(channel, sender_phone, amount, received_at);",
  "CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_claimed",
  "  ON mfs_sms_inbox(claimed_at) WHERE claimed_at IS NULL;",
].join("\n");

const MIGRATE_UNMATCHED_SQL =
  "INSERT INTO mfs_sms_inbox(channel,trx_id,sender_phone,amount,reference_user,service_type,raw_sms,received_at) " +
  "SELECT channel,UPPER(TRIM(trx_id)),sender_phone,amount,reference_user,service_type,raw_sms,created_at " +
  "FROM transactions " +
  "WHERE LOWER(TRIM(status))='unmatched' " +
  "  AND trx_id IS NOT NULL AND TRIM(trx_id)<>'' " +
  "ON CONFLICT (trx_id) DO NOTHING";

const DELETE_DUPLICATES_SQL =
  "DELETE FROM transactions WHERE LOWER(TRIM(status))='duplicate'";

const DELETE_UNMATCHED_SQL =
  "DELETE FROM transactions " +
  "WHERE LOWER(TRIM(status))='unmatched' " +
  "  AND NOT EXISTS (SELECT 1 FROM hotspot_voucher_payments WHERE transaction_id = transactions.id) " +
  "  AND NOT EXISTS (SELECT 1 FROM payment_reconciliation_audit WHERE transaction_id = transactions.id)";

async function removeUnmatchedTransactions() {
  const result = { skipped: false, inboxCreated: false, migrated: 0, deletedDuplicates: 0, deletedUnmatched: 0 };
  try {
    // to_regclass returns NULL instead of erroring when a table does not
    // exist yet, so a fresh database (schema not applied) is a clean skip.
    const probe = await db.query(
      "SELECT to_regclass('public.transactions') AS transactions_table, to_regclass('public.mfs_sms_inbox') AS inbox_table"
    );
    const hasTransactions = Boolean(probe.rows[0] && probe.rows[0].transactions_table);
    const hasInbox = Boolean(probe.rows[0] && probe.rows[0].inbox_table);
    if (!hasTransactions) {
      console.log("[Database] Unmatched-transaction cleanup skipped: transactions table does not exist yet.");
      return { ...result, skipped: true };
    }
    if (!hasInbox) {
      await db.query(CREATE_INBOX_SQL);
      result.inboxCreated = true;
    }
    const migrated = await db.query(MIGRATE_UNMATCHED_SQL);
    result.migrated = Number(migrated.rowCount || 0);
    const deletedDuplicates = await db.query(DELETE_DUPLICATES_SQL);
    result.deletedDuplicates = Number(deletedDuplicates.rowCount || 0);
    const deletedUnmatched = await db.query(DELETE_UNMATCHED_SQL);
    result.deletedUnmatched = Number(deletedUnmatched.rowCount || 0);
    if (result.migrated || result.deletedDuplicates || result.deletedUnmatched) {
      console.log(
        "[Database] Unmatched-transaction cleanup: migrated " + result.migrated +
        " claimable row(s) to mfs_sms_inbox, deleted " + result.deletedDuplicates +
        " duplicate row(s) and " + result.deletedUnmatched + " unmatched row(s)."
      );
    } else {
      console.log("[Database] Unmatched-transaction cleanup: no unmatched or duplicate rows found.");
    }
    return result;
  } catch (error) {
    // Never fail the boot on cleanup: log and let the schema application
    // run (it will still fail closed on the narrowed CHECK if unmatched
    // rows survive, exactly as before — the manual migration script
    // remains the fallback for that case).
    console.warn("[Database] Unmatched-transaction cleanup stopped early after an error; the migrate step runs before any delete, so no claimable TrxID was destroyed — rerun the one-off migration if unmatched rows remain:", error.message);
    return { ...result, skipped: true, error: error.message };
  }
}

// Startup sync: make sure the 13 OLT columns exist on network_devices
// BEFORE the schema is applied, so the OLT Management page never fails
// with `column "protocol" does not exist`.
//
// Why this exists (PR #313 follow-up): db/schema.sql is applied as ONE
// all-or-nothing query in initializeDatabase() below. Any earlier statement
// in that 1,288-line file that fails against live data (a narrowed CHECK,
// a duplicate unique index, ...) aborts the whole file and rolls ALL of
// it back — including the `protocol` ALTER at schema.sql:855. The app then
// boots anyway (server.js catches the failure), and the first SELECT that
// touches network_devices.protocol throws 42703 on the live site.
//
// This sync runs the same 13 ALTERs as individual queries, each far under
// the pool's 5s statement timeout, so each succeeds even if the schema
// application later fails. The definitions below are copied verbatim from
// db/schema.sql:825-867 so the sync and the schema agree; keep them in
// sync if schema.sql ever changes these columns.
//
// Order in initializeDatabase(): cleanup -> sync -> schema. Safe on a
// fresh database (to_regclass probe: table missing means a clean skip, so
// the CREATE TABLE in schema.sql still runs first) and a no-op once the
// columns exist (IF NOT EXISTS, plus a pre-probe so already-synced
// databases issue no ALTER at all). Never fails the boot: any error is
// logged and the schema application still runs.
const OLT_DEVICE_COLUMN_ALTERS = [
  { name: "management_port", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS management_port INTEGER CHECK (management_port IS NULL OR management_port BETWEEN 1 AND 65535)" },
  { name: "management_username", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS management_username VARCHAR(160)" },
  { name: "encrypted_management_password", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS encrypted_management_password TEXT" },
  { name: "connection_mode", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS connection_mode VARCHAR(20) NOT NULL DEFAULT 'direct' CHECK (connection_mode IN ('direct', 'via_mikrotik'))" },
  { name: "protocol", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS protocol VARCHAR(20) NOT NULL DEFAULT 'snmp' CHECK (protocol IN ('snmp', 'telnet', 'ssh', 'web-https', 'web-http'))" },
  { name: "snmp_version", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS snmp_version VARCHAR(10) NOT NULL DEFAULT 'v2c' CHECK (snmp_version IN ('v2c', 'v3'))" },
  { name: "snmp_port", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS snmp_port INTEGER CHECK (snmp_port IS NULL OR snmp_port BETWEEN 1 AND 65535)" },
  { name: "snmp_community_encrypted", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS snmp_community_encrypted TEXT" },
  { name: "technology", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS technology VARCHAR(10) CHECK (technology IN ('epon', 'gpon'))" },
  { name: "oid_overrides", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS oid_overrides JSONB NOT NULL DEFAULT '{}'::jsonb" },
  { name: "last_test_at", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS last_test_at TIMESTAMPTZ" },
  { name: "last_test_status", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS last_test_status VARCHAR(40)" },
  { name: "last_test_message", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS last_test_message TEXT" },
  { name: "tenant_id", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1" },
  { name: "pop_id", sql: "ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS pop_id BIGINT NULL" },
];

async function syncOltDeviceColumns() {
  const result = { skipped: false, added: [], alreadyPresent: [], error: null };
  try {
    // to_regclass returns NULL instead of erroring when a table does not
    // exist yet, so a fresh database (schema not applied) is a clean skip.
    const probe = await db.query(
      "SELECT to_regclass('public.network_devices') AS network_devices_table"
    );
    if (!probe.rows[0] || !probe.rows[0].network_devices_table) {
      console.log("[Database] OLT device column sync skipped: network_devices table does not exist yet.");
      return { ...result, skipped: true };
    }
    let existing = null;
    try {
      const columns = await db.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'network_devices'"
      );
      existing = new Set((columns.rows || []).map((row) => row.column_name));
    } catch (probeError) {
      // Column probe failed (e.g. permissions): fall through and run all
      // 13 ALTERs — IF NOT EXISTS makes each one harmless when the column
      // already exists.
      console.warn("[Database] OLT device column sync could not list existing columns, adding all OLT columns if missing:", probeError.message);
    }
    const missing = existing
      ? OLT_DEVICE_COLUMN_ALTERS.filter((column) => !existing.has(column.name))
      : OLT_DEVICE_COLUMN_ALTERS;
    result.alreadyPresent = OLT_DEVICE_COLUMN_ALTERS
      .filter((column) => existing && existing.has(column.name))
      .map((column) => column.name);
    const failures = [];
    for (const column of missing) {
      try {
        await db.query(column.sql);
        result.added.push(column.name);
      } catch (alterError) {
        // One column failing must not stop the rest (or the boot): record
        // it and continue with the remaining columns.
        failures.push(column.name + ": " + alterError.message);
      }
    }
    if (failures.length) {
      result.error = failures.join("; ");
      console.warn("[Database] OLT device column sync added " + result.added.length + " column(s) (" + (result.added.join(", ") || "none") + ") but failed on " + failures.length + ": " + result.error);
    } else if (result.added.length) {
      console.log("[Database] OLT device column sync added " + result.added.length + " column(s) to network_devices: " + result.added.join(", ") + ".");
    } else {
      console.log("[Database] OLT device column sync: network_devices already has all 13 OLT columns.");
    }
    if (existing && existing.has("tenant_id")) {
      await db.query("CREATE INDEX IF NOT EXISTS idx_network_devices_tenant_router ON network_devices (tenant_id, router_id)").catch(() => {});
      await db.query("CREATE INDEX IF NOT EXISTS idx_network_devices_tenant_pop ON network_devices (tenant_id, pop_id)").catch(() => {});
    }
    return result;
  } catch (error) {
    // Never fail the boot on the sync: log and let the schema application
    // still run (the manual PR #313 migration script remains the fallback).
    console.warn("[Database] OLT device column sync stopped early after an error; the schema application still runs — rerun the one-off OLT migration if OLT columns are still missing:", error.message);
    return { ...result, skipped: true, error: error.message };
  }
}

const OLT_INVENTORY_COLUMN_ALTERS = [
  { name: "optical_observed_at", sql: "ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS optical_observed_at TIMESTAMPTZ" },
  { name: "learned_macs_observed_at", sql: "ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS learned_macs_observed_at TIMESTAMPTZ" },
  { name: "splitter_label", sql: "ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS splitter_label VARCHAR(120)" },
  { name: "offline_reason", sql: "ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS offline_reason VARCHAR(32)" },
  { name: "description", sql: "ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS description TEXT" },
  { name: "vlan_id", sql: "ALTER TABLE olt_onu_inventory ADD COLUMN IF NOT EXISTS vlan_id INTEGER" }
];

async function syncOltInventoryColumns() {
  const result = { skipped: false, added: [], error: null };
  try {
    const probe = await db.query(
      "SELECT to_regclass('public.olt_onu_inventory') AS inventory_table"
    );
    if (!probe.rows[0] || !probe.rows[0].inventory_table) {
      return { ...result, skipped: true };
    }
    for (const column of OLT_INVENTORY_COLUMN_ALTERS) {
      try {
        await db.query(column.sql);
        result.added.push(column.name);
      } catch (alterError) {
        result.error = (result.error ? result.error + "; " : "") + column.name + ": " + alterError.message;
      }
    }
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncHotspotUsageTables() {
  const result = { skipped: false, created: false, error: null };
  try {
    const probe = await db.query("SELECT to_regclass('public.hotspot_vouchers') AS vouchers_table");
    if (!probe.rows[0] || !probe.rows[0].vouchers_table) {
      return { ...result, skipped: true };
    }
    await db.query(`
      CREATE TABLE IF NOT EXISTS hotspot_usage_daily (
        voucher_id BIGINT NOT NULL REFERENCES hotspot_vouchers(id) ON DELETE CASCADE,
        usage_date DATE NOT NULL,
        download_bytes BIGINT NOT NULL DEFAULT 0 CHECK (download_bytes >= 0),
        upload_bytes BIGINT NOT NULL DEFAULT 0 CHECK (upload_bytes >= 0),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (voucher_id, usage_date)
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_hotspot_usage_daily_date ON hotspot_usage_daily(usage_date DESC)");
    await db.query(`
      CREATE TABLE IF NOT EXISTS hotspot_usage_counters (
        voucher_id BIGINT PRIMARY KEY REFERENCES hotspot_vouchers(id) ON DELETE CASCADE,
        username VARCHAR(100) NOT NULL,
        download_bytes BIGINT NOT NULL DEFAULT 0,
        upload_bytes BIGINT NOT NULL DEFAULT 0,
        active_session_id VARCHAR(80),
        active_download_bytes BIGINT NOT NULL DEFAULT 0,
        active_upload_bytes BIGINT NOT NULL DEFAULT 0,
        uptime VARCHAR(80),
        sampled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    result.created = true;
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncVpnChrTables() {
  const result = { skipped: false, created: false, error: null };
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS vpn_chr_config (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(120) NOT NULL DEFAULT 'Primary CHR Hub',
        public_host VARCHAR(255),
        api_port INTEGER NOT NULL DEFAULT 8728 CHECK (api_port BETWEEN 1 AND 65535),
        api_username VARCHAR(120),
        encrypted_api_password TEXT,
        use_tls BOOLEAN NOT NULL DEFAULT FALSE,
        sstp_port INTEGER NOT NULL DEFAULT 443 CHECK (sstp_port BETWEEN 1 AND 65535),
        ip_pool_name VARCHAR(100) NOT NULL DEFAULT 'vpn-sstp-pool',
        ip_pool_cidr VARCHAR(64) NOT NULL DEFAULT '10.99.0.0/24',
        pool_start_ip VARCHAR(45) NOT NULL DEFAULT '10.99.0.10',
        pool_end_ip VARCHAR(45) NOT NULL DEFAULT '10.99.0.250',
        local_address VARCHAR(45) NOT NULL DEFAULT '10.99.0.1',
        ppp_profile_name VARCHAR(100) NOT NULL DEFAULT 'vpn-sstp-profile',
        certificate_name VARCHAR(120) NOT NULL DEFAULT 'sstp-server-cert',
        port_forward_start INTEGER NOT NULL DEFAULT 10000 CHECK (port_forward_start BETWEEN 1024 AND 65000),
        status VARCHAR(30) NOT NULL DEFAULT 'pending_chr'
          CHECK (status IN ('not_configured', 'pending_chr', 'ready', 'connected', 'error')),
        last_checked_at TIMESTAMPTZ,
        last_error TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE TABLE IF NOT EXISTS vpn_clients (
        id BIGSERIAL PRIMARY KEY,
        chr_config_id BIGINT NOT NULL REFERENCES vpn_chr_config(id) ON DELETE CASCADE,
        tenant_id BIGINT,
        reseller_id BIGINT,
        label VARCHAR(160) NOT NULL,
        sstp_username VARCHAR(100) NOT NULL,
        encrypted_sstp_password TEXT NOT NULL,
        static_ip VARCHAR(45) NOT NULL,
        validity_days INTEGER NOT NULL DEFAULT 30 CHECK (validity_days BETWEEN 1 AND 3650),
        activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL,
        auto_suspend BOOLEAN NOT NULL DEFAULT TRUE,
        status VARCHAR(30) NOT NULL DEFAULT 'pending_chr'
          CHECK (status IN ('pending_chr', 'provisioned', 'online', 'offline', 'expired', 'suspended')),
        chr_secret_id VARCHAR(80),
        notes TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (chr_config_id, sstp_username),
        UNIQUE (chr_config_id, static_ip)
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_vpn_clients_chr_status ON vpn_clients(chr_config_id, status)");
    await db.query("CREATE INDEX IF NOT EXISTS idx_vpn_clients_expires_at ON vpn_clients(expires_at) WHERE auto_suspend = TRUE");
    await db.query(`
      CREATE TABLE IF NOT EXISTS vpn_port_forwards (
        id BIGSERIAL PRIMARY KEY,
        chr_config_id BIGINT NOT NULL REFERENCES vpn_chr_config(id) ON DELETE CASCADE,
        vpn_client_id BIGINT NOT NULL REFERENCES vpn_clients(id) ON DELETE CASCADE,
        purpose VARCHAR(30) NOT NULL DEFAULT 'custom'
          CHECK (purpose IN ('api', 'olt', 'winbox', 'custom')),
        public_port INTEGER NOT NULL CHECK (public_port BETWEEN 1 AND 65535),
        target_ip VARCHAR(45) NOT NULL,
        target_port INTEGER NOT NULL CHECK (target_port BETWEEN 1 AND 65535),
        protocol VARCHAR(10) NOT NULL DEFAULT 'tcp' CHECK (protocol IN ('tcp', 'udp')),
        comment VARCHAR(255),
        chr_nat_rule_id VARCHAR(80),
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        status VARCHAR(30) NOT NULL DEFAULT 'pending_chr'
          CHECK (status IN ('pending_chr', 'provisioned', 'disabled')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (chr_config_id, public_port, protocol)
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_vpn_port_forwards_client ON vpn_port_forwards(vpn_client_id)");
    const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
    const migration = schema.match(/-- BEGIN hybrid VPN migration[\s\S]*?-- END hybrid VPN migration/);
    if (!migration) throw new Error('Missing hybrid VPN migration');
    await db.query(migration[0]);
    result.created = true;
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncRateLimitsAndIndexes() {
  const result = { created: [], skipped: false, error: null };
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS rate_limits (
        key VARCHAR(255) PRIMARY KEY,
        window_started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        request_count INTEGER NOT NULL DEFAULT 1,
        expires_at TIMESTAMPTZ NOT NULL
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_rate_limits_expires_at ON rate_limits(expires_at)");
    result.created.push("rate_limits");

    const customersProbe = await db.query("SELECT to_regclass('public.customers') AS t");
    if (customersProbe.rows[0]?.t) {
      const customerIndexes = [
        { name: "idx_customers_username_lower", sql: "CREATE INDEX IF NOT EXISTS idx_customers_username_lower ON customers(LOWER(username))" },
        { name: "idx_customers_onu_mac", sql: "CREATE INDEX IF NOT EXISTS idx_customers_onu_mac ON customers(LOWER(onu_mac)) WHERE onu_mac IS NOT NULL" },
        { name: "idx_customers_router_mac", sql: "CREATE INDEX IF NOT EXISTS idx_customers_router_mac ON customers(LOWER(router_mac)) WHERE router_mac IS NOT NULL" }
      ];
      for (const idx of customerIndexes) {
        try {
          await db.query(idx.sql);
          result.created.push(idx.name);
        } catch (idxErr) {
          result.error = (result.error ? result.error + "; " : "") + idx.name + ": " + idxErr.message;
        }
      }
    }

    const oltProbe = await db.query("SELECT to_regclass('public.olt_onu_inventory') AS t");
    if (oltProbe.rows[0]?.t) {
      try {
        await db.query("CREATE INDEX IF NOT EXISTS idx_olt_onu_inventory_device_pon ON olt_onu_inventory(olt_device_id, pon_port)");
        result.created.push("idx_olt_onu_inventory_device_pon");
      } catch (idxErr) {
        result.error = (result.error ? result.error + "; " : "") + "idx_olt_onu_inventory_device_pon: " + idxErr.message;
      }
      // If a deployment has a customer_id column on olt_onu_inventory, index it too.
      const colProbe = await db.query(
        "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='olt_onu_inventory' AND column_name='customer_id' LIMIT 1"
      );
      if (colProbe.rows?.length) {
        try {
          await db.query("CREATE INDEX IF NOT EXISTS idx_olt_onu_inventory_customer_id ON olt_onu_inventory(customer_id) WHERE customer_id IS NOT NULL");
          result.created.push("idx_olt_onu_inventory_customer_id");
        } catch (idxErr) {
          result.error = (result.error ? result.error + "; " : "") + "idx_olt_onu_inventory_customer_id: " + idxErr.message;
        }
      }
    }
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncOltSignalHistoryTable() {
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS olt_onu_signal_history (
        id BIGSERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL DEFAULT 1,
        device_id BIGINT NOT NULL REFERENCES network_devices(id) ON DELETE CASCADE,
        onu_id VARCHAR(160) NOT NULL,
        rx_dbm NUMERIC(6,2),
        tx_dbm NUMERIC(6,2),
        status VARCHAR(24) NOT NULL DEFAULT 'unknown',
        offline_reason VARCHAR(32),
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_olt_signal_history_lookup
        ON olt_onu_signal_history (tenant_id, device_id, onu_id, recorded_at DESC);
    `);
  } catch (err) {
    console.warn("[Database] olt_onu_signal_history sync skipped:", err.message);
  }
}

async function syncOltOutageTable() {
  const result = { created: false, skipped: false, error: null };
  try {
    const probe = await db.query("SELECT to_regclass('public.network_devices') AS t");
    if (!probe.rows[0]?.t) return { ...result, skipped: true };
    await db.query(`
      CREATE TABLE IF NOT EXISTS olt_outage_events (
        id BIGSERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL DEFAULT 1,
        olt_device_id BIGINT NOT NULL REFERENCES network_devices(id) ON DELETE CASCADE,
        scope_type VARCHAR(20) NOT NULL CHECK (scope_type IN ('pon', 'splitter')),
        scope_key VARCHAR(160) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
        offline_count INTEGER NOT NULL DEFAULT 0,
        total_count INTEGER NOT NULL DEFAULT 0,
        affected_customers_summary TEXT,
        last_alerted_at TIMESTAMPTZ,
        resolved_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_olt_outage_events_active ON olt_outage_events (olt_device_id, scope_type, scope_key) WHERE status = 'active'");
    await db.query("CREATE INDEX IF NOT EXISTS idx_olt_outage_events_created ON olt_outage_events (created_at DESC)");
    await db.query("CREATE INDEX IF NOT EXISTS idx_olt_outage_events_tenant_id ON olt_outage_events (tenant_id)");
    result.created = true;
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncIpdrTable() {
  const result = { created: false, skipped: false, error: null };
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS ipdr_session_logs (
        id BIGSERIAL PRIMARY KEY,
        service_type VARCHAR(20) NOT NULL CHECK (service_type IN ('pppoe', 'hotspot')),
        username VARCHAR(120) NOT NULL,
        customer_id BIGINT,
        router_device_id BIGINT,
        nas_ip VARCHAR(64),
        framed_ip VARCHAR(64),
        calling_station_id VARCHAR(64),
        router_session_id VARCHAR(100),
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ended_at TIMESTAMPTZ,
        status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
        rx_bytes BIGINT NOT NULL DEFAULT 0 CHECK (rx_bytes >= 0),
        tx_bytes BIGINT NOT NULL DEFAULT 0 CHECK (tx_bytes >= 0),
        total_bytes BIGINT NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_ipdr_username_started ON ipdr_session_logs (LOWER(username), started_at DESC)");
    await db.query("CREATE INDEX IF NOT EXISTS idx_ipdr_framed_ip_started ON ipdr_session_logs (framed_ip, started_at DESC) WHERE framed_ip IS NOT NULL");
    await db.query("CREATE INDEX IF NOT EXISTS idx_ipdr_calling_station_started ON ipdr_session_logs (calling_station_id, started_at DESC) WHERE calling_station_id IS NOT NULL");
    await db.query("CREATE INDEX IF NOT EXISTS idx_ipdr_status_last_seen ON ipdr_session_logs (status, last_seen_at DESC)");
    await db.query("CREATE INDEX IF NOT EXISTS idx_ipdr_started_at ON ipdr_session_logs (started_at DESC)");
    result.created = true;
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncRouterBackupAndHandoverTables() {
  const result = { created: [], skipped: false, error: null };
  try {
    const routerProbe = await db.query("SELECT to_regclass('public.router_devices') AS t");
    if (routerProbe.rows[0]?.t) {
      await db.query(`
        CREATE TABLE IF NOT EXISTS router_config_backups (
          id BIGSERIAL PRIMARY KEY,
          router_device_id BIGINT NOT NULL REFERENCES router_devices(id) ON DELETE CASCADE,
          router_name VARCHAR(160) NOT NULL,
          backup_type VARCHAR(20) NOT NULL DEFAULT 'manual' CHECK (backup_type IN ('scheduled', 'manual')),
          format VARCHAR(20) NOT NULL DEFAULT 'rsc',
          size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
          sha256_hash VARCHAR(64),
          encrypted_content TEXT,
          status VARCHAR(20) NOT NULL DEFAULT 'success' CHECK (status IN ('success', 'failed')),
          error_message TEXT,
          created_by VARCHAR(120),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await db.query("CREATE INDEX IF NOT EXISTS idx_router_config_backups_device_created ON router_config_backups (router_device_id, created_at DESC)");
      result.created.push("router_config_backups");
    }

    await db.query(`
      CREATE TABLE IF NOT EXISTS staff_cash_handovers (
        id BIGSERIAL PRIMARY KEY,
        staff_user_id BIGINT,
        staff_name VARCHAR(160) NOT NULL,
        amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
        handover_date DATE NOT NULL DEFAULT CURRENT_DATE,
        payment_method VARCHAR(20) NOT NULL DEFAULT 'cash' CHECK (payment_method IN ('cash', 'bank', 'mfs')),
        reference_note TEXT,
        status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified')),
        verified_by VARCHAR(120),
        verified_at TIMESTAMPTZ,
        created_by VARCHAR(120),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_staff_cash_handovers_staff_date ON staff_cash_handovers (staff_user_id, handover_date DESC)");
    await db.query("CREATE INDEX IF NOT EXISTS idx_staff_cash_handovers_status_created ON staff_cash_handovers (status, created_at DESC)");
    result.created.push("staff_cash_handovers");
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncInventoryAndDispatchSchema() {
  const result = { created: [], skipped: false, error: null };
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS inventory_items (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(160) NOT NULL,
        category VARCHAR(30) NOT NULL DEFAULT 'accessory' CHECK (category IN ('onu', 'router', 'splitter', 'cable', 'accessory')),
        sku_or_model VARCHAR(120),
        unit VARCHAR(20) NOT NULL DEFAULT 'pcs' CHECK (unit IN ('pcs', 'meters', 'boxes')),
        quantity_in_stock NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (quantity_in_stock >= 0),
        low_stock_threshold NUMERIC(12,2) NOT NULL DEFAULT 5 CHECK (low_stock_threshold >= 0),
        unit_cost NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_inventory_items_category ON inventory_items (category)");
    await db.query(`
      CREATE TABLE IF NOT EXISTS inventory_movements (
        id BIGSERIAL PRIMARY KEY,
        item_id BIGINT NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
        movement_type VARCHAR(30) NOT NULL CHECK (movement_type IN ('stock_in', 'assign_customer', 'issue_tech', 'return', 'damaged')),
        quantity NUMERIC(12,2) NOT NULL CHECK (quantity > 0),
        serial_or_mac VARCHAR(120),
        customer_id BIGINT,
        technician_id BIGINT,
        ownership_type VARCHAR(30) NOT NULL DEFAULT 'internal' CHECK (ownership_type IN ('sold', 'company_asset', 'internal')),
        note TEXT,
        created_by VARCHAR(120),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_inventory_movements_item_created ON inventory_movements (item_id, created_at DESC)");
    result.created.push("inventory_items", "inventory_movements");

    for (const tbl of ["support_tickets", "connection_requests"]) {
      const probe = await db.query("SELECT to_regclass($1) AS t", ["public." + tbl]);
      if (!probe.rows[0]?.t) continue;
      const alters = [
        tbl === "connection_requests" ? "ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS assigned_to_user_id BIGINT" : null,
        `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS assigned_staff_name VARCHAR(160)`,
        `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS dispatch_status VARCHAR(30) NOT NULL DEFAULT 'pending'`,
        `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ`,
        `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ`,
        `ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS completion_note TEXT`
      ].filter(Boolean);
      for (const sql of alters) {
        try { await db.query(sql); } catch (_) {}
      }
      result.created.push(tbl + "_dispatch");
    }
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncReferralSchema() {
  const result = { created: [], skipped: false, error: null };
  try {
    const custProbe = await db.query("SELECT to_regclass('public.customers') AS t");
    if (custProbe.rows[0]?.t) {
      await db.query("ALTER TABLE customers ADD COLUMN IF NOT EXISTS referral_code VARCHAR(32)");
      await db.query("ALTER TABLE customers ADD COLUMN IF NOT EXISTS referred_by_customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL");
      await db.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_referral_code ON customers (UPPER(referral_code)) WHERE referral_code IS NOT NULL");
      await db.query(`
        CREATE TABLE IF NOT EXISTS customer_referrals (
          id BIGSERIAL PRIMARY KEY,
          referrer_customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
          referred_customer_id BIGINT NOT NULL UNIQUE REFERENCES customers(id) ON DELETE CASCADE,
          referral_code VARCHAR(32) NOT NULL,
          bonus_amount NUMERIC(12,2) NOT NULL DEFAULT 200 CHECK (bonus_amount >= 0),
          status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'credited', 'cancelled')),
          credited_transaction_id BIGINT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          credited_at TIMESTAMPTZ,
          CHECK (referrer_customer_id <> referred_customer_id)
        )
      `);
      await db.query("CREATE INDEX IF NOT EXISTS idx_customer_referrals_referrer ON customer_referrals (referrer_customer_id, created_at DESC)");
      result.created.push("customer_referrals");
    }
    const reqProbe = await db.query("SELECT to_regclass('public.connection_requests') AS t");
    if (reqProbe.rows[0]?.t) {
      await db.query("ALTER TABLE connection_requests ADD COLUMN IF NOT EXISTS referral_code_used VARCHAR(32)");
    }
    const walletProbe = await db.query("SELECT to_regclass('public.customer_wallet_transactions') AS t");
    if (walletProbe.rows[0]?.t) {
      try {
        await db.query("ALTER TABLE customer_wallet_transactions DROP CONSTRAINT IF EXISTS customer_wallet_transactions_type_check");
        await db.query("ALTER TABLE customer_wallet_transactions ADD CONSTRAINT customer_wallet_transactions_type_check CHECK (type IN ('topup', 'renewal_debit', 'admin_credit', 'admin_debit', 'refund', 'referral_bonus'))");
      } catch (_) {}
    }
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncPgwSchema() {
  const result = { created: [], skipped: false, error: null };
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS pgw_checkout_sessions (
        id BIGSERIAL PRIMARY KEY,
        tran_id VARCHAR(100) NOT NULL UNIQUE,
        provider VARCHAR(32) NOT NULL CHECK (provider IN ('bkash_tokenized', 'sslcommerz', 'aamarpay')),
        purpose VARCHAR(32) NOT NULL CHECK (purpose IN ('bill_payment', 'wallet_topup', 'hotspot_voucher')),
        customer_id BIGINT,
        package_id VARCHAR(120),
        mac_address VARCHAR(80),
        amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
        currency VARCHAR(10) NOT NULL DEFAULT 'BDT',
        status VARCHAR(20) NOT NULL DEFAULT 'initiated' CHECK (status IN ('initiated', 'pending', 'completed', 'failed', 'cancelled')),
        gateway_payment_id VARCHAR(160),
        gateway_trx_id VARCHAR(160),
        gateway_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        credited_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_pgw_checkout_sessions_status_created ON pgw_checkout_sessions (status, created_at DESC)");
    await db.query("CREATE INDEX IF NOT EXISTS idx_pgw_checkout_sessions_customer ON pgw_checkout_sessions (customer_id) WHERE customer_id IS NOT NULL");
    result.created.push("pgw_checkout_sessions");

    const txProbe = await db.query("SELECT to_regclass('public.transactions') AS t");
    if (txProbe.rows[0]?.t) {
      try {
        await db.query("ALTER TABLE transactions DROP CONSTRAINT IF EXISTS transactions_channel_check");
        await db.query("ALTER TABLE transactions ADD CONSTRAINT transactions_channel_check CHECK(channel IN ('bkash','nagad','rocket','upay','cash','sslcommerz','aamarpay'))");
      } catch (_) {}
    }
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncMultiTenantSchema() {
  const result = { created: [], altered: [], skipped: false, error: null };
  try {
    await db.query(`
      CREATE TABLE IF NOT EXISTS tenants (
        id SERIAL PRIMARY KEY,
        slug VARCHAR(80) NOT NULL UNIQUE,
        name VARCHAR(160) NOT NULL,
        owner_email VARCHAR(254) NOT NULL,
        subdomain VARCHAR(120) UNIQUE,
        custom_domain VARCHAR(255) UNIQUE,
        is_root BOOLEAN NOT NULL DEFAULT FALSE,
        status VARCHAR(24) NOT NULL DEFAULT 'pending_invite'
          CHECK (status IN ('pending_invite', 'active', 'trial', 'suspended')),
        plan_name VARCHAR(80) NOT NULL DEFAULT 'Standard',
        monthly_fee NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (monthly_fee >= 0),
        max_customers INTEGER NOT NULL DEFAULT 500 CHECK (max_customers >= 1),
        max_routers INTEGER NOT NULL DEFAULT 5 CHECK (max_routers >= 1),
        vpn_client_id BIGINT,
        expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '30 days'),
        expiry_warned_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_tenants_status_expires ON tenants (status, expires_at)");
    await db.query("CREATE INDEX IF NOT EXISTS idx_tenants_subdomain_lower ON tenants (LOWER(subdomain)) WHERE subdomain IS NOT NULL");
    await db.query("CREATE INDEX IF NOT EXISTS idx_tenants_custom_domain_lower ON tenants (LOWER(custom_domain)) WHERE custom_domain IS NOT NULL");
    await db.query(`
      INSERT INTO tenants (id, slug, name, owner_email, subdomain, is_root, status, plan_name, monthly_fee, max_customers, max_routers, expires_at)
      VALUES (1, 'default', 'FAZ NETWORK', 'admin@faznetwork.local', NULL, TRUE, 'active', 'Root Enterprise', 0, 1000000, 1000, '2099-12-31T23:59:59Z')
      ON CONFLICT (id) DO NOTHING
    `);
    await db.query("SELECT setval(pg_get_serial_sequence('tenants', 'id'), GREATEST((SELECT COALESCE(MAX(id), 1) FROM tenants), 1), TRUE)");
    result.created.push("tenants");

    await db.query(`
      CREATE TABLE IF NOT EXISTS tenant_invitations (
        id BIGSERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        email VARCHAR(254) NOT NULL,
        token_hash CHAR(64) NOT NULL UNIQUE,
        expires_at TIMESTAMPTZ NOT NULL,
        accepted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_tenant_invitations_tenant ON tenant_invitations (tenant_id, created_at DESC)");
    result.created.push("tenant_invitations");

    await db.query(`
      CREATE TABLE IF NOT EXISTS tenant_subscription_payments (
        id BIGSERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
        days_added INTEGER NOT NULL DEFAULT 30 CHECK (days_added >= 1),
        note TEXT,
        created_by_user_id BIGINT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_tenant_sub_payments_tenant ON tenant_subscription_payments (tenant_id, created_at DESC)");
    result.created.push("tenant_subscription_payments");

    await db.query(`
      CREATE TABLE IF NOT EXISTS tenant_settings (
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        key VARCHAR(150) NOT NULL,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (tenant_id, key)
      )
    `);
    result.created.push("tenant_settings");

    const tenantTables = [
      "admin_users",
      "customers",
      "packages",
      "router_devices",
      "network_devices",
      "transactions",
      "resellers",
      "pops",
      "connection_requests",
      "support_tickets",
      "inventory_items",
      "ipdr_session_logs",
      "pgw_checkout_sessions",
      "staff_cash_handovers",
      "hotspot_portal_settings"
    ];
    for (const tbl of tenantTables) {
      const probe = await db.query("SELECT to_regclass($1) AS t", [`public.${tbl}`]);
      if (probe.rows[0]?.t) {
        await db.query(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1`);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_${tbl}_tenant_id ON ${tbl} (tenant_id)`);
        result.altered.push(tbl);
      }
    }

    await db.query(`
      CREATE TABLE IF NOT EXISTS saas_plans (
        id SERIAL PRIMARY KEY,
        slug VARCHAR(64) NOT NULL UNIQUE,
        name VARCHAR(120) NOT NULL,
        name_bn VARCHAR(120),
        min_customers INTEGER NOT NULL DEFAULT 0 CHECK (min_customers >= 0),
        max_customers INTEGER CHECK (max_customers IS NULL OR max_customers >= 1),
        max_routers INTEGER NOT NULL DEFAULT 5 CHECK (max_routers >= 1),
        monthly_price NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (monthly_price >= 0),
        validity_days INTEGER NOT NULL DEFAULT 30 CHECK (validity_days >= 1),
        is_trial BOOLEAN NOT NULL DEFAULT FALSE,
        is_custom BOOLEAN NOT NULL DEFAULT FALSE,
        features_json JSONB NOT NULL DEFAULT '[]'::jsonb,
        sort_order INTEGER NOT NULL DEFAULT 0,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_saas_plans_active_sort ON saas_plans (is_active, sort_order ASC, id ASC)");
    result.created.push("saas_plans");

    // Idempotently ensure canonical 7-day trial + zero-gap paid tiers exist without overwriting owner edits.
    const defaultFeatures = JSON.stringify([
      "PPPoE & Hotspot Billing",
      "MikroTik Auto Sync",
      "OLT & ONT Management",
      "Fiber Topology & Network Diagram",
      "Reseller / POP Portal",
      "Customer Self-Care PWA & Referral",
      "WhatsApp, SMS & Resend Email Alerts"
    ]);
    const defaultPlans = [
      ["trial-7d", "7-Day Free Trial", "৭ দিনের ফ্রি ট্রায়াল", 1, 10, 1, 0, 7, true, false, defaultFeatures, 10],
      ["tier-1-100", "1–100 Customers", "১–১০০ গ্রাহক", 1, 100, 3, 500, 30, false, false, defaultFeatures, 20],
      ["tier-101-300", "101–300 Customers", "১০১–৩০০ গ্রাহক", 101, 300, 6, 1000, 30, false, false, defaultFeatures, 30],
      ["tier-301-500", "301–500 Customers", "৩০১–৫০০ গ্রাহক", 301, 500, 10, 1500, 30, false, false, defaultFeatures, 40],
      ["tier-501-800", "501–800 Customers", "৫০১–৮০০ গ্রাহক", 501, 800, 15, 2000, 30, false, false, defaultFeatures, 50],
      ["tier-801-1200", "801–1200 Customers", "৮০১–১২০০ গ্রাহক", 801, 1200, 25, 3000, 30, false, false, defaultFeatures, 60],
      ["custom-package", "Custom Enterprise", "কাস্টম এন্টারপ্রাইজ", 1201, 100000, 50, 0, 30, false, true, defaultFeatures, 70]
    ];
    for (const p of defaultPlans) {
      await db.query(
        `INSERT INTO saas_plans
           (slug, name, name_bn, min_customers, max_customers, max_routers, monthly_price, validity_days, is_trial, is_custom, features_json, sort_order, is_active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,TRUE)
         ON CONFLICT (slug) DO NOTHING`,
        p
      );
    }
    await db.query("UPDATE saas_plans SET is_active = FALSE, updated_at = NOW() WHERE is_trial = TRUE AND slug <> 'trial-7d' AND is_active = TRUE");
    await db.query(
      "UPDATE saas_plans SET is_active = FALSE, updated_at = NOW() WHERE slug = ANY($1::text[]) AND is_active = TRUE",
      [["tier-20-120", "tier-120-220", "tier-220-350", "tier-350-500", "tier-501-600", "tier-700-800"]]
    );

    await db.query("ALTER TABLE tenants ADD COLUMN IF NOT EXISTS plan_id INTEGER REFERENCES saas_plans(id) ON DELETE SET NULL");
    await db.query("CREATE INDEX IF NOT EXISTS idx_tenants_plan_id ON tenants (plan_id)");

    await db.query(`
      CREATE TABLE IF NOT EXISTS saas_signup_requests (
        id BIGSERIAL PRIMARY KEY,
        isp_name VARCHAR(160) NOT NULL,
        desired_slug VARCHAR(64) NOT NULL,
        owner_name VARCHAR(160) NOT NULL,
        owner_email VARCHAR(254) NOT NULL,
        owner_phone VARCHAR(40),
        plan_id INTEGER REFERENCES saas_plans(id) ON DELETE SET NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
        notes TEXT,
        tenant_id INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
        reviewed_by_user_id BIGINT,
        reviewed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await db.query("CREATE INDEX IF NOT EXISTS idx_saas_signup_requests_status_created ON saas_signup_requests (status, created_at DESC)");
    result.created.push("saas_signup_requests");

    const resellersProbe = await db.query("SELECT to_regclass('public.resellers') AS t");
    if (resellersProbe.rows[0]?.t) {
      await db.query(`
        CREATE TABLE IF NOT EXISTS reseller_password_resets (
          id BIGSERIAL PRIMARY KEY,
          tenant_id INTEGER NOT NULL DEFAULT 1,
          reseller_id BIGINT NOT NULL REFERENCES resellers(id) ON DELETE CASCADE,
          token_hash CHAR(64) NOT NULL UNIQUE,
          expires_at TIMESTAMPTZ NOT NULL,
          used_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await db.query("CREATE INDEX IF NOT EXISTS idx_reseller_pwd_resets_tenant ON reseller_password_resets (tenant_id, reseller_id, created_at DESC)");
      result.created.push("reseller_password_resets");
    }

    const adminUsersResetProbe = await db.query("SELECT to_regclass('public.admin_users') AS t");
    if (adminUsersResetProbe.rows[0]?.t) {
      await db.query(`
        CREATE TABLE IF NOT EXISTS admin_password_resets (
          id BIGSERIAL PRIMARY KEY,
          tenant_id INTEGER NOT NULL DEFAULT 1,
          admin_user_id BIGINT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
          token_hash CHAR(64) NOT NULL UNIQUE,
          expires_at TIMESTAMPTZ NOT NULL,
          used_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await db.query("CREATE INDEX IF NOT EXISTS idx_admin_pwd_resets_tenant ON admin_password_resets (tenant_id, admin_user_id, created_at DESC)");
      result.created.push("admin_password_resets");
    }

    // Allow tenant_admin role in admin_users and admin_invitations CHECK constraints,
    // and migrate any existing non-root tenant super_admin rows to tenant_admin.
    for (const roleTable of ["admin_users", "admin_invitations"]) {
      const probe = await db.query("SELECT to_regclass($1) AS t", [`public.${roleTable}`]);
      if (probe.rows[0]?.t) {
        await db.query(`
          DO $$ DECLARE c_name TEXT;
          BEGIN
            FOR c_name IN
              SELECT conname FROM pg_constraint
               WHERE conrelid = '${roleTable}'::regclass
                 AND contype = 'c'
                 AND pg_get_constraintdef(oid) ILIKE '%role%'
            LOOP
              EXECUTE format('ALTER TABLE ${roleTable} DROP CONSTRAINT IF EXISTS %I', c_name);
            END LOOP;
            ALTER TABLE ${roleTable} ADD CONSTRAINT ${roleTable}_role_check
              CHECK (role IN ('super_admin','tenant_admin','admin','staff'));
          END $$;
        `);
      }
    }
    const adminUsersProbe = await db.query("SELECT to_regclass('public.admin_users') AS t");
    if (adminUsersProbe.rows[0]?.t) {
      await db.query("UPDATE admin_users SET role = 'tenant_admin', updated_at = NOW() WHERE tenant_id > 1 AND LOWER(role) IN ('super_admin','superadmin')");
    }

    // Ensure ALL secondary operational tables carry tenant_id for strict multi-tenant isolation
    const secondaryTenantTables = [
      "admin_invitations",
      "admin_audit_logs",
      "audit_logs",
      "automation_call_requests",
      "brand_assets",
      "broadcast_logs",
      "broadcast_recipients",
      "customer_deletion_tombstones",
      "customer_identity_media",
      "customer_referrals",
      "customer_usage_counters",
      "customer_usage_daily",
      "customer_verifications",
      "customer_wallet_transactions",
      "email_outbox",
      "expense_categories",
      "expenses",
      "faz_customer_router_backup",
      "faz_pppoe_profile_router_backup",
      "faz_router_reconcile_backup",
      "hotspot_claim_otps",
      "hotspot_packages",
      "hotspot_renewal_operations",
      "hotspot_usage_counters",
      "hotspot_usage_daily",
      "hotspot_users",
      "hotspot_voucher_payments",
      "hotspot_voucher_sales_archive",
      "hotspot_vouchers",
      "hr_departments",
      "hr_employees",
      "inventory_movements",
      "ip_pools",
      "mac_reset_requests",
      "mfs_sms_inbox",
      "network_discovery_runs",
      "network_discovery_sources",
      "network_observations",
      "network_topology_links",
      "notification_history",
      "notification_templates",
      "olt_onu_inventory",
      "olt_onu_signal_history",
      "olt_outage_events",
      "package_change_requests",
      "payment_reconciliation_audit",
      "payment_webhook_quarantine",
      "pop_hotspot_bindings",
      "pop_hotspot_packages",
      "pppoe_live_sessions",
      "pppoe_profiles",
      "pppoe_users",
      "public_payment_sessions",
      "reseller_billing_accounts",
      "reseller_ledger_entries",
      "reseller_settlements",
      "reseller_voucher_batches",
      "reseller_voucher_issuance_items",
      "router_config_backups",
      "sms_delivery_logs",
      "sms_notification_log",
      "wallet_topup_requests",
      "webhook_settings"
    ];
    for (const tbl of secondaryTenantTables) {
      const probe = await db.query("SELECT to_regclass($1) AS t", [`public.${tbl}`]);
      if (probe.rows[0]?.t) {
        await db.query(`ALTER TABLE ${tbl} ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1`);
        await db.query(`CREATE INDEX IF NOT EXISTS idx_${tbl}_tenant_id ON ${tbl} (tenant_id)`);
        result.altered.push(tbl);
      }
    }

    // Refactor single-row tables (webhook_settings, hotspot_portal_settings) and brand_assets to per-tenant keys
    const wsProbe = await db.query("SELECT to_regclass('public.webhook_settings') AS t");
    if (wsProbe.rows[0]?.t) {
      await db.query(`
        DO $$ DECLARE c_name TEXT;
        BEGIN
          FOR c_name IN
            SELECT conname FROM pg_constraint
             WHERE conrelid = 'webhook_settings'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%id = 1%'
          LOOP
            EXECUTE format('ALTER TABLE webhook_settings DROP CONSTRAINT IF EXISTS %I', c_name);
          END LOOP;
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'webhook_settings'::regclass AND conname = 'uq_webhook_settings_tenant_id') THEN
            ALTER TABLE webhook_settings ADD CONSTRAINT uq_webhook_settings_tenant_id UNIQUE (tenant_id);
          END IF;
        END $$;
      `);
    }

    const hpsProbe = await db.query("SELECT to_regclass('public.hotspot_portal_settings') AS t");
    if (hpsProbe.rows[0]?.t) {
      await db.query(`
        DO $$ DECLARE c_name TEXT;
        BEGIN
          FOR c_name IN
            SELECT conname FROM pg_constraint
             WHERE conrelid = 'hotspot_portal_settings'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%id = 1%'
          LOOP
            EXECUTE format('ALTER TABLE hotspot_portal_settings DROP CONSTRAINT IF EXISTS %I', c_name);
          END LOOP;
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'hotspot_portal_settings'::regclass AND conname = 'uq_hotspot_portal_settings_tenant_id') THEN
            ALTER TABLE hotspot_portal_settings ADD CONSTRAINT uq_hotspot_portal_settings_tenant_id UNIQUE (tenant_id);
          END IF;
        END $$;
      `);
    }

    const baProbe = await db.query("SELECT to_regclass('public.brand_assets') AS t");
    if (baProbe.rows[0]?.t) {
      await db.query(`
        DO $$ DECLARE pk_name TEXT; pk_def TEXT;
        BEGIN
          SELECT conname, pg_get_constraintdef(oid) INTO pk_name, pk_def
            FROM pg_constraint
           WHERE conrelid = 'brand_assets'::regclass AND contype = 'p' LIMIT 1;
          IF pk_name IS NOT NULL AND pk_def NOT ILIKE '%tenant_id%' THEN
            EXECUTE format('ALTER TABLE brand_assets DROP CONSTRAINT %I', pk_name);
            ALTER TABLE brand_assets ADD PRIMARY KEY (tenant_id, slot);
          END IF;
        END $$;
      `);
    }

    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncMultiTenantUniqueConstraints() {
  const result = { updated: [], skipped: false, error: null };
  try {
    const ops = [
      { tbl: "brand_assets", sql: "ALTER TABLE brand_assets DROP CONSTRAINT IF EXISTS brand_assets_slot_key; DROP INDEX IF EXISTS brand_assets_slot_key;" },
      {
        tbl: "customers",
        sql: `ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_username_key;
              DROP INDEX IF EXISTS customers_username_key;
              ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_phone_key;
              DROP INDEX IF EXISTS customers_phone_key;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_tenant_username ON customers (tenant_id, username);
              CREATE UNIQUE INDEX IF NOT EXISTS uq_customers_tenant_phone ON customers (tenant_id, phone) WHERE phone IS NOT NULL AND phone <> '';`
      },
      {
        // The packages upserts (packageController save/sync) arbitrate on
        // ON CONFLICT (tenant_id, plan_name), so this exact non-partial
        // unique index must exist. Dedupe exact (tenant_id, plan_name)
        // duplicates first (keep the most recently updated row, repoint
        // FK references to it) or index creation fails on a dirty table
        // and every package save errors with "no unique or exclusion
        // constraint matching the ON CONFLICT specification".
        tbl: "packages",
        sql: `ALTER TABLE packages ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
              DO $$
              DECLARE dup RECORD;
              BEGIN
                FOR dup IN
                  SELECT id, keeper_id FROM (
                    SELECT id,
                           FIRST_VALUE(id) OVER w AS keeper_id,
                           ROW_NUMBER() OVER w AS rn
                      FROM packages
                    WINDOW w AS (PARTITION BY tenant_id, plan_name
                                 ORDER BY updated_at DESC NULLS LAST, id DESC)
                  ) ranked WHERE rn > 1
                LOOP
                  IF to_regclass('public.package_change_requests') IS NOT NULL THEN
                    UPDATE package_change_requests SET current_package_id = dup.keeper_id WHERE current_package_id = dup.id;
                    UPDATE package_change_requests SET requested_package_id = dup.keeper_id WHERE requested_package_id = dup.id;
                  END IF;
                  IF to_regclass('public.connection_requests') IS NOT NULL THEN
                    UPDATE connection_requests SET package_id = dup.keeper_id WHERE package_id = dup.id;
                  END IF;
                  DELETE FROM packages WHERE id = dup.id;
                END LOOP;
              END $$;
              ALTER TABLE packages DROP CONSTRAINT IF EXISTS packages_plan_name_key;
              DROP INDEX IF EXISTS packages_plan_name_key;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_packages_tenant_plan_name ON packages (tenant_id, plan_name);`
      },
      {
        tbl: "router_devices",
        sql: `DROP INDEX IF EXISTS uq_router_devices_name;
              DROP INDEX IF EXISTS uq_router_devices_host_api;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_router_devices_tenant_name ON router_devices (tenant_id, LOWER(router_name));
              CREATE UNIQUE INDEX IF NOT EXISTS uq_router_devices_tenant_host_api ON router_devices (tenant_id, LOWER(host), api_type);`
      },
      {
        tbl: "resellers",
        sql: `ALTER TABLE resellers DROP CONSTRAINT IF EXISTS resellers_username_key;
              DROP INDEX IF EXISTS resellers_username_key;
              DROP INDEX IF EXISTS uq_resellers_email_ci;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_resellers_tenant_username ON resellers (tenant_id, username);
              CREATE UNIQUE INDEX IF NOT EXISTS uq_resellers_tenant_email_ci ON resellers (tenant_id, LOWER(email)) WHERE email IS NOT NULL;`
      },
      {
        tbl: "admin_users",
        sql: `DROP INDEX IF EXISTS uq_admin_users_username_ci;
              DROP INDEX IF EXISTS uq_admin_users_email_ci;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_users_tenant_username_ci ON admin_users (tenant_id, LOWER(username));
              CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_users_tenant_email_ci ON admin_users (tenant_id, LOWER(email));`
      },
      {
        tbl: "admin_invitations",
        sql: `DROP INDEX IF EXISTS uq_admin_invitations_pending_email_ci;
              DROP INDEX IF EXISTS uq_admin_invitations_pending_username_ci;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_invitations_tenant_pending_email_ci ON admin_invitations (tenant_id, LOWER(email)) WHERE status = 'pending';
              CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_invitations_tenant_pending_username_ci ON admin_invitations (tenant_id, LOWER(username)) WHERE status = 'pending';`
      },
      {
        tbl: "hotspot_vouchers",
        sql: `DROP INDEX IF EXISTS uq_hotspot_vouchers_live_username_ci;
              DROP INDEX IF EXISTS uq_hotspot_vouchers_active_mac_ci;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_hotspot_vouchers_tenant_live_username_ci ON hotspot_vouchers (tenant_id, LOWER(username)) WHERE status IN ('pending_claim', 'unused', 'active');
              CREATE UNIQUE INDEX IF NOT EXISTS uq_hotspot_vouchers_tenant_active_mac_ci ON hotspot_vouchers (tenant_id, LOWER(mac_address)) WHERE status = 'active' AND mac_address IS NOT NULL;`
      },
      {
        tbl: "pppoe_users",
        sql: `ALTER TABLE pppoe_users DROP CONSTRAINT IF EXISTS pppoe_users_username_key;
              DROP INDEX IF EXISTS pppoe_users_username_key;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_pppoe_users_tenant_username ON pppoe_users (tenant_id, username);`
      },
      {
        // Profile upserts (pppoeController sync, settingsController sync)
        // arbitrate on ON CONFLICT (tenant_id, name); the legacy global
        // name unique must be replaced or same-name profiles collide
        // across tenants and (router_id,name) had no arbiter at all.
        tbl: "pppoe_profiles",
        sql: `ALTER TABLE pppoe_profiles ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
              DELETE FROM pppoe_profiles p USING pppoe_profiles q
               WHERE p.tenant_id = q.tenant_id AND p.name = q.name
                 AND (COALESCE(p.updated_at,'epoch'::timestamptz), p.id)
                   < (COALESCE(q.updated_at,'epoch'::timestamptz), q.id);
              ALTER TABLE pppoe_profiles DROP CONSTRAINT IF EXISTS pppoe_profiles_name_key;
              DROP INDEX IF EXISTS pppoe_profiles_name_key;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_pppoe_profiles_tenant_name ON pppoe_profiles (tenant_id, name);`
      },
      {
        tbl: "pppoe_live_sessions",
        sql: `DO $$ DECLARE pk_name TEXT; pk_def TEXT;
              BEGIN
                SELECT conname, pg_get_constraintdef(oid) INTO pk_name, pk_def
                  FROM pg_constraint WHERE conrelid = 'pppoe_live_sessions'::regclass AND contype = 'p' LIMIT 1;
                IF pk_name IS NOT NULL AND pk_def NOT ILIKE '%tenant_id%' THEN
                  EXECUTE format('ALTER TABLE pppoe_live_sessions DROP CONSTRAINT %I', pk_name);
                  ALTER TABLE pppoe_live_sessions ADD PRIMARY KEY (tenant_id, username);
                END IF;
              END $$;`
      },
      {
        tbl: "ip_pools",
        sql: `ALTER TABLE ip_pools DROP CONSTRAINT IF EXISTS ip_pools_device_name_name_key;
              DROP INDEX IF EXISTS ip_pools_device_name_name_key;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_ip_pools_tenant_device_name ON ip_pools (tenant_id, device_name, name);`
      },
      {
        tbl: "notification_templates",
        sql: `ALTER TABLE notification_templates DROP CONSTRAINT IF EXISTS notification_templates_event_key_channel_key;
              DROP INDEX IF EXISTS notification_templates_event_key_channel_key;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_templates_tenant_event_channel ON notification_templates (tenant_id, event_key, channel);`
      },
      {
        tbl: "hr_departments",
        sql: `DROP INDEX IF EXISTS uq_hr_departments_name_ci;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_departments_tenant_name_ci ON hr_departments (tenant_id, LOWER(name));`
      },
      {
        tbl: "hr_employees",
        sql: `DROP INDEX IF EXISTS uq_hr_employees_code;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_employees_tenant_code ON hr_employees (tenant_id, LOWER(employee_code)) WHERE employee_code IS NOT NULL AND employee_code <> '';`
      },
      {
        tbl: "sms_notification_log",
        sql: `DO $$ DECLARE pk_name TEXT; pk_def TEXT;
              BEGIN
                SELECT conname, pg_get_constraintdef(oid) INTO pk_name, pk_def
                  FROM pg_constraint WHERE conrelid = 'sms_notification_log'::regclass AND contype = 'p' LIMIT 1;
                IF pk_name IS NOT NULL AND pk_def NOT ILIKE '%tenant_id%' THEN
                  EXECUTE format('ALTER TABLE sms_notification_log DROP CONSTRAINT %I', pk_name);
                  ALTER TABLE sms_notification_log ADD PRIMARY KEY (tenant_id, event_key);
                END IF;
              END $$;`
      },
      {
        tbl: "customer_deletion_tombstones",
        sql: `DO $$ DECLARE pk_name TEXT; pk_def TEXT;
              BEGIN
                SELECT conname, pg_get_constraintdef(oid) INTO pk_name, pk_def
                  FROM pg_constraint WHERE conrelid = 'customer_deletion_tombstones'::regclass AND contype = 'p' LIMIT 1;
                IF pk_name IS NOT NULL AND pk_def NOT ILIKE '%tenant_id%' THEN
                  EXECUTE format('ALTER TABLE customer_deletion_tombstones DROP CONSTRAINT %I', pk_name);
                  ALTER TABLE customer_deletion_tombstones ADD PRIMARY KEY (tenant_id, username);
                END IF;
              END $$;`
      },
      {
        tbl: "whatsapp_sessions",
        sql: `ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
              DO $$ DECLARE pk_name TEXT; pk_def TEXT;
              BEGIN
                SELECT conname, pg_get_constraintdef(oid) INTO pk_name, pk_def
                  FROM pg_constraint WHERE conrelid = 'whatsapp_sessions'::regclass AND contype = 'p' LIMIT 1;
                IF pk_name IS NOT NULL AND pk_def NOT ILIKE '%tenant_id%' THEN
                  EXECUTE format('ALTER TABLE whatsapp_sessions DROP CONSTRAINT %I', pk_name);
                  ALTER TABLE whatsapp_sessions ADD PRIMARY KEY (tenant_id, key);
                END IF;
              END $$;
              CREATE INDEX IF NOT EXISTS idx_whatsapp_sessions_tenant ON whatsapp_sessions (tenant_id);`
      },
      {
        tbl: "whatsapp_socket_lease",
        sql: `ALTER TABLE whatsapp_socket_lease ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
              ALTER TABLE whatsapp_socket_lease ADD COLUMN IF NOT EXISTS owner_token TEXT;
              DO $$ DECLARE pk_name TEXT; pk_def TEXT;
              BEGIN
                SELECT conname, pg_get_constraintdef(oid) INTO pk_name, pk_def
                  FROM pg_constraint WHERE conrelid = 'whatsapp_socket_lease'::regclass AND contype = 'p' LIMIT 1;
                IF pk_name IS NOT NULL AND pk_def NOT ILIKE '%tenant_id%' THEN
                  EXECUTE format('ALTER TABLE whatsapp_socket_lease DROP CONSTRAINT %I', pk_name);
                  ALTER TABLE whatsapp_socket_lease ADD PRIMARY KEY (tenant_id, lock_key);
                END IF;
              END $$;
              CREATE INDEX IF NOT EXISTS idx_whatsapp_socket_lease_tenant ON whatsapp_socket_lease (tenant_id);`
      },
      {
        // Arbiters for upserts whose unique constraints only existed in
        // manual migrations; ensure them at boot (dedupe first).
        tbl: "pop_hotspot_bindings",
        sql: `DELETE FROM pop_hotspot_bindings p USING pop_hotspot_bindings q
               WHERE p.pop_id = q.pop_id
                 AND (COALESCE(p.updated_at,'epoch'::timestamptz), p.id)
                   < (COALESCE(q.updated_at,'epoch'::timestamptz), q.id);
              CREATE UNIQUE INDEX IF NOT EXISTS uq_pop_hotspot_bindings_pop ON pop_hotspot_bindings (pop_id);`
      },
      {
        tbl: "reseller_billing_accounts",
        sql: `DELETE FROM reseller_billing_accounts p USING reseller_billing_accounts q
               WHERE p.reseller_id = q.reseller_id
                 AND (COALESCE(p.wallet_balance,0), p.id)
                   < (COALESCE(q.wallet_balance,0), q.id);
              CREATE UNIQUE INDEX IF NOT EXISTS uq_reseller_billing_accounts_reseller ON reseller_billing_accounts (reseller_id);`
      },
      {
        tbl: "pop_hotspot_packages",
        sql: `DELETE FROM pop_hotspot_packages p USING pop_hotspot_packages q
               WHERE p.pop_id = q.pop_id AND p.profile_key = q.profile_key AND p.id < q.id;
              CREATE UNIQUE INDEX IF NOT EXISTS uq_pop_hotspot_packages_pop_profile ON pop_hotspot_packages (pop_id, profile_key);`
      },
      {
        tbl: "whatsapp_connection_events",
        sql: `ALTER TABLE whatsapp_connection_events ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
              CREATE INDEX IF NOT EXISTS idx_whatsapp_connection_events_tenant ON whatsapp_connection_events (tenant_id, created_at DESC);`
      }
    ];

    for (const op of ops) {
      // Per-table isolation: one table's failure (e.g. legacy duplicates
      // blocking a unique index) must not skip the remaining tables —
      // a skipped packages op leaves package upserts without their
      // ON CONFLICT arbiter index.
      try {
        const probe = await db.query("SELECT to_regclass($1) AS t", [`public.${op.tbl}`]);
        if (probe.rows[0]?.t) {
          await db.query(op.sql);
          result.updated.push(op.tbl);
        }
      } catch (opError) {
        console.warn(`[Database] Multi-tenant unique sync failed for ${op.tbl}:`, opError.message);
        (result.failed ||= []).push(op.tbl);
      }
    }
    return result;
  } catch (error) {
    return { ...result, skipped: true, error: error.message };
  }
}

async function syncPopPppoeServerColumns() {
  const result = { skipped: false, added: [], alreadyPresent: [], error: null };
  try {
    // to_regclass returns NULL instead of erroring when a table does not
    // exist yet, so a fresh database (schema not applied) is a clean skip.
    const probe = await db.query("SELECT to_regclass('public.pops') AS pops_table");
    if (!probe.rows[0] || !probe.rows[0].pops_table) {
      console.log("[Database] POP PPPoE server column sync skipped: pops table does not exist yet.");
      return { ...result, skipped: true };
    }
    // ADD COLUMN IF NOT EXISTS is idempotent: safe to run on every boot.
    // The POP editor stores the optional PPPoE Server / Interface here;
    // without these columns POP create/update would fail on a database
    // where db/migrations/20261210_pop_pppoe_server.sql was never applied.
    for (const column of ['pppoe_server', 'pppoe_interface']) {
      await db.query(`ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS ${column} VARCHAR(100)`);
      result.added.push(column);
    }
  } catch (error) {
    result.error = error.message;
    console.warn("[Database] POP PPPoE server column sync failed:", error.message);
  }
  return result;
}

async function syncResellerDeletedAtColumn() {
  const result = { skipped: false, added: [], alreadyPresent: [], error: null };
  try {
    const probe = await db.query("SELECT to_regclass('public.resellers') AS resellers_table");
    if (!probe.rows[0] || !probe.rows[0].resellers_table) {
      console.log("[Database] Reseller deleted_at column sync skipped: resellers table does not exist yet.");
      return { ...result, skipped: true };
    }
    // ADD COLUMN IF NOT EXISTS is idempotent: safe to run on every boot.
    // deleteReseller soft-deletes here (deleted_at=NOW()) so a reseller with
    // append-only ledger history disappears from the directory, dropdowns
    // and login while its financial rows stay intact.
    await db.query('ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ');
    result.added.push('deleted_at');
    await db.query('CREATE INDEX IF NOT EXISTS idx_resellers_deleted_at ON public.resellers (deleted_at)');
  } catch (error) {
    result.error = error.message;
    console.warn("[Database] Reseller deleted_at column sync failed:", error.message);
  }
  return result;
}

async function syncCoreResellerAndPopTables() {
  // DB-01: Prerequisite tables altered or referenced by db/schema.sql (resellers, pops)
  // must exist before db/schema.sql runs on a fresh database. Every statement is
  // idempotent and additive so existing production schemas are preserved intact.
  const result = { skipped: false, error: null };
  try {
    const statements = [
      `CREATE TABLE IF NOT EXISTS public.resellers (
        id BIGSERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL DEFAULT 1,
        name VARCHAR(100) NOT NULL,
        username VARCHAR(50) UNIQUE,
        password_hash VARCHAR(255),
        phone VARCHAR(40) NOT NULL,
        email VARCHAR(254),
        status VARCHAR(20) NOT NULL DEFAULT 'inactive' CHECK (status IN ('active', 'inactive')),
        invite_token_hash CHAR(64),
        invite_expires_at TIMESTAMPTZ,
        invited_at TIMESTAMPTZ,
        activated_at TIMESTAMPTZ,
        deleted_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      "ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS email VARCHAR(254)",
      "ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'inactive'",
      "ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS invite_token_hash CHAR(64)",
      "ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS invite_expires_at TIMESTAMPTZ",
      "ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS invited_at TIMESTAMPTZ",
      "ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ",
      "ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ",
      "ALTER TABLE public.resellers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
      "ALTER TABLE public.resellers ALTER COLUMN username DROP NOT NULL",
      "ALTER TABLE public.resellers ALTER COLUMN password_hash DROP NOT NULL",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_resellers_email_ci ON public.resellers (LOWER(email)) WHERE email IS NOT NULL",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_resellers_invite_token_hash ON public.resellers (invite_token_hash) WHERE invite_token_hash IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idx_resellers_invite_expiry ON public.resellers (invite_expires_at) WHERE invite_token_hash IS NOT NULL",
      `CREATE TABLE IF NOT EXISTS public.pops (
        id BIGSERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL DEFAULT 1,
        reseller_id BIGINT NULL REFERENCES public.resellers(id) ON DELETE SET NULL,
        name VARCHAR(100) NOT NULL,
        area_zone VARCHAR(150) NOT NULL DEFAULT '',
        commission_type VARCHAR(20) NOT NULL DEFAULT 'percentage' CHECK (commission_type IN ('percentage', 'fixed')),
        commission_rate NUMERIC(12,2) NOT NULL DEFAULT 0.00 CHECK (commission_rate >= 0),
        status VARCHAR(20) NOT NULL DEFAULT 'inactive' CHECK (status IN ('active', 'inactive')),
        vlan_id INTEGER NULL CHECK (vlan_id IS NULL OR vlan_id BETWEEN 1 AND 4094),
        mikrotik_ip_pool VARCHAR(100) NULL,
        pppoe_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        pppoe_ip_pool VARCHAR(100) NULL,
        pppoe_server VARCHAR(100) NULL,
        pppoe_interface VARCHAR(100) NULL,
        pop_type VARCHAR(20) NOT NULL DEFAULT 'own' CHECK (pop_type IN ('own', 'reseller')),
        olt_id BIGINT NULL,
        router_id BIGINT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS reseller_id BIGINT",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS area_zone VARCHAR(150) NOT NULL DEFAULT ''",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS commission_type VARCHAR(20) NOT NULL DEFAULT 'percentage'",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(12,2) NOT NULL DEFAULT 0.00",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS status VARCHAR(20) NOT NULL DEFAULT 'inactive'",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS vlan_id INTEGER",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS mikrotik_ip_pool VARCHAR(100)",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS pppoe_enabled BOOLEAN NOT NULL DEFAULT TRUE",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS pppoe_ip_pool VARCHAR(100)",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS pppoe_server VARCHAR(100)",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS pppoe_interface VARCHAR(100)",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS pop_type VARCHAR(20) NOT NULL DEFAULT 'own'",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS olt_id BIGINT",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS router_id BIGINT",
      "ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
      "CREATE INDEX IF NOT EXISTS idx_pops_reseller_id ON public.pops(reseller_id)",
      "CREATE INDEX IF NOT EXISTS idx_pops_status ON public.pops(status)",
      // schema.sql references these before their CREATE TABLE appears
      // (ipdr_session_logs/router_config_backups -> router_devices at
      // schema.sql:551/574, staff_cash_handovers -> admin_users at :593,
      // referral ALTER -> connection_requests at :642), so on an empty
      // database the all-or-nothing schema query failed with 42P01.
      `CREATE TABLE IF NOT EXISTS public.router_devices (
        id BIGSERIAL PRIMARY KEY,
        router_name VARCHAR(120) NOT NULL,
        host VARCHAR(253) NOT NULL,
        api_type VARCHAR(20) NOT NULL CHECK (api_type IN ('native_api','rest_api')),
        api_port INTEGER NOT NULL CHECK (api_port BETWEEN 1 AND 65535),
        username VARCHAR(160) NOT NULL,
        password_encrypted TEXT NOT NULL,
        use_ssl BOOLEAN NOT NULL DEFAULT FALSE,
        timeout_ms INTEGER NOT NULL DEFAULT 8000 CHECK (timeout_ms BETWEEN 1000 AND 30000),
        is_active BOOLEAN NOT NULL DEFAULT FALSE,
        status VARCHAR(20) NOT NULL DEFAULT 'offline' CHECK (status IN ('online','offline','auth_failed')),
        last_synced TIMESTAMPTZ,
        board_model VARCHAR(160),
        ros_version VARCHAR(120),
        cpu_load SMALLINT CHECK (cpu_load IS NULL OR cpu_load BETWEEN 0 AND 100),
        identity VARCHAR(160),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS public.admin_users (
        id BIGSERIAL PRIMARY KEY,
        username VARCHAR(60) NOT NULL,
        email VARCHAR(254) NOT NULL,
        password_hash TEXT NOT NULL,
        role VARCHAR(20) NOT NULL CHECK (role IN ('super_admin','tenant_admin','admin','staff')),
        is_first_login BOOLEAN NOT NULL DEFAULT TRUE,
        otp_code_hash CHAR(64),
        otp_expires_at TIMESTAMPTZ,
        otp_attempts INTEGER NOT NULL DEFAULT 0 CHECK (otp_attempts BETWEEN 0 AND 5),
        status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
        created_by VARCHAR(100) NOT NULL DEFAULT 'admin',
        last_login_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      `CREATE TABLE IF NOT EXISTS public.connection_requests (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(150) NOT NULL,
        phone VARCHAR(20) NOT NULL,
        address TEXT NOT NULL,
        area VARCHAR(150) NOT NULL,
        package_id BIGINT,
        package_name VARCHAR(120) NOT NULL,
        package_speed VARCHAR(100),
        package_price NUMERIC(12,2),
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','contacted','installed','cancelled')),
        notes TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
    ];
    for (const sql of statements) {
      await db.query(sql);
    }
  } catch (error) {
    result.error = error.message;
    console.warn("[Database] Core reseller/POP prerequisite sync failed:", error.message);
  }
  return result;
}

async function syncDirectPopPerTenant() {
  // Direct company customers/zones use pop_id=NULL. Legacy internal
  // "FAZ Main (Direct)" rows are migrated away idempotently on boot:
  // nullable pop_id references are cleared to NULL, non-nullable catalog
  // rows (e.g. pop_hotspot_packages) are preserved/deactivated without
  // deleting voucher/financial history, and only unreferenced legacy
  // "FAZ Main (Direct)" rows are deleted FK-safely. Nothing is ever re-seeded.
  const result = { skipped: false, cleared: 0, deleted: 0, error: null };
  try {
    const probe = await db.query("SELECT to_regclass('public.pops') AS pops_table");
    if (!probe.rows[0] || !probe.rows[0].pops_table) return { ...result, skipped: true };
    const legacy = await db.query(
      "SELECT id FROM public.pops WHERE reseller_id IS NULL AND name = 'FAZ Main (Direct)'"
    );
    if (legacy.rows.length) {
      const legacyIds = legacy.rows.map(r => r.id);
      const cols = await db.query(
        `SELECT c.table_name, c.is_nullable,
                EXISTS (
                  SELECT 1 FROM information_schema.columns sc
                   WHERE sc.table_schema = 'public' AND sc.table_name = c.table_name AND sc.column_name = 'status'
                ) AS has_status
           FROM information_schema.columns c
          WHERE c.table_schema = 'public' AND c.column_name = 'pop_id' AND c.table_name <> 'pops'`
      );
      const blockingTables = [];
      for (const { table_name, is_nullable, has_status } of cols.rows) {
        if (is_nullable === 'YES') {
          try {
            const cleared = await db.query(
              `UPDATE public."${table_name}" SET pop_id=NULL WHERE pop_id = ANY($1::bigint[])`,
              [legacyIds]
            );
            result.cleared += Number(cleared.rowCount || 0);
          } catch (e) {
            blockingTables.push(table_name);
            console.warn(`[Database] Direct POP clear skipped for ${table_name}:`, e.message);
          }
        } else {
          // Non-nullable pop_id (e.g. pop_hotspot_packages, pop_hotspot_bindings):
          // never violate NOT NULL or delete voucher/package history; deactivate if possible.
          if (has_status) {
            await db.query(
              `UPDATE public."${table_name}" SET status = 'inactive' WHERE pop_id = ANY($1::bigint[]) AND status <> 'inactive'`,
              [legacyIds]
            );
          }
          blockingTables.push(table_name);
        }
      }
      const refClauses = [
        "NOT EXISTS (SELECT 1 FROM public.customers c WHERE c.pop_id=p.id)",
        "NOT EXISTS (SELECT 1 FROM public.zones z WHERE z.pop_id=p.id)",
        ...blockingTables.map(t => `NOT EXISTS (SELECT 1 FROM public."${t}" ref WHERE ref.pop_id=p.id)`)
      ];
      const deleted = await db.query(
        `DELETE FROM public.pops p WHERE p.reseller_id IS NULL AND p.name='FAZ Main (Direct)'
            AND ${refClauses.join(" AND ")}`
      );
      result.deleted = Number(deleted.rowCount || 0);
      await db.query(
        `UPDATE public.pops SET status = 'inactive', updated_at = NOW()
          WHERE reseller_id IS NULL AND name = 'FAZ Main (Direct)' AND status <> 'inactive'`
      );
    }
    await db.query(
      `UPDATE pops SET status='inactive', updated_at=NOW()
        WHERE reseller_id IS NULL AND name <> 'FAZ Main (Direct)' AND status='active'
          AND COALESCE(NULLIF(pop_type,''),'own') <> 'own'`
    );
  } catch (error) {
    result.error = error.message;
    console.warn("[Database] Legacy direct POP migration failed:", error.message);
  }
  return result;
}

// Hot-path indexes (PR2 egress audit), mirrored in db/schema.sql. Ensured at
// boot too so live databases get them even if the schema query is skipped.
// Each index is guarded by table/column existence and failures only warn.
async function syncHotPathIndexes() {
  const result = { created: [], skipped: false, error: null };
  const indexes = [
    { tbl: "pppoe_live_sessions", cols: ["tenant_id", "username"], sql: "CREATE INDEX IF NOT EXISTS idx_pppoe_live_sessions_tenant_username_lower ON pppoe_live_sessions (tenant_id, LOWER(username))" },
    { tbl: "customers", cols: ["tenant_id", "status", "expiration_date"], sql: "CREATE INDEX IF NOT EXISTS idx_customers_tenant_status_expiration ON customers (tenant_id, status, expiration_date)" },
    { tbl: "hotspot_vouchers", cols: ["tenant_id", "status", "expires_at"], sql: "CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_tenant_status_expires ON hotspot_vouchers (tenant_id, status, expires_at)" },
    { tbl: "transactions", cols: ["tenant_id", "status", "created_at"], sql: "CREATE INDEX IF NOT EXISTS idx_transactions_tenant_status_created ON transactions (tenant_id, status, created_at DESC)" },
    { tbl: "transactions", cols: ["trx_id"], sql: "CREATE INDEX IF NOT EXISTS idx_transactions_trx_id_upper_trim ON transactions (UPPER(TRIM(trx_id)))" },
    { tbl: "mfs_sms_inbox", cols: ["trx_id"], sql: "CREATE INDEX IF NOT EXISTS idx_mfs_sms_inbox_trx_id_upper_trim ON mfs_sms_inbox (UPPER(TRIM(trx_id)))" }
  ];
  try {
    for (const idx of indexes) {
      try {
        const probe = await db.query(
          `SELECT COUNT(*)::int AS n FROM information_schema.columns
            WHERE table_schema = current_schema() AND table_name = $1 AND column_name = ANY($2::text[])`,
          [idx.tbl, idx.cols]
        );
        if (Number(probe.rows[0]?.n || 0) !== idx.cols.length) continue;
        await db.query(idx.sql);
        result.created.push(idx.tbl);
      } catch (error) {
        console.warn(`[Database] Hot-path index on ${idx.tbl} skipped:`, error.message);
      }
    }
  } catch (error) {
    result.skipped = true;
    result.error = error.message;
    console.warn("[Database] Hot-path index sync failed:", error.message);
  }
  return result;
}

async function syncReportSubscriptionsTable() {
  // P0-5 Daily Owner Digest: idempotent boot sync so existing databases gain the table
  // without a manual migration.
  const result = { skipped: false, error: null };
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS public.report_subscriptions (
      id BIGSERIAL PRIMARY KEY,
      tenant_id INTEGER NOT NULL DEFAULT 1,
      user_id BIGINT REFERENCES admin_users(id) ON DELETE CASCADE,
      channel VARCHAR(20) NOT NULL DEFAULT 'both' CHECK (channel IN ('whatsapp','email','both')),
      send_time TIME NOT NULL DEFAULT '08:00',
      sections JSONB NOT NULL DEFAULT '{"collection":true,"expiriesDue":true,"offlineOnus":true,"lowStock":true}'::jsonb,
      whatsapp_number VARCHAR(20),
      email VARCHAR(254),
      language VARCHAR(5) NOT NULL DEFAULT 'bn' CHECK (language IN ('bn','en')),
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      last_sent_date DATE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await db.query("CREATE UNIQUE INDEX IF NOT EXISTS uq_report_subscriptions_tenant_user ON public.report_subscriptions (tenant_id, COALESCE(user_id, 0))");
    await db.query("CREATE INDEX IF NOT EXISTS idx_report_subscriptions_due ON public.report_subscriptions (tenant_id, enabled, send_time)");
  } catch (error) {
    result.error = error.message;
    console.warn("[Database] Report subscriptions sync failed:", error.message);
  }
  return result;
}

async function syncBackupHistoryTables() {
  // P0-7: router config history/diff + backup run status (idempotent boot sync).
  const result = { skipped: false, error: null };
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS public.router_config_history (
      id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
      device_id BIGINT NOT NULL REFERENCES router_devices(id) ON DELETE CASCADE,
      backup_id BIGINT REFERENCES router_config_backups(id) ON DELETE SET NULL,
      hash VARCHAR(64) NOT NULL, prev_hash VARCHAR(64),
      size_bytes INTEGER NOT NULL DEFAULT 0, added_lines INTEGER NOT NULL DEFAULT 0,
      removed_lines INTEGER NOT NULL DEFAULT 0, diff_encrypted TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await db.query("CREATE INDEX IF NOT EXISTS idx_router_config_history_device ON public.router_config_history (tenant_id, device_id, created_at DESC)");
    await db.query(`CREATE TABLE IF NOT EXISTS public.system_backup_runs (
      id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
      kind VARCHAR(20) NOT NULL DEFAULT 'router' CHECK (kind IN ('router','database')),
      status VARCHAR(20) NOT NULL DEFAULT 'success' CHECK (status IN ('success','failed')),
      size_bytes BIGINT NOT NULL DEFAULT 0, detail VARCHAR(500),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await db.query("CREATE INDEX IF NOT EXISTS idx_system_backup_runs_tenant ON public.system_backup_runs (tenant_id, kind, created_at DESC)");
    // Backfill pre-P0-7 router backups into runs + history (idempotent).
    await db.query(`INSERT INTO public.system_backup_runs (tenant_id, kind, status, size_bytes, detail, created_at)
      SELECT b.tenant_id, 'router', b.status, b.size_bytes, 'backfill:backup:' || b.id, b.created_at
      FROM public.router_config_backups b
      WHERE NOT EXISTS (SELECT 1 FROM public.system_backup_runs r WHERE r.detail = 'backfill:backup:' || b.id)`);
    await db.query(`INSERT INTO public.router_config_history (tenant_id, device_id, backup_id, hash, size_bytes, created_at)
      SELECT b.tenant_id, b.router_device_id, b.id, COALESCE(b.sha256_hash, ''), b.size_bytes, b.created_at
      FROM public.router_config_backups b
      WHERE b.status = 'success' AND NOT EXISTS (SELECT 1 FROM public.router_config_history h WHERE h.backup_id = b.id)`);
  } catch (error) { result.error = error.message; console.warn("[Database] Backup history sync failed:", error.message); }
  return result;
}

async function syncTotpAuditColumns(){
  const result={ok:false,error:null};
  try{
    for(const sql of [
      "ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_secret_encrypted TEXT",
      "ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE",
      "ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_enrolled_at TIMESTAMPTZ",
      "ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_last_used_step BIGINT",
      "ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS totp_backup_code_hashes JSONB NOT NULL DEFAULT '[]'::jsonb",
      "ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS resource_type VARCHAR(60)",
      "ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS resource_id VARCHAR(100)",
      "ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS before_json JSONB",
      "ALTER TABLE admin_audit_logs ADD COLUMN IF NOT EXISTS after_json JSONB",
      "CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_tenant_created ON admin_audit_logs(tenant_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_actor ON admin_audit_logs(actor_username, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_resource ON admin_audit_logs(resource_type, resource_id, created_at DESC)"
    ]) await db.query(sql);
    result.ok=true;
  }catch(error){result.error=error.message;console.warn("[Database] TOTP/audit sync failed:",error.message);}
  return result;
}

async function syncIpamTables() {
  const result = { skipped: false, error: null };
  try {
    await db.query(`CREATE TABLE IF NOT EXISTS public.ipam_subnets (
      id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1, cidr INET NOT NULL,
      vlan_id INTEGER CHECK (vlan_id IS NULL OR (vlan_id >= 1 AND vlan_id <= 4094)),
      vrf VARCHAR(60), gateway INET, purpose VARCHAR(120), pop_id BIGINT, notes VARCHAR(500),
      deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await db.query("CREATE INDEX IF NOT EXISTS idx_ipam_subnets_tenant_vrf ON public.ipam_subnets (tenant_id, COALESCE(vrf,''))");
    await db.query("CREATE INDEX IF NOT EXISTS idx_ipam_subnets_cidr_gist ON public.ipam_subnets USING GIST (cidr inet_ops)");
    await db.query(`CREATE TABLE IF NOT EXISTS public.ipam_address_history (
      id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
      subnet_id BIGINT REFERENCES public.ipam_subnets(id) ON DELETE SET NULL,
      ip_address INET NOT NULL, customer_id BIGINT,
      status VARCHAR(20) NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned','reserved','released')),
      assigned_at TIMESTAMPTZ, released_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await db.query("CREATE INDEX IF NOT EXISTS idx_ipam_addr_tenant_ip ON public.ipam_address_history (tenant_id, ip_address, created_at DESC)");
  } catch (error) { result.error = error.message; console.warn("[Database] IPAM sync failed:", error.message); }
  return result;
}

async function syncChurnTables() {
  // Area #4 PR1: churn lifecycle/history/snapshot + win-back columns.
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS left_at TIMESTAMPTZ",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS left_reason VARCHAR(20)",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS left_note VARCHAR(500)",
      "CREATE INDEX IF NOT EXISTS idx_customers_tenant_left_at ON customers (tenant_id, left_at DESC) WHERE left_at IS NOT NULL",
      `CREATE TABLE IF NOT EXISTS public.customer_status_history (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        customer_id BIGINT, username VARCHAR(100), old_status VARCHAR(20),
        new_status VARCHAR(20) NOT NULL, reason VARCHAR(40), note VARCHAR(500),
        changed_by VARCHAR(120), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE INDEX IF NOT EXISTS idx_cust_status_hist_tenant_created ON public.customer_status_history (tenant_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_cust_status_hist_customer ON public.customer_status_history (tenant_id, customer_id, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_cust_status_hist_left ON public.customer_status_history (tenant_id, new_status, created_at DESC)",
      `CREATE TABLE IF NOT EXISTS public.customer_status_daily (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        snapshot_date DATE NOT NULL, status VARCHAR(20) NOT NULL,
        package_id BIGINT, package_name VARCHAR(120), pop_id BIGINT, reseller_id BIGINT,
        customer_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_status_daily ON public.customer_status_daily (tenant_id, snapshot_date, status, COALESCE(package_id,0), COALESCE(pop_id,0), COALESCE(reseller_id,0))",
      "CREATE INDEX IF NOT EXISTS idx_customer_status_daily_date ON public.customer_status_daily (tenant_id, snapshot_date DESC)",
      "ALTER TABLE broadcast_logs ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE broadcast_recipients ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE broadcast_recipients ADD COLUMN IF NOT EXISTS customer_id BIGINT",
      "ALTER TABLE broadcast_recipients ADD COLUMN IF NOT EXISTS reactivated_at TIMESTAMPTZ",
      "CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_customer ON broadcast_recipients (tenant_id, customer_id, created_at DESC) WHERE customer_id IS NOT NULL"
    ]) await db.query(sql);
  } catch (error) {
    result.error = error.message;
    console.warn("[Database] Churn sync failed:", error.message);
  }
  return result;
}

async function syncFupColumns() {
  // Area #4 PR2: PPPoE FUP v1 package config + per-customer state.
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      "ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_enabled BOOLEAN NOT NULL DEFAULT FALSE",
      "ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_cap_bytes BIGINT",
      "ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_rate_limit VARCHAR(100)",
      "ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_throttle_profile VARCHAR(120)",
      "ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_reset_mode VARCHAR(20) NOT NULL DEFAULT 'cycle'",
      "ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_warn_percent INTEGER NOT NULL DEFAULT 80",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_throttled BOOLEAN NOT NULL DEFAULT FALSE",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_throttled_at TIMESTAMPTZ",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_warned_at TIMESTAMPTZ",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_cycle_bytes BIGINT NOT NULL DEFAULT 0",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_cycle_start DATE",
      "CREATE INDEX IF NOT EXISTS idx_customers_tenant_fup_throttled ON customers (tenant_id) WHERE fup_throttled = TRUE",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_override_mode VARCHAR(20) NOT NULL DEFAULT 'inherit'",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_cap_bytes BIGINT",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_rate_limit VARCHAR(100)",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_throttle_profile VARCHAR(120)",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_reset_mode VARCHAR(20)",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_manual_forced BOOLEAN NOT NULL DEFAULT FALSE",
      "ALTER TABLE packages ADD COLUMN IF NOT EXISTS fup_action_mode VARCHAR(20) NOT NULL DEFAULT 'throttle'",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_custom_action_mode VARCHAR(20)",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_warn_only_sent_at TIMESTAMPTZ",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_active_profile VARCHAR(120)",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_notice_sent_at TIMESTAMPTZ",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_baseline_bytes BIGINT NOT NULL DEFAULT 0",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS fup_baseline_cycle_start DATE",
      // Daily reset mode: refresh CHECK constraints on live DBs whose
      // schema.sql constraints predate 'daily'.
      "ALTER TABLE packages DROP CONSTRAINT IF EXISTS packages_fup_reset_mode_check",
      "ALTER TABLE packages ADD CONSTRAINT packages_fup_reset_mode_check CHECK (fup_reset_mode IN ('cycle','monthly_1st','daily'))",
      "ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_fup_custom_reset_mode_check",
      "ALTER TABLE customers ADD CONSTRAINT customers_fup_custom_reset_mode_check CHECK (fup_custom_reset_mode IS NULL OR fup_custom_reset_mode IN ('cycle','monthly_1st','daily'))"
    ]) await db.query(sql);
    // Backfill legacy throttled rows so panel/router syncs can preserve the
    // exact FUP profile before the next evaluator transition rewrites it.
    await db.query(`
      UPDATE customers c
         SET fup_active_profile = COALESCE(
           NULLIF(CASE WHEN c.fup_override_mode = 'custom' THEN c.fup_custom_throttle_profile ELSE NULL END, ''),
           (SELECT pk.fup_throttle_profile
              FROM packages pk
             WHERE pk.tenant_id = c.tenant_id
               AND (LOWER(pk.plan_name) = LOWER(c.package_name) OR LOWER(pk.profile_name) = LOWER(c.profile))
             ORDER BY pk.id ASC LIMIT 1)
         )
       WHERE c.fup_throttled = TRUE AND c.fup_active_profile IS NULL
    `);
  } catch (error) {
    result.error = error.message;
    console.warn("[Database] FUP sync failed:", error.message);
  }
  return result;
}

async function syncRouterRemoteAccess() {
  // PR1: Customer 360 router remote access columns + temp forward table.
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_port INTEGER",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_protocol VARCHAR(10) NOT NULL DEFAULT 'http'",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_brand VARCHAR(80)",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_detected_port INTEGER",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_detected_protocol VARCHAR(10)",
      "ALTER TABLE customers ADD COLUMN IF NOT EXISTS router_remote_detected_at TIMESTAMPTZ",
      "ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS vpn_client_id BIGINT",
      "ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS public_access_host VARCHAR(253)",
      "ALTER TABLE router_devices ADD COLUMN IF NOT EXISTS temp_forward_port_range VARCHAR(20)",
      `CREATE TABLE IF NOT EXISTS public.router_temp_forwards (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        router_device_id BIGINT REFERENCES router_devices(id) ON DELETE SET NULL,
        public_host VARCHAR(253) NOT NULL,
        public_port INTEGER NOT NULL CHECK (public_port >= 1 AND public_port <= 65535),
        target_ip VARCHAR(45) NOT NULL,
        target_port INTEGER NOT NULL CHECK (target_port >= 1 AND target_port <= 65535),
        protocol VARCHAR(10) NOT NULL DEFAULT 'http' CHECK (protocol IN ('http','https')),
        mikrotik_rule_id VARCHAR(40), comment_token VARCHAR(64) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed','expired')),
        created_by VARCHAR(120), expires_at TIMESTAMPTZ NOT NULL, closed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE INDEX IF NOT EXISTS idx_router_temp_forwards_tenant_status_expiry ON public.router_temp_forwards (tenant_id, status, expires_at)",
      "CREATE INDEX IF NOT EXISTS idx_router_temp_forwards_customer ON public.router_temp_forwards (tenant_id, customer_id, status)",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_router_temp_forwards_active_port ON public.router_temp_forwards (tenant_id, router_device_id, public_port) WHERE status = 'active'"
    ]) await db.query(sql);
  } catch (error) {
    result.error = error.message;
    console.warn("[Database] Router remote access sync failed:", error.message);
  }
  return result;
}

async function syncInvoiceVatTables() {
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS public.tax_rates (id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        name VARCHAR(80) NOT NULL DEFAULT 'VAT', rate_bp INTEGER NOT NULL DEFAULT 0, is_inclusive BOOLEAN NOT NULL DEFAULT TRUE,
        effective_from DATE NOT NULL DEFAULT CURRENT_DATE, is_default BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE INDEX IF NOT EXISTS idx_tax_rates_tenant_default ON public.tax_rates (tenant_id, is_default DESC, effective_from DESC)",
      `CREATE TABLE IF NOT EXISTS public.invoices (id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL, invoice_number VARCHAR(40) NOT NULL, seq BIGINT NOT NULL,
        source_type VARCHAR(40) NOT NULL DEFAULT 'renewal', source_id VARCHAR(120),
        subtotal_cents BIGINT NOT NULL DEFAULT 0, tax_rate_bp INTEGER NOT NULL DEFAULT 0, vat_cents BIGINT NOT NULL DEFAULT 0,
        total_cents BIGINT NOT NULL DEFAULT 0, paid_cents BIGINT NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'issued', issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), due_at DATE,
        snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_tenant_number ON public.invoices (tenant_id, invoice_number)",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_tenant_seq ON public.invoices (tenant_id, seq)",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_source ON public.invoices (tenant_id, source_type, source_id) WHERE source_id IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idx_invoices_tenant_customer ON public.invoices (tenant_id, customer_id, issued_at DESC)",
      `CREATE TABLE IF NOT EXISTS public.invoice_lines (id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        invoice_id BIGINT NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE, description VARCHAR(255) NOT NULL,
        quantity NUMERIC(10,2) NOT NULL DEFAULT 1, unit_cents BIGINT NOT NULL DEFAULT 0, subtotal_cents BIGINT NOT NULL DEFAULT 0,
        tax_rate_bp INTEGER NOT NULL DEFAULT 0, vat_cents BIGINT NOT NULL DEFAULT 0, total_cents BIGINT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "ALTER TABLE expenses ADD COLUMN IF NOT EXISTS vat_amount_cents BIGINT NOT NULL DEFAULT 0",
      "ALTER TABLE expenses ADD COLUMN IF NOT EXISTS channel VARCHAR(20) NOT NULL DEFAULT 'cash'"
    ]) await db.query(sql);
  } catch (error) { result.error = error.message; console.warn("[Database] Invoice/VAT sync failed:", error.message); }
  return result;
}

async function syncGlTables() {
  // PR2: double-entry GL core tables (also in schema.sql; boot sync so a
  // schema.sql rollback cannot leave accounting without its tables).
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS public.gl_accounts (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        code VARCHAR(20) NOT NULL, name VARCHAR(160) NOT NULL,
        type VARCHAR(20) NOT NULL CHECK (type IN ('asset','liability','equity','income','expense')),
        parent_id BIGINT REFERENCES public.gl_accounts(id) ON DELETE SET NULL,
        is_system BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_accounts_tenant_code ON public.gl_accounts (tenant_id, code)",
      `CREATE TABLE IF NOT EXISTS public.gl_journal_entries (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        entry_date DATE NOT NULL DEFAULT CURRENT_DATE,
        source_type VARCHAR(40) NOT NULL DEFAULT 'manual', source_id VARCHAR(120),
        memo VARCHAR(500), posted_by VARCHAR(120), period_key VARCHAR(7) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_entries_source ON public.gl_journal_entries (tenant_id, source_type, source_id) WHERE source_id IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idx_gl_entries_tenant_date ON public.gl_journal_entries (tenant_id, entry_date DESC, id DESC)",
      `CREATE TABLE IF NOT EXISTS public.gl_journal_lines (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        entry_id BIGINT NOT NULL REFERENCES public.gl_journal_entries(id) ON DELETE CASCADE,
        account_id BIGINT NOT NULL REFERENCES public.gl_accounts(id),
        debit_cents BIGINT NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
        credit_cents BIGINT NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
        CHECK (debit_cents = 0 OR credit_cents = 0), CHECK (debit_cents + credit_cents > 0))`,
      "CREATE INDEX IF NOT EXISTS idx_gl_lines_entry ON public.gl_journal_lines (tenant_id, entry_id)",
      "CREATE INDEX IF NOT EXISTS idx_gl_lines_account ON public.gl_journal_lines (tenant_id, account_id)",
      `CREATE TABLE IF NOT EXISTS public.gl_closed_periods (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        period_key VARCHAR(7) NOT NULL, closed_by VARCHAR(120),
        closed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_gl_closed_periods ON public.gl_closed_periods (tenant_id, period_key)"
    ]) await db.query(sql);
  } catch (error) {
    result.error = error.message;
    console.warn("[Database] GL sync failed:", error.message);
  }
  return result;
}

async function syncSaasBillingTables() {
  // PR3: SaaS self-service billing root tables (also in schema.sql).
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      "ALTER TABLE tenants ADD COLUMN IF NOT EXISTS owner_phone VARCHAR(40)",
      `CREATE TABLE IF NOT EXISTS public.tenant_usage_snapshots (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        snapshot_date DATE NOT NULL, active_subscribers INTEGER NOT NULL DEFAULT 0,
        total_customers INTEGER NOT NULL DEFAULT 0, routers INTEGER NOT NULL DEFAULT 0,
        plan_id INTEGER REFERENCES saas_plans(id) ON DELETE SET NULL,
        monthly_fee_cents BIGINT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_usage_snapshot_day ON public.tenant_usage_snapshots (tenant_id, snapshot_date)",
      `CREATE TABLE IF NOT EXISTS public.tenant_invoices (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        invoice_number VARCHAR(40) UNIQUE, plan_id INTEGER REFERENCES saas_plans(id) ON DELETE SET NULL,
        plan_name VARCHAR(120), kind VARCHAR(20) NOT NULL DEFAULT 'renew',
        period_start TIMESTAMPTZ, period_end TIMESTAMPTZ, days INTEGER NOT NULL DEFAULT 30,
        subtotal_cents BIGINT NOT NULL DEFAULT 0, proration_credit_cents BIGINT NOT NULL DEFAULT 0,
        total_cents BIGINT NOT NULL DEFAULT 0, paid_cents BIGINT NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'pending', payment_method VARCHAR(40), payment_ref VARCHAR(120),
        due_at TIMESTAMPTZ, paid_at TIMESTAMPTZ, snapshot_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE INDEX IF NOT EXISTS idx_tenant_invoices_tenant ON public.tenant_invoices (tenant_id, id DESC)",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_invoices_payment_ref ON public.tenant_invoices (payment_method, payment_ref) WHERE payment_ref IS NOT NULL AND status = 'paid'",
      `CREATE TABLE IF NOT EXISTS public.tenant_billing_events (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        invoice_id BIGINT REFERENCES public.tenant_invoices(id) ON DELETE SET NULL,
        event_type VARCHAR(40) NOT NULL, stage VARCHAR(40), channel VARCHAR(20), period_key VARCHAR(40),
        message TEXT, meta_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_tenant_billing_event_stage ON public.tenant_billing_events (tenant_id, event_type, stage, channel, period_key) WHERE stage IS NOT NULL AND period_key IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS idx_tenant_billing_events_tenant ON public.tenant_billing_events (tenant_id, created_at DESC)"
    ]) await db.query(sql);
  } catch (error) { result.error = error.message; console.warn("[Database] SaaS billing sync failed:", error.message); }
  return result;
}

async function syncRemoteRouterSessions() {
  // Remote App Code sessions (also in schema.sql). Runs as individual
  // statements BEFORE the single-transaction schema query, so a schema
  // rollback cannot leave the table missing (create-code then 500s and the
  // modal shows no code). customer_id is nullable for global codes.
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS public.remote_router_sessions (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        customer_id BIGINT, code_6digit VARCHAR(6) NOT NULL,
        app_secret_hash VARCHAR(128), session_token VARCHAR(128),
        gateway_ip VARCHAR(45), wifi_ssid VARCHAR(100), device_name VARCHAR(100),
        status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','stopped','expired')),
        pair_expires_at TIMESTAMPTZ, expires_at TIMESTAMPTZ,
        created_by VARCHAR(100), stopped_by VARCHAR(100),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), connected_at TIMESTAMPTZ, ended_at TIMESTAMPTZ)`,
      "ALTER TABLE public.remote_router_sessions ALTER COLUMN customer_id DROP NOT NULL",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_remote_router_code_live ON public.remote_router_sessions(code_6digit) WHERE status IN ('pending','active')",
      "CREATE INDEX IF NOT EXISTS idx_remote_router_tenant_customer ON public.remote_router_sessions(tenant_id,customer_id,id DESC)",
      "CREATE INDEX IF NOT EXISTS idx_remote_router_expiry ON public.remote_router_sessions(status,expires_at)"
    ]) await db.query(sql);
  } catch (error) { result.error = error.message; console.warn("[Database] Remote router sync failed:", error.message); }
  return result;
}

async function syncHotspotServerProfilesTable() {
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS public.hotspot_server_profiles (
        id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL DEFAULT 1,
        name VARCHAR(100) NOT NULL, router_id VARCHAR(100),
        hotspot_address VARCHAR(64) NOT NULL DEFAULT '', dns_name VARCHAR(255) NOT NULL DEFAULT '',
        html_directory VARCHAR(255) NOT NULL DEFAULT '', html_directory_override VARCHAR(255) NOT NULL DEFAULT '',
        login_by TEXT NOT NULL DEFAULT 'mac,http-pap,http-chap,cookie',
        http_cookie_lifetime VARCHAR(64) NOT NULL DEFAULT '3d',
        http_proxy VARCHAR(64) NOT NULL DEFAULT '', smtp_server VARCHAR(64) NOT NULL DEFAULT '',
        mac_auth_password VARCHAR(255) NOT NULL DEFAULT '', ssl_certificate VARCHAR(255) NOT NULL DEFAULT 'none',
        trial_uptime_limit VARCHAR(64) NOT NULL DEFAULT '', trial_uptime_reset VARCHAR(64) NOT NULL DEFAULT '',
        trial_user_profile VARCHAR(100) NOT NULL DEFAULT '',
        split_user_domain BOOLEAN NOT NULL DEFAULT FALSE, use_radius BOOLEAN NOT NULL DEFAULT FALSE,
        radius_accounting BOOLEAN NOT NULL DEFAULT FALSE, radius_default_domain VARCHAR(255) NOT NULL DEFAULT '',
        radius_location_id VARCHAR(255) NOT NULL DEFAULT '', radius_location_name VARCHAR(255) NOT NULL DEFAULT '',
        radius_mac_format VARCHAR(64) NOT NULL DEFAULT '', radius_interim_update VARCHAR(64) NOT NULL DEFAULT 'received',
        nas_port_type VARCHAR(64) NOT NULL DEFAULT '', rate_limit VARCHAR(128) NOT NULL DEFAULT '',
        sync_status VARCHAR(24) NOT NULL DEFAULT 'synced',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_hotspot_server_profiles_tenant_name ON public.hotspot_server_profiles (tenant_id, LOWER(name))",
      "CREATE INDEX IF NOT EXISTS idx_hotspot_server_profiles_tenant ON public.hotspot_server_profiles (tenant_id, id ASC)"
    ]) await db.query(sql);
  } catch (error) { result.error = error.message; console.warn("[Database] Hotspot server profiles sync failed:", error.message); }
  return result;
}

async function syncOltAssignments() {
  // These references cannot be created until routers, zones and POPs exist.
  await db.query(`
    ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS router_id BIGINT;
    ALTER TABLE network_devices ADD COLUMN IF NOT EXISTS zone_id INTEGER;
    DO $olt$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='network_devices'::regclass AND conname='network_devices_router_id_fkey') THEN
        ALTER TABLE network_devices ADD CONSTRAINT network_devices_router_id_fkey
          FOREIGN KEY (router_id) REFERENCES router_devices(id) ON DELETE SET NULL;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='network_devices'::regclass AND conname='network_devices_zone_id_fkey') THEN
        ALTER TABLE network_devices ADD CONSTRAINT network_devices_zone_id_fkey
          FOREIGN KEY (zone_id) REFERENCES zones(id) ON DELETE SET NULL;
      END IF;
    END $olt$;
    CREATE INDEX IF NOT EXISTS idx_network_devices_tenant_router ON network_devices (tenant_id, router_id);
    UPDATE network_devices d SET router_id = p.router_id
      FROM (
        SELECT tenant_id, olt_id, MIN(router_id) AS router_id
          FROM pops WHERE olt_id IS NOT NULL AND router_id IS NOT NULL
         GROUP BY tenant_id, olt_id HAVING COUNT(DISTINCT router_id) = 1
      ) p
      JOIN router_devices r ON r.id = p.router_id AND r.tenant_id = p.tenant_id
     WHERE d.tenant_id = p.tenant_id AND d.id = p.olt_id
       AND d.device_type = 'olt' AND d.router_id IS NULL;
  `);
}

async function syncZonesAndPopModernization() {
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS public.zones (
        id SERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL,
        pop_id INTEGER NULL,
        name VARCHAR(100) NOT NULL,
        code VARCHAR(32) NULL,
        notes TEXT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      "ALTER TABLE public.zones ADD COLUMN IF NOT EXISTS sub_zone TEXT NULL",
      "ALTER TABLE public.zones ADD COLUMN IF NOT EXISTS fiber_box TEXT NULL",
      "ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS sub_zone TEXT NULL",
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_zones_tenant_lower_name ON public.zones (tenant_id, LOWER(name))",
      "CREATE INDEX IF NOT EXISTS idx_zones_tenant_pop ON public.zones (tenant_id, pop_id)",
      "CREATE INDEX IF NOT EXISTS idx_zones_tenant_active ON public.zones (tenant_id, is_active, name)",
      "ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS zone_id INTEGER NULL REFERENCES public.zones(id) ON DELETE SET NULL",
      "CREATE INDEX IF NOT EXISTS idx_customers_tenant_zone ON public.customers (tenant_id, zone_id) WHERE zone_id IS NOT NULL",
      `CREATE TABLE IF NOT EXISTS public.sub_zones (
        id SERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL DEFAULT 1,
        zone_id INTEGER NOT NULL REFERENCES public.zones(id) ON DELETE CASCADE,
        name VARCHAR(150) NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_zones_tenant_zone_lower_name ON public.sub_zones (tenant_id, zone_id, LOWER(name))",
      "CREATE INDEX IF NOT EXISTS idx_sub_zones_tenant_zone ON public.sub_zones (tenant_id, zone_id)",
      "ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS sub_zone_id INTEGER NULL REFERENCES public.sub_zones(id) ON DELETE SET NULL",
      "CREATE INDEX IF NOT EXISTS idx_customers_tenant_sub_zone ON public.customers (tenant_id, sub_zone_id) WHERE sub_zone_id IS NOT NULL",
      `INSERT INTO public.sub_zones (tenant_id, zone_id, name)
       SELECT DISTINCT z.tenant_id, z.id, LEFT(BTRIM(z.sub_zone), 150)
         FROM public.zones z
        WHERE NULLIF(BTRIM(COALESCE(z.sub_zone, '')), '') IS NOT NULL
       ON CONFLICT (tenant_id, zone_id, LOWER(name)) DO NOTHING`,
      `INSERT INTO public.sub_zones (tenant_id, zone_id, name)
       SELECT DISTINCT c.tenant_id, c.zone_id, LEFT(BTRIM(c.sub_zone), 150)
         FROM public.customers c
         JOIN public.zones z ON z.id = c.zone_id AND z.tenant_id = c.tenant_id
        WHERE c.zone_id IS NOT NULL
          AND NULLIF(BTRIM(COALESCE(c.sub_zone, '')), '') IS NOT NULL
       ON CONFLICT (tenant_id, zone_id, LOWER(name)) DO NOTHING`,
      `UPDATE public.customers c
          SET sub_zone_id = sz.id
         FROM public.sub_zones sz
        WHERE c.sub_zone_id IS NULL
          AND c.zone_id = sz.zone_id
          AND c.tenant_id = sz.tenant_id
          AND NULLIF(BTRIM(COALESCE(c.sub_zone, '')), '') IS NOT NULL
          AND LOWER(BTRIM(c.sub_zone)) = LOWER(sz.name)`,
      "ALTER TABLE public.hotspot_vouchers ADD COLUMN IF NOT EXISTS zone_id INTEGER NULL REFERENCES public.zones(id) ON DELETE SET NULL",
      "CREATE INDEX IF NOT EXISTS idx_hotspot_vouchers_tenant_zone ON public.hotspot_vouchers (tenant_id, zone_id) WHERE zone_id IS NOT NULL",
      "ALTER TABLE public.connection_requests ADD COLUMN IF NOT EXISTS zone_id INTEGER NULL REFERENCES public.zones(id) ON DELETE SET NULL",
      "CREATE INDEX IF NOT EXISTS idx_connection_requests_tenant_zone ON public.connection_requests (tenant_id, zone_id) WHERE zone_id IS NOT NULL",
      `DO $$ DECLARE fk RECORD; BEGIN
        IF to_regclass('public.pops') IS NOT NULL THEN
          ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS pop_type VARCHAR(20) NOT NULL DEFAULT 'own';
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pops_pop_type_check' AND conrelid = 'public.pops'::regclass) THEN
            ALTER TABLE public.pops ADD CONSTRAINT pops_pop_type_check CHECK (pop_type IN ('own', 'reseller'));
          END IF;
          ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS olt_id BIGINT NULL;
          ALTER TABLE public.pops ADD COLUMN IF NOT EXISTS router_id BIGINT NULL;
          CREATE INDEX IF NOT EXISTS idx_pops_tenant_type ON public.pops (tenant_id, pop_type, status);
          CREATE INDEX IF NOT EXISTS idx_pops_olt_id ON public.pops (tenant_id, olt_id) WHERE olt_id IS NOT NULL;
          UPDATE public.pops SET pop_type = 'reseller' WHERE reseller_id IS NOT NULL AND pop_type <> 'reseller';
          IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'zones_pop_id_fkey' AND conrelid = 'public.zones'::regclass) THEN
            ALTER TABLE public.zones ADD CONSTRAINT zones_pop_id_fkey FOREIGN KEY (pop_id) REFERENCES public.pops(id) ON DELETE SET NULL;
          END IF;
        END IF;
        IF to_regclass('public.pop_hotspot_bindings') IS NOT NULL THEN
          ALTER TABLE public.pop_hotspot_bindings ALTER COLUMN ip_pool DROP NOT NULL;
          ALTER TABLE public.pop_hotspot_bindings ALTER COLUMN hotspot_server SET DEFAULT 'all';
        END IF;
        IF to_regclass('public.reseller_voucher_batches') IS NOT NULL THEN
          ALTER TABLE public.reseller_voucher_batches ALTER COLUMN pop_id DROP NOT NULL;
          ALTER TABLE public.reseller_voucher_batches ALTER COLUMN binding_id DROP NOT NULL;
          ALTER TABLE public.reseller_voucher_batches ALTER COLUMN package_id DROP NOT NULL;
          -- Drop EVERY existing FK on pop_id, binding_id, and package_id
          -- (legacy RESTRICT constraints included), then add ON DELETE SET NULL.
          FOR fk IN
            SELECT c.conname FROM pg_constraint c
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
            WHERE c.conrelid = 'public.reseller_voucher_batches'::regclass
              AND c.contype = 'f' AND a.attname IN ('pop_id', 'binding_id', 'package_id')
          LOOP
            EXECUTE format('ALTER TABLE public.reseller_voucher_batches DROP CONSTRAINT %I', fk.conname);
          END LOOP;
          ALTER TABLE public.reseller_voucher_batches
            ADD CONSTRAINT reseller_voucher_batches_pop_fk
            FOREIGN KEY (pop_id) REFERENCES public.pops(id) ON DELETE SET NULL;
          IF to_regclass('public.pop_hotspot_bindings') IS NOT NULL THEN
            ALTER TABLE public.reseller_voucher_batches
              ADD CONSTRAINT reseller_voucher_batches_binding_fk
              FOREIGN KEY (binding_id) REFERENCES public.pop_hotspot_bindings(id) ON DELETE SET NULL;
          END IF;
          IF to_regclass('public.pop_hotspot_packages') IS NOT NULL THEN
            ALTER TABLE public.reseller_voucher_batches
              ADD CONSTRAINT reseller_voucher_batches_package_fk
              FOREIGN KEY (package_id) REFERENCES public.pop_hotspot_packages(id) ON DELETE SET NULL;
          END IF;
        END IF;
      END $$`
    ]) await db.query(sql);
  } catch (error) { result.error = error.message; console.warn("[Database] Zones & POP modernization sync failed:", error.message); }
  return result;
}

async function syncResellerPhase2Tables() {
  const result = { skipped: false, error: null };
  try {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS public.reseller_allowed_packages (
        id BIGSERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL,
        reseller_id INTEGER NOT NULL,
        service_type VARCHAR(16) NOT NULL CHECK (service_type IN ('pppoe', 'hotspot')),
        package_key VARCHAR(120) NOT NULL,
        is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
        wholesale_price NUMERIC(14,2) NULL CHECK (wholesale_price IS NULL OR wholesale_price >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      "CREATE UNIQUE INDEX IF NOT EXISTS uq_reseller_allowed_packages_key ON public.reseller_allowed_packages (tenant_id, reseller_id, service_type, LOWER(package_key))",
      "CREATE INDEX IF NOT EXISTS idx_reseller_allowed_packages_lookup ON public.reseller_allowed_packages (tenant_id, reseller_id, service_type, is_enabled)",
      `CREATE TABLE IF NOT EXISTS public.reseller_topup_requests (
        id BIGSERIAL PRIMARY KEY,
        tenant_id INTEGER NOT NULL,
        reseller_id INTEGER NOT NULL,
        request_type VARCHAR(24) NOT NULL DEFAULT 'wallet_topup' CHECK (request_type IN ('wallet_topup', 'receivable_settlement')),
        amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
        payment_method VARCHAR(60) NOT NULL,
        reference_code VARCHAR(120) NULL,
        notes TEXT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
        admin_note TEXT NULL,
        reviewed_by VARCHAR(100) NULL,
        reviewed_at TIMESTAMPTZ NULL,
        ledger_entry_id BIGINT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`,
      "CREATE INDEX IF NOT EXISTS idx_reseller_topup_requests_tenant_status ON public.reseller_topup_requests (tenant_id, status, created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_reseller_topup_requests_reseller ON public.reseller_topup_requests (tenant_id, reseller_id, created_at DESC)"
    ]) await db.query(sql);
  } catch (error) { result.error = error.message; console.warn("[Database] Reseller Phase 2 tables sync failed:", error.message); }
  return result;
}

async function syncRouterResourceCacheColumns() {
  const result = { error: null };
  try {
    for (const sql of [
      "ALTER TABLE public.router_devices ADD COLUMN IF NOT EXISTS resource_cache_json JSONB NOT NULL DEFAULT '{}'::jsonb",
      "ALTER TABLE public.router_devices ADD COLUMN IF NOT EXISTS resource_cached_at TIMESTAMPTZ NULL",
      "ALTER TABLE public.router_devices ADD COLUMN IF NOT EXISTS telemetry_json JSONB NOT NULL DEFAULT '{}'::jsonb",
      "ALTER TABLE public.router_devices ADD COLUMN IF NOT EXISTS telemetry_cached_at TIMESTAMPTZ NULL"
    ]) await db.query(sql);
  } catch (error) { result.error = error.message; console.warn("[Database] Router resource cache columns sync failed:", error.message); }
  return result;
}


// Normalize legacy customers.status before schema.sql adds
// customers_status_check, so existing production rows (mixed case,
// whitespace, NULL, legacy values like 'disabled'/'deleted') can never
// crash startup initialization. Unknown values map to 'inactive'
// (no customer data lost, service not silently reactivated).
async function normalizeCustomerStatuses(database=db){
  try{
    await database.query(`UPDATE customers SET status=CASE
      WHEN LOWER(BTRIM(COALESCE(status,''))) IN ('active','inactive','left','expired','suspended') THEN LOWER(BTRIM(status))
      WHEN LOWER(BTRIM(COALESCE(status,''))) IN ('disabled','disable','deactivated','pending') THEN 'inactive'
      WHEN LOWER(BTRIM(COALESCE(status,''))) IN ('deleted','removed','terminated','cancelled','canceled') THEN 'left'
      WHEN LOWER(BTRIM(COALESCE(status,''))) IN ('expire','overdue','due') THEN 'expired'
      ELSE 'inactive' END
      WHERE status IS NULL OR status<>LOWER(BTRIM(status)) OR LOWER(BTRIM(status)) NOT IN ('active','inactive','left','expired','suspended')`);
  }catch(error){
    if(error?.code!=="42P01")console.error("[Database] customers.status normalization failed:",error.message);
  }
}

async function initializeDatabase() {
  const connected = await db.testConnection();
  if (!connected) {
    console.warn("[Database] Schema initialization skipped because PostgreSQL is unavailable.");
    return { skipped: true, connected: false };
  }
  const tenantContext = require("../services/tenantContext");
  return tenantContext.runUnscoped(async () => {
    // Runs BEFORE the schema query: the narrowed transactions status CHECK
    // in db/schema.sql only applies once every `unmatched`/`duplicate` row
    // is already gone.
    await normalizeCustomerStatuses();
    await removeUnmatchedTransactions();
    // Runs BEFORE the schema query, AFTER the cleanup: the 13 OLT columns
    // on network_devices are added as individual statements, so they exist
    // even if the single all-or-nothing schema query later fails and rolls
    // back (which is what left `protocol` missing on live after PR #313).
    try { await db.query(`CREATE TABLE IF NOT EXISTS notification_delivery_outbox (
      id BIGSERIAL PRIMARY KEY, tenant_id INTEGER NOT NULL, channel VARCHAR(20) NOT NULL CHECK (channel IN ('whatsapp','sms')),
      recipient VARCHAR(40) NOT NULL, message TEXT NOT NULL, event_key VARCHAR(80) NOT NULL,
      idempotency_key VARCHAR(200) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'pending',
      retry_count INTEGER NOT NULL DEFAULT 0, next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_error TEXT, sent_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, idempotency_key))`);
    await db.query("CREATE INDEX IF NOT EXISTS idx_notif_outbox_due ON notification_delivery_outbox (tenant_id,status,next_retry_at)"); } catch (e) { console.warn("[Database] Notification outbox sync skipped:", e.message); }
    try {
      await db.query("CREATE INDEX IF NOT EXISTS idx_transactions_tenant_created_at ON transactions (tenant_id, created_at DESC)");
      await db.query("CREATE INDEX IF NOT EXISTS idx_customers_tenant_status_expiration ON customers (tenant_id, status, expiration_date)");
    } catch (e) { console.warn("[Database] Dashboard index sync skipped:", e.message); }
    await syncOltDeviceColumns();
    await syncRemoteRouterSessions();
    // DB-01: Ensure prerequisite tables altered/referenced by db/schema.sql
    // (resellers, pops) exist before db/schema.sql runs on a fresh database.
    await syncCoreResellerAndPopTables();
    const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
    await db.query(schema);
    // DB-01 & DB-04: Standalone idempotent migrations required by active runtime consumers.
    for (const migrationFile of [
      "20261030_reseller_voucher_billing_v1_3.sql",
      "20261206_customer_wallet.sql",
      "20261202_customer_last_seen_at.sql",
      "20261204_brand_assets.sql",
      "20261206_wallet_topup_requests.sql"
    ]) {
      await db.query(fs.readFileSync(path.join(__dirname, "..", "migrations", migrationFile), "utf8"));
    }
    // RES-03/RES-02 canonical columns on fresh + existing schemas.
    for (const sql of [
      "ALTER TABLE public.pop_hotspot_packages ADD COLUMN IF NOT EXISTS data_limit_bytes BIGINT",
      "ALTER TABLE public.pop_hotspot_packages ADD COLUMN IF NOT EXISTS validity_seconds BIGINT",
      "ALTER TABLE public.pop_hotspot_packages ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE",
      "ALTER TABLE public.reseller_ledger_entries ADD COLUMN IF NOT EXISTS customer_id BIGINT",
      "ALTER TABLE public.reseller_settlements ADD COLUMN IF NOT EXISTS external_reference VARCHAR(160)"
    ]) {
      try { await db.query(sql); } catch (e) { console.warn("[Database] Canonical column sync skipped:", e.message); }
    }
    await syncOltDeviceColumns();
    await syncPopPppoeServerColumns();
    await syncResellerDeletedAtColumn();
    await syncOltInventoryColumns();
    await syncHotspotUsageTables();
    await syncVpnChrTables();
    await syncOltOutageTable();
    await syncOltSignalHistoryTable();
    await syncIpdrTable();
    await syncRouterBackupAndHandoverTables();
    await syncInventoryAndDispatchSchema();
    await syncReferralSchema();
    await syncPgwSchema();
    await syncMultiTenantSchema();
    await db.query("ALTER TABLE transactions ADD COLUMN IF NOT EXISTS renewal_key TEXT, ADD COLUMN IF NOT EXISTS renewal_customer_id BIGINT, ADD COLUMN IF NOT EXISTS renewal_expiry DATE");
    await db.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_direct_renewal_key ON transactions(tenant_id,renewal_key) WHERE renewal_key IS NOT NULL");
    await db.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_pgw_external_trx ON pgw_checkout_sessions(UPPER(BTRIM(gateway_trx_id))) WHERE gateway_trx_id IS NOT NULL");
    await db.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_normalized_trx ON transactions(UPPER(BTRIM(trx_id))) WHERE NULLIF(BTRIM(trx_id),'') IS NOT NULL");
    await syncRateLimitsAndIndexes();
    await syncHotspotServerProfilesTable();
    await syncZonesAndPopModernization();
    await syncOltAssignments();
    await syncResellerPhase2Tables();
    await syncRouterResourceCacheColumns();
    await syncMultiTenantUniqueConstraints();
    await syncHotPathIndexes();
    await syncDirectPopPerTenant();
    await syncReportSubscriptionsTable();
    await syncTotpAuditColumns();
    await syncBackupHistoryTables();
    await syncChurnTables();
    await syncIpamTables();
    await syncFupColumns();
    await syncRouterRemoteAccess();
    await syncInvoiceVatTables();
    await syncGlTables();
    await syncSaasBillingTables();
    console.log("[Database] Schema initialized.");
    return { skipped: false, connected: true };
  });
}
module.exports = { syncOltAssignments, initializeDatabase, initDB: initializeDatabase, syncCoreResellerAndPopTables, normalizeCustomerStatuses, removeUnmatchedTransactions, syncOltDeviceColumns, syncPopPppoeServerColumns, syncResellerDeletedAtColumn, syncDirectPopPerTenant, syncOltInventoryColumns, syncHotspotUsageTables, syncVpnChrTables, syncOltOutageTable, syncIpdrTable, syncRouterBackupAndHandoverTables, syncInventoryAndDispatchSchema, syncReferralSchema, syncPgwSchema, syncMultiTenantSchema, syncMultiTenantUniqueConstraints, syncRateLimitsAndIndexes, syncHotPathIndexes, syncReportSubscriptionsTable, syncTotpAuditColumns, syncBackupHistoryTables, syncIpamTables, syncChurnTables, syncFupColumns, syncRouterRemoteAccess, syncInvoiceVatTables, syncGlTables, syncSaasBillingTables, syncRemoteRouterSessions, syncHotspotServerProfilesTable, syncZonesAndPopModernization, syncResellerPhase2Tables, syncRouterResourceCacheColumns, CREATE_INBOX_SQL };
