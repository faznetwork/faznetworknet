'use strict';
// services/fupService.js — PPPoE FUP v1 (Area #4 PR2).
// Evaluated inside the existing bulk usage-collector pass: usage comes from
// customer_usage_daily (already written by that pass), so evaluation adds
// ZERO router polling. Router writes happen only on an actual throttle /
// restore transition (profile swap + kick, same pattern as billing expiry).
const { previousCycleStart, dhakaToday, usageDate } = require('./customerUsageService');

const BLOCKED_STATUSES = new Set(['expired', 'suspended', 'left', 'inactive']);

// Single source of truth for a customer's effective FUP config: package
// config, overridden per customer (inherit | custom | exempt). Used by
// the bulk evaluator below and by Customer 360 (via customerUsageService).
// `customer` may be a merged row (package fup_* fields joined onto it);
// `pkg` when given wins for the package fields.
function normalizeActionMode(value) {
  return String(value || 'throttle').toLowerCase() === 'warn_only' ? 'warn_only' : 'throttle';
}

// Customer-facing FUP text: the cap is internal/hidden, so this polite
// upgrade request is the ONLY wording customers ever receive — no GB,
// no percentage, no FUP/throttle/suspend terms, in either language.
function politeUpgradeMessage(row, companyName, lang = 'bn') {
  const name = row.full_name || row.username || '';
  const isp = companyName || 'FAZ NETWORK';
  return lang === 'en'
    ? `Dear ${name}, our system has detected high data usage on your connection. To continue enjoying uninterrupted high-speed internet, we kindly request you to upgrade your package. Thank you — ${isp}.`
    : `প্রিয় ${name}, আমাদের সিস্টেমে আপনার অতিরিক্ত ডাটা ব্যবহারের তথ্য পাওয়া গেছে। নিরবচ্ছিন্ন ও দ্রুতগতির ইন্টারনেট সেবা উপভোগ করতে অনুগ্রহ করে আপনার প্যাকেজটি আপগ্রেড করার জন্য অনুরোধ করা হলো। ধন্যবাদ — ${isp}।`;
}

function getEffectiveFupConfig(customer = {}, pkg = null) {
  const modeRaw = String(customer.fup_override_mode || 'inherit').toLowerCase();
  const mode = ['inherit', 'custom', 'exempt'].includes(modeRaw) ? modeRaw : 'inherit';
  const src = pkg || customer;
  const warnPercent = Math.min(99, Math.max(1, Number(src.fup_warn_percent || 80)));
  const manualForced = customer.fup_manual_forced === true;
  if (mode === 'exempt') {
    return { mode, exempt: true, enabled: false, actionMode: 'throttle', capBytes: null, rateLimit: null,
      throttleProfile: null, resetMode: null, warnPercent, manualForced: false };
  }
  if (mode === 'custom') {
    const capBytes = Number(customer.fup_custom_cap_bytes || 0) || null;
    const rateLimit = String(customer.fup_custom_rate_limit || '').trim() || null;
    const throttleProfile = String(customer.fup_custom_throttle_profile || '').trim() || null;
    const resetMode = String(customer.fup_custom_reset_mode || src.fup_reset_mode || 'cycle').toLowerCase();
    const actionMode = normalizeActionMode(customer.fup_custom_action_mode || src.fup_action_mode);
    return { mode, exempt: false, actionMode, capBytes, rateLimit, throttleProfile,
      resetMode: resetMode === 'monthly_1st' ? 'monthly_1st' : 'cycle', warnPercent, manualForced: actionMode === 'warn_only' ? false : manualForced,
      enabled: Boolean(capBytes > 0 && (actionMode === 'warn_only' || (rateLimit && throttleProfile))) };
  }
  const capBytes = Number(src.fup_cap_bytes || 0) || null;
  const rateLimit = String(src.fup_rate_limit || '').trim() || null;
  const throttleProfile = String(src.fup_throttle_profile || '').trim() || null;
  const resetMode = String(src.fup_reset_mode || 'cycle').toLowerCase();
  const actionMode = normalizeActionMode(src.fup_action_mode);
  return { mode, exempt: false, actionMode, capBytes, rateLimit, throttleProfile,
    resetMode: resetMode === 'monthly_1st' ? 'monthly_1st' : 'cycle', warnPercent, manualForced: actionMode === 'warn_only' ? false : manualForced,
    enabled: Boolean(src.fup_enabled === true && capBytes > 0 && (actionMode === 'warn_only' || (rateLimit && throttleProfile))) };
}

