'use strict';
// jobs/fupEvaluator.js — automatic FUP evaluation on its own schedule.
//
// Root cause of "auto FUP never triggers": evaluation used to ride inside
// the usage collector pass, which is gated by a global advisory lock.
// Local PM2 and Render share one DB, so whichever instance won the
// collector lock was the only one that ever evaluated FUP — and the local
// server (the one the operator watches) almost always lost and logged
// "Skipped: another collector holds the lock", evaluating nothing.
// Usage rows are already in the DB (written by the lock winner), so
// evaluation does not need the collector lock at all. It now runs every
// 5 minutes under its OWN advisory lock: exactly one instance evaluates
// per tick (no duplicate throttle/kick), regardless of who collected.
const db = require('../db');
const { acquireJobLease } = require('../services/jobLeaseService');

const FUP_EVALUATOR_LOCK_KEY = 20261222;
const FUP_EVALUATOR_LEASE_TTL_MS = 180000;
let running = false;

async function runFupEvaluation(deps = {}) {
  if (running) return { skipped: true, reason: 'already-running' };
  running = true;
  const database = deps.db || db;
  const acquireLease = deps.acquireJobLease || acquireJobLease;
  const evaluate = deps.evaluateFup
    || ((opts) => require('../services/fupService').evaluateFup(opts));
  const tenantContext = deps.tenantContext || require('../services/tenantContext');
  let lease = null;
  try {
    // Atomic TTL lease row in `job_leases` (never session-level advisory lock,
    // which permanently orphans on Supavisor transaction pooling port 6543).
    try {
      lease = await acquireLease(database, FUP_EVALUATOR_LOCK_KEY, { jobName: 'fup_evaluator', ttlMs: FUP_EVALUATOR_LEASE_TTL_MS });
      if (!lease || !lease.acquired) {
        console.log('[FUP] tick skipped: another instance holds the lease.');
        return { skipped: true, reason: 'lock-held' };
      }
    } catch (lockError) {
      console.warn('[FUP] Lease unavailable (' + lockError.message + '); skipping tick.');
      return { skipped: true, reason: 'lease-unavailable' };
    }
    const totals = { checked: 0, warned: 0, throttled: 0, restored: 0, failed: 0 };
    const results = await tenantContext.forEachActiveTenant(async (tenantId) => evaluate({ tenantId }));
    for (const r of results || []) {
      if (r && r.ok && r.value) {
        for (const k of Object.keys(totals)) totals[k] += Number(r.value[k] || 0);
      } else if (r && !r.ok) {
        totals.failed++;
        console.warn('[FUP] Tenant ' + r.tenantId + ' evaluation failed:', r.error);
      }
    }
    console.log('[FUP] tick checked=' + totals.checked + ' warned=' + totals.warned
      + ' throttled=' + totals.throttled + ' restored=' + totals.restored
      + ' failed=' + totals.failed);
    return totals;
  } catch (error) {
    console.error('[FUP] Evaluation tick failed:', error.message);
    return { failed: 1, error: error.message };
  } finally {
    running = false;
    if (lease && typeof lease.release === 'function') {
      await lease.release();
    }
  }
}

function startFupEvaluator(deps = {}) {
  const intervalMs = deps.intervalMs || 5 * 60 * 1000;
  // First tick shortly after boot (usage rows already exist), then 5-min.
  const first = setTimeout(
    () => runFupEvaluation(deps).catch((e) => console.error('[FUP] Initial tick failed:', e.message)),
    deps.firstDelayMs ?? 30 * 1000);
  if (first.unref) first.unref();
  const timer = setInterval(
    () => runFupEvaluation(deps).catch((e) => console.error('[FUP] Scheduled tick failed:', e.message)),
    intervalMs);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = { runFupEvaluation, startFupEvaluator, FUP_EVALUATOR_LOCK_KEY };
