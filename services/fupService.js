'use strict';
// services/fupService.js — PPPoE FUP v1 (Area #4 PR2).
// Evaluated inside the existing bulk usage-collector pass: usage comes from
// customer_usage_daily (already written by that pass), so evaluation adds
// ZERO router polling. Router writes happen only on an actual throttle /
// restore transition (profile swap + kick, same pattern as billing expiry).
const { previousCycleStart, dhakaToday, usageDate } = require('./customerUsageService');

const BLOCKED_STATUSES = new Set(['expired', 'suspended', 'left', 'inactive']);

function fupPeriodStart(row, today) {
  const mode = String(row.fup_reset_mode || 'cycle').toLowerCase();
  if (mode === 'monthly_1st') return String(today).slice(0, 8) + '01';
  const expiry = usageDate(row.expiration_date) || today;
  return previousCycleStart(expiry, row.billing_cycle, row.billing_duration_days);
}

function isBlocked(row, today) {
  if (BLOCKED_STATUSES.has(String(row.status || '').toLowerCase())) return true;
  const expiry = usageDate(row.expiration_date);
  // Expiry date is the first expired day (00:00 Asia/Dhaka), matching
  // billingCron/dateStatus. Never un-throttle an expired line.
  return Boolean(expiry && expiry <= today);
}

function percentUsed(cycleBytes, capBytes) {
  const cap = Number(capBytes || 0);
  if (!cap || cap <= 0) return 0;
  return (Number(cycleBytes || 0) / cap) * 100;
}

function formatGb(bytes) {
  return (Number(bytes || 0) / (1024 ** 3)).toFixed(1);
}

