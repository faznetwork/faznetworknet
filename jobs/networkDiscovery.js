const db = require("../db");
const mikrotikService = require("../services/mikrotikService");

const NETWORK_DISCOVERY_LOCK_KEY = 20261216;
async function withJobLock(fn) {
  let lockClient = null;
  let lockHeld = false;
  try {
    try {
      lockClient = await db.getPool().connect();
      const lockRes = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [NETWORK_DISCOVERY_LOCK_KEY]);
      lockHeld = lockRes.rows?.[0]?.locked === true;
      if (!lockHeld) {
        console.log("[NETWORK DISCOVERY] Skipped: another instance holds the lock.");
        return { skipped: true, reason: "lock-held" };
      }
    } catch (lockErr) {
      console.warn("[NETWORK DISCOVERY] Advisory lock unavailable (" + lockErr.message + "); running without it.");
    }
    return await fn();
  } finally {
    if (lockClient) {
      try { if (lockHeld) await lockClient.query("SELECT pg_advisory_unlock($1)", [NETWORK_DISCOVERY_LOCK_KEY]); } catch (_) {}
      lockClient.release();
    }
  }
}

let running = false;
let lastObservationPruneAt = 0;

// Observations are append-only history; without pruning the table grows by
// sessions x 144/day forever. Prune >30d rows in bounded batches, at most
// hourly per process (tenant-scoped by the SQL rewriter like other queries).
async function pruneOldObservations() {
  const now = Date.now();
  if (now - lastObservationPruneAt < 60 * 60 * 1000) return 0;
  lastObservationPruneAt = now;
  let total = 0;
  for (let batch = 0; batch < 10; batch++) {
    const result = await db.query(
      `DELETE FROM network_observations
        WHERE id IN (SELECT id FROM network_observations
                      WHERE observed_at < NOW() - INTERVAL '30 days'
                      ORDER BY observed_at ASC LIMIT 1000)`
    );
    total += result.rowCount || 0;
    if (!result.rowCount || result.rowCount < 1000) break;
  }
  if (total) console.log("[NETWORK DISCOVERY] Pruned " + total + " network_observations older than 30 days.");
  return total;
}

