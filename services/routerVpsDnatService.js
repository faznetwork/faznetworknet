"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const { execFile } = require("node:child_process");

const DEFAULT_HOST = "72.62.245.143";
const DEFAULT_MIN_PORT = 26000;
const DEFAULT_MAX_PORT = 26999;
const DEFAULT_TTL_MINUTES = 20;
const MAX_CONCURRENT_RULES = 50;
const PROBE_TIMEOUT_MS = 2500;
const HELPER_PATH = "/usr/local/sbin/faz-ephemeral-dnat";
const ALLOWED_TARGET_PORTS = new Set([80, 88, 443, 8000, 8080, 8081, 8082, 8088, 8443, 8880, 8888, 9000]);

const forwards = new Map();
let cleanupTimer = null;

function fail(message, statusCode = 400, code = "ROUTER_DNAT_INVALID") {
  return Object.assign(new Error(message), { statusCode, code });
}

function isEnabled() {
  return String(process.env.ROUTER_VPS_DNAT_ENABLED || "").trim().toLowerCase() === "true";
}

function parseRange(raw) {
  const text = String(raw || `${DEFAULT_MIN_PORT}-${DEFAULT_MAX_PORT}`).trim();
  const m = text.match(/^(\d{1,5})\s*-\s*(\d{1,5})$/);
  if (!m) return { start: DEFAULT_MIN_PORT, end: DEFAULT_MAX_PORT };
  const start = Math.max(DEFAULT_MIN_PORT, Math.min(DEFAULT_MAX_PORT, Number(m[1])));
  const end = Math.max(start, Math.min(DEFAULT_MAX_PORT, Number(m[2])));
  return { start, end };
}

function getConfig() {
  const host = String(process.env.ROUTER_VPS_DNAT_HOST || DEFAULT_HOST).trim() || DEFAULT_HOST;
  const range = parseRange(process.env.ROUTER_VPS_DNAT_RANGE);
  const ttlMinutesRaw = Number(process.env.ROUTER_VPS_DNAT_TTL_MIN || DEFAULT_TTL_MINUTES);
  const ttlMinutes = Number.isFinite(ttlMinutesRaw) ? Math.min(60, Math.max(5, Math.round(ttlMinutesRaw))) : DEFAULT_TTL_MINUTES;
  return { host, range, ttlMs: ttlMinutes * 60 * 1000 };
}

function parseIpv4Int(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

// Strict customer PPPoE / CGNAT pool allowlist:
// 10.20.0.0/24, 10.50.0.0/24, 10.82.0.0/24, 100.65.96.0/20
const ALLOWED_SUBNETS = [
  { base: parseIpv4Int("10.20.0.0"), mask: 0xffffff00 >>> 0 },
  { base: parseIpv4Int("10.50.0.0"), mask: 0xffffff00 >>> 0 },
  { base: parseIpv4Int("10.82.0.0"), mask: 0xffffff00 >>> 0 },
  { base: parseIpv4Int("100.65.96.0"), mask: 0xfffff000 >>> 0 }
];

function isAllowedCustomerSubnet(ip) {
  const num = parseIpv4Int(ip);
  if (num === null) return false;
  return ALLOWED_SUBNETS.some((s) => ((num & s.mask) >>> 0) === (s.base >>> 0));
}

function validateDnatTarget({ targetIp, targetPort }) {
  const cleanIp = String(targetIp || "").trim();
  if (!isAllowedCustomerSubnet(cleanIp)) {
    throw fail("Target IP is outside allowed customer PPPoE subnets for VPS DNAT.", 403, "ROUTER_DNAT_SUBNET_BLOCKED");
  }
  const port = Number(targetPort);
  if (!Number.isInteger(port) || !ALLOWED_TARGET_PORTS.has(port)) {
    throw fail(`Target port ${targetPort} is not allowed for VPS DNAT.`, 403, "ROUTER_DNAT_PORT_BLOCKED");
  }
  return { targetIp: cleanIp, targetPort: port };
}

function resolveRedirectTarget(targetIp, targetPort, { transport, timeoutMs } = {}) {
  const port = Number(targetPort);
  if (port === 443 || port === 8443) {
    return Promise.resolve({ protocol: "https", targetPort: port });
  }
  const client = transport || http;
  const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : PROBE_TIMEOUT_MS;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (!settled) {
        settled = true;
        resolve(res);
      }
    };
    const req = client.request({
      host: targetIp,
      port,
      method: "GET",
      path: "/",
      agent: false,
      timeout: effectiveTimeout,
      headers: {
        host: port === 80 ? targetIp : `${targetIp}:${port}`,
        connection: "close",
        accept: "text/html,*/*"
      }
    }, (res) => {
      res.resume();
      const status = Number(res.statusCode || 0);
      if ([301, 302, 303, 307, 308].includes(status) && res.headers && res.headers.location) {
        try {
          const parsed = new URL(String(res.headers.location).trim(), `http://${targetIp}:${port}/`);
          const parsedPort = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);
          if (
            parsed.protocol === "https:" &&
            parsed.hostname === targetIp &&
            ALLOWED_TARGET_PORTS.has(parsedPort)
          ) {
            return finish({ protocol: "https", targetPort: parsedPort });
          }
        } catch (_) {}
      }
      finish({ protocol: "http", targetPort: port });
    });

    req.on("timeout", () => {
      try { req.destroy(); } catch (_) {}
      finish({ protocol: "http", targetPort: port });
    });
    req.on("error", () => finish({ protocol: "http", targetPort: port }));
    req.end();
  });
}

