'use strict';
// services/fupService.js — PPPoE FUP (silent throttle + polite upgrade notice).
//
// Stability contract:
// - A customer is kicked / has their /ppp/secret profile changed ONLY on a
//   real normal -> throttled or throttled -> normal transition.
// - While `fup_throttled` is true for the current cycle, every later pass is
//   a no-op on the router: no profile write, no kick, no re-notification.
// - `fup_active_profile` stores the EXACT RouterOS profile name returned by
//   ensureFupProfile(). All panel/router sync jobs must preserve it.
// - Customer alerts are one atomic, once-per-cycle polite upgrade request.
//   They never contain the GB cap, used GB, percentage, speed cut, FUP,
//   throttle, suspend or block wording.
const { previousCycleStart, dhakaToday, usageDate } = require('./customerUsageService');

const BLOCKED_STATUSES = new Set(['expired', 'suspended', 'left', 'inactive']);

const RESET_MODES = ['cycle', 'monthly_1st', 'daily'];
// Daily FUP throttles silently every day; the polite upgrade notice is
// gated by this multi-day cooldown so customers are not messaged daily.
const NOTICE_COOLDOWN_DAYS = 30;

function normalizeResetMode(value) {
  const mode = String(value || 'cycle').toLowerCase();
  return RESET_MODES.includes(mode) ? mode : 'cycle';
}

function normalizeActionMode(value) {
  return String(value || 'throttle').toLowerCase() === 'warn_only' ? 'warn_only' : 'throttle';
}

// Customer-facing FUP text: the cap and speed reduction are internal/hidden.
// This polite upgrade request is the ONLY wording customers ever receive.
function politeUpgradeMessage(row, companyName, lang = 'bn') {
  const name = row.full_name || row.username || '';
  const isp = require('./tenantBrand').fallbackCompanyName(companyName);
  return String(lang).toLowerCase() === 'en'
    ? `Dear ${name}, our system has detected high data usage on your connection. To continue enjoying uninterrupted high-speed internet, we kindly request you to upgrade your package. Thank you — ${isp}.`
    : `প্রিয় ${name}, আমাদের সিস্টেমে আপনার অতিরিক্ত ডাটা ব্যবহারের তথ্য পাওয়া গেছে। আরও ভালো ও নিরবচ্ছিন্ন ইন্টারনেট সেবা উপভোগ করতে অনুগ্রহ করে আপনার প্যাকেজটি আপগ্রেড করার জন্য অনুরোধ করা হলো। ধন্যবাদ — ${isp}।`;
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
      resetMode: normalizeResetMode(resetMode), warnPercent, manualForced: actionMode === 'warn_only' ? false : manualForced,
      enabled: Boolean(capBytes > 0 && (actionMode === 'warn_only' || (rateLimit && throttleProfile))) };
  }
  const capBytes = Number(src.fup_cap_bytes || 0) || null;
  const rateLimit = String(src.fup_rate_limit || '').trim() || null;
  const throttleProfile = String(src.fup_throttle_profile || '').trim() || null;
  const resetMode = String(src.fup_reset_mode || 'cycle').toLowerCase();
  const actionMode = normalizeActionMode(src.fup_action_mode);
  return { mode, exempt: false, actionMode, capBytes, rateLimit, throttleProfile,
    resetMode: normalizeResetMode(resetMode), warnPercent, manualForced: actionMode === 'warn_only' ? false : manualForced,
    enabled: Boolean(src.fup_enabled === true && capBytes > 0 && (actionMode === 'warn_only' || (rateLimit && throttleProfile))) };
}

