'use strict';

const db = require('../db');
const mikrotikService = require('../services/mikrotikService');
const { recordHotspotSample } = require('../services/hotspotUsageService');
const { dhakaToday } = require('../services/customerUsageService');
const ipdrService = require('../services/ipdrService');

const HOTSPOT_USAGE_LOCK_KEY = 20261209;
let running = false;

function normalizeKey(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeMacKey(value) {
  const compact = String(value || '').trim().replace(/[:-]/g, '').toLowerCase();
  return /^[0-9a-f]{12}$/.test(compact) ? compact : '';
}

/**
 * Sample all MikroTik Hotspot users + active sessions in two bulk RouterOS
 * queries and persist monotonic daily byte deltas into hotspot_usage_daily.
 */
async function collectHotspotUsage() {
  if (running) return { skipped: true };
  running = true;
  let sampled = 0;
  let failed = 0;
  let lockClient = null;
  let lockHeld = false;
  try {
    try {
      lockClient = await db.getPool().connect();
      const lockRes = await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked', [HOTSPOT_USAGE_LOCK_KEY]);
      lockHeld = lockRes.rows?.[0]?.locked === true;
      if (!lockHeld) {
        console.log('[HOTSPOT USAGE] Skipped: another collector holds the lock.');
        return { skipped: true, reason: 'lock-held' };
      }
    } catch (lockErr) {
      console.warn('[HOTSPOT USAGE] Advisory lock unavailable (' + lockErr.message + '); sampling without it.');
    }

    const [vouchersRes, routerUsers, activeSessions] = await Promise.all([
      db.query(
        // Bounded set only: live vouchers plus recently-expired ones (final
        // byte-delta sampling). Ancient expired/archived rows can never match
        // a router user again, so reading the whole table every 5min was
        // pure egress.
        `SELECT id, username, mac_address, status
           FROM hotspot_vouchers
          WHERE LOWER(COALESCE(status,'')) IN ('active','unused','pending_claim')
             OR (LOWER(COALESCE(status,'')) = 'expired' AND expires_at > NOW() - INTERVAL '1 day')
          ORDER BY id DESC`
      ),
      mikrotikService.getHotspotUsers().catch((err) => {
        console.warn('[HOTSPOT USAGE] /ip/hotspot/user read failed:', err?.message || err);
        return null;
      }),
      mikrotikService.getActiveHotspotSessions().catch((err) => {
        console.warn('[HOTSPOT USAGE] /ip/hotspot/active read failed:', err?.message || err);
        return null;
      })
    ]);

    if (!Array.isArray(routerUsers) && !Array.isArray(activeSessions)) {
      return { sampled: 0, failed: 0, skipped: true, reason: 'router-unavailable' };
    }

    const userByName = new Map();
    const userByMac = new Map();
    for (const u of Array.isArray(routerUsers) ? routerUsers : []) {
      const key = normalizeKey(u.username);
      if (key) userByName.set(key, u);
      const macKey = normalizeMacKey(u.macAddress) || normalizeMacKey(u.username);
      if (macKey) userByMac.set(macKey, u);
    }

    const activeByName = new Map();
    const activeByMac = new Map();
    for (const s of Array.isArray(activeSessions) ? activeSessions : []) {
      const key = normalizeKey(s.username);
      if (key) activeByName.set(key, s);
      const macKey = normalizeMacKey(s.macAddress);
      if (macKey) activeByMac.set(macKey, s);
    }

    const date = dhakaToday();
    for (const voucher of vouchersRes.rows || []) {
      const nameKey = normalizeKey(voucher.username);
      const macKey = normalizeMacKey(voucher.mac_address) || normalizeMacKey(voucher.username);
      const userRow = (nameKey && userByName.get(nameKey)) || (macKey && userByMac.get(macKey)) || null;
      const activeSession = (nameKey && activeByName.get(nameKey)) || (macKey && activeByMac.get(macKey)) || null;
      if (!userRow && !activeSession) continue;
      try {
        await recordHotspotSample(db.query.bind(db), voucher, { userRow, activeSession, date });
        sampled++;
      } catch (err) {
        failed++;
        console.warn('[HOTSPOT USAGE] Sample failed for ' + voucher.username + ': ' + err.message);
      }
    }

    if (Array.isArray(activeSessions)) {
      try {
        const hotspotIpdr = activeSessions
          .filter((s) => s && (s.username || s.macAddress))
          .map((s) => ({
            username: s.username || s.macAddress,
            framedIp: s.address || s.ip || null,
            callingStationId: s.macAddress || null,
            routerSessionId: s.id || s.sessionId || null,
            rxBytes: s.bytesOut ?? 0,
            txBytes: s.bytesIn ?? 0
          }));
        await ipdrService.syncSessionSnapshot({ serviceType: 'hotspot', sessions: hotspotIpdr });
      } catch (ipdrErr) {
        console.warn('[IPDR Hotspot] Session snapshot sync failed (non-blocking):', ipdrErr.message);
      }
    }

    if (sampled || failed) {
      console.log('[HOTSPOT USAGE] Sampled=' + sampled + ' failed=' + failed + ' date=' + date);
    }
    return { sampled, failed };
  } catch (error) {
    console.error('[HOTSPOT USAGE] Collector failed:', error.message);
    return { sampled, failed: failed + 1, error: error.message };
  } finally {
    running = false;
    if (lockClient) {
      try { if (lockHeld) await lockClient.query('SELECT pg_advisory_unlock($1)', [HOTSPOT_USAGE_LOCK_KEY]); } catch (_) {}
      lockClient.release();
    }
  }
}

function startHotspotUsageCollector() {
  const tenantContext = require('../services/tenantContext');
  const runAll = () => tenantContext.forEachActiveTenant(() => collectHotspotUsage());
  runAll().catch((e) => console.error('[HOTSPOT USAGE] Initial sample failed:', e.message));
  return setInterval(() => runAll().catch((e) => console.error('[HOTSPOT USAGE] Scheduled sample failed:', e.message)), 5 * 60 * 1000);
}

module.exports = { collectHotspotUsage, startHotspotUsageCollector };
