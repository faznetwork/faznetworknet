"use strict";
// services/jobLeaseService.js — Supavisor-safe cross-instance job leases.
//
// Why a table-based TTL lease instead of session-level pg_try_advisory_lock():
// This application connects to Supabase through Supavisor in transaction
// pooling mode (port 6543). Session-level advisory locks attach to the
// underlying Postgres backend PID, which Supavisor reassigns between
// transactions. When a job calls pg_advisory_unlock() in finally, Supavisor
// can route the unlock to a different backend PID, leaving the advisory lock
// permanently stuck on an idle pooler backend forever — causing background
// jobs (usage collector, auto-FUP evaluator) to log "another instance holds
// the lock" indefinitely.
//
// A plain row in `job_leases` with an atomic INSERT ... ON CONFLICT ... WHERE
// expires_at < NOW() survives transaction pooling, guarantees single-instance
// execution across local PM2 and Render, releases deterministically by
// owner_token, and self-heals automatically if an owner crashes.

const crypto = require("crypto");
const defaultDb = require("../db");

const ensuredDatabases = new WeakSet();

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS job_leases (
  lock_key BIGINT PRIMARY KEY,
  job_name TEXT,
  owner_pid INTEGER NOT NULL,
  owner_token TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
ALTER TABLE job_leases ADD COLUMN IF NOT EXISTS job_name TEXT`;

async function ensureJobLeaseTable(database = defaultDb) {
  if (!database || typeof database.query !== "function") return;
  if (ensuredDatabases.has(database)) return;
  await database.query(CREATE_TABLE_SQL);
  ensuredDatabases.add(database);
}

async function acquireJobLease(database = defaultDb, lockKey, options = {}) {
  const key = Number(lockKey);
  if (!Number.isSafeInteger(key)) {
    throw new Error("A valid numeric lockKey is required for acquireJobLease.");
  }
  const ttlMs = Math.max(15_000, Math.min(3_600_000, Math.trunc(Number(options.ttlMs || 180_000))));
  const jobName = String(options.jobName || ("job:" + key)).trim().slice(0, 120);
  await ensureJobLeaseTable(database);
  const ownerToken = options.ownerToken || crypto.randomUUID();
  const claimed = await database.query(
    `INSERT INTO job_leases(lock_key, owner_pid, owner_token, acquired_at, expires_at, job_name)
     VALUES ($1, $2, $3, NOW(), NOW() + ($4::bigint * INTERVAL '1 millisecond'), $5)
     ON CONFLICT (lock_key) DO UPDATE
       SET owner_pid = EXCLUDED.owner_pid,
           owner_token = EXCLUDED.owner_token,
           acquired_at = NOW(),
           expires_at = EXCLUDED.expires_at,
           job_name = COALESCE(EXCLUDED.job_name, job_leases.job_name)
     WHERE job_leases.expires_at < NOW()
     RETURNING owner_token`,
    [key, process.pid, ownerToken, ttlMs, jobName]
  );
  const acquired = claimed?.rows?.[0]?.owner_token === ownerToken;
  if (!acquired) {
    return { acquired: false, ownerToken: null, release: async () => {} };
  }
  let released = false;
  return {
    acquired: true,
    ownerToken,
    async release() {
      if (released) return;
      released = true;
      try {
        await database.query(
          "DELETE FROM job_leases WHERE lock_key = $1 AND owner_token = $2",
          [key, ownerToken]
        );
      } catch (_) {
        // TTL expiry will still clean up if DB is momentarily unavailable.
      }
    }
  };
}

module.exports = { acquireJobLease, ensureJobLeaseTable, CREATE_TABLE_SQL };