// Core evaluation over already-fetched rows. deps:
//   query(sql, params), router {ensureFupProfile, changeSecretProfile,
//   kickActiveUser}, sendWhatsApp({to,message,event,userType}),
//   audit({customerId,adminId,action,details}), today (Dhaka YYYY-MM-DD),
//   tenantId, companyName
async function evaluateRows(rows, usageByCustomer, deps = {}) {
  const query = deps.query;
  const router = deps.router;
  const today = deps.today || dhakaToday();
  const tenantId = Number(deps.tenantId || 1);
  const result = { checked: 0, warned: 0, throttled: 0, restored: 0, skippedBlocked: 0, failed: 0 };
  for (const row of rows || []) {
    result.checked++;
    try {
      const enabled = row.fup_enabled === true && Number(row.fup_cap_bytes || 0) > 0
        && String(row.fup_throttle_profile || '').trim() && String(row.fup_rate_limit || '').trim();
      const periodStart = enabled ? fupPeriodStart(row, today) : null;
      const cycleBytes = enabled ? Number(usageByCustomer.get(row.id) || 0) : 0;
      const sameCycle = enabled && usageDate(row.fup_cycle_start) === periodStart;
      const blocked = isBlocked(row, today);
      const pct = enabled ? percentUsed(cycleBytes, row.fup_cap_bytes) : 0;

      // --- Restore: new period (cycle/monthly reset), FUP disabled on the
      // package, or usage back under cap in a fresh period. Blocked
      // (expired/suspended/left/inactive) lines are NEVER un-throttled.
      if (row.fup_throttled === true && (!enabled || !sameCycle || pct < 100)) {
        if (blocked) { result.skippedBlocked++; continue; }
        {
          await router.changeSecretProfile(row.username, row.profile);
          await router.kickActiveUser(row.username);
          await query(
            `UPDATE customers SET fup_throttled=FALSE,fup_throttled_at=NULL,fup_warned_at=NULL,
             fup_cycle_bytes=$1,fup_cycle_start=$2::date,updated_at=NOW()
             WHERE id=$3 AND tenant_id=$4`,
            [cycleBytes, periodStart, row.id, tenantId]
          );
          await query(
            `UPDATE pppoe_users SET profile=$1,synced_at=NOW(),updated_at=NOW()
             WHERE LOWER(username)=LOWER($2) AND tenant_id=$3`,
            [row.profile, row.username, tenantId]
          ).catch(() => {});
          if (deps.audit) await deps.audit({ customerId: row.id, adminId: 'fup-service', action: 'FUP_RESTORE', details: { message: 'FUP throttle restored to package profile', username: row.username, profile: row.profile, periodStart, reason: enabled ? 'period_reset' : 'fup_disabled' } });
          result.restored++;
          continue;
        }
      }
      if (!enabled) continue;

      // Persist cycle state (bytes + period) every pass for UI/reporting.
      // Warned/throttled flags from a previous period are cleared here so a
      // new cycle can warn/throttle again.
      await query(
        `UPDATE customers SET fup_cycle_bytes=$1,fup_cycle_start=$2::date,
         fup_warned_at=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_warned_at END,
         fup_throttled=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN FALSE ELSE fup_throttled END,
         fup_throttled_at=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_throttled_at END,
         updated_at=NOW() WHERE id=$3 AND tenant_id=$4`,
        [cycleBytes, periodStart, row.id, tenantId]
      );
      if (blocked) { result.skippedBlocked++; continue; }

      const warnPercent = Math.min(99, Math.max(1, Number(row.fup_warn_percent || 80)));
      // --- Throttle at >=100% (once per cycle; flag guards re-entry) ---
      if (pct >= 100 && !(row.fup_throttled === true && sameCycle)) {
        await router.ensureFupProfile({
          name: String(row.fup_throttle_profile).trim(),
          rateLimit: String(row.fup_rate_limit).trim(),
          localAddress: row.pkg_local_address || '',
          remoteAddress: row.pkg_remote_address || '',
          dnsServer: row.pkg_dns_server || '',
          changeTcpMss: row.pkg_change_tcp_mss || 'default'
        });
        await router.changeSecretProfile(row.username, String(row.fup_throttle_profile).trim());
        await router.kickActiveUser(row.username);
        await query(
          `UPDATE customers SET fup_throttled=TRUE,fup_throttled_at=NOW(),fup_cycle_bytes=$1,
           fup_cycle_start=$2::date,updated_at=NOW() WHERE id=$3 AND tenant_id=$4`,
          [cycleBytes, periodStart, row.id, tenantId]
        );
        await query(
          `UPDATE pppoe_users SET profile=$1,synced_at=NOW(),updated_at=NOW()
           WHERE LOWER(username)=LOWER($2) AND tenant_id=$3`,
          [String(row.fup_throttle_profile).trim(), row.username, tenantId]
        ).catch(() => {});
        if (deps.audit) await deps.audit({ customerId: row.id, adminId: 'fup-service', action: 'FUP_THROTTLE', details: { message: 'FUP data cap reached; moved to throttle profile', username: row.username, profile: String(row.fup_throttle_profile).trim(), rateLimit: String(row.fup_rate_limit).trim(), cycleBytes, capBytes: Number(row.fup_cap_bytes), periodStart } });
        if (deps.sendWhatsApp && (row.whatsapp_phone || row.phone)) {
          try {
            await deps.sendWhatsApp({
              to: row.whatsapp_phone || row.phone,
              message: `প্রিয় ${row.full_name || row.username}, আপনার এই চক্রের ডেটা সীমা (${formatGb(row.fup_cap_bytes)} GB) শেষ হয়েছে। পরবর্তী চক্র শুরু না হওয়া পর্যন্ত গতি ${String(row.fup_rate_limit).trim()} থাকবে।`,
              event: 'fup_throttled', userType: 'pppoe'
            });
          } catch (_) { /* throttle stands even if WhatsApp fails */ }
        }
        result.throttled++;
        continue;
      }

      // --- Warn at >= warn% once per cycle (atomic claim) ---
      if (pct >= warnPercent && pct < 100 && !(row.fup_warned_at && sameCycle)) {
        const claim = await query(
          `UPDATE customers SET fup_warned_at=NOW(),fup_cycle_bytes=$1,fup_cycle_start=$2::date,updated_at=NOW()
           WHERE id=$3 AND tenant_id=$4 AND (fup_warned_at IS NULL OR fup_cycle_start IS DISTINCT FROM $2::date)
           RETURNING id`,
          [cycleBytes, periodStart, row.id, tenantId]
        );
        if (!claim.rows || !claim.rows.length) continue; // already warned
        let sent = false;
        if (deps.sendWhatsApp && (row.whatsapp_phone || row.phone)) {
          try {
            const res = await deps.sendWhatsApp({
              to: row.whatsapp_phone || row.phone,
              message: `প্রিয় ${row.full_name || row.username}, আপনি এই চক্রের ডেটা সীমার ${Math.floor(pct)}% (${formatGb(cycleBytes)} GB / ${formatGb(row.fup_cap_bytes)} GB) ব্যবহার করেছেন। সীমা শেষ হলে গতি ${String(row.fup_rate_limit).trim()} হয়ে যাবে।`,
              event: 'fup_warning', userType: 'pppoe'
            });
            sent = Boolean(res && res.success);
          } catch (_) { sent = false; }
        }
        if (!sent) {
          // Release the claim so the next pass retries instead of the
          // warning being silently lost for the whole cycle.
          await query(
            `UPDATE customers SET fup_warned_at=NULL,updated_at=NOW() WHERE id=$1 AND tenant_id=$2`,
            [row.id, tenantId]
          ).catch(() => {});
        } else {
          result.warned++;
          if (deps.audit) await deps.audit({ customerId: row.id, adminId: 'fup-service', action: 'FUP_WARNING', details: { message: 'FUP threshold warning sent', username: row.username, percent: Math.floor(pct), cycleBytes, capBytes: Number(row.fup_cap_bytes), periodStart } });
        }
      }
    } catch (error) {
      result.failed++;
      console.warn('[FUP] Failed for ' + (row.username || row.id) + ':', error.message);
    }
  }
  return result;
}

