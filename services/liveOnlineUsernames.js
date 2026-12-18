'use strict';

// Same real-time online source as Online Customers / Dashboard: the
// background prober's short-TTL cached MikroTik /ppp/active sessions
// (refreshed ~30s, tenant-scoped by tenant context). Returns null when
// the router snapshot is not live so callers fall back to the stored
// pppoe_live_sessions freshness window instead of guessing.
const routerStatusProber = require('./routerStatusProber');
const { sessionUsername } = require('../utils/activeSessionMatching');

function liveOnlineUsernameSet() {
  try {
    const snapshot = routerStatusProber.getRouterStatusSnapshot();
    const sessions = snapshot && snapshot.state === 'online' && snapshot.data && Array.isArray(snapshot.data.sessions)
      ? snapshot.data.sessions : null;
    if (!sessions) return null;
    const set = new Set();
    for (const session of sessions) {
      const username = sessionUsername(session);
      if (username) set.add(username);
    }
    return set;
  } catch (_) {
    return null;
  }
}

// Count how many of `usernames` are in the live set. Returns null when
// no live snapshot exists (caller keeps its stored-session count).
function countLiveOnline(usernames) {
  const live = liveOnlineUsernameSet();
  if (!live) return null;
  let count = 0;
  const seen = new Set();
  for (const username of Array.isArray(usernames) ? usernames : []) {
    const key = String(username || '').trim().toLowerCase();
    if (key && !seen.has(key) && live.has(key)) { seen.add(key); count += 1; }
  }
  return count;
}

module.exports = { liveOnlineUsernameSet, countLiveOnline };