function defaultHelperRunner(payload) {
  return new Promise((resolve, reject) => {
    const child = execFile(HELPER_PATH, [], { timeout: 7000 }, (err, stdout, stderr) => {
      if (err) {
        return reject(fail(`faz-ephemeral-dnat failed: ${stderr || err.message}`, 502, "ROUTER_DNAT_HELPER_FAILED"));
      }
      try {
        const parsed = JSON.parse(String(stdout || "").trim() || "{}");
        if (!parsed.ok) {
          return reject(fail(`faz-ephemeral-dnat rejected sync: ${parsed.error || "unknown"}`, 502, "ROUTER_DNAT_HELPER_FAILED"));
        }
        return resolve(parsed);
      } catch (parseErr) {
        return reject(fail(`faz-ephemeral-dnat returned invalid output: ${parseErr.message}`, 502, "ROUTER_DNAT_HELPER_FAILED"));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function buildSyncPayload(entries) {
  return {
    op: "sync",
    rules: entries.map((e) => ({
      publicPort: e.publicPort,
      targetIp: e.targetIp,
      targetPort: e.targetPort
    }))
  };
}

function pickRandomUnusedPort(range, usedPorts) {
  const free = [];
  for (let p = range.start; p <= range.end; p++) {
    if (!usedPorts.has(p)) free.push(p);
  }
  if (!free.length) return null;
  return free[crypto.randomInt(0, free.length)];
}

async function pruneExpired({ helperRunner, now = Date.now() } = {}) {
  let removed = 0;
  for (const [key, entry] of forwards.entries()) {
    if (entry.expiresAt <= now) {
      forwards.delete(key);
      removed++;
    }
  }
  if (removed > 0) {
    const runner = helperRunner || defaultHelperRunner;
    await runner(buildSyncPayload(Array.from(forwards.values())));
    console.info("[RouterDnat] expired", removed, "active:", forwards.size);
  }
  return removed;
}

function ensureCleanupTimer() {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    void pruneExpired().catch((err) => {
      console.warn("[RouterDnat] prune failed:", err?.message || err);
    });
  }, 60 * 1000);
  if (typeof cleanupTimer.unref === "function") cleanupTimer.unref();
}

async function createOrReuseForward(
  { tenantId, customerId, targetIp, targetPort },
  { helperRunner, transport, timeoutMs, now = Date.now() } = {}
) {
  const validated = validateDnatTarget({ targetIp, targetPort });
  const resolved = await resolveRedirectTarget(validated.targetIp, validated.targetPort, { transport, timeoutMs });
  const cfg = getConfig();
  const runner = helperRunner || defaultHelperRunner;
  if (!helperRunner) ensureCleanupTimer();

  // Prune expired entries in memory before checking reuse/capacity.
  for (const [k, v] of forwards.entries()) {
    if (v.expiresAt <= now) forwards.delete(k);
  }

  const key = `${Number(tenantId)}:${Number(customerId)}:${validated.targetIp}:${resolved.targetPort}`;
  const existing = forwards.get(key);
  if (existing) {
    existing.expiresAt = now + cfg.ttlMs;
    console.info("[RouterDnat] reused", `${cfg.host}:${existing.publicPort}`, "->", `${existing.targetIp}:${existing.targetPort}`);
    return {
      dnatUrl: `${existing.protocol}://${cfg.host}:${existing.publicPort}/`,
      publicPort: existing.publicPort,
      targetIp: existing.targetIp,
      targetPort: existing.targetPort,
      protocol: existing.protocol,
      expiresAt: existing.expiresAt
    };
  }

  if (forwards.size >= MAX_CONCURRENT_RULES) {
    let oldestKey = null;
    let oldestTs = Infinity;
    for (const [k, v] of forwards.entries()) {
      if (v.createdAt < oldestTs) {
        oldestTs = v.createdAt;
        oldestKey = k;
      }
    }
    if (oldestKey) forwards.delete(oldestKey);
  }

  const usedPorts = new Set(Array.from(forwards.values()).map((e) => e.publicPort));
  const publicPort = pickRandomUnusedPort(cfg.range, usedPorts);
  if (!publicPort) {
    throw fail("No free ephemeral DNAT ports available.", 503, "ROUTER_DNAT_PORTS_EXHAUSTED");
  }

  const entry = {
    key,
    tenantId: Number(tenantId),
    customerId: Number(customerId),
    publicPort,
    targetIp: validated.targetIp,
    targetPort: resolved.targetPort,
    protocol: resolved.protocol,
    createdAt: now,
    expiresAt: now + cfg.ttlMs
  };
  forwards.set(key, entry);
  try {
    await runner(buildSyncPayload(Array.from(forwards.values())));
  } catch (err) {
    forwards.delete(key);
    throw err;
  }

  console.info(
    "[RouterDnat] created",
    `${cfg.host}:${entry.publicPort}`,
    "->",
    `${entry.targetIp}:${entry.targetPort}`,
    `(${entry.protocol})`
  );

  return {
    dnatUrl: `${entry.protocol}://${cfg.host}:${entry.publicPort}/`,
    publicPort: entry.publicPort,
    targetIp: entry.targetIp,
    targetPort: entry.targetPort,
    protocol: entry.protocol,
    expiresAt: entry.expiresAt
  };
}

function clearForwards() {
  forwards.clear();
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}

module.exports = {
  ALLOWED_TARGET_PORTS,
  MAX_CONCURRENT_RULES,
  isEnabled,
  getConfig,
  isAllowedCustomerSubnet,
  validateDnatTarget,
  resolveRedirectTarget,
  buildSyncPayload,
  createOrReuseForward,
  pruneExpired,
  clearForwards
};