function fupPeriodStart(row, today, cfg = null) {
  const mode = String((cfg && cfg.resetMode) || row.fup_reset_mode || 'cycle').toLowerCase();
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
      const cfg = getEffectiveFupConfig(row);
      const enabled = cfg.enabled;
      const periodStart = enabled ? fupPeriodStart(row, today, cfg) : null;
      const cycleBytes = enabled ? Number(usageByCustomer.get(row.id) || 0) : 0;
      const sameCycle = enabled && usageDate(row.fup_cycle_start) === periodStart;
      const blocked = isBlocked(row, today);
      const pct = enabled ? percentUsed(cycleBytes, cfg.capBytes) : 0;

      // --- Restore: new period (cycle/monthly reset), FUP disabled on the
      // package, or usage back under cap in a fresh period. Blocked
      // (expired/suspended/left/inactive) lines are NEVER un-throttled.
      if (row.fup_throttled === true && (!enabled || cfg.actionMode === 'warn_only' || (!cfg.manualForced && (!sameCycle || pct < 100)))) {
        if (blocked) { result.skippedBlocked++; continue; }
        {
          await router.changeSecretProfile(row.username, row.profile);
          await router.kickActiveUser(row.username);
          await query(
            `UPDATE customers SET fup_throttled=FALSE,fup_throttled_at=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_manual_forced=FALSE,
             fup_cycle_bytes=$1,fup_cycle_start=$2::date,updated_at=NOW()
             WHERE id=$3 AND tenant_id=$4`,
            [cycleBytes, periodStart, row.id, tenantId]
          );
          await query(
            `UPDATE pppoe_users SET profile=$1,synced_at=NOW(),updated_at=NOW()
             WHERE LOWER(username)=LOWER($2) AND tenant_id=$3`,
            [row.profile, row.username, tenantId]
          ).catch(() => {});
          if (deps.audit) await deps.audit({ customerId: row.id, adminId: 'fup-service', action: 'FUP_RESTORE', details: { message: 'FUP throttle restored to package profile', username: row.username, profile: row.profile, periodStart, reason: cfg.exempt ? 'fup_exempt' : (cfg.actionMode === 'warn_only' ? 'fup_warn_only' : (enabled ? 'period_reset' : 'fup_disabled')) } });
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
         fup_warn_only_sent_at=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_warn_only_sent_at END,
         fup_throttled=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN FALSE ELSE fup_throttled END,
         fup_throttled_at=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_throttled_at END,
         updated_at=NOW() WHERE id=$3 AND tenant_id=$4`,
        [cycleBytes, periodStart, row.id, tenantId]
      );
      if (blocked) { result.skippedBlocked++; continue; }

      const warnPercent = cfg.warnPercent;
      // --- Throttle at >=100% (once per cycle; flag guards re-entry) ---
      if (cfg.actionMode !== 'warn_only' && (pct >= 100 || cfg.manualForced) && !(row.fup_throttled === true && sameCycle)) {
        await router.ensureFupProfile({
          name: cfg.throttleProfile,
          rateLimit: cfg.rateLimit,
          localAddress: row.pkg_local_address || '',
          remoteAddress: row.pkg_remote_address || '',
          dnsServer: row.pkg_dns_server || '',
          changeTcpMss: row.pkg_change_tcp_mss || 'default'
        });
        await router.changeSecretProfile(row.username, cfg.throttleProfile);
        await router.kickActiveUser(row.username);
        await query(
          `UPDATE customers SET fup_throttled=TRUE,fup_throttled_at=NOW(),fup_cycle_bytes=$1,
           fup_cycle_start=$2::date,updated_at=NOW() WHERE id=$3 AND tenant_id=$4`,
          [cycleBytes, periodStart, row.id, tenantId]
        );
        await query(
          `UPDATE pppoe_users SET profile=$1,synced_at=NOW(),updated_at=NOW()
           WHERE LOWER(username)=LOWER($2) AND tenant_id=$3`,
          [cfg.throttleProfile, row.username, tenantId]
        ).catch(() => {});
        if (deps.audit) await deps.audit({ customerId: row.id, adminId: 'fup-service', action: 'FUP_THROTTLE', details: { message: 'FUP data cap reached; moved to throttle profile', username: row.username, profile: cfg.throttleProfile, rateLimit: cfg.rateLimit, cycleBytes, capBytes: cfg.capBytes, mode: cfg.mode, manualForced: cfg.manualForced, periodStart } });
        if (deps.sendWhatsApp && (row.whatsapp_phone || row.phone)) {
          try {
            await deps.sendWhatsApp({
              to: row.whatsapp_phone || row.phone,
              message: politeUpgradeMessage(row, deps.companyName, deps.lang),
              event: 'fup_throttled', userType: 'pppoe'
            });
          } catch (_) { /* throttle stands even if WhatsApp fails */ }
        }
        result.throttled++;
        continue;
      }

      // --- Warn at >= warn% once per cycle (atomic claim). Warn-only
      // mode has no throttle step, so it also fires at/above 100%; the
      // claim stamps BOTH warned_at and warn_only_sent_at so the 80%
      // and 100% paths (or a mid-cycle mode switch) can never double-send.
      const warnOnly = cfg.actionMode === 'warn_only';
      if (pct >= warnPercent && (warnOnly || pct < 100) && !(row.fup_warned_at && sameCycle) && !(row.fup_warn_only_sent_at && sameCycle)) {
        const claim = await query(
          `UPDATE customers SET fup_warned_at=NOW(),fup_warn_only_sent_at=CASE WHEN $5::boolean THEN NOW() ELSE fup_warn_only_sent_at END,fup_cycle_bytes=$1,fup_cycle_start=$2::date,updated_at=NOW()
           WHERE id=$3 AND tenant_id=$4 AND (fup_warned_at IS NULL OR fup_cycle_start IS DISTINCT FROM $2::date)
             AND (fup_warn_only_sent_at IS NULL OR fup_cycle_start IS DISTINCT FROM $2::date)
           RETURNING id`,
          [cycleBytes, periodStart, row.id, tenantId, warnOnly]
        );
        if (!claim.rows || !claim.rows.length) continue; // already warned
        let sent = false;
        if (deps.sendWhatsApp && (row.whatsapp_phone || row.phone)) {
          try {
            const res = await deps.sendWhatsApp({
              to: row.whatsapp_phone || row.phone,
              message: politeUpgradeMessage(row, deps.companyName, deps.lang),
              event: warnOnly ? 'fup_warn_only' : 'fup_warning', userType: 'pppoe'
            });
            sent = Boolean(res && res.success);
          } catch (_) { sent = false; }
        }
        if (!sent) {
          // Release the claim so the next pass retries instead of the
          // warning being silently lost for the whole cycle.
          await query(
            `UPDATE customers SET fup_warned_at=NULL,fup_warn_only_sent_at=NULL,updated_at=NOW() WHERE id=$1 AND tenant_id=$2`,
            [row.id, tenantId]
          ).catch(() => {});
        } else {
          result.warned++;
          if (deps.audit) await deps.audit({ customerId: row.id, adminId: 'fup-service', action: warnOnly ? 'FUP_WARN_ONLY' : 'FUP_WARNING', details: { message: warnOnly ? 'FUP warn-only upgrade request sent (no throttle)' : 'FUP threshold warning sent', username: row.username, percent: Math.floor(pct), cycleBytes, capBytes: cfg.capBytes, actionMode: cfg.actionMode, periodStart } });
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
         c.fup_throttled,c.fup_throttled_at,c.fup_warned_at,c.fup_warn_only_sent_at,c.fup_cycle_bytes,c.fup_cycle_start,
         c.fup_override_mode,c.fup_custom_cap_bytes,c.fup_custom_rate_limit,
         c.fup_custom_throttle_profile,c.fup_custom_reset_mode,c.fup_custom_action_mode,c.fup_manual_forced,
         pkg.fup_enabled,pkg.fup_cap_bytes,pkg.fup_rate_limit,pkg.fup_throttle_profile,
         pkg.fup_reset_mode,pkg.fup_warn_percent,pkg.fup_action_mode,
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
     AND (COALESCE(pkg.fup_enabled,FALSE)=TRUE OR c.fup_override_mode='custom' OR c.fup_throttled=TRUE OR c.fup_manual_forced=TRUE)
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
    .filter((r) => getEffectiveFupConfig(r).enabled)
    .map((r) => fupPeriodStart(r, today, getEffectiveFupConfig(r)))
    .sort();
  const usageByCustomer = new Map();
  if (starts.length) {
    const ids = rows.map((r) => r.id);
    const usage = await query(
      `SELECT customer_id,usage_date,download_bytes,upload_bytes FROM customer_usage_daily
        WHERE tenant_id=$1 AND customer_id = ANY($2) AND usage_date >= $3::date AND usage_date <= $4::date`,
      [tenantId, ids, starts[0], today]
    );
    const startById = new Map(rows.map((r) => [r.id, getEffectiveFupConfig(r).enabled ? fupPeriodStart(r, today, getEffectiveFupConfig(r)) : null]));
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
  const companyName = deps.companyName
    || await require('./tenantBrand').getTenantCompanyName().catch(() => null);
  return evaluateRows(rows, usageByCustomer, { query, router, sendWhatsApp, audit, today, tenantId, companyName, lang: deps.lang });
}

// Clear FUP state on renewal / package change. The caller has already
// swapped the secret back to the full-speed package profile; this only
// resets panel state so the new cycle can warn/throttle afresh. Safe to
// call when columns exist (post-init); failures are swallowed by callers
// that wrap it, and it never un-throttles by itself.
async function clearFupState(query, customerId) {
  if (!customerId) return;
  await query(
    `UPDATE customers SET fup_throttled=FALSE,fup_throttled_at=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_manual_forced=FALSE,
     fup_cycle_bytes=0,fup_cycle_start=NULL,updated_at=NOW() WHERE id=$1`,
    [customerId]
  );
}
async function clearFupStateByUsername(query, username) {
  if (!username) return;
  await query(
    `UPDATE customers SET fup_throttled=FALSE,fup_throttled_at=NULL,fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_manual_forced=FALSE,
     fup_cycle_bytes=0,fup_cycle_start=NULL,updated_at=NOW() WHERE LOWER(username)=LOWER($1)`,
    [username]
  );
}

module.exports = { evaluateFup, evaluateRows, fupPeriodStart, isBlocked, percentUsed, getEffectiveFupConfig, normalizeActionMode, politeUpgradeMessage, clearFupState, clearFupStateByUsername, CANDIDATES_SQL };
