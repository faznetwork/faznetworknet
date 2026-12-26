'use strict';
const coordinator = require('../services/olt/coordinator');
const endpointPolicy = require('../services/olt/endpointPolicy');
const observation = require('../services/olt/observation');
const signalHistory = require('../services/olt/signalHistory');

/**
 * OLT management API.
 *
 * Read-only toward the OLT and the router, except the 1-click bind (which
 * only writes the customer's ONU identity columns plus an audit row).
 * Telemetry is never invented: rows without a valid ONU MAC / ONU ID are
 * skipped, unverified vendors return needs_verification, and the Customer 360
 * telemetry endpoint serves the DB cache only (unless ?refresh=1 on a
 * direct-mode device, with a bounded poll and a cache fallback).
 */
const db = require('../db');
const appSettings = require('../services/appSettings');
const { decryptEmailSecret } = require('../services/emailService');
const oltService = require('../services/olt');
const vsolWebui = require('../services/olt/vsolWebui');
const vsolCli = require('../services/olt/vsolCli');
const { statusValue: vsolStatusValue, pollUplinkTraffic } = require('../services/olt/vsol');
const mikrotikService = require('../services/mikrotikService');
const deviceCredentials = require('../services/deviceCredentials');
const { parseOpticalRows } = require('../lib/network/opticalRows');
const { normalizeMac } = require('../lib/network/macMatcher');
const { classifyOpticalSignal, classifyRxBucket, rxHealthBand, getTelemetryFreshness } = require('../services/olt/telemetryHealth');
const tenantContext = require('../services/tenantContext');
// VSOL EPON status mapping (MIB 1.3.6.1.4.1.37950.1.1.5.12.1.12.1.5):
// statusRaw "1" = online, "2" = offline, "3" = los. The RouterOS collector
// sends status "unknown" and the real SNMP status in raw.statusRaw.
const { logAuditAction, getAdminId, getIpAddress } = require('../utils/auditLogger');

const DEVICE_COLUMNS = `
  connection_mode AS "connectionMode", protocol,
  id, tenant_id AS "tenantId", router_id AS "routerId", device_type AS "deviceType", name, vendor, model,
  host(management_ip) AS "managementIp",
  management_port AS "managementPort",
  management_username AS "managementUsername",
  (encrypted_management_password IS NOT NULL) AS "hasManagementPassword",
  encrypted_management_password AS "encryptedManagementPassword",
  snmp_version AS "snmpVersion",
  snmp_port AS "snmpPort",
  snmp_community_encrypted AS "snmpCommunityEncrypted",
  (snmp_community_encrypted IS NOT NULL) AS "hasSnmpCommunity",
  technology, oid_overrides AS "oidOverrides",
  last_seen_at AS "lastSeenAt",
  last_test_at AS "lastTestAt",
  last_test_status AS "lastTestStatus",
  last_test_message AS "lastTestMessage"`;

const INVENTORY_COLUMNS = `
  id, olt_device_id AS "oltDeviceId", onu_id AS "onuId",
  pon_port AS "ponPort", onu_mac::text AS "onuMac",
  onu_serial AS "onuSerial", status,
  rx_power_dbm AS "rxPowerDbm", tx_power_dbm AS "txPowerDbm",
  learned_macs AS "learnedMacs",
  observed_at AS "observedAt", received_at AS "receivedAt",
  optical_observed_at AS "opticalObservedAt",
  splitter_label AS "splitterLabel",
  offline_reason AS "offlineReason",
  description,
  vlan_id AS "vlanId"`;

const CUSTOMER_MATCH_COLUMNS = `
  id, username, full_name AS "fullName", phone,
  router_mac AS "routerMac", onu_mac AS "onuMac",
  onu_serial AS "onuSerial", olt_pon_port AS "oltPonPort"`;

const ALLOWED_STATUSES = new Set(['online', 'offline', 'los', 'power_off', 'unknown']);

// Legacy records without a connection mode used private addresses for collectors.
function isPrivateIp(host) {
  const ip = String(host || '').trim();
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id >= 1 ? id : null;
}

function sendError(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function normalizeStatus(value) {
  const status = String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (status === 'poweroff' || status === 'power_off') return 'power_off';
  return ALLOWED_STATUSES.has(status) ? status : 'unknown';
}

function validPower(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < -50 || n > 10) return null;
  return Math.round(n * 100) / 100;
}

function normalizeLearnedMacs(reading) {
  const raw = reading?.raw?.clientMacs || reading?.learnedMacs || reading?.learned_macs || [];
  if (!Array.isArray(raw)) return [];
  return raw.map((m) => normalizeMac(m)).filter(Boolean);
}

/**
 * Validate one incoming reading. Uses lib/network/opticalRows.js for the
 * MAC / RX-power parsing. Accepts only rows with a valid ONU MAC and a
 * valid onuId; anything else returns null (the caller counts it as skipped).
 * A missing RX power does not reject the row — an offline ONU may report
 * no optical power — it is stored as NULL.
 */
function normalizeIncomingReading(reading) {
  if (!reading || typeof reading !== 'object') return null;
  const onuId = String(reading.onuId || reading.onu_id || '').trim();
  const mac = normalizeMac(reading.onuMac || reading.onu_mac || reading.macAddress || reading.mac);
  if (!onuId || !mac) return null;
  let rxPowerDbm = null;
  try {
    const parsed = parseOpticalRows([{
      macAddress: mac,
      rxPowerDbm: reading.rxPowerDbm ?? reading.rx_power_dbm ?? null,
      onuId,
      ponPort: reading.ponPort || reading.pon_port || ''
    }]);
    rxPowerDbm = parsed[0] ? parsed[0].rxPowerDbm : null;
  } catch (_) {
    rxPowerDbm = validPower(reading.rxPowerDbm ?? reading.rx_power_dbm);
  }
  const observedRaw = reading.observedAt ?? reading.observed_at;
  const observedAt = observedRaw != null ? new Date(observedRaw) : new Date();
  if (!Number.isFinite(observedAt.getTime()) || observedAt.getTime() > Date.now()) return null;
  // The RouterOS collector sends status "unknown" and the real SNMP status
  // in raw.statusRaw (VSOL EPON: "1" = online, "2" = offline, "3" = los).
  // Map it so online ONUs are saved as online and counted, instead of
  // every reading landing as "unknown" and the card showing "0 online".
  let status = normalizeStatus(reading.status);
  if (status === 'unknown') {
    const raw = reading.raw && typeof reading.raw === 'object' ? reading.raw : {};
    const mapped = vsolStatusValue(raw.statusRaw ?? raw.status_raw ?? null);
    if (mapped !== 'unknown') status = mapped;
  }
  return {
    onuId,
    onuMac: mac,
    onuSerial: String(reading.onuSerial || reading.onu_serial || '').trim() || null,
    ponPort: String(reading.ponPort || reading.pon_port || '').trim() || null,
    status,
    rxPowerDbm,
    txPowerDbm: validPower(reading.txPowerDbm ?? reading.tx_power_dbm),
    learnedMacs: normalizeLearnedMacs(reading),
    pppoeUsername: String(reading.pppoeUsername || reading.pppoe_username || '').trim() || null,
    offlineReason: observation.normalizeOfflineReason(reading.offlineReason ?? reading.lastDeregReason ?? reading.raw?.lastDeregReason ?? null, status),
    description: (() => {
      const d = reading.description ?? reading.raw?.description ?? null;
      const s = d == null ? '' : String(d).trim().slice(0, 64);
      return s || null;
    })(),
    vlanId: (() => {
      const v = Number(reading.vlanId ?? reading.vlan_id ?? reading.raw?.vlanId);
      return Number.isInteger(v) && v >= 1 && v <= 4094 ? v : null;
    })(),
    observedAt
  };
}

async function loadOltDevice(id, tenantId) {
  const hasTenant = tenantContext.parseValidTenantId(tenantId);
  const result = await db.query(
    `SELECT ${DEVICE_COLUMNS} FROM network_devices WHERE id=$1 AND device_type='olt'${hasTenant ? ' AND tenant_id=$2' : ''} LIMIT 1`,
    hasTenant ? [id, hasTenant] : [id]
  );
  const row = result.rows[0];
  if (hasTenant && Number(row?.tenantId) !== Number(hasTenant)) return null;
  return row || null;
}

