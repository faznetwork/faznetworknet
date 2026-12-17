'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const { runFupEvaluation, FUP_EVALUATOR_LOCK_KEY } = require('../jobs/fupEvaluator');
const fup = require('../services/fupService');

function mockDb(locked = true) {
  const queries = [];
  return {
    queries,
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      if (/INTO job_leases/.test(sql)) return { rows: locked ? [{ owner_token: params[2] }] : [] };
      return { rows: [] };
    }
  };
}
const oneTenant = { forEachActiveTenant: async (fn) => [{ tenantId: 1, ok: true, value: await fn(1) }] };

test('evaluator tick runs independent of collector lock, own Supavisor-safe lease, logs summary', async () => {
  const db = mockDb(true);
  let evaluated = 0;
  const totals = await runFupEvaluation({
    db, tenantContext: oneTenant,
    evaluateFup: async () => { evaluated++; return { checked: 3, warned: 1, throttled: 1, restored: 0, failed: 0 }; }
  });
  assert.equal(evaluated, 1);
  assert.equal(totals.throttled, 1);
  assert.ok(db.queries.some((q) => /INTO job_leases/.test(q.sql) && q.params[0] === FUP_EVALUATOR_LOCK_KEY));
  assert.ok(db.queries.some((q) => /DELETE FROM job_leases/.test(q.sql) && q.params[0] === FUP_EVALUATOR_LOCK_KEY));
  assert.ok(!db.queries.some((q) => /pg_try_advisory_lock|pg_advisory_unlock/.test(q.sql)), 'must not use session advisory locks over Supavisor');
  assert.notEqual(FUP_EVALUATOR_LOCK_KEY, 20261203); // not the collector lock
});

test('evaluator lock held by other instance: skip, zero evaluation (no duplicate kick)', async () => {
  let evaluated = 0;
  const res = await runFupEvaluation({
    db: mockDb(false), tenantContext: oneTenant,
    evaluateFup: async () => { evaluated++; return {}; }
  });
  assert.equal(res.skipped, true);
  assert.equal(evaluated, 0);
});

test('automatic detection: custom daily cap crossed -> profile switch + single kick, no manual press', async () => {
  const GB = 1024 ** 3;
  const row = {
    id: 34, username: '10006', full_name: 'Md Fozle Rabbi', phone: '01', status: 'active',
    profile: '45 Mbps', package_name: '45 Mbps', expiration_date: '2027-01-03',
    billing_cycle: 'monthly', fup_throttled: false, fup_cycle_start: '2026-12-14',
    fup_override_mode: 'custom', fup_custom_cap_bytes: 7 * GB,
    fup_custom_rate_limit: '20M/20M', fup_custom_throttle_profile: '10006-FUP',
    fup_custom_reset_mode: 'daily', fup_custom_action_mode: 'throttle',
    fup_manual_forced: false
  };
  const calls = [];
  const router = {
    ensureFupProfile: async (a) => { calls.push(['ensure', a.name, a.rateLimit]); return { name: a.name }; },
    changeSecretProfile: async (u, p) => calls.push(['secret', u, p]),
    kickActiveUser: async (u) => calls.push(['kick', u]),
    getSecretProfile: async () => ({ profile: '10006-FUP' })
  };
  const query = async () => ({ rows: [{ id: 34 }] });
  const usage = new Map([[34, Math.round(8.17 * GB)]]);
  const deps = { query, router, sendWhatsApp: async () => ({ success: true }), audit: async () => {}, today: '2026-12-14', tenantId: 1 };
  const first = await fup.evaluateRows([row], usage, deps);
  assert.equal(first.throttled, 1);
  assert.deepEqual(calls, [['ensure', '10006-FUP', '20M/20M'], ['secret', '10006', '10006-FUP'], ['kick', '10006']]);
  // Next tick already throttled + secret matches: zero router writes.
  calls.length = 0;
  const second = await fup.evaluateRows([{ ...row, fup_throttled: true, fup_active_profile: '10006-FUP' }], usage, deps);
  assert.equal(second.throttled, 0);
  assert.deepEqual(calls, []);
});

test('wiring: server starts evaluator, collector no longer gates evaluation', () => {
  assert.ok(read('server.js').includes('startFupEvaluator'));
  assert.ok(!read('jobs/customerUsageCollector.js').includes('evaluateFup'));
  assert.ok(read('jobs/fupEvaluator.js').includes('[FUP] tick checked='));
});