const CANDIDATES_SQL = `
  SELECT c.id,c.username,c.full_name,c.phone,c.whatsapp_phone,c.status,c.profile,
         c.package_name,c.expiration_date,c.billing_cycle,c.billing_duration_days,
         c.fup_throttled,c.fup_throttled_at,c.fup_warned_at,c.fup_cycle_bytes,c.fup_cycle_start,
         pkg.fup_enabled,pkg.fup_cap_bytes,pkg.fup_rate_limit,pkg.fup_throttle_profile,
         pkg.fup_reset_mode,pkg.fup_warn_percent,
         pkg.local_address AS pkg_local_address,pkg.remote_address AS pkg_remote_address,
         pkg.dns_server AS pkg_dns_server,pkg.change_tcp_mss AS pkg_change_tcp_mss
    FROM customers c
    LEFT JOIN LATERAL (
      SELECT pk.* FROM packages pk
       WHERE pk.tenant_id=$1
         AND (LOWER(pk.plan_name)=LOWER(c.package_name) OR LOWER(pk.profile_name)=LOWER(c.profile))
       ORDER BY pk.id ASC LIMIT 1
    ) pkg ON TRUE
   WHERE c.tenant_id=$1
     AND (COALESCE(pkg.fup_enabled,FALSE)=TRUE OR c.fup_throttled=TRUE)
   ORDER BY c.id ASC`;

// Full pass: fetch candidates + their daily usage since the earliest period
// start in one bounded query, then evaluate. Called from the usage
// collector after daily rows are written (same pass, no extra polling).
async function evaluateFup(deps = {}) {
  const db = deps.db || require('../db');
  const query = deps.query || db.query.bind(db);
  const tenantContext = require('./tenantContext');
  const tenantId = Number(deps.tenantId || tenantContext.getCurrentTenantId() || 1);
  const today = deps.today || dhakaToday();
  const candidates = await query(CANDIDATES_SQL, [tenantId]);
  const rows = candidates.rows || [];
  if (!rows.length) return { checked: 0, warned: 0, throttled: 0, restored: 0, skippedBlocked: 0, failed: 0 };
  const starts = rows
    .filter((r) => r.fup_enabled === true)
    .map((r) => fupPeriodStart(r, today))
    .sort();
  const usageByCustomer = new Map();
  if (starts.length) {
    const ids = rows.map((r) => r.id);
    const usage = await query(
      `SELECT customer_id,usage_date,download_bytes,upload_bytes FROM customer_usage_daily
        WHERE tenant_id=$1 AND customer_id = ANY($2) AND usage_date >= $3::date AND usage_date <= $4::date`,
      [tenantId, ids, starts[0], today]
    );
    const startById = new Map(rows.map((r) => [r.id, r.fup_enabled === true ? fupPeriodStart(r, today) : null]));
    for (const u of usage.rows || []) {
      const start = startById.get(u.customer_id);
      if (!start) continue;
      const date = usageDate(u.usage_date);
      if (date < start || date > today) continue;
      usageByCustomer.set(u.customer_id, (usageByCustomer.get(u.customer_id) || 0)
        + Number(u.download_bytes || 0) + Number(u.upload_bytes || 0));
    }
  }
  const router = deps.router || require('./mikrotikService');
  const sendWhatsApp = deps.sendWhatsApp
    || ((payload) => require('./whatsappService').sendMessage(payload));
  const audit = deps.audit
    || ((entry) => require('../utils/auditLogger').logAuditAction(entry));
  return evaluateRows(rows, usageByCustomer, { query, router, sendWhatsApp, audit, today, tenantId });
}

// Clear FUP state on renewal / package change. The caller has already
// swapped the secret back to the full-speed package profile; this only
// resets panel state so the new cycle can warn/throttle afresh. Safe to
// call when columns exist (post-init); failures are swallowed by callers
// that wrap it, and it never un-throttles by itself.
async function clearFupState(query, customerId) {
  if (!customerId) return;
  await query(
    `UPDATE customers SET fup_throttled=FALSE,fup_throttled_at=NULL,fup_warned_at=NULL,
     fup_cycle_bytes=0,fup_cycle_start=NULL,updated_at=NOW() WHERE id=$1`,
    [customerId]
  );
}
async function clearFupStateByUsername(query, username) {
  if (!username) return;
  await query(
    `UPDATE customers SET fup_throttled=FALSE,fup_throttled_at=NULL,fup_warned_at=NULL,
     fup_cycle_bytes=0,fup_cycle_start=NULL,updated_at=NOW() WHERE LOWER(username)=LOWER($1)`,
    [username]
  );
}

module.exports = { evaluateFup, evaluateRows, fupPeriodStart, isBlocked, percentUsed, clearFupState, clearFupStateByUsername, CANDIDATES_SQL };