async function resolveOltDevice(oltId) {
  const raw = String(oltId || '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return loadOltDevice(Number(raw));
  const byName = await db.query(
    'SELECT ' + DEVICE_COLUMNS + ' FROM network_devices WHERE device_type=\'olt\' AND lower(name)=lower($1) LIMIT 1',
    [raw]
  );
  if (byName.rows[0]) return byName.rows[0];
  // The RouterOS collector sends the panel OLT device Name, but a serial
  // is an equally exact identity — match it too (exact, never fuzzy).
  const bySerial = await db.query(
    'SELECT ' + DEVICE_COLUMNS + ' FROM network_devices WHERE device_type=\'olt\' AND serial_number=$1 LIMIT 1',
    [raw]
  );
  return bySerial.rows[0] || null;
}

function deviceForPoll(row) {
  let community = 'public';
  if (row.snmpCommunityEncrypted) {
    community = deviceCredentials.decrypt(row.snmpCommunityEncrypted);
  }
  // The management username/password are the OLT login credentials
  // (NOT the SNMP community — separate credentials). Decrypt only when a
  // stored password exists; a missing key therefore only breaks devices
  // that actually have a management password, exactly like the community.
  let managementPassword = '';
  if (row.encryptedManagementPassword) {
    managementPassword = deviceCredentials.decrypt(row.encryptedManagementPassword);
  }
  return {
    id: row.id,
    tenantId: row.tenantId ?? row.tenant_id,
    tenant_id: row.tenantId ?? row.tenant_id,
    vendor: row.vendor,
    technology: row.technology,
    management_ip: row.managementIp,
    managementIp: row.managementIp,
    management_port: row.managementPort,
    management_username: row.managementUsername,
    managementUsername: row.managementUsername,
    management_password: managementPassword,
    managementPassword,
    snmp_port: row.snmpPort,
    snmp_version: row.snmpVersion,
    snmp_community: community,
    oid_overrides: row.oidOverrides || {},
    oidOverrides: row.oidOverrides || {}
  };
}

async function getLiveSessions(routerId) {
  try {
    const runtime = routerId == null ? mikrotikService : await mikrotikService.getMikroTikService(routerId);
    const result = await runtime.getActiveSessionsSafe();
    return Array.isArray(result?.sessions) ? result.sessions : [];
  } catch (error) {
    // A router failure must never break OLT ingest / matching.
    console.warn('[OLT] Live PPPoE session lookup failed; continuing without sessions:', error.message);
    return [];
  }
}

async function loadCustomersForMatch(device, tenantId) {
  if (!tenantContext.parseValidTenantId(tenantId)) throw new Error('Missing OLT tenant_id.');
  const result = await db.query(
    `SELECT ${CUSTOMER_MATCH_COLUMNS} FROM customers
      WHERE tenant_id=$1
        AND LOWER(COALESCE(status, 'active')) NOT IN ('left', 'deleted', 'archived')
        AND ($2::text IS NULL AND router_id IS NULL OR $2::text IS NOT NULL AND (router_id=$2::text OR router_id IS NULL))
        AND (onu_rx_power_source_device_id IS NULL OR onu_rx_power_source_device_id=$3)
      ORDER BY id`,
    [tenantId, device.routerId ?? null, device.id]
  );
  return result.rows;
}

async function loadLatestInventory(deviceId) {
  const result = await db.query(
    `SELECT DISTINCT ON (onu_id) ${INVENTORY_COLUMNS}
       FROM olt_onu_inventory WHERE olt_device_id=$1
      ORDER BY onu_id, observed_at DESC, received_at DESC`,
    [deviceId]
  );
  return dedupeInventoryByMac(result.rows);
}

// Ghost rows left by an earlier mismatched-OID run share the real ONU's MAC
// under a different onu_id (e.g. EPON0/29:28 beside EPON0/1:29). Keep one
// row per MAC — the most recently received — so counts and Auto-Match never
// see the same ONU (and customer) twice, even before the stale rows are pruned.
function dedupeInventoryByMac(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const macOf = (row) => (row && row.onuMac ? normalizeMac(row.onuMac) : null);
  const stamp = (row) => (row && row.receivedAt ? new Date(row.receivedAt).getTime() || 0 : 0);
  const winner = new Map();
  for (const row of list) {
    const mac = macOf(row);
    if (!mac) continue;
    const current = winner.get(mac);
    if (!current || stamp(row) > stamp(current)) winner.set(mac, row);
  }
  return list.filter((row) => {
    const mac = macOf(row);
    return !mac || winner.get(mac) === row;
  });
}

function inventoryRowToOnu(row) {
  return {
    onuId: row.onuId,
    onuMac: normalizeMac(row.onuMac),
    onuSerial: row.onuSerial,
    ponPort: row.ponPort,
    status: row.status,
    offlineReason: row.offlineReason || observation.normalizeOfflineReason(null, row.status),
    offline_reason: row.offlineReason || observation.normalizeOfflineReason(null, row.status),
    rxPowerDbm: row.rxPowerDbm === null || row.rxPowerDbm === undefined ? null : Number(row.rxPowerDbm),
    txPowerDbm: row.txPowerDbm === null || row.txPowerDbm === undefined ? null : Number(row.txPowerDbm),
    learnedMacs: Array.isArray(row.learnedMacs) ? row.learnedMacs : [],
    description: row.description || null,
    vlanId: row.vlanId === null || row.vlanId === undefined ? null : Number(row.vlanId),
    vlan_id: row.vlanId === null || row.vlanId === undefined ? null : Number(row.vlanId),
    // A power value that was kept from an earlier (Web UI) measurement is
    // timestamped with when it was measured, not when the row was last pushed.
    observedAt: (row.rxPowerDbm !== null && row.rxPowerDbm !== undefined && row.opticalObservedAt) ? row.opticalObservedAt : row.observedAt
  };
}

// Window in which a previously measured RX/TX power (or learned-MAC set) is
// kept when a later push carries none — e.g. V-SOL V1600D4 SNMP answers RX
// for only a few ONUs, so the RouterOS collector pushes null for the rest.
const KEEP_MEASUREMENT_MINUTES = 30;

// opts.authoritativeLearned: the reading's learned-MAC list is a complete
// read of the OLT MAC table (Web UI), so an empty list really means "none".
async function upsertReadings(deviceId, readings, opts = {}) {
  let processed = 0;
  let skipped = 0;
  const authoritativeLearned = Boolean(opts && opts.authoritativeLearned);
  for (const reading of readings) {
    const row = normalizeIncomingReading(reading);
    if (!row) {
      skipped += 1;
      continue;
    }
    try {
      const saved = await db.query(
        `INSERT INTO olt_onu_inventory
           (olt_device_id, onu_id, pon_port, onu_mac, onu_serial, status,
            rx_power_dbm, tx_power_dbm, learned_macs, observed_at,
            optical_observed_at, learned_macs_observed_at, offline_reason,
            description, vlan_id)
         VALUES ($1,$2,$3,$4::macaddr,$5,$6,$7,$8,$9::jsonb,$10,
                 CASE WHEN $7::numeric IS NOT NULL THEN $10::timestamptz END,
                 CASE WHEN $9::jsonb <> '[]'::jsonb OR $11::boolean THEN $10::timestamptz END,
                 $12,$13,$14)
         ON CONFLICT (olt_device_id, onu_id) DO UPDATE SET
            pon_port=EXCLUDED.pon_port, onu_mac=EXCLUDED.onu_mac,
            onu_serial=COALESCE(EXCLUDED.onu_serial, olt_onu_inventory.onu_serial),
            status=CASE WHEN EXCLUDED.status='unknown' AND olt_onu_inventory.status<>'unknown'
                         AND olt_onu_inventory.received_at > NOW() - INTERVAL '${KEEP_MEASUREMENT_MINUTES} minutes'
                        THEN olt_onu_inventory.status ELSE EXCLUDED.status END,
            offline_reason=CASE WHEN EXCLUDED.status='online' THEN NULL
                                ELSE COALESCE(EXCLUDED.offline_reason, olt_onu_inventory.offline_reason) END,
            description=COALESCE(EXCLUDED.description, olt_onu_inventory.description),
            vlan_id=COALESCE(EXCLUDED.vlan_id, olt_onu_inventory.vlan_id),
            rx_power_dbm=CASE WHEN EXCLUDED.rx_power_dbm IS NULL AND olt_onu_inventory.rx_power_dbm IS NOT NULL
                               AND olt_onu_inventory.optical_observed_at > NOW() - INTERVAL '${KEEP_MEASUREMENT_MINUTES} minutes'
                              THEN olt_onu_inventory.rx_power_dbm ELSE EXCLUDED.rx_power_dbm END,
            tx_power_dbm=CASE WHEN EXCLUDED.rx_power_dbm IS NULL AND olt_onu_inventory.rx_power_dbm IS NOT NULL
                               AND olt_onu_inventory.optical_observed_at > NOW() - INTERVAL '${KEEP_MEASUREMENT_MINUTES} minutes'
                              THEN COALESCE(EXCLUDED.tx_power_dbm, olt_onu_inventory.tx_power_dbm) ELSE EXCLUDED.tx_power_dbm END,
            optical_observed_at=CASE WHEN EXCLUDED.rx_power_dbm IS NOT NULL THEN EXCLUDED.optical_observed_at
                                     WHEN olt_onu_inventory.rx_power_dbm IS NOT NULL
                                      AND olt_onu_inventory.optical_observed_at > NOW() - INTERVAL '${KEEP_MEASUREMENT_MINUTES} minutes'
                                     THEN olt_onu_inventory.optical_observed_at ELSE NULL END,
            learned_macs=CASE WHEN EXCLUDED.learned_macs <> '[]'::jsonb OR $11::boolean THEN EXCLUDED.learned_macs
                              WHEN olt_onu_inventory.learned_macs_observed_at > NOW() - INTERVAL '${KEEP_MEASUREMENT_MINUTES} minutes'
                              THEN olt_onu_inventory.learned_macs ELSE EXCLUDED.learned_macs END,
            learned_macs_observed_at=CASE WHEN EXCLUDED.learned_macs <> '[]'::jsonb OR $11::boolean THEN EXCLUDED.learned_macs_observed_at
                                          WHEN olt_onu_inventory.learned_macs_observed_at > NOW() - INTERVAL '${KEEP_MEASUREMENT_MINUTES} minutes'
                                          THEN olt_onu_inventory.learned_macs_observed_at ELSE NULL END,
            observed_at=EXCLUDED.observed_at,
            received_at=NOW()
        WHERE olt_onu_inventory.observed_at IS NULL OR EXCLUDED.observed_at >= olt_onu_inventory.observed_at`,
        [
          deviceId, row.onuId, row.ponPort, row.onuMac, row.onuSerial, row.status,
          row.rxPowerDbm, row.txPowerDbm, JSON.stringify(row.learnedMacs), row.observedAt,
          authoritativeLearned, row.offlineReason || null, row.description || null, row.vlanId || null
        ]
      );
      if (saved.rowCount === 0) skipped += 1;
      else processed += 1;
    } catch (error) {
      // Never throw on a bad reading — skip it and keep ingesting the rest.
      console.warn('[OLT] Skipping unreadable ONU row', row.onuId, ':', error.message);
      skipped += 1;
    }
  }
  return { processed, skipped };
}

/**
 * Stale / duplicate ONU cleanup for one OLT after a fresh snapshot.
 *  1. Customer binding migration: customers bound (customers.onu_mac) to an
 *     ONU whose MAC is now reported under a canonical onu_id get their
 *     olt_pon_port moved to the canonical row's PON port, so the Bind
 *     survives the removal of the stale duplicate row.
 *  2. Prune: delete rows of this OLT whose onu_id is NOT in the snapshot and
 *     that either duplicate a snapshot ONU's MAC (always) or - for a full
 *     snapshot - are simply absent. Never throws (ingest must not fail).
 */
async function pruneStaleInventory(deviceId, readings, { full = false } = {}) {
  const summary = { migrated: 0, removed: 0 };
  const ids = [...new Set((readings || []).map((r) => r && r.onuId).filter(Boolean))];
  const macs = [...new Set((readings || []).map((r) => r && r.onuMac).filter(Boolean))];
  if (!ids.length) return summary;
  try {
    if (macs.length) {
      const migrated = await db.query(
        `UPDATE customers c SET olt_pon_port=s.pon_port
           FROM (SELECT DISTINCT ON (onu_mac) onu_mac, pon_port
                   FROM olt_onu_inventory
                  WHERE olt_device_id=$1 AND onu_id = ANY($2::text[])
                    AND onu_mac IS NOT NULL AND pon_port IS NOT NULL
                  ORDER BY onu_mac, received_at DESC) s
          WHERE lower(replace(c.onu_mac,'-',':'))=s.onu_mac::text
            AND c.olt_pon_port IS DISTINCT FROM s.pon_port
            AND EXISTS (SELECT 1 FROM olt_onu_inventory st
                         WHERE st.olt_device_id=$1 AND st.onu_mac=s.onu_mac
                           AND st.onu_id <> ALL($2::text[]))`,
        [deviceId, ids]
      );
      summary.migrated = Number(migrated?.rowCount) || 0;
    }
    const removed = await db.query(
      `DELETE FROM olt_onu_inventory
        WHERE olt_device_id=$1 AND onu_id <> ALL($2::text[])
          AND ($3::boolean OR onu_mac = ANY($4::macaddr[]))`,
      [deviceId, ids, Boolean(full), macs]
    );
    summary.removed = Number(removed?.rowCount) || 0;
  } catch (error) {
    console.warn('[OLT] Stale ONU cleanup failed (ingest continues):', error.message);
  }
  return summary;
}

/**
 * Overlay the stored inventory (which already applied the keep-last-measured
 * rules in upsertReadings) onto the readings used for customer correlation,
 * so a push with null RX still correlates with the Web UI dBm and learned
 * downstream MACs saved for that ONU.
 */
function overlayInventory(readings, rows) {
  const byId = new Map((rows || []).map((r) => [r.onuId, r]));
  return (readings || []).map((reading) => {
    const inv = byId.get(reading.onuId);
    if (!inv) return reading;
    const out = { ...reading };
    const rx = inv.rxPowerDbm === null || inv.rxPowerDbm === undefined ? null : Number(inv.rxPowerDbm);
    if (rx !== null && Number.isFinite(rx)) {
      out.rxPowerDbm = rx;
      if (inv.txPowerDbm !== null && inv.txPowerDbm !== undefined) out.txPowerDbm = Number(inv.txPowerDbm);
      if (inv.opticalObservedAt) out.observedAt = new Date(inv.opticalObservedAt);
    }
    if (inv.status && inv.status !== 'unknown') out.status = inv.status;
    if ((!out.learnedMacs || !out.learnedMacs.length) && Array.isArray(inv.learnedMacs) && inv.learnedMacs.length) {
      out.learnedMacs = inv.learnedMacs;
    }
    return out;
  });
}

// Re-correlate customers against the saved inventory of one OLT.
async function correlateInventory(device) {
  const deviceId = device.id;
  const rows = await loadLatestInventory(deviceId);
  const onus = rows.map(inventoryRowToOnu);
  const readingsByOnuId = new Map(onus.map((o) => [o.onuId, o]));
  const cache = await rederiveCustomerCache(device, onus, readingsByOnuId);
  return { rows, onus, cache };
}

/**
 * Read live RX/TX dBm + the ONU-learned MAC table from the OLT Web UI
 * (device.oid_overrides.webuiUrl) and merge them into the saved inventory.
 * Never throws: returns { attempted, ok, ... } so callers can degrade.
 */
async function refreshFromWebui(device, { timeoutMs = 8000 } = {}) {
  const tenantWebuiUrl = await resolveTenantWebuiUrl();
  let target = null;
  try { target = vsolWebui.webuiTarget(device && { oid_overrides: device.oidOverrides || device.oid_overrides }, { tenantWebuiUrl }); } catch (_) { target = null; }
  if (!target) return { attempted: false, ok: false };
  try {
    const pollDevice = deviceForPoll(device);
    const result = await transport(device, 'webui:telemetry', 30000, signal =>
      vsolWebui.fetchWebuiTelemetry(pollDevice, { timeoutMs, tenantWebuiUrl, signal }), tenantWebuiUrl);
    const normalized = result.readings.map(normalizeIncomingReading).filter(Boolean);
    const { processed } = await upsertReadings(device.id, result.readings, { authoritativeLearned: result.macPages > 0 });
    // Web UI OPM lists only ONUs that are optically up, so it is never a full
    // snapshot: only MAC-duplicate ghosts are pruned here.
    const pruned = await pruneStaleInventory(device.id, normalized, { full: false });
    return {
      attempted: true,
      ok: true,
      onus: normalized.length,
      processed,
      withRx: normalized.filter((r) => r.rxPowerDbm !== null).length,
      learnedMacs: result.macRows.length,
      pruned,
      notes: result.notes
    };
  } catch (error) {
    console.warn('[OLT] Web UI refresh failed:', error?.message || error);
    return { attempted: true, ok: false, error: String(error?.message || error).slice(0, 240) };
  }
}

// Collector pushes arrive every few minutes; each one may kick off a
// non-overlapping, rate-limited Web UI refresh in the background (SNMP on
// V-SOL V1600D4 omits RX for most ONUs). The OLT Web UI session is
// IP-bound, so keep this infrequent.
const WEBUI_BACKGROUND_INTERVAL_MS = 5 * 60 * 1000;
const webuiBackground = new Map();

// The requesting tenant's own OLT Web UI URL (tenant_settings.olt_webui_url,
// set in General Settings). ALS-aware: it reads the current tenant's row, so
// one tenant's refresh can never be pointed at another tenant's OLT.
async function resolveTenantWebuiUrl() {
  try {
    const settings = await appSettings.getAllSettings();
    return String(settings.olt_webui_url || '').trim();
  } catch (_) {
    return '';
  }
}

function scheduleBackgroundWebuiRefresh(device, { now = Date.now(), tenantWebuiUrl = '' } = {}) {
  let target = null;
  try { target = vsolWebui.webuiTarget({ oid_overrides: device.oidOverrides || device.oid_overrides }, { tenantWebuiUrl }); } catch (_) { target = null; }
  if (!target) return false;
  const state = webuiBackground.get(device.id) || { running: false, last: 0 };
  if (state.running || now - state.last < WEBUI_BACKGROUND_INTERVAL_MS) return false;
  state.running = true;
  state.last = now;
  webuiBackground.set(device.id, state);
  refreshFromWebui(device)
    .then((result) => (result.ok ? correlateInventory(device) : null))
    .catch((error) => console.warn('[OLT] Background Web UI sync failed:', error?.message || error))
    .finally(() => { state.running = false; });
  return true;
}

/**
 * Re-derive the customers ONU cache from matched ONUs. Only customers the
 * auto-match rules identify are updated. Identity columns are always set
 * from the reading; RX power / observed time are only overwritten when the
 * reading carries a real RX value, so an offline ONU never wipes the last
 * good optical reading.
 */
async function rederiveCustomerCache(device, onus, readingsByOnuId) {
  const deviceId = device.id;
  const customers = await loadCustomersForMatch(device, device.tenantId);
  const sessions = await getLiveSessions(device.routerId);
  const result = oltService.matchOnusToCustomers({ onus, customers, pppoeSessions: sessions });
  let matched = 0;
  for (const entry of result.matched) {
    const reading = readingsByOnuId.get(entry.onuId) || null;
    if (!reading) continue;
    const rx = reading.rxPowerDbm ?? null;
    const update = await db.query(
      `UPDATE customers AS c SET
         onu_mac=$2,
         onu_serial=COALESCE($3, onu_serial),
         olt_pon_port=$4,
         onu_rx_power_dbm=CASE WHEN $5::numeric IS NULL THEN onu_rx_power_dbm ELSE $5::numeric END,
         onu_rx_power_observed_at=CASE WHEN $5::numeric IS NULL THEN onu_rx_power_observed_at ELSE $6::timestamptz END,
         onu_rx_power_source_device_id=$7
       FROM network_devices d
       WHERE c.id=$1 AND c.tenant_id=$8 AND d.id=$7 AND d.tenant_id=c.tenant_id
         AND (c.onu_rx_power_source_device_id IS NULL OR c.onu_rx_power_source_device_id=d.id)
         AND (c.onu_rx_power_observed_at IS NULL OR c.onu_rx_power_observed_at <= $6::timestamptz)
         AND (d.router_id IS NULL OR c.router_id IS NULL OR c.router_id=d.router_id::text)`,
      [
        entry.customer.id,
        entry.onuMac,
        entry.onuSerial || reading.onuSerial || null,
        entry.ponPort,
        rx,
        reading.observedAt ? new Date(reading.observedAt) : null,
        deviceId, device.tenantId
      ]
    );
    if (update.rowCount === 0) continue;
    matched += 1;
  }
  return {
    matched,
    unmatched: result.unmatchedOnus.length,
    mismatched: result.mismatched.length,
    result
  };
}

async function updateLastTest(deviceId, status, message) {
  try {
    await db.query(
      'UPDATE network_devices SET last_test_at=NOW(), last_test_status=$2, last_test_message=$3 WHERE id=$1',
      [deviceId, String(status || '').slice(0, 40), String(message || '').slice(0, 1000)]
    );
  } catch (error) {
    console.warn('[OLT] Could not record last test result:', error.message);
  }
}

function collectorOnly(device) {
  return device.connectionMode ? device.connectionMode !== 'direct' : isPrivateIp(device.managementIp);
}

async function transport(device, readKey, timeoutMs, perform, tenantWebuiUrl = '') {
  return coordinator.run(device, { readKey, timeoutMs }, async signal => {
    await endpointPolicy.verify(device, db, device, tenantWebuiUrl);
    signal.throwIfAborted();
    return perform(signal);
  });
}

async function pollSnmp(device, timeoutMs) {
  return transport(device, 'snmp', timeoutMs + 500, signal =>
    oltService.pollDevice(deviceForPoll(device), { timeoutMs, signal }));
}

async function evaluateSnapshot(device, full, rows, count, skipped) {
  if (!full || skipped || !rows.length) return;
  const inventory = await loadLatestInventory(device.id);
  if (!inventory.length || !observation.complete(full, rows, count, inventory)) return;
  const samples = new Map(rows.map(row => [row.onuId, row]));
  if (inventory.length !== samples.size || inventory.some(row => {
    const sample = samples.get(row.onuId);
    return row.status !== sample.status || new Date(row.observedAt).getTime() !== sample.observedAt.getTime();
  })) return;
  await require('../services/oltOutageService').evaluateOltOutages(device.id);
}

async function checkCollectorToken(req, res) {
  const header = String(req.headers.authorization || '');
  // Fast path: the single global token (root / legacy installs).
  const configured = String(process.env.OLT_COLLECTOR_TOKEN || '').trim();
  if (configured && header === 'Bearer ' + configured) return true;
  // Per-tenant token: each tenant's collector authenticates with its own
  // token from tenant_settings (set in General Settings, stored encrypted),
  // so one tenant's token can never push readings for another tenant.
  // The settings lookup is ALS-aware: it reads the requesting tenant's row.
  try {
    const settings = await appSettings.getAllSettings();
    let tenantToken = String(settings.olt_collector_token || '').trim();
    if (tenantToken.startsWith('enc:v1:')) {
      try { tenantToken = decryptEmailSecret(tenantToken); } catch (_) { tenantToken = ''; }
    }
    if (tenantToken && header === 'Bearer ' + tenantToken) return true;
  } catch (_) {
    // A settings failure must not mask the token verdict below.
  }
  if (!configured) {
    sendError(res, 503, 'OLT collector token is not configured');
    return false;
  }
  sendError(res, 401, 'Invalid or missing OLT collector token');
  return false;
}

// One-line preview of a collector body for the Render log: first 300
// chars, non-printable bytes escaped, so raw SNMP bytes are visible.
// The body never carries the collector token (it travels in the header).
function bodyPreview(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  let out = '';
  for (const ch of text.slice(0, 300)) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || code === 0x7f) out += '\\x' + code.toString(16).padStart(2, '0');
    else if (code > 0x7e) out += '\\u' + code.toString(16).padStart(4, '0');
    else out += ch;
  }
  return out;
}