async function runNetworkDiscovery() {
  if (running) return { skipped: true, reason: "previous_run_active" };
  running = true;
  let runId = null;
  let source = null;
  try {
    await pruneOldObservations().catch((error) => console.warn("[NETWORK DISCOVERY] Observation prune failed:", error.message));
    // Only explicitly enabled RouterOS sources may be scanned in the background.
    const sourceResult = await db.query(
      "SELECT s.id AS source_id, s.device_id FROM network_discovery_sources s JOIN network_devices d ON d.id=s.device_id WHERE s.enabled=TRUE AND s.protocol IN ('routeros_api','mikrotik_api') AND d.device_type='mikrotik' ORDER BY s.id LIMIT 1"
    );
    if (!sourceResult.rowCount) {
      console.info("[NETWORK DISCOVERY] Skipped: no enabled MikroTik discovery source.");
      return { skipped: true, reason: "no_enabled_mikrotik_discovery_source" };
    }
    source = sourceResult.rows[0];
    const deviceId = source.device_id;

    // Create the run before opening sockets so connection failures are visible in history.
    await db.query(
      "UPDATE network_discovery_sources SET last_attempt_at=NOW(),last_status='pending',last_error=NULL,updated_at=NOW() WHERE id=$1",
      [source.source_id]
    );
    const created = await db.query(
      "INSERT INTO network_discovery_runs (source_id,device_id,run_type,status,details) VALUES ($1,$2,'scheduled','running',$3::jsonb) RETURNING id",
      [source.source_id, deviceId, JSON.stringify({ collector: "mikrotik-read-only", cadence: "10m" })]
    );
    runId = created.rows[0].id;

    // Discovery is observation-only: no RouterOS provisioning/configuration calls.
    const [sessions, bridgeResult, router] = await Promise.all([
      mikrotikService.getActiveSessions(),
      mikrotikService.getBridgeHosts().then(
        (hosts) => ({ hosts, available: true }),
        (error) => {
          console.warn("[NETWORK DISCOVERY] Bridge host table unavailable:", error.message);
          return { hosts: [], available: false, error: String(error.message || "Bridge host query failed").slice(0, 500) };
        }
      ),
      mikrotikService.testConnection()
    ]);
    const bridgeHosts = bridgeResult.hosts;
    let matched = 0;
    let unmatched = 0;
    let discovered = 0;

    await db.query(
      "UPDATE network_discovery_runs SET details=$2::jsonb WHERE id=$1",
      [runId, JSON.stringify({ router, collector: "mikrotik-read-only", cadence: "10m", bridgeHostsAvailable: bridgeResult.available, bridgeHostsError: bridgeResult.error || null })]
    );

    for (const session of sessions) {
      const username = String(session.username || "").trim().slice(0, 100);
      if (!username) continue;
      const result = await db.query(
        "SELECT id,username FROM customers WHERE LOWER(username)=LOWER($1) LIMIT 2",
        [username]
      );
      const customer = result.rows.length === 1 ? result.rows[0] : null;
      const status = customer ? "matched" : result.rows.length > 1 ? "ambiguous" : "unmatched";
      const observedValue = {
        username,
        ip: String(session.address || "").slice(0, 64) || null,
        routerMac: String(session.callerId || "").slice(0, 100) || null,
        uptime: String(session.uptime || "").slice(0, 100) || null,
        service: String(session.service || "pppoe").slice(0, 40)
      };
      // Dedupe: same username + IP + router MAC already observed within 1h
      // adds no new evidence, so skip the insert (was 1 row/session/10min).
      const inserted = await db.query(
        `INSERT INTO network_observations
          (discovery_run_id,source_device_id,customer_id,observation_type,identity_type,identity_value,observed_value,match_status,match_confidence,evidence)
         SELECT $1,$2,$3,'pppoe_session','pppoe_username',$4,$5::jsonb,$6,$7,$8::jsonb
          WHERE NOT EXISTS (
            SELECT 1 FROM network_observations
             WHERE observation_type='pppoe_session'
               AND LOWER(identity_value)=LOWER($4)
               AND observed_value->>'ip' IS NOT DISTINCT FROM $5::jsonb->>'ip'
               AND observed_value->>'routerMac' IS NOT DISTINCT FROM $5::jsonb->>'routerMac'
               AND observed_at > NOW() - INTERVAL '1 hour')`,
        [runId, deviceId, customer?.id || null, username, JSON.stringify(observedValue), status,
          customer ? 1 : null, JSON.stringify({ rule: customer ? "exact_case_insensitive_pppoe_username" : "no_unique_customer_match", source: "mikrotik_ppp_active" })]
      );
      if (!inserted.rowCount) continue;
      discovered++;
      if (customer) matched++; else unmatched++;
    }

    for (const host of bridgeHosts) {
      const mac = String(host.macAddress || "").trim().slice(0, 32);
      if (!mac) continue;
      const hostValue = JSON.stringify({ interface: host.interface || null, bridge: host.bridge || null, vlanId: host.vlanId || null, dynamic: Boolean(host.dynamic) });
      const duplicate = await db.query(
        `SELECT id FROM network_observations
         WHERE source_device_id IS NOT DISTINCT FROM $1
           AND observation_type='bridge_host'
           AND LOWER(identity_value)=LOWER($2)
           AND observed_value=$3::jsonb
           AND observed_at > NOW() - INTERVAL '1 hour'
         LIMIT 1`,
        [deviceId, mac, hostValue]
      );
      if (duplicate.rowCount) continue;
      await db.query(
        `INSERT INTO network_observations
          (discovery_run_id,source_device_id,observation_type,identity_type,identity_value,observed_value,match_status,evidence)
         VALUES ($1,$2,'bridge_host','mac_address',$3,$4::jsonb,'unmatched',$5::jsonb)`,
        [runId, deviceId, mac, hostValue,
          JSON.stringify({ rule: "no_customer_identity_inferred", source: "mikrotik_bridge_host" })]
      );
      discovered++;
      unmatched++;
    }


    const status = bridgeResult.available ? "succeeded" : "partial";
    const sourceStatus = bridgeResult.available ? "connected" : "partial";
    await db.query(
      "UPDATE network_discovery_runs SET status=$2,finished_at=NOW(),discovered_count=$3,matched_count=$4,unmatched_count=$5 WHERE id=$1",
      [runId, status, discovered, matched, unmatched]
    );
    await db.query(
      "UPDATE network_discovery_sources SET last_success_at=NOW(),last_status=$2,last_error=$3,updated_at=NOW() WHERE id=$1",
      [source.source_id, sourceStatus, bridgeResult.error || null]
    );
    await db.query("UPDATE network_devices SET last_seen_at=NOW(),updated_at=NOW() WHERE id=$1", [deviceId]);
    console.log("[NETWORK DISCOVERY] run=" + runId + " status=" + status + " sessions=" + sessions.length + " bridgeMacs=" + bridgeHosts.length + " matched=" + matched + " unmatched=" + unmatched);
    return { runId, status, discovered, matched, unmatched };
  } catch (error) {
    if (runId) {
      await db.query(
        "UPDATE network_discovery_runs SET status='failed',finished_at=NOW(),error_message=$2 WHERE id=$1",
        [runId, String(error.message || "Discovery failed").slice(0, 1000)]
      ).catch((writeError) => console.warn("[NETWORK DISCOVERY] Could not mark run failed:", writeError.message));
    }
    if (source?.source_id) {
      await db.query(
        "UPDATE network_discovery_sources SET last_status='failed',last_error=$2,updated_at=NOW() WHERE id=$1",
        [source.source_id, String(error.message || "Discovery failed").slice(0, 1000)]
      ).catch((writeError) => console.warn("[NETWORK DISCOVERY] Could not mark source failed:", writeError.message));
    }
    console.warn("[NETWORK DISCOVERY] Scheduled read-only scan failed:", error.message);
    return { failed: true, message: error.message };
  } finally {
    running = false;
  }
}

function startNetworkDiscovery() {
  const tenantContext = require("../services/tenantContext");
  const runAll = () => withJobLock(() => tenantContext.forEachActiveTenant(() => runNetworkDiscovery()));
  // First run occurs after schema initialization. A failed router connection is
  // recorded/logged and does not prevent the web process from starting.
  runAll().catch((error) => console.warn("[NETWORK DISCOVERY] Initial run failed:", error.message));
  return setInterval(() => {
    runAll().catch((error) => console.warn("[NETWORK DISCOVERY] Scheduled run failed:", error.message));
  }, 10 * 60 * 1000);
}

module.exports = { runNetworkDiscovery, startNetworkDiscovery };