function fupPeriodStart(row, today, cfg = null) {
  const mode = normalizeResetMode((cfg && cfg.resetMode) || row.fup_custom_reset_mode || row.fup_reset_mode);
  // Daily: period is the current Asia/Dhaka calendar day. `today` is the
  // Dhaka date (dhakaToday via Intl), so usage sums only today's
  // customer_usage_daily row — reconnects accumulate deltas into that row
  // and can never reset or double-count it.
  if (mode === 'daily') return String(today).slice(0, 10);
  if (mode === 'monthly_1st') return String(today).slice(0, 8) + '01';
  const expiry = usageDate(row.expiration_date) || today;
  return previousCycleStart(expiry, row.billing_cycle, row.billing_duration_days);
}

function isBlocked(row, today) {
  if (BLOCKED_STATUSES.has(String(row.status || '').toLowerCase())) return true;
  const expiry = usageDate(row.expiration_date);
  return Boolean(expiry && expiry <= today);
}

function percentUsed(cycleBytes, capBytes) {
  const cap = Number(capBytes || 0);
  if (!cap || cap <= 0) return 0;
  return (Number(cycleBytes || 0) / cap) * 100;
}

// Exact active throttle profile for sync jobs. Prefer the stored RouterOS
// name; fall back to the effective config for rows created before the
// fup_active_profile column existed.
function resolveFupThrottleProfile(row = {}) {
  const active = String(row.fup_active_profile || '').trim();
  if (active) return active;
  const cfg = getEffectiveFupConfig(row);
  return cfg.enabled && cfg.actionMode !== 'warn_only' ? cfg.throttleProfile : null;
}

function resolveFullSpeedProfile(row = {}) {
  const pkgProfile = String(row.pkg_profile_name || '').trim();
  const rowProfile = String(row.profile || '').trim();
  const activeFup = String(row.fup_active_profile || '').trim().toLowerCase();
  const customFup = String(row.fup_custom_throttle_profile || '').trim().toLowerCase();
  const pkgFup = String(row.fup_throttle_profile || '').trim().toLowerCase();
  const fupNames = new Set([activeFup, customFup, pkgFup].filter(Boolean));
  if (pkgProfile && !fupNames.has(pkgProfile.toLowerCase())) return pkgProfile;
  if (rowProfile && !fupNames.has(rowProfile.toLowerCase())) return rowProfile;
  return pkgProfile || rowProfile || '';
}

function effectiveCycleBytes(row = {}, rawPeriodBytes = 0, periodStart = null) {
  const raw = Math.max(0, Number(rawPeriodBytes || 0));
  const baseCycle = usageDate(row && row.fup_baseline_cycle_start);
  const baseline = baseCycle && periodStart && baseCycle === periodStart
    ? Math.max(0, Number(row.fup_baseline_bytes || 0))
    : 0;
  return Math.max(0, raw - baseline);
}

// Every panel/router/profile sync must call this instead of blindly using
// the package profile. Only an active, unexpired throttled customer keeps the
// exact FUP profile; blocked/expired lines must stay on the quarantine or
// package profile chosen by billing.
function resolveRouterProfile(row, normalProfile) {
  if (row && row.fup_throttled === true && !isBlocked(row, dhakaToday())) {
    const throttle = resolveFupThrottleProfile(row);
    if (throttle) return throttle;
  }
  return normalProfile;
}

// Atomic once-per-cycle claim for the single polite upgrade notice. Both
// stamp columns are used together so 80%, 100%, warn-only and manual apply
// can never double-send in the same cycle.
async function claimPoliteNotice(query, { row, tenantId, periodStart, cycleBytes, cooldownDays = 0, now = null }) {
  // cooldownDays > 0 (daily reset): claim only when the last polite notice
  // is older than the cooldown — fup_notice_sent_at is NOT cleared by the
  // daily period rollover, so throttling stays daily but messaging does not.
  // cooldownDays = 0 (cycle/monthly): legacy once-per-period claim.
  const cutoff = cooldownDays > 0
    ? new Date((now ? new Date(now) : new Date()).getTime() - cooldownDays * 86400000).toISOString()
    : null;
  const claim = await query(
    `UPDATE customers SET fup_warned_at=NOW(),fup_warn_only_sent_at=NOW(),fup_notice_sent_at=NOW(),
       fup_cycle_bytes=$1,fup_cycle_start=$2::date,updated_at=NOW()
     WHERE id=$3 AND tenant_id=$4
       AND (($5::timestamptz IS NOT NULL AND (fup_notice_sent_at IS NULL OR fup_notice_sent_at < $5::timestamptz))
         OR ($5::timestamptz IS NULL AND (fup_cycle_start IS DISTINCT FROM $2::date OR (fup_warned_at IS NULL AND fup_warn_only_sent_at IS NULL))))
     RETURNING id`,
    [cycleBytes, periodStart, row.id, tenantId, cutoff]
  );
  return Boolean(claim.rows && claim.rows.length);
}