// RouterOS :serialize emits SNMP octet-string bytes raw into the JSON
// text. A raw double-quote (0x22) or backslash (0x5C) inside a string
// value breaks JSON.parse, and the control-byte retry does not cover
// either byte. Walk the text tracking string state and repair exactly
// those bytes: a " inside a string is data unless the next
// non-whitespace char is a structural one (: , } ]), in which case it
// closes the string; a \ is kept only when it starts a valid JSON
// escape, otherwise the backslash itself is escaped. Control bytes
// become spaces. Valid JSON passes through unchanged.
function sanitizeCollectorJson(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!inString) {
      out += ch;
      if (ch === '"') inString = true;
      continue;
    }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next !== undefined && '"\\/bfnrtu'.includes(next)) {
        out += ch + next;
        i += 1;
      } else {
        out += '\\\\';
      }
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      const next = text[j];
      if (next === ':' || next === ',' || next === '}' || next === ']') {
        out += ch;
        inString = false;
      } else {
        out += '\\"';
      }
      continue;
    }
    out += ch < ' ' ? ' ' : ch;
  }
  return out;
}

// Parse a collector body that arrived as raw bytes or text. Strict
// JSON.parse first; if RouterOS emitted raw control bytes (e.g. from
// binary SNMP octet-string MACs), retry with them replaced by spaces;
// finally retry with sanitizeCollectorJson (raw " and \ inside string
// values). Values the repairs corrupt are rejected per-row downstream,
// never the whole batch. Returns { body, repaired }; throws when the
// text is not JSON at all.
function parseCollectorBody(raw) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  try {
    return { body: JSON.parse(text), repaired: false };
  } catch (_) {
    // fall through to the repair attempts
  }
  const cleaned = text.replace(/[\u0000-\u001F]/g, ' ');
  try {
    return { body: JSON.parse(cleaned), repaired: true };
  } catch (_) {
    // fall through to the string-aware repair
  }
  return { body: JSON.parse(sanitizeCollectorJson(text)), repaired: true };
}

// RouterOS :serialize renders an array as a JSON object with numeric keys
// ({"0": {...}, "1": {...}}) instead of a JSON array — RouterOS uses {}
// for both, and a JSON array of objects needs double braces. The OLT
// collector builds readings by appending to [:toarray ""], so the live
// payload arrives in that object form. And when the walk finds exactly
// ONE ONU, :serialize sends that single reading as a BARE OBJECT
// ({"onuId": "EPON0/29:28", ...}) — no array wrapper at all (proven by
// the Render log, Dec 9 17:37/17:40 Dhaka). Convert a plain object whose
// keys are ALL numeric to an array (values sorted by numeric key
// ascending); accept a single reading object (it carries onuId) as a
// one-element batch; anything else non-array returns null so the caller
// keeps the 400.
function normalizeReadings(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object') return null;
  const keys = Object.keys(value);
  if (keys.every((key) => /^\d+$/.test(key))) {
    return keys
      .sort((a, b) => Number(a) - Number(b))
      .map((key) => value[key]);
  }
  if (typeof value.onuId === 'string' && value.onuId.trim() !== '') return [value];
  if (typeof value.onu_id === 'string' && value.onu_id.trim() !== '') return [value];
  return null;
}

// POST /api/olt/sync-telemetry — Bearer OLT_COLLECTOR_TOKEN (local collector push).
async function syncTelemetry(req, res) {
  try {
    if (!(await checkCollectorToken(req, res))) return;
    let body = req.body;
    // Raw text for the log, so a 400 shows exactly what the router
    // sent. The body never carries the collector token.
    let previewText = Buffer.isBuffer(body) || typeof body === 'string'
      ? (Buffer.isBuffer(body) ? body.toString('utf8') : body)
      : null;
    const log400 = (reason) => {
      const text = previewText !== null ? previewText : JSON.stringify(body);
      console.info('[OLT sync-telemetry] 400 ' + reason + ' len=' + text.length + ' preview=' + bodyPreview(text));
    };
    const applyParsed = (parsed) => {
      body = parsed.body;
      if (parsed.repaired) {
        console.info('[OLT sync-telemetry] repaired body len=' + previewText.length + ' preview=' + bodyPreview(previewText));
      }
    };
    if (Buffer.isBuffer(body) || typeof body === 'string') {
      // Raw body (route captured it regardless of Content-Type) or a
      // JSON string (text content-type). Unparseable bodies get an
      // honest 400 instead of falling through to 'oltId is required.'
      try {
        applyParsed(parseCollectorBody(body));
      } catch (_) {
        log400('Invalid JSON body.');
        return sendError(res, 400, 'Invalid JSON body.');
      }
    } else if (body && typeof body === 'object' && !body.oltId && !body.readings) {
      // Form-mangled body: the JSON text arrived as a single form key.
      const keys = Object.keys(body);
      if (keys.length === 1 && keys[0].trim().startsWith('{')) {
        previewText = keys[0];
        try {
          applyParsed(parseCollectorBody(keys[0]));
        } catch (_) {
          log400('Invalid JSON body.');
          return sendError(res, 400, 'Invalid JSON body.');
        }
      }
    }
    body = body || {};
    if (!body.oltId) {
      log400('oltId is required.');
      return sendError(res, 400, 'oltId is required.');
    }
    const readings = normalizeReadings(body.readings);
    if (!readings) {
      // Name the rejected field AND its shape, so a future 400 is
      // diagnosable from the log alone (the body preview below is capped).
      const got = body.readings && typeof body.readings === 'object'
        ? 'object keys=' + Object.keys(body.readings).join(',')
        : typeof body.readings;
      log400('readings must be an array. got ' + got + '.');
      return sendError(res, 400, 'readings must be an array.');
    }
    const device = await resolveOltDevice(body.oltId);
    if (!device) return sendError(res, 404, 'OLT device not found.');
    // The device must belong to the tenant this request resolved to. The
    // lookup above is tenant-scoped, but a push naming another tenant's
    // device (same name/serial) must never write readings into it.
    const requestTenantId = Number(req.tenantId || 0);
    if (Number.isSafeInteger(requestTenantId) && requestTenantId >= 1
      && Number(device.tenantId) !== requestTenantId) {
      return sendError(res, 404, 'OLT device not found.');
    }
    const authoritative = [true, 'true', 1].includes(body.fullSnapshot);
    const previous = authoritative ? await loadLatestInventory(device.id) : [];
    const { processed, skipped } = await upsertReadings(device.id, readings);
    const normalized = readings.map(normalizeIncomingReading).filter(Boolean);
    // Stale/duplicate ONU cleanup + customer Bind migration before correlating,
    // so ghost rows (e.g. EPON0/29:28 beside EPON0/1:29) never persist.
    const full = authoritative && !skipped && observation.complete(true, normalized, readings.length, previous);
    const pruned = await pruneStaleInventory(device.id, normalized, { full });
    let inventoryRows = [];
    try { inventoryRows = await loadLatestInventory(device.id); } catch (_) { inventoryRows = []; }
    const correlated = overlayInventory(normalized, inventoryRows);
    const readingsByOnuId = new Map(correlated.map((r) => [r.onuId, r]));
    const cache = await rederiveCustomerCache(device, correlated, readingsByOnuId);
    const latest = normalized.reduce((max,row) => Math.max(max, row.observedAt.getTime()), 0);
    if (processed && !skipped && observation.state(latest).connected) {
      await db.query('UPDATE network_devices SET last_seen_at=GREATEST(last_seen_at,$2) WHERE id=$1', [device.id, new Date(latest)]);
      await updateLastTest(device.id, 'ok', 'Connected via RouterOS collector push');
    }
    // Fill the RX dBm / learned MACs the SNMP walk cannot see from the OLT
    // Web UI (rate-limited, non-overlapping, never blocks the push).
    const webuiScheduled = scheduleBackgroundWebuiRefresh(device, { tenantWebuiUrl: await resolveTenantWebuiUrl() });
    await evaluateSnapshot(device, full, normalized, readings.length, skipped)
      .catch(() => console.warn('[OLT] Snapshot evaluation unavailable.'));
    return res.json({
      success: true,
      processed,
      skipped,
      matched: cache.matched,
      pruned,
      webuiRefreshScheduled: webuiScheduled,
      oltDeviceId: device.id
    });
  } catch (error) {
    console.error('[OLT sync-telemetry]', error?.message || error);
    return sendError(res, 503, 'OLT telemetry ingest failed: ' + String(error?.message || error).slice(0, 240));
  }
}

