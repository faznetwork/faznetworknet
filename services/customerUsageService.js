'use strict';
// services/customerUsageService.js — SHARED usage computation for Customer 360
// (GET /api/customers/:id/usage-records) and Customer Self-Care
// (GET /api/customer/usage). One implementation, one cycle definition, so the
// two surfaces can never disagree.
//
// Audit notes (2026-12-03, live DB + code):
// - usageDate() used toISOString() (UTC). node-pg returns DATE columns as
//   local-midnight Dates, so on a Dhaka-timezone server every date shifted
//   back one day (live proof: stored usage_date 2026-12-03 came back as
//   2026-12-02T18:00:00.000Z). Dates are now read as Asia/Dhaka calendar
//   dates, the same pattern normalizeDate() already uses.
// - previousCycleStart() treated every non-custom cycle as monthly, so
//   15_days / 30_days cycles got a 1-month window. It now mirrors
//   nextBillingExpiryDate()'s cycle set: monthly / 15_days / 30_days /
//   custom_days.
// - The daily table (customer_usage_daily) is the source of truth. Renewal
//   never touches it, so monthly + per-cycle aggregates are computed from
//   it directly; no summary table is needed.

function usageDate(value) {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    // node-pg returns DATE columns as local-midnight Dates. Reading the
    // Asia/Dhaka calendar parts recovers the stored calendar date on any
    // server timezone (Dhaka midnight -> same day; UTC midnight -> 06:00
    // Dhaka, same day). toISOString() (UTC) shifted it back one day on
    // Dhaka-timezone servers — never use it for calendar dates.
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(value);
    const get = (type) => parts.find((p) => p.type === type)?.value || '';
    return get('year') + '-' + get('month') + '-' + get('day');
  }
  const raw = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return usageDate(d);
    return '';
  }
  return raw.slice(0, 10);
}

function dhakaToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return get('year') + '-' + get('month') + '-' + get('day');
}

// Instant of 00:00:00 Asia/Dhaka on a Dhaka calendar date (YYYY-MM-DD),
// derived from the zone offset via Intl — never UTC midnight. E.g.
// 2026-12-14 Dhaka starts 2026-12-13T18:00:00Z.
function dhakaDayStartInstant(dateStr) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  let start = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 2; i++) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(start));
    const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
    start = Date.UTC(y, m - 1, d) - (asUtc - start);
  }
  return new Date(start);
}