async function releasePoliteNotice(query, row, tenantId) {
  await query(
    `UPDATE customers SET fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL,updated_at=NOW()
     WHERE id=$1 AND tenant_id=$2`,
    [row.id, tenantId]
  ).catch(() => {});
}

function requireValidTenantId(value, contextLabel = 'fupService') {
  const tenantContext = require('./tenantContext');
  const candidate = value !== undefined && value !== null
    ? value
    : (tenantContext.getTenantContext() && !tenantContext.getTenantContext().unscoped
        ? tenantContext.getTenantContext().tenantId
        : null);
  const tid = tenantContext.parseValidTenantId(candidate);
  if (!tid) {
    throw Object.assign(
      new Error(`Valid tenant_id is required for ${contextLabel}.`),
      { code: 'INVALID_TENANT_ID', statusCode: 400 }
    );
  }
  return tid;
}

// Single customer-alert primitive used by the evaluator AND manual apply.
// Tries WhatsApp first, then optional SMS fallback (when enabled by tenant
// Notification Hub settings). If WhatsApp returned `skipped: true` (e.g.
// evaluated on an instance like local PC that does not own the Baileys socket)
// and SMS fallback also did not deliver, releases the atomic claim so the
// WhatsApp-owning instance (e.g. Render) delivers the single polite notice on
// its next pass without spamming or re-kicking.
async function sendPoliteUpgradeOnce(options = {}) {
  const { query, sendWhatsApp, sendFallbackSms = null, row, companyName, lang, event = 'fup_warning',
    tenantId: rawTenantId, periodStart, cycleBytes = 0, audit = null, auditDetails = null,
    cooldownDays = 0, now = null } = options;
  if (!query || (!sendWhatsApp && !sendFallbackSms) || !row || !(row.whatsapp_phone || row.phone)) return false;
  const tenantId = requireValidTenantId(rawTenantId, 'sendPoliteUpgradeOnce');
  const claimed = await claimPoliteNotice(query, { row, tenantId, periodStart, cycleBytes, cooldownDays, now });
  if (!claimed) return false;
  const recipient = row.whatsapp_phone || row.phone;
  const message = politeUpgradeMessage(row, companyName, lang);
  let sent = false;
  let skippedOnly = false;
  if (sendWhatsApp) {
    try {
      const res = await sendWhatsApp({
        to: recipient,
        message,
        event,
        userType: 'pppoe'
      });
      sent = Boolean(res && res.success);
      if (!sent && res && res.skipped === true) skippedOnly = true;
    } catch (_) {
      sent = false;
    }
  }
  if (!sent && typeof sendFallbackSms === 'function') {
    try {
      const smsRes = await sendFallbackSms({
        to: row.phone || row.whatsapp_phone,
        message,
        event,
        userType: 'pppoe'
      });
      if (smsRes && smsRes.success) {
        sent = true;
        skippedOnly = false;
      }
    } catch (_) {
      // Keep WhatsApp outcome
    }
  }
  if (!sent) {
    if (event === 'fup_warning' || event === 'fup_warn_only' || skippedOnly) {
      await releasePoliteNotice(query, row, tenantId);
    }
    return false;
  }
  if (audit && auditDetails) await audit(auditDetails);
  return true;
}