// POST /api/olt/:id/test — admin only.
async function testOlt(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid OLT device ID.');
    const device = await loadOltDevice(id, requireOltTenantId(req));
    if (!device) return sendError(res, 404, 'OLT device not found.');
    const checkedAt = new Date().toISOString();

    // Explicit direct mode includes authorized VPN destinations.
    if (collectorOnly(device)) {
      const rows = await loadLatestInventory(device.id);
      const ponPorts = new Set(rows.map((r) => r.ponPort).filter(Boolean)).size;
      const lastSeenMs = rows.reduce((latest, r) => {
        const t = r.observedAt ? new Date(r.observedAt).getTime() : 0;
        return t > latest ? t : latest;
      }, 0);
      const deviceSeenMs = device.lastSeenAt ? new Date(device.lastSeenAt).getTime() : 0;
      const seenMs = Math.max(lastSeenMs, Number.isFinite(deviceSeenMs) ? deviceSeenMs : 0);
      const lastSeenAt = seenMs ? new Date(seenMs).toISOString() : null;
      const recent = observation.state(seenMs).connected;
      if (recent) {
        await updateLastTest(device.id, 'ok', 'Receiving live RouterOS collector telemetry');
        return res.json({
          success: true,
          reachable: true,
          verified: null,
          authOk: null,
          vendor: device.vendor || null,
          technology: device.technology || null,
          ponPortsDetected: ponPorts,
          onuCount: rows.length,
          error: null,
          checkedAt,
          collectorPush: true,
          lastSeenAt
        });
      }
      const message = lastSeenAt
        ? 'No recent collector telemetry — last seen ' + lastSeenAt
        : 'No collector telemetry received yet';
      await updateLastTest(device.id, 'failed', message);
      return res.json({
        success: false,
        reachable: false,
        verified: null,
        authOk: null,
        vendor: device.vendor || null,
        technology: device.technology || null,
        ponPortsDetected: ponPorts,
        onuCount: rows.length,
        error: message,
        checkedAt,
        collectorPush: true,
        lastSeenAt
      });
    }

    let pollDevice;
    try {
      pollDevice = deviceForPoll(device);
    } catch (error) {
      await updateLastTest(device.id, 'failed', error.message);
      return sendError(res, 503, 'Could not decrypt a stored device credential: ' + error.message);
    }
    const probe = await transport(device, 'snmp:test', 8500, signal =>
      oltService.testDevice(pollDevice, { timeoutMs:8000, signal }));
    const reachable = Boolean(probe.reachable);
    const probeError = probe.error || null;
    await updateLastTest(device.id, reachable ? 'ok' : (probe.supported === false ? 'needs_verification' : 'failed'), probeError || (reachable ? 'SNMP probe succeeded.' : 'SNMP probe failed.'));
    return res.json({
      success: reachable,
      reachable,
      verified: probe.verified ?? null,
      authOk: probe.authOk ?? null,
      vendor: device.vendor || null,
      technology: device.technology || null,
      ponPortsDetected: probe.ponPortsDetected || 0,
      onuCount: probe.onuCount || 0,
      error: probeError,
      checkedAt
    });
  } catch (error) {
    console.error('[OLT test]', error?.message || error);
    return sendError(res, 503, 'OLT test failed: ' + String(error?.message || error).slice(0, 240));
  }
}

function normalizeOnuStatusKey(id) {
  const s = String(id || '').trim().toUpperCase();
  return /^\d+\/\d+:\d+$/.test(s) ? 'EPON' + s : s;
}

async function enrichOfflineReasons(device, readings = null) {
  const caps = oltService.capabilities({ ...device, hasManagementPassword: Boolean(device.encryptedManagementPassword || device.hasManagementPassword) });
  if (!caps.instant_reboot) return null;
  try {
    const byOnu = await transport(device, 'cli:status', 10000, (signal) =>
      vsolCli.fetchOnuStatusReasons(deviceForPoll(device), { timeoutMs: 9000, signal }));
    if (!(byOnu instanceof Map) || !byOnu.size) return null;
    if (Array.isArray(readings)) {
      for (const r of readings) {
        const key = normalizeOnuStatusKey(r.onuId);
        const hit = byOnu.get(key) || byOnu.get(key.replace(/^EPON/, ''));
        if (hit && hit.offlineReason) r.offlineReason = hit.offlineReason;
      }
    } else {
      for (const [rawKey, hit] of byOnu.entries()) {
        if (!hit.status || hit.status === 'online') continue;
        const normKey = normalizeOnuStatusKey(rawKey);
        const shortKey = normKey.replace(/^EPON/, '');
        await db.query(
          `UPDATE olt_onu_inventory
              SET status=$3, offline_reason=$4, observed_at=NOW(), received_at=NOW()
            WHERE olt_device_id=$1 AND UPPER(onu_id) IN ($2, $5)`,
          [device.id, normKey, hit.status, hit.offlineReason || 'offline', shortKey]
        ).catch(() => {});
      }
    }
    return byOnu;
  } catch (_) {
    return null;
  }
}

async function syncOneOltDevice(device) {
  const checkedAt = new Date().toISOString();
  if (collectorOnly(device)) {
    const webui = await refreshFromWebui(device);
    const rows = await loadLatestInventory(device.id);
    if (!rows.length && !device.lastSeenAt && !webui.ok) {
      const err = new Error('No collector telemetry received yet.');
      err.statusCode = 409;
      throw err;
    }
    const latest = rows.reduce((max, r) => Math.max(max, Date.parse(r.observedAt) || 0), 0);
    const matched = webui.ok ? (await correlateInventory(device)).cache.matched : 0;
    if (webui.ok && rows.length) {
      await signalHistory.recordSignalHistory(device.tenantId, device.id, rows.map(inventoryRowToOnu)).catch(() => {});
    }
    return {
      success: true, collectorPush: true, cached: !webui.ok, webui, checkedAt,
      ...observation.state(latest, webui.ok ? 'webui' : 'inventory', webui.attempted && !webui.ok),
      processed: webui.processed || 0, matched, counts: { onus: rows.length, matched }
    };
  }

  let poll;
  try {
    poll = await pollSnmp(device, 25000);
  } catch (snmpErr) {
    poll = { supported: true, readings: [], message: snmpErr?.message || 'SNMP poll timed out' };
  }
  if (poll.supported === false) {
    const err = new Error(poll.message || 'No live OLT readings available.');
    err.statusCode = 503;
    throw err;
  }
  if (!poll.readings?.length) {
    const webui = await refreshFromWebui(device);
    if (!webui.ok) {
      const err = new Error(webui.error || poll.message || 'No live OLT readings available.');
      err.statusCode = 503;
      throw err;
    }
    await enrichOfflineReasons(device);
    const inventoryRows = await loadLatestInventory(device.id);
    const correlated = inventoryRows.map(inventoryRowToOnu);
    const readingsByOnuId = new Map(correlated.map((o) => [o.onuId, o]));
    const cache = await rederiveCustomerCache(device, correlated, readingsByOnuId);
    const latest = correlated.reduce((max, r) => Math.max(max, r.observedAt ? new Date(r.observedAt).getTime() : 0), 0) || Date.now();
    const health = observation.state(latest, 'webui', Boolean(webui.notes?.length));
    await db.query('UPDATE network_devices SET last_seen_at=GREATEST(last_seen_at,$2) WHERE id=$1', [device.id, new Date(latest)]);
    await updateLastTest(device.id, health.connected ? 'ok' : 'degraded', 'Direct OLT Web UI observation: ' + health.connection_state);
    await signalHistory.recordSignalHistory(device.tenantId, device.id, correlated).catch(() => {});
    return {
      success: true,
      ...health,
      processed: webui.processed || 0,
      pruned: webui.pruned || { migrated: 0, removed: 0 },
      webui,
      matched: cache.matched,
      counts: { onus: correlated.length, matched: cache.matched, unmatched: cache.unmatched },
      checkedAt
    };
  }

  await enrichOfflineReasons(device, poll.readings);
  const previous = await loadLatestInventory(device.id);
  const { processed, skipped } = await upsertReadings(device.id, poll.readings);
  const normalized = (poll.readings || []).map(normalizeIncomingReading).filter(Boolean);
  const full = !skipped && observation.complete(poll.fullSnapshot === true, normalized, poll.readings.length, previous);
  const pruned = await pruneStaleInventory(device.id, normalized, { full });
  const webui = await refreshFromWebui(device);
  const correlated = overlayInventory(normalized, await loadLatestInventory(device.id));
  const readingsByOnuId = new Map(correlated.map(o => [o.onuId, o]));
  const cache = await rederiveCustomerCache(device, correlated, readingsByOnuId);
  const degraded = !full || (webui.attempted && !webui.ok) || !!webui.notes?.length;
  if (!degraded) await evaluateSnapshot(device, full, normalized, poll.readings.length, skipped);
  const latest = normalized.reduce((max, r) => Math.max(max, r.observedAt.getTime()), 0);
  const health = observation.state(latest, 'snmp', degraded);
  await updateLastTest(device.id, health.connected ? 'ok' : 'degraded', 'Direct OLT observation: ' + health.connection_state);
  await signalHistory.recordSignalHistory(device.tenantId, device.id, correlated).catch(() => {});
  return {
    success: true,
    ...health,
    processed,
    pruned,
    webui,
    matched: cache.matched,
    counts: { onus: correlated.length, matched: cache.matched, unmatched: cache.unmatched },
    checkedAt
  };
}

// POST /api/olt/:id/sync — admin only.
async function syncOlt(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid OLT device ID.');
    const device = await loadOltDevice(id, requireOltTenantId(req));
    if (!device) return sendError(res, 404, 'OLT device not found.');
    const payload = await syncOneOltDevice(device);
    return res.json(payload);
  } catch (error) {
    if (error?.statusCode === 409) return sendError(res, 409, error.message);
    console.error('[OLT sync]', error?.message || error);
    return sendError(res, 503, 'OLT sync failed: ' + String(error?.message || error).slice(0, 240));
  }
}

// GET /api/olt/:id/auto-match — admin only.
async function autoMatch(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid OLT device ID.');
    const device = await loadOltDevice(id, tenantId);
    if (!device) return sendError(res, 404, 'OLT device not found.');
    const rows = await loadLatestInventory(device.id);
    const onus = rows.map(inventoryRowToOnu);
    const customers = await loadCustomersForMatch(device, tenantId);
    const sessions = device.routerId == null ? [] : await getLiveSessions(device.routerId);
    const result = oltService.matchOnusToCustomers({ onus, customers, pppoeSessions: sessions });
    return res.json({
      success: true,
      matched: result.matched,
      unmatchedOnus: result.unmatchedOnus,
      mismatched: result.mismatched,
      ambiguous: result.ambiguous || [],
      counts: {
        matched: result.matched.length,
        unmatched: result.unmatchedOnus.length,
        mismatched: result.mismatched.length,
        ambiguous: (result.ambiguous || []).length
      },
      checkedAt: new Date().toISOString()
    });
  } catch (error) {
    if (error?.statusCode === 400) return sendError(res, 400, error.message);
    console.error('[OLT auto-match]', error?.message || error);
    return sendError(res, 503, 'OLT auto-match failed: ' + String(error?.message || error).slice(0, 240));
  }
}

function routerMismatch(res) {
  return res.status(400).json({
    success: false, code: 'ROUTER_MISMATCH',
    message: 'ROUTER_MISMATCH: Customer belongs to a different MikroTik router than this OLT'
  });
}

// POST /api/olt/bind — admin only. Binds an observed ONU to a customer.
// Only the customer's ONU identity columns are written (+ one audit row).
// The PPPoE secret and the router are never touched.
async function bindOnu(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const body = req.body || {};
    // The Bind field promises "Customer username or ID". The old parseId
    // guard rejected every alphanumeric username with 400 before the
    // id-or-username query ever ran. Resolve the same way as telemetry:
    // $1 is the parsed id (or NULL), $2 is the raw key for the username.
    const customerKey = String(body.customerId ?? '').trim();
    if (!customerKey) return sendError(res, 400, 'customerId is required.');
    const customerId = parseId(customerKey);
    let onuRow = null;
    if (body.onuInventoryId !== undefined && body.onuInventoryId !== null && body.onuInventoryId !== '') {
      const inventoryId = parseId(body.onuInventoryId);
      if (!inventoryId) return sendError(res, 400, 'Invalid ONU inventory ID.');
      const result = await db.query('SELECT ' + INVENTORY_COLUMNS + ' FROM olt_onu_inventory WHERE id=$1 AND tenant_id=$2 LIMIT 1', [inventoryId, tenantId]);
      onuRow = result.rows[0] || null;
    } else if (body.onuMac) {
      const mac = normalizeMac(body.onuMac);
      if (!mac) return sendError(res, 400, 'Invalid ONU MAC address.');
      const oltIdFilter = parseId(body.oltDeviceId ?? body.oltId);
      const result = await db.query(
        `SELECT ${INVENTORY_COLUMNS} FROM olt_onu_inventory
          WHERE tenant_id=$1 AND onu_mac=$2::macaddr${oltIdFilter ? ' AND olt_device_id=$3' : ''}
          ORDER BY observed_at DESC LIMIT 1`,
        oltIdFilter ? [tenantId, mac, oltIdFilter] : [tenantId, mac]
      );
      onuRow = result.rows[0] || null;
    } else {
      return sendError(res, 400, 'onuInventoryId or onuMac is required.');
    }
    if (!onuRow) return sendError(res, 404, 'ONU not found in OLT inventory.');
    const customerResult = await db.query('SELECT id, username FROM customers WHERE tenant_id=$1 AND (id=$2 OR LOWER(username)=LOWER($3)) LIMIT 1', [tenantId, customerId, customerKey]);
    const customer = customerResult.rows[0];
    if (!customer) return sendError(res, 404, 'Customer not found.');
    const onuMac = normalizeMac(onuRow.onuMac);
    // Check both current assignments in the write itself.
    const update = await db.query(
      `UPDATE customers AS c SET
         onu_mac=$2, onu_serial=$3, olt_pon_port=$4,
         onu_rx_power_dbm=$5, onu_rx_power_observed_at=$6,
         onu_rx_power_source_device_id=$7
       FROM network_devices d
       WHERE c.id=$1 AND c.tenant_id=$8 AND d.tenant_id=c.tenant_id
         AND d.id=$7 AND d.device_type='olt'
         AND (d.router_id IS NULL OR c.router_id IS NULL OR c.router_id=d.router_id::text)`,
      [
        customer.id,
        onuMac,
        onuRow.onuSerial || null,
        onuRow.ponPort || null,
        onuRow.rxPowerDbm === null || onuRow.rxPowerDbm === undefined ? null : Number(onuRow.rxPowerDbm),
        onuRow.observedAt || null,
        onuRow.oltDeviceId, tenantId
      ]
    );
    if (update.rowCount === 0) return routerMismatch(res);
    await logAuditAction({
      customerId: customer.id,
      adminId: getAdminId(req),
      action: 'OLT_ONU_BIND',
      details: { onuId: onuRow.onuId, onuMac, onuSerial: onuRow.onuSerial || null, ponPort: onuRow.ponPort || null },
      ipAddress: getIpAddress(req)
    });
    return res.json({
      success: true,
      customer: {
        id: customer.id,
        username: customer.username,
        onuMac,
        onuSerial: onuRow.onuSerial || null,
        oltPonPort: onuRow.ponPort || null
      }
    });
  } catch (error) {
    if (error?.statusCode === 400) return sendError(res, 400, error.message);
    console.error('[OLT bind]', error?.message || error);
    return sendError(res, 503, 'OLT bind failed: ' + String(error?.message || error).slice(0, 240));
  }
}

