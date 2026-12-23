'use strict';

const ttl = 30 * 60 * 1000;
function state(value, source = 'inventory', failed = false, now = Date.now()) {
  const stamp = value ? new Date(value).getTime() : NaN;
  const valid = Number.isFinite(stamp) && stamp > 0 && stamp <= now;
  const age = valid ? now - stamp : null;
  const status = !valid ? 'unavailable' : age >= ttl ? 'stale' : failed ? 'degraded' : 'fresh';
  return {
    connected: status === 'fresh',
    connection_state: status,
    last_live_observation_at: valid ? new Date(stamp).toISOString() : null,
    observation_age_seconds: valid ? Math.floor(age / 1000) : null,
    telemetry_source: valid ? source : null
  };
}

// A count alone cannot prove completeness: require an authoritative snapshot,
// distinct IDs, current status samples and coverage of every known ONU.
function complete(full, rows, expected, previous, now = Date.now()) {
  if (!full || !rows.length || rows.length !== expected || !Array.isArray(previous)) return false;
  const ids = new Set(rows.map(r => r.onuId));
  return ids.size === rows.length && previous.every(r => ids.has(r.onuId)) &&
    rows.every(r => r.onuId && r.ponPort && ['online','offline','los','power_off'].includes(r.status) &&
      state(r.observedAt, 'inventory', false, now).connected);
}

function normalizeOfflineReason(rawReason, status) {
  const st = String(status || '').trim().toLowerCase();
  if (st === 'online') return null;
  const raw = String(rawReason || '').trim();
  if (/power[\s_-]*off|dying[\s_-]*gasp/i.test(raw)) return 'dying_gasp';
  if (/wire[\s_-]*down|\blos\b|fiber[\s_-]*cut|link[\s_-]*down|optical/i.test(raw)) return 'los';
  if (st === 'power_off') return 'dying_gasp';
  if (st === 'los') return 'los';
  if (st === 'offline') return 'offline';
  return raw ? 'offline' : null;
}

module.exports = { state, complete, normalizeOfflineReason };