function shiftUsageDate(value, days) {
  const d = new Date(String(value).slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(d.getTime())) return usageDate(new Date());
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function shiftUsageMonths(value, months) {
  const d = new Date(String(value).slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(d.getTime())) return usageDate(new Date());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

function cycleLengthDays(cycle, durationDays) {
  const c = String(cycle || 'monthly').trim().toLowerCase();
  if (c === '15_days') return 15;
  if (c === '30_days') return 30;
  if (c === 'custom_days' && Number(durationDays) > 0) return Number(durationDays);
  return null; // monthly: calendar months, not a fixed day count
}

function previousCycleStart(expiryDate, cycle, durationDays) {
  const days = cycleLengthDays(cycle, durationDays);
  if (days !== null) return shiftUsageDate(expiryDate, -days);
  const d = new Date(String(expiryDate).slice(0, 10) + 'T00:00:00Z');
  if (!Number.isFinite(d.getTime())) return shiftUsageDate(usageDate(new Date()), -30);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}

// Billing-cycle windows stepped back from the expiry date. Window 0 is the
// current cycle (start = previousCycleStart, end = expiry). Older windows
// step back one cycle length at a time. Monthly cycles step by calendar
// month (same day-of-month, clamped); fixed-day cycles step by days.
function cycleWindows(expiryDate, cycle, durationDays, count = 12) {
  const windows = [];
  const days = cycleLengthDays(cycle, durationDays);
  let end = String(expiryDate).slice(0, 10);
  for (let k = 0; k < count; k++) {
    const start = days !== null ? shiftUsageDate(end, -days) : shiftUsageMonths(end, -1);
    windows.push({ startDate: start, endDate: end, current: k === 0 });
    end = start;
  }
  return windows;
}

// Actual current-cycle start. Renewal extends expiry from
// max(old expiry, payment day), so the last recharge date is the real
// cycle start when it lands inside (or just before, for an early
// renewal) the expiry-derived window. A payment far before the derived
// start means stacked/multiple cycles were bought at once — the current
// cycle then starts at the derived date, not the old payment date, or
// past cycles would be double-counted. Candidates, in order: latest
// qualifying payment row (last_payment_date, joined by the caller),
// customers.last_paid_at, connection_date (activation). No valid
// candidate -> expiry-derived previousCycleStart (clean fallback).
function resolveCycleStart({ expiryDate, cycle, durationDays, lastPaymentDate, lastPaidAt, connectionDate, today = dhakaToday() } = {}) {
  const expiry = usageDate(expiryDate) || today;
  const derivedStartDate = previousCycleStart(expiry, cycle, durationDays);
  const cycleDays = Math.max(1, Math.round((Date.parse(expiry + 'T00:00:00Z') - Date.parse(derivedStartDate + 'T00:00:00Z')) / 86400000) || 30);
  const earliest = shiftUsageDate(derivedStartDate, -Math.floor(cycleDays / 2));
  const candidates = [
    [usageDate(lastPaymentDate), 'payment'],
    [usageDate(lastPaidAt), 'payment'],
    [usageDate(connectionDate), 'activation'],
  ];
  for (const [date, source] of candidates) {
    if (date && date >= earliest && date <= today && date < expiry) {
      return { startDate: date, source, derivedStartDate };
    }
  }
  return { startDate: derivedStartDate, source: 'derived', derivedStartDate };
}

function sumBytes(rows, key) {
  return rows.reduce((total, row) => total + BigInt(row[key] || 0), 0n).toString();
}

// The single usage computation. query is a (sql, params) => {rows} function
// (db.query in production, a fake in tests). customer needs id, username,
// expiration_date, billing_cycle, billing_duration_days.
// Returns { customer, cycle, summary, daily, monthly, cycles }.
async function getCustomerUsage(query, customer) {
  const today = dhakaToday();
  const expiry = usageDate(customer.expiration_date) || today;
  const cycle = String(customer.billing_cycle || 'monthly');
  const resolvedCycle = resolveCycleStart({
    expiryDate: expiry, cycle, durationDays: customer.billing_duration_days,
    lastPaymentDate: customer.last_payment_date, lastPaidAt: customer.last_paid_at,
    connectionDate: customer.connection_date, today,
  });
  const cycleStart = resolvedCycle.startDate;
  const ninetyDaysAgo = shiftUsageDate(today, -90);
  const fromDate = cycleStart < ninetyDaysAgo ? cycleStart : ninetyDaysAgo;
  // One bounded read (400 days) feeds every view: daily detail, monthly
  // aggregates and per-cycle aggregates. The daily table is append-only
  // per customer+date (renewal never touches it), so history is preserved.
  const historyStart = shiftUsageDate(today, -400);
  const q = await query(
    'SELECT usage_date,download_bytes,upload_bytes FROM customer_usage_daily WHERE customer_id=$1 AND usage_date >= $2::date AND usage_date <= $3::date ORDER BY usage_date DESC',
    [customer.id, historyStart, today]
  );
  const all = (q.rows || []).map((row) => ({
    date: usageDate(row.usage_date),
    downloadBytes: String(row.download_bytes || 0),
    uploadBytes: String(row.upload_bytes || 0),
    totalBytes: (BigInt(row.download_bytes || 0) + BigInt(row.upload_bytes || 0)).toString(),
  }));
  const daily = all.filter((row) => row.date >= fromDate && row.date <= today);
  const cycleThrough = expiry < today ? expiry : today;
  const current = all.filter((row) => row.date >= cycleStart && row.date <= cycleThrough);
  const summary = {
    downloadBytes: sumBytes(current, 'downloadBytes'),
    uploadBytes: sumBytes(current, 'uploadBytes'),
    totalBytes: (BigInt(sumBytes(current, 'downloadBytes')) + BigInt(sumBytes(current, 'uploadBytes'))).toString(),
    recordedDays: current.length,
  };
  // Calendar-month aggregates over all retained history, newest first.
  const byMonth = new Map();
  for (const row of all) {
    const month = row.date.slice(0, 7);
    if (!byMonth.has(month)) byMonth.set(month, []);
    byMonth.get(month).push(row);
  }
  const monthly = [...byMonth.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([month, rows]) => ({
      month,
      downloadBytes: sumBytes(rows, 'downloadBytes'),
      uploadBytes: sumBytes(rows, 'uploadBytes'),
      totalBytes: (BigInt(sumBytes(rows, 'downloadBytes')) + BigInt(sumBytes(rows, 'uploadBytes'))).toString(),
      days: rows.length,
    }));
  // Per-billing-cycle aggregates, newest first. Empty past cycles are
  // dropped (a customer offline before their first daily row has no
  // history for those cycles); the current cycle is always shown.
  const cycles = cycleWindows(expiry, cycle, customer.billing_duration_days, 12)
    .map((w, i, all) => i === 0
      ? { ...w, startDate: cycleStart }
      : { ...w, endDate: all[i - 1].startDate === cycleStart && i === 1 ? cycleStart : w.endDate })
    .map((w) => {
      const end = w.endDate < today ? w.endDate : today;
      const rows = all.filter((row) => row.date >= w.startDate && row.date <= end);
      return {
        startDate: w.startDate,
        endDate: w.endDate,
        downloadBytes: sumBytes(rows, 'downloadBytes'),
        uploadBytes: sumBytes(rows, 'uploadBytes'),
        totalBytes: (BigInt(sumBytes(rows, 'downloadBytes')) + BigInt(sumBytes(rows, 'uploadBytes'))).toString(),
        days: rows.length,
        current: w.current,
      };
    })
    .filter((c) => c.current || c.days > 0);
  // FUP v1: present only when the caller joined the package FUP fields.
  // Effective config (package / custom / exempt) via the single helper
  // the bulk evaluator uses; lazy require avoids a load cycle.
  const cfg = require('./fupService').getEffectiveFupConfig(customer);
  const override = {
    mode: cfg.mode,
    customCapBytes: customer.fup_custom_cap_bytes == null ? null : String(customer.fup_custom_cap_bytes),
    customCapGb: customer.fup_custom_cap_bytes == null ? null : Number((Number(customer.fup_custom_cap_bytes) / (1024 ** 3)).toFixed(2)),
    customRateLimit: customer.fup_custom_rate_limit || null,
    customThrottleProfile: customer.fup_custom_throttle_profile || null,
    customResetMode: customer.fup_custom_reset_mode || null,
    customActionMode: customer.fup_custom_action_mode || null,
    manualForced: customer.fup_manual_forced === true,
  };
  let fup = null;
  if (cfg.enabled) {
    const resetMode = cfg.resetMode;
    const periodStart = resetMode === 'daily' ? today : (resetMode === 'monthly_1st' ? today.slice(0, 8) + '01' : cycleStart);
    const periodRows = all.filter((row) => row.date >= periodStart && row.date <= today);
    const rawPeriodBytes = BigInt(sumBytes(periodRows, 'downloadBytes')) + BigInt(sumBytes(periodRows, 'uploadBytes'));
    const baselineCycle = usageDate(customer.fup_baseline_cycle_start);
    const baselineBytes = baselineCycle && baselineCycle === periodStart
      ? BigInt(Math.max(0, Math.trunc(Number(customer.fup_baseline_bytes || 0))))
      : 0n;
    const effectiveBytes = rawPeriodBytes > baselineBytes ? (rawPeriodBytes - baselineBytes) : 0n;
    const usedBytes = effectiveBytes.toString();
    const capBytes = String(cfg.capBytes);
    fup = {
      enabled: true,
      exempt: false,
      mode: cfg.mode,
      capBytes,
      usedBytes,
      percentUsed: Math.min(999, Math.round((Number(usedBytes) / Number(capBytes)) * 1000) / 10),
      warnPercent: cfg.warnPercent,
      rateLimit: cfg.rateLimit,
      throttleProfile: cfg.throttleProfile,
      resetMode,
      actionMode: cfg.actionMode,
      periodStart,
      throttled: customer.fup_throttled === true,
      throttledAt: customer.fup_throttled_at || null,
      manualForced: cfg.manualForced,
      override,
    };
  } else {
    fup = { enabled: false, exempt: cfg.exempt, mode: cfg.mode, actionMode: cfg.actionMode, throttled: customer.fup_throttled === true, throttledAt: customer.fup_throttled_at || null, capBytes: null, usedBytes: String(customer.fup_cycle_bytes || 0), percentUsed: null, manualForced: override.manualForced, override };
  }
  return {
    fup,
    customer: { id: customer.id, username: customer.username },
    cycle: { type: cycle, durationDays: customer.billing_duration_days || null, startDate: cycleStart, endDate: expiry, throughDate: today, startSource: resolvedCycle.source, derivedStartDate: resolvedCycle.derivedStartDate },
    summary,
    daily,
    monthly,
    cycles,
  };
}

module.exports = { usageDate, dhakaToday, dhakaDayStartInstant, shiftUsageDate, shiftUsageMonths, previousCycleStart, resolveCycleStart, cycleWindows, getCustomerUsage };