// POST /api/olt/unbind — admin only. Clears a customer's ONU link (a
// wrong or manual link) so the ONU returns to unmatched and can be
// re-matched by evidence on the next push. Only the ONU identity columns
// are cleared (+ one audit row). The PPPoE secret and the router are
// never touched. Accepts the internal id or the customer code/username,
// same as bind and telemetry.
async function unbindOnu(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const body = req.body || {};
    const key = String(body.customerId ?? body.customer ?? '').trim();
    if (!key) return sendError(res, 400, 'customerId is required.');
    const id = parseId(key);
    let customer = null;
    if (id) {
      const result = await db.query('SELECT id, username FROM customers WHERE tenant_id=$1 AND (id=$2 OR LOWER(username)=LOWER($2::text)) LIMIT 1', [tenantId, id]);
      customer = result.rows[0] || null;
    } else {
      const result = await db.query('SELECT id, username FROM customers WHERE tenant_id=$1 AND LOWER(username)=LOWER($2) LIMIT 1', [tenantId, key]);
      customer = result.rows[0] || null;
    }
    if (!customer) return sendError(res, 404, 'Customer not found.');
    await db.query(
      `UPDATE customers SET
         onu_mac=NULL, onu_serial=NULL, olt_pon_port=NULL,
         onu_rx_power_dbm=NULL, onu_rx_power_observed_at=NULL,
         onu_rx_power_source_device_id=NULL
       WHERE id=$1`,
      [customer.id]
    );
    await logAuditAction({
      customerId: customer.id,
      adminId: getAdminId(req),
      action: 'OLT_ONU_UNBIND',
      details: { username: customer.username },
      ipAddress: getIpAddress(req)
    });
    return res.json({
      success: true,
      customer: { id: customer.id, username: customer.username, onuMac: null, oltPonPort: null }
    });
  } catch (error) {
    console.error('[OLT unbind]', error?.message || error);
    return sendError(res, 503, 'OLT unbind failed: ' + String(error?.message || error).slice(0, 240));
  }
}

const customerTelemetryRefreshes = new Map();
// GET /api/olt/customers/:id/telemetry — admin/staff. DB CACHE ONLY, unless
// ?refresh=1 (bounded poll, cache fallback on failure).
async function customerTelemetry(req, res) {
  try {
    // Customer 360 uses canonical IDs; explicit legacy username requests
    // select only usernames, including numeric PPPoE usernames.
    const tenantId = requireOltTenantId(req);
    const key = String(req.params.id || '').trim();
    if (!key) return sendError(res, 400, 'Invalid customer ID.');
    const id = req.query?.by==='username'?null:require('../utils/customerIdentity').positiveId(key);
    const lookupUsername = id===null?key:null;
    let customerResult = await db.query(
      `SELECT id, username, onu_mac AS "onuMac", onu_serial AS "onuSerial",
              olt_pon_port AS "oltPonPort",
              onu_rx_power_dbm AS "rxPowerDbm",
              onu_rx_power_observed_at AS "observedAt",
              onu_rx_power_source_device_id AS "sourceDeviceId"
         FROM customers WHERE (id=$1 OR LOWER(username)=LOWER($2)) AND tenant_id=$3 ORDER BY CASE WHEN id=$1 THEN 0 ELSE 1 END,id LIMIT 1`,
      [id, lookupUsername, tenantId]
    );
    let customer = customerResult.rows[0];
    if (!customer) return sendError(res, 404, 'Customer not found.');

    const refreshKey = tenantId + ':' + customer.sourceDeviceId;
    const mayRefresh = ['admin','tenant_admin','super_admin'].includes(req.auth?.role);
    if (req.method === 'POST' && customer.sourceDeviceId && mayRefresh && !customerTelemetryRefreshes.has(refreshKey)) {
      // Per tenant/device cooldown and in-flight guard, including failed polls.
      customerTelemetryRefreshes.set(refreshKey, true);
      try {
        const device = await loadOltDevice(customer.sourceDeviceId, tenantId);
        if (device && Number(device.tenantId) === tenantId) {
          let refreshed = false;
          if (collectorOnly(device)) {
            const webui = await refreshFromWebui(device, { timeoutMs: 5000 });
            if (webui.ok) {
              await correlateInventory(device);
              refreshed = true;
            }
          } else {
            const poll = await pollSnmp(device, 5000);
            if (poll.supported !== false && Array.isArray(poll.readings)) {
              await upsertReadings(device.id, poll.readings);
              const normalized = poll.readings.map(normalizeIncomingReading).filter(Boolean);
              const readingsByOnuId = new Map(normalized.map((r) => [r.onuId, r]));
              await rederiveCustomerCache(device, normalized, readingsByOnuId);
              refreshed = true;
            }
          }
          if (refreshed) {
            customerResult = await db.query(
              `SELECT id, username, onu_mac AS "onuMac", onu_serial AS "onuSerial",
                      olt_pon_port AS "oltPonPort",
                      onu_rx_power_dbm AS "rxPowerDbm",
                      onu_rx_power_observed_at AS "observedAt",
                      onu_rx_power_source_device_id AS "sourceDeviceId"
                 FROM customers WHERE (id=$1 OR LOWER(username)=LOWER($2)) AND tenant_id=$3 ORDER BY CASE WHEN id=$1 THEN 0 ELSE 1 END,id LIMIT 1`,
              [customer.id, null, tenantId]
            );
            customer = customerResult.rows[0] || customer;
          }
        }
      } catch (error) {
        // Refresh is best-effort: any poll failure falls back to cached values.
        console.warn('[OLT] Customer telemetry refresh failed; serving cache:', error.message);
      } finally {
        const timer = setTimeout(() => customerTelemetryRefreshes.delete(refreshKey), 30000);
        timer.unref?.();
      }
    }

    let inventoryRow = null;
    const onuMac = normalizeMac(customer.onuMac);
    const serial = String(customer.onuSerial || '').trim();
    // A PON port is shared by many subscribers. Only a unique identity on
    // the assigned tenant/device is acceptable; never use same-PON fallback.
    if (customer.sourceDeviceId && (onuMac || serial)) {
      const result = await db.query(
        'SELECT ' + INVENTORY_COLUMNS + ` FROM olt_onu_inventory WHERE tenant_id=$1 AND olt_device_id=$2 AND (($3::macaddr IS NOT NULL AND onu_mac=$3::macaddr) OR ($4::text<>'' AND LOWER(onu_serial)=LOWER($4))) LIMIT 2`,
        [tenantId, customer.sourceDeviceId, onuMac || null, serial]
      );
      if (result.rows.length === 1) {
        const candidate = result.rows[0];
        // Conflicting known identities are not a verified match.
        if ((!onuMac || !candidate.onuMac || normalizeMac(candidate.onuMac) === onuMac) &&
            (!serial || !candidate.onuSerial || String(candidate.onuSerial).toLowerCase() === serial.toLowerCase())) inventoryRow = candidate;
      }
    }

    let deviceName = null;
    let deviceTechnology = null;
    let deviceId = customer.sourceDeviceId || (inventoryRow ? inventoryRow.oltDeviceId : null);
    if (deviceId) {
      try {
        const deviceResult = await db.query('SELECT name FROM network_devices WHERE id=$1 AND tenant_id=$2 LIMIT 1', [deviceId, tenantId]);
        deviceName = deviceResult.rows[0]?.name || null;
      } catch (_) { /* name is enrichment only */ }
      try {
        const techResult = await db.query('SELECT technology FROM network_devices WHERE id=$1 AND tenant_id=$2 LIMIT 1', [deviceId, tenantId]);
        deviceTechnology = techResult.rows[0]?.technology || null;
      } catch (_) { /* technology is enrichment only */ }
    }

    const custRx = !inventoryRow || customer.rxPowerDbm === null || customer.rxPowerDbm === undefined ? null : Number(customer.rxPowerDbm);
    const invRx = inventoryRow?.rxPowerDbm === null || inventoryRow?.rxPowerDbm === undefined ? null : Number(inventoryRow.rxPowerDbm);
    const custObsMs = customer.observedAt ? new Date(customer.observedAt).getTime() : 0;
    const invObsRaw = inventoryRow?.opticalObservedAt || inventoryRow?.observedAt || null;
    const invObsMs = invObsRaw ? new Date(invObsRaw).getTime() : 0;
    const useInvRx = invRx !== null && (custRx === null || invObsMs > custObsMs);
    const rxPowerDbm = useInvRx ? invRx : custRx;
    const observedAt = !inventoryRow ? null : useInvRx ? invObsRaw : (customer.observedAt || invObsRaw || null);
    const status = inventoryRow?.status || 'unknown';
    const hasOnu = Boolean(onuMac || customer.oltPonPort || inventoryRow);
    return res.json({
      success: true,
      mappingVerified: Boolean(inventoryRow),
      message: inventoryRow ? undefined : 'ONU mapping unverified',
      ponPort: customer.oltPonPort || inventoryRow?.ponPort || null,
      onuId: inventoryRow?.onuId || null,
      onuMac: onuMac || (inventoryRow?.onuMac ? normalizeMac(inventoryRow.onuMac) : null),
      onuSerial: customer.onuSerial || inventoryRow?.onuSerial || null,
      status: hasOnu ? status : 'unknown',
      rxPowerDbm,
      txPowerDbm: inventoryRow?.txPowerDbm === null || inventoryRow?.txPowerDbm === undefined ? null : Number(inventoryRow.txPowerDbm),
      observedAt: observedAt ? new Date(observedAt).toISOString() : null,
      freshness: getTelemetryFreshness(observedAt, rxPowerDbm),
      health: rxHealthBand(rxPowerDbm, status),
      signalHealth: classifyOpticalSignal(rxPowerDbm, status),
      deviceId: deviceId || null,
      deviceName,
      deviceTechnology
    });
  } catch (error) {
    console.error('[OLT customer telemetry]', error?.message || error);
    return sendError(res, error.statusCode || 503, 'OLT telemetry lookup failed: ' + String(error?.message || error).slice(0, 240));
  }
}