// Core evaluation over already-fetched rows. deps:
//   query(sql, params), router {ensureFupProfile, changeSecretProfile,
//   kickActiveUser}, sendWhatsApp({to,message,event,userType}),
//   sendFallbackSms({to,message,event,userType}),
//   audit({customerId,adminId,action,details}), today (Dhaka YYYY-MM-DD),
//   tenantId, companyName, lang
async function evaluateRows(rows, usageByCustomer, deps = {}) {
  const query = deps.query;
  const today = deps.today || dhakaToday();
  const tenantId = requireValidTenantId(deps.tenantId, 'evaluateRows');
  const result = { checked: 0, warned: 0, throttled: 0, restored: 0, skippedBlocked: 0, skippedThrottled: 0, failed: 0 };
  for (const row of rows || []) {
    result.checked++;
    try {
      const resolveRouter = async () => {
        const target = require('../utils/targetRouterId').parseTargetRouterId(row.target_router_id);
        return target == null ? deps.router : deps.router.getMikroTikService(target);
      };
      const cfg = getEffectiveFupConfig(row);
      const enabled = cfg.enabled;
      const periodStart = enabled ? fupPeriodStart(row, today, cfg) : null;
      const rawLookup = usageByCustomer.get(row.id) ?? usageByCustomer.get(String(row.id)) ?? usageByCustomer.get(Number(row.id)) ?? 0;
      const rawPeriodBytes = enabled ? Number(rawLookup || 0) : 0;
      const cycleBytes = enabled ? effectiveCycleBytes(row, rawPeriodBytes, periodStart) : 0;
      const sameCycle = enabled && usageDate(row.fup_cycle_start) === periodStart;
      const blocked = isBlocked(row, today);
      const pct = enabled ? percentUsed(cycleBytes, cfg.capBytes) : 0;
      let alreadyThrottled = row.fup_throttled === true && sameCycle;
      const daily = enabled && cfg.resetMode === 'daily';

      // --- Period rollover while still over cap (e.g. first pass after
      // Dhaka midnight already past today's daily cap, or a new cycle):
      // stay throttled, just roll the period stamp. No router write, no
      // kick, no message — restore+re-throttle would reconnect twice.
      if (row.fup_throttled === true && enabled && cfg.actionMode !== 'warn_only' && !sameCycle && pct >= 100 && !blocked) {
        await query(
          `UPDATE customers SET fup_cycle_bytes=$1,fup_cycle_start=$2::date,
           fup_warned_at=NULL,fup_warn_only_sent_at=NULL,
           fup_manual_forced=CASE WHEN $5::boolean THEN FALSE ELSE fup_manual_forced END,
           updated_at=NOW() WHERE id=$3 AND tenant_id=$4`,
          [cycleBytes, periodStart, row.id, tenantId, daily]
        );
        alreadyThrottled = true;
      }

      // --- Restore: new period, FUP disabled, warn-only, or usage back under
      // cap in a fresh period. Blocked lines are NEVER un-throttled.
      if (!alreadyThrottled && row.fup_throttled === true && (!enabled || cfg.actionMode === 'warn_only' || ((!cfg.manualForced || (daily && !sameCycle)) && (!sameCycle || pct < 100)))) {
        if (blocked) { result.skippedBlocked++; continue; }
        const router = await resolveRouter();
        const fullSpeedProfile = resolveFullSpeedProfile(row);
        const previousFupProfile = String(row.fup_active_profile || cfg.throttleProfile || '').trim();
        await router.changeSecretProfile(row.username, fullSpeedProfile);
        if (router.removeFupQueue) await router.removeFupQueue(row.username).catch(() => {});
        await router.kickActiveUser(row.username);
        if (previousFupProfile && previousFupProfile.toLowerCase() !== fullSpeedProfile.toLowerCase() && router.removeFupProfileIfUnused) {
          await router.removeFupProfileIfUnused(previousFupProfile, { excludeProfile: fullSpeedProfile }).catch(() => {});
        }
        await query(
          `UPDATE customers SET fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,
           fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_manual_forced=FALSE,
           fup_cycle_bytes=$1,fup_cycle_start=$2::date,
           fup_baseline_bytes=CASE WHEN fup_baseline_cycle_start IS DISTINCT FROM $2::date THEN 0 ELSE fup_baseline_bytes END,
           fup_baseline_cycle_start=CASE WHEN fup_baseline_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_baseline_cycle_start END,
           updated_at=NOW()
           WHERE id=$3 AND tenant_id=$4`,
          [cycleBytes, periodStart, row.id, tenantId]
        );
        await query(
          `UPDATE pppoe_users SET profile=$1,synced_at=NOW(),updated_at=NOW()
           WHERE LOWER(username)=LOWER($2) AND tenant_id=$3`,
          [fullSpeedProfile, row.username, tenantId]
        ).catch(() => {});
        if (deps.audit) await deps.audit({ customerId: row.id, adminId: 'fup-service', action: 'FUP_RESTORE', details: { message: 'FUP throttle restored to package profile', username: row.username, profile: fullSpeedProfile, previousFupProfile: previousFupProfile || null, periodStart, reason: cfg.exempt ? 'fup_exempt' : (cfg.actionMode === 'warn_only' ? 'fup_warn_only' : (enabled ? 'period_reset' : 'fup_disabled')) } });
        result.restored++;
        continue;
      }
      if (!enabled) continue;

      // Persist cycle state every pass for UI/reporting. A new period clears
      // the throttle state and the exact active profile so restore (above)
      // can run exactly once.
      await query(
        `UPDATE customers SET fup_cycle_bytes=$1,fup_cycle_start=$2::date,
         fup_warned_at=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_warned_at END,
         fup_warn_only_sent_at=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_warn_only_sent_at END,
         fup_throttled=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN FALSE ELSE fup_throttled END,
         fup_throttled_at=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_throttled_at END,
         fup_active_profile=CASE WHEN fup_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_active_profile END,
         fup_baseline_bytes=CASE WHEN fup_baseline_cycle_start IS DISTINCT FROM $2::date THEN 0 ELSE fup_baseline_bytes END,
         fup_baseline_cycle_start=CASE WHEN fup_baseline_cycle_start IS DISTINCT FROM $2::date THEN NULL ELSE fup_baseline_cycle_start END,
         updated_at=NOW() WHERE id=$3 AND tenant_id=$4`,
        [cycleBytes, periodStart, row.id, tenantId]
      );
      if (blocked) { result.skippedBlocked++; continue; }

      const warnPercent = cfg.warnPercent;
      const warnOnly = cfg.actionMode === 'warn_only';
      const throttleDue = !warnOnly && !alreadyThrottled && (pct >= 100 || cfg.manualForced);
      const warnDue = !alreadyThrottled && warnOnly && pct >= warnPercent; // throttle mode: notice only at >=100 via throttleDue, never early at warnPercent
      const noticeStamp = row.fup_notice_sent_at ? new Date(row.fup_notice_sent_at).getTime() : NaN;
      const noticeInCooldown = daily && Number.isFinite(noticeStamp)
        && noticeStamp >= (deps.now ? new Date(deps.now) : new Date()).getTime() - NOTICE_COOLDOWN_DAYS * 86400000;
      const noticeAlreadySent = noticeInCooldown
        || (sameCycle && Boolean(row.fup_warned_at || row.fup_warn_only_sent_at));
      // If another instance (without WhatsApp socket) throttled this row in
      // this cycle and released the skipped notice claim, deliver the single
      // polite notice once from the WhatsApp-connected instance (zero kick).
      const pendingThrottleNotice = alreadyThrottled && !warnOnly && pct >= 100
        && Boolean(row.fup_throttled_at) && !noticeAlreadySent;

      // One polite upgrade notice per cycle, shared by 80% / 100% /
      // warn-only / manual-force paths. Never sent to an already-throttled
      // row again once delivered, so repeated cron passes cannot spam or reconnect.
      if ((throttleDue || warnDue || pendingThrottleNotice) && !noticeAlreadySent) {
        const event = warnOnly ? 'fup_warn_only' : ((throttleDue || pendingThrottleNotice) ? 'fup_throttled' : 'fup_warning');
        const auditDetails = event === 'fup_throttled' ? null : {
          customerId: row.id, adminId: 'fup-service',
          action: warnOnly ? 'FUP_WARN_ONLY' : 'FUP_WARNING',
          details: { message: warnOnly ? 'FUP warn-only upgrade request sent (no throttle)' : 'FUP threshold warning sent', username: row.username, percent: Math.floor(pct), cycleBytes, capBytes: cfg.capBytes, actionMode: cfg.actionMode, periodStart }
        };
        const sent = await sendPoliteUpgradeOnce({
          query, sendWhatsApp: deps.sendWhatsApp, sendFallbackSms: deps.sendFallbackSms || null,
          row, companyName: deps.companyName, lang: deps.lang,
          event, tenantId, periodStart, cycleBytes, audit: deps.audit, auditDetails,
          cooldownDays: daily ? NOTICE_COOLDOWN_DAYS : 0, now: deps.now || null
        });
        if (sent) result.warned++;
      }

      // Already throttled in DB: normally a no-op, BUT reconcile the router
      // secret once if a sync/manual edit reverted it to the full-speed
      // profile (DB said throttled, MikroTik never enforced). Matching
      // profile = zero router writes, so no disconnect loop.
      if (alreadyThrottled) {
        const expected = String(row.fup_active_profile || cfg.throttleProfile || '').trim();
        const router = expected && pct >= 100 && !blocked ? await resolveRouter() : null;
        if (router && typeof router.getSecretProfile === 'function') {
          const current = await router.getSecretProfile(row.username).catch(() => null);
          if (current && String(current.profile || '').trim().toLowerCase() !== expected.toLowerCase()) {
            const ensured = await router.ensureFupProfile({
              name: cfg.throttleProfile || expected, rateLimit: cfg.rateLimit,
              inheritFrom: row.profile, localAddress: row.pkg_local_address || '',
              remoteAddress: row.pkg_remote_address || '', dnsServer: row.pkg_dns_server || '',
              changeTcpMss: row.pkg_change_tcp_mss || 'default'
            });
            const throttleProfile = (ensured && ensured.name) || expected;
            await router.changeSecretProfile(row.username, throttleProfile);
            await router.kickActiveUser(row.username);
            await query(
              `UPDATE customers SET fup_active_profile=$1,updated_at=NOW() WHERE id=$2 AND tenant_id=$3`,
              [throttleProfile, row.id, tenantId]
            );
            if (deps.audit) await deps.audit({ customerId: row.id, adminId: 'fup-service', action: 'FUP_RECONCILE', details: { message: 'FUP throttle re-applied: router secret was not on throttle profile', username: row.username, profile: throttleProfile, wasProfile: current.profile, rateLimit: cfg.rateLimit, periodStart } });
            result.throttled++;
            continue;
          }
        }
        result.skippedThrottled++; continue;
      }

      // --- Normal -> throttled transition: exactly one profile write + kick.
      if (throttleDue) {
        const router = await resolveRouter();
        const ensured = await router.ensureFupProfile({
          name: cfg.throttleProfile,
          rateLimit: cfg.rateLimit,
          inheritFrom: row.profile,
          localAddress: row.pkg_local_address || '',
          remoteAddress: row.pkg_remote_address || '',
          dnsServer: row.pkg_dns_server || '',
          changeTcpMss: row.pkg_change_tcp_mss || 'default'
        });
        const throttleProfile = (ensured && ensured.name) || cfg.throttleProfile;
        await router.changeSecretProfile(row.username, throttleProfile);
        await router.kickActiveUser(row.username);
        await query(
          `UPDATE customers SET fup_throttled=TRUE,fup_throttled_at=NOW(),fup_active_profile=$1,
           fup_cycle_bytes=$2,fup_cycle_start=$3::date,updated_at=NOW()
           WHERE id=$4 AND tenant_id=$5`,
          [throttleProfile, cycleBytes, periodStart, row.id, tenantId]
        );
        await query(
          `UPDATE pppoe_users SET profile=$1,synced_at=NOW(),updated_at=NOW()
           WHERE LOWER(username)=LOWER($2) AND tenant_id=$3`,
          [throttleProfile, row.username, tenantId]
        ).catch(() => {});
        if (deps.audit) await deps.audit({ customerId: row.id, adminId: 'fup-service', action: 'FUP_THROTTLE', details: { message: 'FUP data cap reached; moved to throttle profile', username: row.username, profile: throttleProfile, rateLimit: cfg.rateLimit, cycleBytes, capBytes: cfg.capBytes, mode: cfg.mode, manualForced: cfg.manualForced, periodStart } });
        result.throttled++;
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
         COALESCE(NULLIF(BTRIM(c.router_id::text),''),pop.router_id::text) AS target_router_id,
         c.package_name,c.expiration_date,c.billing_cycle,c.billing_duration_days,
         c.fup_throttled,c.fup_throttled_at,c.fup_active_profile,c.fup_warned_at,c.fup_warn_only_sent_at,c.fup_notice_sent_at,c.fup_cycle_bytes,c.fup_cycle_start,
         c.fup_baseline_bytes,c.fup_baseline_cycle_start,
         c.fup_override_mode,c.fup_custom_cap_bytes,c.fup_custom_rate_limit,
         c.fup_custom_throttle_profile,c.fup_custom_reset_mode,c.fup_custom_action_mode,c.fup_manual_forced,
         pkg.profile_name AS pkg_profile_name,
         pkg.fup_enabled,pkg.fup_cap_bytes,pkg.fup_rate_limit,pkg.fup_throttle_profile,
         pkg.fup_reset_mode,pkg.fup_warn_percent,pkg.fup_action_mode,
         pkg.local_address AS pkg_local_address,pkg.remote_address AS pkg_remote_address,
         pkg.dns_server AS pkg_dns_server,pkg.change_tcp_mss AS pkg_change_tcp_mss
    FROM customers c
    LEFT JOIN public.pops pop ON pop.id=c.pop_id AND pop.tenant_id=c.tenant_id
    LEFT JOIN LATERAL (
      SELECT pk.* FROM packages pk
       WHERE pk.tenant_id=$1
         AND (LOWER(pk.plan_name)=LOWER(c.package_name) OR LOWER(pk.profile_name)=LOWER(c.profile))
       ORDER BY (LOWER(pk.plan_name)=LOWER(c.package_name)) DESC, COALESCE(pk.fup_enabled,FALSE) DESC, pk.id ASC LIMIT 1
    ) pkg ON TRUE
   WHERE c.tenant_id=$1
     AND (COALESCE(pkg.fup_enabled,FALSE)=TRUE OR c.fup_override_mode='custom' OR c.fup_throttled=TRUE OR c.fup_manual_forced=TRUE)
   ORDER BY c.id ASC`;

async function evaluateFup(deps = {}) {
  const db = deps.db || require('../db');
  const query = deps.query || db.query.bind(db);
  const tenantId = requireValidTenantId(deps.tenantId, 'evaluateFup');
  const today = deps.today || dhakaToday();
  const candidates = await query(CANDIDATES_SQL, [tenantId]);
  const rows = candidates.rows || [];
  if (!rows.length) return { checked: 0, warned: 0, throttled: 0, restored: 0, skippedBlocked: 0, skippedThrottled: 0, failed: 0 };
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
    const startById = new Map(rows.map((r) => [String(r.id), getEffectiveFupConfig(r).enabled ? fupPeriodStart(r, today, getEffectiveFupConfig(r)) : null]));
    for (const u of usage.rows || []) {
      const uid = String(u.customer_id);
      const start = startById.get(uid);
      if (!start) continue;
      const date = usageDate(u.usage_date);
      if (date < start || date > today) continue;
      usageByCustomer.set(uid, (usageByCustomer.get(uid) || 0)
        + Number(u.download_bytes || 0) + Number(u.upload_bytes || 0));
    }
  }
  const router = deps.router || require('./mikrotikService');
  const sendWhatsApp = deps.sendWhatsApp
    || ((payload) => require('./whatsappService').sendMessage(payload));
  const sendFallbackSms = deps.sendFallbackSms || (async (payload) => {
    const appSettings = require('./appSettings');
    const settings = await appSettings.getAllSettings();
    if (!appSettings.bool(settings.notification_channel_sms_enabled)) return { success: false, skipped: true };
    const mode = String(settings.sms_provider_mode || settings.sms_gateway_mode || 'disabled').toLowerCase();
    if (mode === 'disabled') return { success: false, skipped: true };
    return require('./smsService').sendNotification({
      to: payload.to,
      message: payload.message,
      event: payload.event || 'fup_throttled',
      settings,
      useMessageDirectly: true,
      userType: payload.userType || 'pppoe'
    });
  });
  const audit = deps.audit
    || ((entry) => require('../utils/auditLogger').logAuditAction(entry));
  const companyName = deps.companyName
    || await require('./tenantBrand').getTenantCompanyName().catch(() => null);
  return evaluateRows(rows, usageByCustomer, { query, router, sendWhatsApp, sendFallbackSms, audit, today, tenantId, companyName, lang: deps.lang });
}

// Clear FUP state on renewal / package change. The caller has already
// swapped the secret back to the full-speed package profile; this only
// resets panel state so the new cycle can warn/throttle afresh.
async function clearFupState(query, customerId, tenantId) {
  if (!customerId) return;
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) throw Object.assign(new Error('tenant_id is required for clearFupState.'), { code: 'INVALID_TENANT_ID', statusCode: 400 });
  await query(
    `UPDATE customers SET fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,
     fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL,fup_manual_forced=FALSE,
     fup_cycle_bytes=0,fup_cycle_start=NULL,fup_baseline_bytes=0,fup_baseline_cycle_start=NULL,updated_at=NOW() WHERE id=$1 AND tenant_id=$2`,
    [customerId, tid]
  );
}
async function clearFupStateByUsername(query, username, tenantId) {
  if (!username) return;
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) throw Object.assign(new Error('tenant_id is required for clearFupStateByUsername.'), { code: 'INVALID_TENANT_ID', statusCode: 400 });
  await query(
    `UPDATE customers SET fup_throttled=FALSE,fup_throttled_at=NULL,fup_active_profile=NULL,
     fup_warned_at=NULL,fup_warn_only_sent_at=NULL,fup_notice_sent_at=NULL,fup_manual_forced=FALSE,
     fup_cycle_bytes=0,fup_cycle_start=NULL,fup_baseline_bytes=0,fup_baseline_cycle_start=NULL,updated_at=NOW()
     WHERE LOWER(username)=LOWER($1) AND tenant_id=$2`,
    [username, tid]
  );
}

module.exports = {
  evaluateFup, evaluateRows, fupPeriodStart, isBlocked, percentUsed,
  getEffectiveFupConfig, normalizeActionMode, normalizeResetMode, politeUpgradeMessage, NOTICE_COOLDOWN_DAYS, RESET_MODES,
  resolveFupThrottleProfile, resolveFullSpeedProfile, effectiveCycleBytes, resolveRouterProfile,
  claimPoliteNotice, releasePoliteNotice, sendPoliteUpgradeOnce,
  clearFupState, clearFupStateByUsername, CANDIDATES_SQL
};