// GET /api/olt/status — admin only (20s per-tenant cache; ?refresh=1 bypasses).
const OLT_STATUS_CACHE_TTL_MS = 20000;
const oltStatusCache = new Map();
async function oltStatus(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const forceRefresh = req.query?.refresh === '1' || req.query?.refresh === 'true';
    if (!forceRefresh) {
      const cached = oltStatusCache.get(tenantId);
      if (cached && Date.now() - cached.at < OLT_STATUS_CACHE_TTL_MS) {
        return res.json(cached.payload);
      }
    }
    const devicesResult = await db.query(
      `SELECT id, name, vendor, model, host(management_ip) AS "managementIp",
              technology, last_seen_at AS "lastSeenAt",
              last_test_status AS "lastTestStatus", last_test_at AS "lastTestAt",
              last_test_message AS "lastTestMessage"
         FROM network_devices WHERE tenant_id=$1 AND device_type='olt' ORDER BY lower(name), id`,
      [tenantId]
    );
    const latestResult = await db.query(
      `SELECT olt_device_id AS "oltDeviceId", onu_id AS "onuId", pon_port AS "ponPort",
              onu_mac::text AS "onuMac", status, observed_at AS "observedAt",
              received_at AS "receivedAt"
         FROM (SELECT DISTINCT ON (olt_device_id, onu_id) *
                 FROM olt_onu_inventory WHERE tenant_id=$1 ORDER BY olt_device_id, onu_id, observed_at DESC) latest`,
      [tenantId]
    );
    const byDevice = new Map();
    for (const row of latestResult.rows) {
      const list = byDevice.get(row.oltDeviceId) || [];
      list.push(row);
      byDevice.set(row.oltDeviceId, list);
    }
    const devices = devicesResult.rows.map((device) => {
      const onus = dedupeInventoryByMac(byDevice.get(device.id) || []);
      const ponActive = new Set(onus.filter((o) => o.status === 'online').map((o) => o.ponPort).filter(Boolean)).size;
      const lastObservedAt = onus.reduce((latest, o) => {
        const t = o.observedAt ? new Date(o.observedAt).getTime() : 0;
        return t > latest ? t : latest;
      }, 0);
      const ponMap = new Map();
      for (const o of onus) {
        const port = o.ponPort || 'Unassigned';
        const entry = ponMap.get(port) || { ponPort: port, total: 0, online: 0, offline: 0, los: 0 };
        entry.total += 1;
        if (o.status === 'online') entry.online += 1;
        else if (o.status === 'los') entry.los += 1;
        else if (o.status === 'offline' || o.status === 'power_off') entry.offline += 1;
        ponMap.set(port, entry);
      }
      const ponSummary = [...ponMap.values()].sort((a, b) => a.ponPort.localeCompare(b.ponPort, undefined, { numeric: true }));
      return {
        id: device.id,
        name: device.name,
        vendor: device.vendor,
        model: device.model,
        managementIp: device.managementIp,
        technology: device.technology,
        capabilities:oltService.capabilities(device),
        ...observation.state(lastObservedAt, 'inventory', ['failed','degraded'].includes(device.lastTestStatus)),
        lastTestStatus: device.lastTestStatus,
        lastTestAt: device.lastTestAt,
        lastTestMessage: device.lastTestMessage,
        onuTotal: onus.length,
        onuOnline: onus.filter((o) => o.status === 'online').length,
        onuOffline: onus.filter((o) => o.status === 'offline').length,
        onuLos: onus.filter((o) => o.status === 'los').length,
        ponActive,
        ponSummary,
        lastObservedAt: lastObservedAt ? new Date(lastObservedAt).toISOString() : null,
        // The OLT page renders "Inventory last seen" from device.lastSeenAt;
        // the backend only sent lastObservedAt, so the page always showed "—".
        // Prefer the device row's last_seen_at (maintained by every
        // successful collector push); fall back to the latest inventory row.
        lastSeenAt: device.lastSeenAt
          ? new Date(device.lastSeenAt).toISOString()
          : (lastObservedAt ? new Date(lastObservedAt).toISOString() : null)
      };
    });
    const payload = { success: true, devices, checkedAt: new Date().toISOString() };
    oltStatusCache.set(tenantId, { payload, at: Date.now() });
    return res.json(payload);
  } catch (error) {
    console.error('[OLT status]', error?.message || error);
    return sendError(res, 503, 'OLT status failed: ' + String(error?.message || error).slice(0, 240));
  }
}

// GET /api/olt/:id/inventory — admin only.
async function oltInventory(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid OLT device ID.');
    const device = await loadOltDevice(id, tenantId);
    if (!device) return sendError(res, 404, 'OLT device not found.');
    const rows = await loadLatestInventory(device.id);
    // Attach bound customer identity (by normalized onu_mac) so ONT Information
    // and Fiber Topology can link directly to Customer 360.
    const customerByOnuMac = new Map();
    try {
      const custRes = await db.query(
        `SELECT id, username, full_name AS "fullName", phone, onu_mac AS "onuMac",
                zone_id AS "zoneId", sub_zone_id AS "subZoneId", sub_zone AS "subZone",
                COALESCE(NULLIF(BTRIM(distribution_box),''), NULLIF(BTRIM(fiber_box),'')) AS "fiberBox"
           FROM customers
          WHERE tenant_id=$1
            AND onu_mac IS NOT NULL AND BTRIM(onu_mac) <> ''
            AND LOWER(COALESCE(status, 'active')) NOT IN ('left', 'deleted', 'archived')
            AND ($2::text IS NULL OR router_id=$2::text)
            AND (onu_rx_power_source_device_id IS NULL OR onu_rx_power_source_device_id=$3)`,
        [tenantId, device.routerId ?? null, device.id]
      );
      for (const c of custRes.rows || []) {
        const mac = normalizeMac(c.onuMac);
        if (mac && !customerByOnuMac.has(mac)) {
          customerByOnuMac.set(mac, {
            id: c.id,
            username: c.username,
            fullName: c.fullName || c.username || '',
            phone: c.phone || '',
            zoneId: c.zoneId || null,
            subZoneId: c.subZoneId || null,
            subZone: c.subZone || null,
            fiberBox: c.fiberBox || null
          });
        }
      }
    } catch (_) { /* customer enrichment is best-effort */ }

    const onus = rows.map((row) => {
      const mac = row.onuMac ? normalizeMac(row.onuMac) : null;
      const customer = mac ? (customerByOnuMac.get(mac) || null) : null;
      const rxPowerDbm = row.rxPowerDbm === null || row.rxPowerDbm === undefined ? null : Number(row.rxPowerDbm);
      const txPowerDbm = row.txPowerDbm === null || row.txPowerDbm === undefined ? null : Number(row.txPowerDbm);
      const obsRaw = (rxPowerDbm !== null && row.opticalObservedAt) ? row.opticalObservedAt : row.observedAt;
      const splitterLabel = String(row.splitterLabel || '').trim() || customer?.fiberBox || null;
      return {
        id: row.id,
        oltDeviceId: device.id,
        oltDeviceName: device.name,
        onuId: row.onuId,
        ponPort: row.ponPort,
        onuMac: mac,
        onuSerial: row.onuSerial,
        status: row.status,
        offlineReason: row.offlineReason || observation.normalizeOfflineReason(null, row.status),
        offline_reason: row.offlineReason || observation.normalizeOfflineReason(null, row.status),
        rxPowerDbm,
        txPowerDbm,
        signalHealth: classifyOpticalSignal(rxPowerDbm, row.status),
        learnedMacs: Array.isArray(row.learnedMacs) ? row.learnedMacs : [],
        description: row.description || null,
        vlanId: row.vlanId === null || row.vlanId === undefined ? null : Number(row.vlanId),
        vlan_id: row.vlanId === null || row.vlanId === undefined ? null : Number(row.vlanId),
        splitterLabel,
        customer,
        observedAt: obsRaw ? new Date(obsRaw).toISOString() : null
      };
    });
    return res.json({
      success: true,
      device: {
        id: device.id,
        name: device.name,
        vendor: device.vendor,
        model: device.model,
        managementIp: device.managementIp,
        technology: device.technology,
        capabilities:oltService.capabilities(device)
      },
      onus,
      counts: {
        total: onus.length,
        online: onus.filter((o) => o.status === 'online').length,
        offline: onus.filter((o) => o.status === 'offline' || o.status === 'power_off').length,
        los: onus.filter((o) => o.status === 'los').length
      }
    });
  } catch (error) {
    console.error('[OLT inventory]', error?.message || error);
    return sendError(res, 503, 'OLT inventory failed: ' + String(error?.message || error).slice(0, 240));
  }
}

// PATCH /api/olt/inventory/:id/splitter — admin only.
async function updateOnuSplitter(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid ONU inventory ID.');
    const raw = req.body && typeof req.body === 'object' ? (req.body.splitterLabel ?? req.body.splitter_label ?? '') : '';
    const label = String(raw || '').trim().slice(0, 120) || null;
    const result = await db.query(
      'UPDATE olt_onu_inventory SET splitter_label=$2 WHERE id=$1 RETURNING id, onu_id AS "onuId", splitter_label AS "splitterLabel"',
      [id, label]
    );
    if (!result.rows?.length) return sendError(res, 404, 'ONU inventory record not found.');
    return res.json({ success: true, onu: result.rows[0] });
  } catch (error) {
    console.error('[OLT splitter update]', error?.message || error);
    return sendError(res, 503, 'Could not update splitter label: ' + String(error?.message || error).slice(0, 240));
  }
}

// GET /api/olt/outages — admin/staff: active and recent PON/Splitter bulk outages.
async function listOutages(req, res) {
  try {
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit || '15', 10) || 15));
    const data = await require('../services/oltOutageService').listOutageEvents({ limit });
    return res.json({ success: true, ...data });
  } catch (error) {
    console.error('[OLT outages list]', error?.message || error);
    return sendError(res, 503, 'Unable to load fiber outage events: ' + String(error?.message || error).slice(0, 240));
  }
}

// POST /api/olt/outages/:id/resolve — admin: manually acknowledge/resolve an outage event.
async function resolveOutage(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid outage event ID.');
    const resolved = await require('../services/oltOutageService').resolveOutageEvent(id);
    if (!resolved) return sendError(res, 404, 'Outage event not found.');
    return res.json({ success: true, outage: resolved });
  } catch (error) {
    console.error('[OLT outage resolve]', error?.message || error);
    return sendError(res, 503, 'Unable to resolve outage event: ' + String(error?.message || error).slice(0, 240));
  }
}

/* ------------------------------------------------------------------ */
/* OLT Management Hub endpoints (V-SOL Web UI). Reads are admin-only;  */
/* writes are admin-only, audit-logged, and destructive actions need   */
/* a typed confirmation (REBOOT / RESET) enforced server-side too.     */
/* Tenant isolation: network_devices is tenant-scoped by the DB layer  */
/* and the loaded device tenant is re-checked against the request      */
/* tenant before any OLT call.                                         */
/* ------------------------------------------------------------------ */

async function loadHubDevice(req, res) {
  const id = parseId(req.params.id);
  if (!id) { sendError(res, 400, 'Invalid OLT device ID.'); return null; }
  const device = await loadOltDevice(id, requireOltTenantId(req));
  if (!device) { sendError(res, 404, 'OLT device not found.'); return null; }
  const tenantId = tenantContext.getCurrentTenantId();
  if (device.tenantId != null && Number(device.tenantId) !== Number(tenantId) && !tenantContext.isRootTenant()) {
    sendError(res, 404, 'OLT device not found.');
    return null;
  }
  return device;
}

async function hubCall(device, fn, readKey) {
  const tenantWebuiUrl = await resolveTenantWebuiUrl();
  return transport(device, readKey, 15000, signal =>
    fn(deviceForPoll(device), { timeoutMs:12000, tenantWebuiUrl, signal }), tenantWebuiUrl);
}

function hubRead(handler, key) {
  return async (req, res) => {
    try {
      const device = await loadHubDevice(req, res);
      if (!device) return;
      const data = await hubCall(device, handler, key);
      return res.json({ success: true, [key]: data });
    } catch (error) {
      console.error('[OLT hub read]', error?.message || error);
      return sendError(res, 503, String(error?.message || error).slice(0, 240));
    }
  };
}

const oltSystemInfo = hubRead((d, o) => vsolWebui.getSystemInfo(d, o), 'systemInfo');
const oltAlarms = hubRead((d, o) => vsolWebui.getAlarms(d, o), 'alarms');
const oltPonPorts = hubRead((d, o) => vsolWebui.getPonPorts(d, o), 'ponPorts');

async function oltOnuDetail(req, res) {
  try {
    const device = await loadHubDevice(req, res);
    if (!device) return;
    const onuId = String(req.query.onuId || req.params.onuId || '').trim();
    if (!vsolWebui.onuParts(onuId)) return sendError(res, 400, 'Invalid ONU ID (expected EPON0/<pon>:<index>).');
    const detail = await hubCall(device, (d, o) => vsolWebui.getOnuDetails(d, onuId, o), 'onu:'+onuId);
    let offlineReason = null;
    let storedDesc = null;
    let storedVlan = null;
    try {
      const inv = await db.query(
        'SELECT status, offline_reason AS "offlineReason", description, vlan_id AS "vlanId" FROM olt_onu_inventory WHERE olt_device_id=$1 AND onu_id=$2 LIMIT 1',
        [device.id, onuId]
      );
      if (inv.rows[0]) {
        offlineReason = inv.rows[0].offlineReason || observation.normalizeOfflineReason(null, inv.rows[0].status);
        storedDesc = inv.rows[0].description || null;
        storedVlan = inv.rows[0].vlanId === null || inv.rows[0].vlanId === undefined ? null : Number(inv.rows[0].vlanId);
      }
    } catch (_) { /* best-effort */ }
    return res.json({
      success: true,
      capabilities: oltService.capabilities(device),
      onu: {
        ...detail,
        description: detail.description || storedDesc,
        vlanId: storedVlan,
        vlan_id: storedVlan,
        offline_reason: offlineReason
      }
    });
  } catch (error) {
    console.error('[OLT hub onu detail]', error?.message || error);
    return sendError(res, 503, String(error?.message || error).slice(0, 240));
  }
}

function hubWrite({ action, confirmWord, run, validate, checkCustomer, auditDetails }) {
  return async (req, res) => {
    try {
      const device = await loadHubDevice(req, res);
      if (!device) return;
      const body = req.body || {};
      const caps = oltService.capabilities(device);
      if (action === 'OLT_ONU_REBOOT') {
        if (body.mode === 'scheduled') {
          if (!caps.scheduled_reboot) return sendError(res, 501, 'Scheduled ONU reboot is unavailable.');
        } else if (!caps.instant_reboot) {
          return sendError(res, 501, 'Instant ONU reboot is unavailable.');
        }
      } else if (action === 'OLT_ONU_SET_ENABLED') {
        const wantEnable = body.enable !== false;
        if (wantEnable && !caps.enable_onu) return sendError(res, 501, 'Enable ONU is unavailable.');
        if (!wantEnable && !caps.disable_onu) return sendError(res, 501, 'Disable ONU is unavailable.');
      } else if (action === 'OLT_ONU_RESET' && !caps.reset_onu) {
        return sendError(res, 501, 'ONU reset is unavailable.');
      } else if (action === 'OLT_ONU_DEREGISTER' && !caps.deregister_onu) {
        return sendError(res, 501, 'ONU deregister is unavailable.');
      }
      if (confirmWord && String(body.confirm || '').trim() !== confirmWord) {
        return sendError(res, 400, 'Type ' + confirmWord + ' to confirm this action.');
      }
      const onuId = String(body.onuId || '').trim();
      if (run.needsOnu && !vsolWebui.onuParts(onuId)) {
        return sendError(res, 400, 'Invalid ONU ID (expected EPON0/<pon>:<index>).');
      }
      if (validate) {
        const problem = validate(body);
        if (problem) return sendError(res, 400, problem);
      }
      if (checkCustomer && !await checkCustomer(device, body, requireOltTenantId(req))) return routerMismatch(res);
      const result = await hubCall(device, (d, o) => run(d, o, body, onuId));
      await logAuditAction({
        adminId: getAdminId(req),
        action,
        details: {
          oltDeviceId: device.id,
          oltName: device.name || null,
          onuId: onuId || null,
          onuMac: body.onuMac || null,
          verified: result?.verified !== false,
          ...(auditDetails ? auditDetails(body) : {})
        },
        ipAddress: getIpAddress(req)
      });
      return res.json({ success: true, result });
    } catch (error) {
      if (error?.statusCode === 400) return sendError(res, 400, error.message);
      console.error('[OLT hub write]', error?.message || error);
      // Unsupported V-SOL actions are a clear 501, never a fake success;
      // OLT-rejected/unconfirmed writes surface the real OLT error.
      const status = error?.code === 'OLT_ACTION_UNSUPPORTED' ? 501 : 503;
      return sendError(res, status, String(error?.message || error).slice(0, 300));
    }
  };
}

const oltRebootOnu = hubWrite({
  action: 'OLT_ONU_REBOOT',
  run: Object.assign((d, o, body, onuId) => (
    body.mode === 'scheduled'
      ? vsolWebui.rebootOnu(d, onuId, o)
      : vsolCli.instantRebootOnu(d, onuId, o)
  ), { needsOnu: true }),
  auditDetails: (body) => ({ mode: body.mode === 'scheduled' ? 'scheduled' : 'instant' })
});
const oltSetOnuEnabled = hubWrite({
  action: 'OLT_ONU_SET_ENABLED',
  run: Object.assign((d, o, body, onuId) => (
    body.enable === false
      ? vsolCli.disableOnu(d, onuId, o)
      : vsolCli.enableOnu(d, onuId, o)
  ), { needsOnu: true }),
  auditDetails: (body) => ({ enable: body.enable !== false })
});
const oltResetOnu = hubWrite({
  action: 'OLT_ONU_RESET',
  confirmWord: 'RESET',
  run: Object.assign((d, o, _body, onuId) => vsolCli.resetOnu(d, onuId, o), { needsOnu: true })
});
const oltDeregisterOnu = hubWrite({
  action: 'OLT_ONU_DEREGISTER',
  confirmWord: 'RESET',
  run: Object.assign((d, o, _body, onuId) => vsolCli.deregisterOnu(d, onuId, o), { needsOnu: true })
});

async function oltUplinkTraffic(req, res) {
  try {
    const device = await loadHubDevice(req, res);
    if (!device) return;
    const caps = oltService.capabilities(device);
    const checkedAt = new Date().toISOString();
    if (!caps.live_uplink_traffic) {
      return res.json({ success: true, available: false, status: 'Unavailable', interfaces: [], capabilities: caps, checkedAt });
    }
    const result = await transport(device, 'snmp:uplink', 8000, (signal) =>
      pollUplinkTraffic(deviceForPoll(device), { timeoutMs: 5000, signal }));
    return res.json({ success: true, capabilities: caps, checkedAt, ...result });
  } catch (error) {
    console.error('[OLT uplink traffic]', error?.message || error);
    return res.json({
      success: true,
      available: false,
      status: 'Unavailable',
      interfaces: [],
      error: String(error?.message || error).slice(0, 200),
      checkedAt: new Date().toISOString()
    });
  }
}
const oltSetupOnuPppoe = hubWrite({
  action: 'OLT_ONU_SETUP_PPPOE',
  async checkCustomer(device, body, tenantId) {
    if (device.routerId == null) return false;
    const conflicts = await db.query(
      `SELECT id FROM customers WHERE tenant_id=$1
        AND (LOWER(username)=LOWER($2) OR id=$3)
        AND router_id IS NOT NULL AND router_id <> $4::text LIMIT 1`,
      [tenantId, String(body.pppoeUsername).trim(), parseId(body.customerId), device.routerId]
    );
    return conflicts.rows.length === 0;
  },
  run: Object.assign((d, o, body, onuId) => vsolWebui.setupOnuPppoe(d, onuId, {
    pppoeUsername: body.pppoeUsername,
    pppoePassword: body.pppoePassword,
    pppoeServiceName: body.pppoeServiceName,
    vlanId: body.vlanId,
    vlanCos: body.vlanCos,
    natEnable: body.natEnable !== false,
    serviceMode: body.serviceMode,
    wanProfileId: body.wanProfileId,
    currentWanId: body.currentWanId
  }, o), { needsOnu: true }),
  validate: (body) => {
    if (body.confirm !== true) return 'Confirmation is required to set up ONU PPPoE.';
    try { vsolWebui.buildSrvWanPppoePayload(body.onuId, body); } catch (e) { return e.message; }
    return null;
  },
  // Never audit the PPPoE password.
  auditDetails: (body) => ({
    pppoeUsername: String(body.pppoeUsername || '').trim() || null,
    vlanId: body.vlanId === undefined || body.vlanId === '' ? 0 : Number(body.vlanId)
  })
});
const oltVlans = hubRead((d, o) => vsolWebui.getVlans(d, o), 'vlans');
const oltOnuVlan = hubRead((d, o) => vsolWebui.getOnuVlan(d, o), 'onuVlan');
const oltCreateVlan = hubWrite({
  action: 'OLT_VLAN_CREATE',
  run: (d, o, body) => vsolWebui.createVlan(d, { vlanId: body.vlanId, description: body.description }, o),
  validate: (body) => {
    if (body.confirm !== true) return 'Confirmation is required to create a VLAN.';
    try { vsolWebui.buildCreateVlanPayload(body); } catch (e) { return e.message; }
    return null;
  },
  auditDetails: (body) => ({ vlanId: Number(body.vlanId), description: String(body.description || '').trim().slice(0, 64) || null })
});
const oltSetOnuVlan = hubWrite({
  action: 'OLT_ONU_VLAN_SET',
  run: Object.assign(async (d, o, body, onuId) => {
    const out = await vsolWebui.setOnuVlan(d, onuId, {
      vlanId: body.vlanId, vlanCos: body.vlanCos, mode: body.mode,
      profileId: body.profileId, ethId: body.ethId
    }, o);
    const nextVlan = Number(body.vlanId) > 0 ? Number(body.vlanId) : null;
    await db.query(
      'UPDATE olt_onu_inventory SET vlan_id=$3 WHERE olt_device_id=$1 AND UPPER(onu_id)=UPPER($2)',
      [d.id, onuId, nextVlan]
    ).catch(() => {});
    return out;
  }, { needsOnu: true }),
  validate: (body) => {
    if (body.confirm !== true) return 'Confirmation is required to set ONU VLAN.';
    try { vsolWebui.buildOnuVlanPayload(body.onuId, body); } catch (e) { return e.message; }
    return null;
  },
  auditDetails: (body) => ({
    vlanId: Number(body.vlanId),
    vlanCos: body.vlanCos === undefined || body.vlanCos === '' ? 0 : Number(body.vlanCos),
    mode: String(body.mode || 'tag'),
    profileId: Number(body.profileId) || 1
  })
});
const oltSetOnuDescription = hubWrite({
  action: 'OLT_ONU_DESCRIPTION_SET',
  run: Object.assign(async (d, o, body, onuId) => {
    const caps = oltService.capabilities(d);
    if (!caps.instant_reboot) {
      const err = new Error('SSH CLI credentials are required to set ONU description.');
      err.code = 'OLT_ACTION_UNSUPPORTED';
      throw err;
    }
    const out = await vsolCli.setOnuDescription(d, onuId, body.description, o);
    await db.query(
      'UPDATE olt_onu_inventory SET description=$3 WHERE olt_device_id=$1 AND UPPER(onu_id)=UPPER($2)',
      [d.id, onuId, out.description || null]
    ).catch(() => {});
    return out;
  }, { needsOnu: true }),
  validate: (body) => {
    if (body.description !== undefined && String(body.description).length > 64) {
      return 'ONU description must be 64 characters or less.';
    }
    return null;
  },
  auditDetails: (body) => ({ description: String(body.description || '').trim().slice(0, 32) || null })
});
const oltSaveConfig = hubWrite({
  action: 'OLT_SAVE_CONFIG',
  run: (d, o) => vsolWebui.saveConfig(d, o)
});
const oltRebootOlt = hubWrite({
  action: 'OLT_REBOOT',
  confirmWord: 'REBOOT',
  run: (d, o) => vsolWebui.rebootOlt(d, o)
});

function requireOltTenantId(req) {
  const context = tenantContext.getTenantStore();
  const ids = [req?.tenantId, req?.session?.tenantId, context?.tenantId]
    .filter(value => value != null).map(tenantContext.parseValidTenantId);
  const [id] = ids;
  if (!id || context?.unscoped || ids.some(value => value !== id)) {
    const err = new Error('Valid tenant_id is required.');
    err.statusCode = 400;
    err.code = 'TENANT_CONTEXT_REQUIRED';
    throw err;
  }
  return id;
}

// Legacy POPs may share an OLT. Only a single distinct router is a usable fallback.
const OLT_ASSIGNMENT_JOINS = `
  LEFT JOIN (
    SELECT tenant_id, olt_id, MIN(router_id) AS router_id
      FROM pops WHERE tenant_id=$1 AND olt_id IS NOT NULL AND router_id IS NOT NULL
     GROUP BY tenant_id, olt_id HAVING COUNT(DISTINCT router_id)=1
  ) p ON d.router_id IS NULL AND p.olt_id=d.id AND p.tenant_id=d.tenant_id
  LEFT JOIN router_devices r ON r.id=COALESCE(d.router_id, p.router_id) AND r.tenant_id=d.tenant_id
  LEFT JOIN pops dp ON dp.id=d.pop_id AND dp.tenant_id=d.tenant_id
  LEFT JOIN zones z ON z.id=d.zone_id AND z.tenant_id=d.tenant_id`;

const OLT_CUSTOMER_MATCH = `
  c.tenant_id=i.tenant_id
  AND (d.router_id IS NULL OR c.router_id IS NULL OR c.router_id=d.router_id::text)
  AND (c.onu_rx_power_source_device_id IS NULL OR c.onu_rx_power_source_device_id=d.id)
  AND (
    (c.onu_mac IS NOT NULL AND LOWER(c.onu_mac::text)=LOWER(i.onu_mac::text))
    OR (NULLIF(c.onu_serial, '') IS NOT NULL AND LOWER(c.onu_serial)=LOWER(i.onu_serial))
  )`;

async function oltOverview(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const [oltsRes, invRes, pppoeRes] = await Promise.all([
      db.query(
        `SELECT d.id, d.tenant_id, d.name, d.vendor, d.model, d.technology,
                host(d.management_ip) AS management_ip, d.management_port,
                (d.snmp_community_encrypted IS NOT NULL) AS "hasSnmpCommunity",
                d.last_seen_at, d.last_test_at, d.last_test_status, r.id AS router_id, r.router_name, dp.id AS pop_id, dp.name AS pop_name, z.id AS zone_id, z.name AS zone_name
           FROM network_devices d
           ${OLT_ASSIGNMENT_JOINS}
          WHERE d.tenant_id = $1 AND LOWER(d.device_type) = 'olt'
          ORDER BY d.id`,
        [tenantId]
      ),
      db.query(
        `SELECT olt_device_id, status, rx_power_dbm, offline_reason,
                COALESCE(optical_observed_at, observed_at) AS fetched_at
           FROM olt_onu_inventory
          WHERE tenant_id = $1`,
        [tenantId]
      ),
      db.query(
        `SELECT i.olt_device_id, COUNT(DISTINCT c.id)::int AS pppoe_count
           FROM olt_onu_inventory i
           JOIN network_devices d ON d.id=i.olt_device_id AND d.tenant_id=i.tenant_id AND d.device_type='olt'
           JOIN customers c
             ON c.tenant_id = $1
            AND ${OLT_CUSTOMER_MATCH}
          WHERE i.tenant_id = $1
          GROUP BY i.olt_device_id`,
        [tenantId]
      )
    ]);

    const pppoeByOlt = new Map();
    for (const r of pppoeRes.rows || []) {
      pppoeByOlt.set(Number(r.olt_device_id), Number(r.pppoe_count || 0));
    }

    const statsByOlt = new Map();
    for (const row of invRes.rows || []) {
      const oltId = Number(row.olt_device_id);
      if (!statsByOlt.has(oltId)) {
        statsByOlt.set(oltId, {
          total_onus: 0,
          last_fetched_at: null,
          buckets: { best_rx: 0, good_rx: 0, low_rx: 0, offline: 0, high_rx: 0, unknown: 0 },
          offline_reasons: { dying_gasp: 0, los: 0, offline: 0 }
        });
      }
      const st = statsByOlt.get(oltId);
      st.total_onus += 1;
      const bucket = classifyRxBucket(row.rx_power_dbm, row.status);
      st.buckets[bucket] = (st.buckets[bucket] || 0) + 1;
      const reason = row.offline_reason || observation.normalizeOfflineReason(null, row.status);
      if (reason && Object.hasOwn(st.offline_reasons, reason)) {
        st.offline_reasons[reason] += 1;
      }
      if (row.fetched_at) {
        const ts = new Date(row.fetched_at);
        if (!Number.isNaN(ts.getTime()) && (!st.last_fetched_at || ts > new Date(st.last_fetched_at))) {
          st.last_fetched_at = ts.toISOString();
        }
      }
    }

    const devices = (oltsRes.rows || []).map((dev) => {
      const oltId = Number(dev.id);
      const st = statsByOlt.get(oltId) || {
        total_onus: 0,
        last_fetched_at: null,
        buckets: { best_rx: 0, good_rx: 0, low_rx: 0, offline: 0, high_rx: 0, unknown: 0 }
      };
      const health = observation.state(st.last_fetched_at, 'inventory',
        ['failed','degraded'].includes(dev.last_test_status));
      return {
        id: oltId,
        name: dev.name,
        vendor: dev.vendor || null,
        model: dev.model || null,
        ip_address: dev.management_ip || null,
        management_port: dev.management_port || null,
        ...health,
        capabilities: oltService.capabilities({
          ...dev,
          hasSnmpCommunity: Boolean(dev.hasSnmpCommunity ?? dev.has_snmp_community ?? dev.snmp_community_enc ?? dev.snmp_community)
        }),
        last_fetched_at: health.last_live_observation_at,
        router_id: dev.router_id ?? null,
        router_name: dev.router_name || null,
        pop_id: dev.pop_id ?? null,
        pop_name: dev.pop_name || null,
        zone_id: dev.zone_id ?? null,
        zone_name: dev.zone_name || null,
        pppoe_count: pppoeByOlt.get(oltId) || 0,
        total_onus: st.total_onus,
        buckets: st.buckets,
        offline_reasons: st.offline_reasons || { dying_gasp: 0, los: 0, offline: 0 }
      };
    });

    return res.set('Cache-Control', 'no-store').json({ success: true, devices });
  } catch (err) {
    if (err?.statusCode === 400) return sendError(res, 400, err.message);
    console.error('[OLT] overview failed:', err?.message || err);
    return sendError(res, 500, 'Unable to load OLT overview.');
  }
}

async function oltSearch(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const q = String(req.query?.q || '').trim();
    if (!q) return res.json({ success: true, olts: [], matches: [] });
    const like = `%${q}%`;

    const [oltMatchRes, onuMatchRes] = await Promise.all([
      db.query(
        `SELECT id
           FROM network_devices
          WHERE tenant_id = $1
            AND LOWER(device_type) = 'olt'
            AND (name ILIKE $2 OR host(management_ip) ILIKE $2 OR COALESCE(vendor, '') ILIKE $2)`,
        [tenantId, like]
      ),
      db.query(
        `SELECT i.olt_device_id, d.name AS olt_name, i.pon_port, i.onu_id,
                r.id AS router_id, r.router_name, z.id AS zone_id, z.name AS zone_name,
                i.onu_mac::text AS onu_mac, i.onu_serial AS serial,
                i.status, i.rx_power_dbm,
                c.username AS pppoe_username, c.full_name AS customer_name,
                c.static_ip AS ip_address
           FROM olt_onu_inventory i
           JOIN network_devices d ON d.id = i.olt_device_id AND d.tenant_id = $1 AND d.device_type='olt'
           ${OLT_ASSIGNMENT_JOINS}
           LEFT JOIN customers c
             ON c.tenant_id = $1
            AND ${OLT_CUSTOMER_MATCH}
          WHERE i.tenant_id = $1
            AND (
              d.name ILIKE $2
              OR host(d.management_ip) ILIKE $2
              OR i.onu_mac::text ILIKE $2
              OR COALESCE(i.onu_serial, '') ILIKE $2
              OR COALESCE(i.pon_port, '') ILIKE $2
              OR COALESCE(i.learned_macs::text, '') ILIKE $2
              OR COALESCE(c.username, '') ILIKE $2
              OR COALESCE(c.full_name, '') ILIKE $2
              OR COALESCE(c.static_ip, '') ILIKE $2
            )
          ORDER BY i.olt_device_id ASC, i.pon_port ASC, i.onu_id ASC
          LIMIT 50`,
        [tenantId, like]
      )
    ]);

    const oltIdSet = new Set((oltMatchRes.rows || []).map((r) => Number(r.id)));
    const matches = (onuMatchRes.rows || []).map((r) => {
      const oltDeviceId = Number(r.olt_device_id);
      oltIdSet.add(oltDeviceId);
      return {
        olt_device_id: oltDeviceId,
        olt_name: r.olt_name || null,
        router_id: r.router_id ?? null,
        router_name: r.router_name || null,
        zone_id: r.zone_id ?? null,
        zone_name: r.zone_name || null,
        pon_port: r.pon_port || null,
        onu_id: r.onu_id || null,
        onu_mac: r.onu_mac || null,
        serial: r.serial || null,
        status: r.status || 'unknown',
        rx_power_dbm: r.rx_power_dbm != null ? Number(r.rx_power_dbm) : null,
        rx_bucket: classifyRxBucket(r.rx_power_dbm, r.status),
        pppoe_username: r.pppoe_username || null,
        customer_name: r.customer_name || null,
        ip_address: r.ip_address || null
      };
    });

    return res.set('Cache-Control', 'no-store').json({
      success: true,
      olts: Array.from(oltIdSet),
      matches
    });
  } catch (err) {
    if (err?.statusCode === 400) return sendError(res, 400, err.message);
    console.error('[OLT] search failed:', err?.message || err);
    return sendError(res, 500, 'Unable to search OLT inventory.');
  }
}

async function oltSignalHistory(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid OLT device ID.');
    const device = await loadOltDevice(id, tenantId);
    if (!device) return sendError(res, 404, 'OLT device not found.');
    const onuId = String(req.query.onu_id || req.query.onuId || '').trim();
    if (!onuId) return sendError(res, 400, 'onu_id is required.');
    const days = Number(req.query.days || 7);
    const history = await signalHistory.getSignalHistory(tenantId, device.id, onuId, { days });
    return res.json({ success: true, deviceId: device.id, onuId, ...history });
  } catch (error) {
    if (error?.statusCode === 400) return sendError(res, 400, error.message);
    console.error('[OLT signal history]', error?.message || error);
    return sendError(res, 503, 'Unable to load ONU signal history.');
  }
}

async function oltUnconfiguredOnus(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid OLT device ID.');
    const device = await loadOltDevice(id, tenantId);
    if (!device) return sendError(res, 404, 'OLT device not found.');
    let unauth = [];
    const caps = oltService.capabilities(device);
    if (caps.instant_reboot) {
      try {
        unauth = await transport(device, 'cli:autofind', 10000, (signal) =>
          vsolCli.fetchUnauthOnus(deviceForPoll(device), { timeoutMs: 9000, signal }));
      } catch (_) { unauth = []; }
    }
    const invRows = await loadLatestInventory(device.id);
    const macs = invRows.map((r) => normalizeMac(r.onuMac)).filter(Boolean);
    const boundMacs = new Set();
    if (macs.length) {
      const custRes = await db.query(
        `SELECT LOWER(onu_mac::text) AS mac FROM customers WHERE tenant_id=$1 AND onu_mac IS NOT NULL`,
        [tenantId]
      );
      for (const c of custRes.rows || []) {
        const m = normalizeMac(c.mac);
        if (m) boundMacs.add(m);
      }
    }
    const unbound = invRows
      .filter((r) => {
        const m = normalizeMac(r.onuMac);
        return !m || !boundMacs.has(m);
      })
      .map((r) => ({
        id: r.id,
        onu_id: r.onuId,
        pon_port: r.ponPort,
        onu_mac: normalizeMac(r.onuMac),
        status: r.status,
        rx_power_dbm: r.rxPowerDbm != null ? Number(r.rxPowerDbm) : null,
        observed_at: r.observedAt ? new Date(r.observedAt).toISOString() : null
      }));
    return res.json({
      success: true,
      deviceId: device.id,
      mode: unauth.length ? 'unauth' : 'unbound',
      unauth,
      unbound
    });
  } catch (error) {
    if (error?.statusCode === 400) return sendError(res, 400, error.message);
    console.error('[OLT unconfigured ONUs]', error?.message || error);
    return sendError(res, 503, 'Unable to load unconfigured ONUs.');
  }
}

async function oltProvisionOnu(req, res) {
  try {
    const tenantId = requireOltTenantId(req);
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid OLT device ID.');
    const device = await loadOltDevice(id, tenantId);
    if (!device) return sendError(res, 404, 'OLT device not found.');
    const body = req.body || {};
    const onuId = String(body.onu_id || body.onuId || '').trim() || null;
    const ponPort = String(body.pon_port || body.ponPort || (onuId ? onuId.split(':')[0] : '')).trim();
    const mac = body.mac ? normalizeMac(body.mac) : null;
    const description = body.description != null ? String(body.description).trim() : '';
    const vlanId = body.vlan_id != null && body.vlan_id !== '' ? Number(body.vlan_id) : null;
    const customerKey = body.customer_id != null && body.customer_id !== '' ? String(body.customer_id).trim() : null;
    if (!onuId && !mac) return sendError(res, 400, 'onu_id or mac is required.');
    if (!ponPort || !/^(?:EPON)?\d+\/\d+$/i.test(ponPort)) return sendError(res, 400, 'Valid pon_port (e.g. EPON0/1) is required.');
    if (vlanId !== null && (!Number.isInteger(vlanId) || vlanId < 0 || vlanId > 4094)) {
      return sendError(res, 400, 'vlan_id must be between 0 and 4094.');
    }

    let customer = null;
    if (customerKey) {
      const custId = parseId(customerKey);
      const custRes = await db.query(
        `SELECT id, username, full_name AS "fullName", router_id AS "routerId"
           FROM customers
          WHERE tenant_id=$1 AND (($2::bigint IS NOT NULL AND id=$2) OR LOWER(username)=LOWER($3))
          LIMIT 1`,
        [tenantId, custId, customerKey]
      );
      customer = custRes.rows[0] || null;
      if (!customer) return sendError(res, 404, 'Customer not found.');
      if (device.routerId != null && customer.routerId != null && String(customer.routerId) !== String(device.routerId)) {
        return routerMismatch(res);
      }
    }

    const caps = oltService.capabilities(device);
    let cliResult = null;
    if (caps.instant_reboot && (description || body.authorize)) {
      cliResult = await transport(device, undefined, 15000, (signal) =>
        vsolCli.provisionOnuCli(deviceForPoll(device), {
          onuId,
          ponPort,
          mac,
          description: description || (customer ? customer.username : ''),
          authorize: Boolean(body.authorize)
        }, { timeoutMs: 12000, signal }));
    }

    let vlanResult = null;
    if (vlanId !== null && vlanId > 0 && onuId && caps.scheduled_reboot) {
      vlanResult = await hubCall(device, (d, o) => vsolWebui.setOnuVlan(d, onuId, {
        vlanId,
        vlanCos: 0,
        mode: 'tag',
        profileId: 1,
        ethId: 1
      }, o));
    }

    if (customer) {
      await db.query(
        `UPDATE customers
            SET olt_device_id=$1,
                olt_pon_port=$2,
                onu_mac=COALESCE($3::macaddr, onu_mac),
                onu_id=COALESCE($4, onu_id)
          WHERE id=$5 AND tenant_id=$6`,
        [device.id, ponPort, mac, onuId, customer.id, tenantId]
      );
    }

    await logAuditAction({
      adminId: getAdminId(req),
      action: 'OLT_ONU_PROVISION',
      details: {
        oltDeviceId: device.id,
        onuId,
        ponPort,
        onuMac: mac,
        customerId: customer?.id || null,
        vlanId: vlanId || null,
        cliCommands: cliResult?.commands || []
      },
      ipAddress: getIpAddress(req)
    });

    return res.json({
      success: true,
      result: {
        onuId,
        ponPort,
        mac,
        cli: cliResult,
        vlan: vlanResult,
        customerBound: Boolean(customer),
        message: 'ONU provisioning completed.'
      }
    });
  } catch (error) {
    if (error?.statusCode === 400) return sendError(res, 400, error.message);
    if (error?.statusCode === 504) return sendError(res, 504, error.message);
    console.error('[OLT provision]', error?.message || error);
    return sendError(res, 503, 'ONU provisioning failed: ' + String(error?.message || error).slice(0, 240));
  }
}

module.exports = {
  syncTelemetry,
  testOlt,
  syncOlt,
  autoMatch,
  bindOnu,
  unbindOnu,
  customerTelemetry,
  oltOverview,
  oltSearch,
  oltStatus,
  oltInventory,
  updateOnuSplitter,
  listOutages,
  resolveOutage,
  oltSystemInfo,
  oltAlarms,
  oltPonPorts,
  oltOnuDetail,
  oltRebootOnu,
  oltSetOnuEnabled,
  oltResetOnu,
  oltDeregisterOnu,
  oltUplinkTraffic,
  oltSignalHistory,
  oltUnconfiguredOnus,
  oltProvisionOnu,
  syncOneOltDevice,
  oltSetupOnuPppoe,
  oltVlans,
  oltOnuVlan,
  oltCreateVlan,
  oltSetOnuVlan,
  oltSetOnuDescription,
  oltSaveConfig,
  oltRebootOlt,
  // Exported for testability (no HTTP involved).
  deviceForPoll,
  parseCollectorBody,
  sanitizeCollectorJson,
  normalizeIncomingReading,
  upsertReadings,
  rederiveCustomerCache,
  loadLatestInventory,
  inventoryRowToOnu,
  dedupeInventoryByMac,
  pruneStaleInventory,
  overlayInventory,
  refreshFromWebui,
  enrichOfflineReasons,
  loadOltDevice,
  deviceForPoll
};
