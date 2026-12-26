"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { execFile } = require("node:child_process");

const DEFAULT_HOST = "vpn.faznetwork.com";
const DEFAULT_MIN_PORT = 26000;
const DEFAULT_MAX_PORT = 26999;
const DEFAULT_TTL_MINUTES = 20;
const MAX_CONCURRENT_RULES = 50;
const MAX_CONCURRENT_UPSTREAM = 2;
const MAX_BUFFERED_GET_BYTES = 2 * 1024 * 1024;
const RETRY_DELAY_MS = 150;
const PROBE_TIMEOUT_MS = 2500;
const UPSTREAM_TIMEOUT_MS = 30000;
const HELPER_PATH = "/usr/local/sbin/faz-ephemeral-dnat";
const DEFAULT_TLS_CERT = "/etc/letsencrypt/live/vpn.faznetwork.com/fullchain.pem";
const DEFAULT_TLS_KEY = "/etc/letsencrypt/live/vpn.faznetwork.com/privkey.pem";
const ALLOWED_TARGET_PORTS = new Set([80, 88, 443, 8000, 8080, 8081, 8082, 8088, 8443, 8880, 8888, 9000]);
const FORWARDED_REQUEST_HEADERS = new Set([
  "cookie",
  "authorization",
  "content-type",
  "content-length",
  "accept",
  "accept-language",
  "x-requested-with",
  "user-agent",
  "accept-encoding"
]);

const forwards = new Map();
let cleanupTimer = null;
let shutdownHooksInstalled = false;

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
  const tlsCertPath = String(process.env.ROUTER_VPS_DNAT_TLS_CERT || DEFAULT_TLS_CERT).trim() || DEFAULT_TLS_CERT;
  const tlsKeyPath = String(process.env.ROUTER_VPS_DNAT_TLS_KEY || DEFAULT_TLS_KEY).trim() || DEFAULT_TLS_KEY;
  return { host, range, ttlMs: ttlMinutes * 60 * 1000, tlsCertPath, tlsKeyPath };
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
    throw fail("Target IP is outside allowed customer PPPoE subnets for VPS proxy.", 403, "ROUTER_DNAT_SUBNET_BLOCKED");
  }
  const port = Number(targetPort);
  if (!Number.isInteger(port) || !ALLOWED_TARGET_PORTS.has(port)) {
    throw fail(`Target port ${targetPort} is not allowed for VPS proxy.`, 403, "ROUTER_DNAT_PORT_BLOCKED");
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

function buildSyncInputPayload(entries) {
  return {
    op: "sync_input",
    ports: entries.map((e) => e.publicPort)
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

function computeUpstreamOrigin(entry) {
  const proto = entry.upstreamProtocol || "http";
  const isDefault = (proto === "http" && Number(entry.targetPort) === 80) ||
    (proto === "https" && Number(entry.targetPort) === 443);
  const hostPort = isDefault ? entry.targetIp : `${entry.targetIp}:${entry.targetPort}`;
  return { upstreamOrigin: `${proto}://${hostPort}`, upstreamHost: hostPort };
}

function buildProxyUpstreamHeaders(req, entry, publicHost) {
  const { upstreamOrigin, upstreamHost } = computeUpstreamOrigin(entry);
  const headers = {};
  const rawHeaders = (req && req.headers) || {};

  for (const [rawKey, val] of Object.entries(rawHeaders)) {
    const key = String(rawKey || "").toLowerCase();
    if (!FORWARDED_REQUEST_HEADERS.has(key) || val === undefined) continue;
    headers[key] = val;
  }

  headers.host = upstreamHost;
  headers.connection = entry.upstreamProtocol === "https" ? "keep-alive" : "close";

  if (rawHeaders.origin) {
    headers.origin = upstreamOrigin;
  }

  if (rawHeaders.referer) {
    let rewrittenReferer = null;
    try {
      const refUrl = new URL(String(rawHeaders.referer).trim());
      if (refUrl.hostname === publicHost && (!refUrl.port || Number(refUrl.port) === Number(entry.publicPort))) {
        rewrittenReferer = `${upstreamOrigin}${refUrl.pathname}${refUrl.search}${refUrl.hash}`;
      } else {
        const reqPath = String((req && req.url) || "/");
        const isRootDoc = reqPath === "/" || reqPath.startsWith("/?");
        rewrittenReferer = isRootDoc ? null : `${upstreamOrigin}/`;
      }
    } catch (_) {
      rewrittenReferer = null;
    }
    if (rewrittenReferer) headers.referer = rewrittenReferer;
  }

  return headers;
}

function rewriteProxyLocation(location, entry, publicHost) {
  const raw = String(location || "").trim();
  if (!raw || (raw.startsWith("/") && !raw.startsWith("//"))) return raw;
  try {
    const parsed = new URL(raw);
    if (parsed.hostname === entry.targetIp) {
      return `https://${publicHost}:${entry.publicPort}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch (_) {}
  return raw;
}

function rewriteProxySetCookie(cookieHeader) {
  const list = Array.isArray(cookieHeader) ? cookieHeader : [cookieHeader];
  return list.filter(Boolean).map((entry) => String(entry).replace(/;\s*Domain=[^;]*/gi, ""));
}

function runWithSessionLimit(entry, fn) {
  if (!entry._upstreamQueue) entry._upstreamQueue = [];
  if (typeof entry._activeUpstream !== "number") entry._activeUpstream = 0;

  const acquire = () => {
    if (entry._activeUpstream < MAX_CONCURRENT_UPSTREAM) {
      entry._activeUpstream++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      entry._upstreamQueue.push(resolve);
    });
  };

  const release = () => {
    entry._activeUpstream = Math.max(0, entry._activeUpstream - 1);
    while (entry._activeUpstream < MAX_CONCURRENT_UPSTREAM && entry._upstreamQueue.length > 0) {
      const next = entry._upstreamQueue.shift();
      entry._activeUpstream++;
      next();
    }
  };

  return acquire().then(async () => {
    try {
      return await fn();
    } finally {
      release();
    }
  });
}

function singleUpstreamAttempt(req, res, entry, publicHost, { transport } = {}) {
  const proto = entry.upstreamProtocol || "http";
  const client = transport || (proto === "https" ? https : http);
  const method = String(req.method || "GET").toUpperCase();
  const isGetOrHead = method === "GET" || method === "HEAD";
  const headers = buildProxyUpstreamHeaders(req, entry, publicHost);
  const reqOpts = {
    host: entry.targetIp,
    port: entry.targetPort,
    method,
    path: req.url || "/",
    headers,
    agent: false,
    timeout: UPSTREAM_TIMEOUT_MS,
    ...(proto === "https"
      ? {
          rejectUnauthorized: false,
          ciphers: "DEFAULT@SECLEVEL=0",
          secureOptions: crypto.constants.SSL_OP_LEGACY_SERVER_CONNECT
        }
      : {})
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome) => {
      if (!settled) {
        settled = true;
        resolve(outcome);
      }
    };

    const upstreamReq = client.request(reqOpts, (upstreamRes) => {
      const outHeaders = { ...upstreamRes.headers };
      delete outHeaders["content-security-policy"];
      delete outHeaders["x-frame-options"];
      if (outHeaders.location) {
        outHeaders.location = rewriteProxyLocation(outHeaders.location, entry, publicHost);
      }
      if (outHeaders["set-cookie"]) {
        outHeaders["set-cookie"] = rewriteProxySetCookie(outHeaders["set-cookie"]);
      }

      const clHeader = upstreamRes.headers ? upstreamRes.headers["content-length"] : undefined;
      const expectedLen = clHeader !== undefined && /^\d+$/.test(String(clHeader).trim())
        ? Number(String(clHeader).trim())
        : null;
      const shouldBuffer = isGetOrHead && expectedLen !== null && expectedLen <= MAX_BUFFERED_GET_BYTES;

      if (shouldBuffer) {
        const chunks = [];
        let receivedBytes = 0;
        let finalized = false;

        upstreamRes.on("data", (chunk) => {
          receivedBytes += chunk.length;
          chunks.push(chunk);
        });

        const completeBuffered = (fromError = false) => {
          if (finalized) return;
          finalized = true;
          const truncated = method === "GET" && receivedBytes < expectedLen;
          if (truncated || (fromError && receivedBytes === 0 && expectedLen > 0)) {
            return finish({
              status: "retry",
              statusCode: 502,
              errorMessage: `Truncated upstream response (${receivedBytes}/${expectedLen} bytes).`
            });
          }
          if (!res.headersSent) {
            res.writeHead(upstreamRes.statusCode || 200, outHeaders);
          }
          if (!res.writableEnded) {
            res.end(method === "HEAD" ? undefined : Buffer.concat(chunks));
          }
          finish({ status: "sent" });
        };

        upstreamRes.on("end", () => completeBuffered(false));
        upstreamRes.on("close", () => completeBuffered(false));
        upstreamRes.on("error", () => completeBuffered(true));
        return;
      }

      if (!res.headersSent) {
        res.writeHead(upstreamRes.statusCode || 200, outHeaders);
      }
      upstreamRes.pipe(res);
      upstreamRes.on("end", () => finish({ status: "sent" }));
      upstreamRes.on("close", () => {
        if (!res.writableEnded) {
          try { res.end(); } catch (_) {}
        }
        finish({ status: "sent" });
      });
      upstreamRes.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
        if (!res.writableEnded) res.end("Customer router connection interrupted.");
        finish({ status: "sent" });
      });
    });

    upstreamReq.on("timeout", () => {
      try { upstreamReq.destroy(new Error("Upstream router timed out.")); } catch (_) {}
    });
    upstreamReq.on("error", (err) => {
      if (!res.headersSent && isGetOrHead) {
        return finish({
          status: "retry",
          statusCode: 504,
          errorMessage: "Unable to reach customer router: " + String(err?.message || "timeout").slice(0, 120)
        });
      }
      if (!res.headersSent) {
        res.writeHead(504, { "content-type": "text/plain" });
        res.end("Unable to reach customer router: " + String(err?.message || "timeout").slice(0, 120));
      } else if (!res.writableEnded) {
        try { res.end(); } catch (_) {}
      }
      finish({ status: "sent" });
    });

    if (typeof req.on === "function") {
      req.on("aborted", () => {
        try { upstreamReq.destroy(); } catch (_) {}
        finish({ status: "sent" });
      });
    }

    if (isGetOrHead) {
      upstreamReq.end();
    } else if (typeof req.pipe === "function") {
      req.pipe(upstreamReq);
    } else {
      upstreamReq.end();
    }
  });
}

async function proxyToUpstream(req, res, entry, publicHost, { transport, ttlMs, retryDelayMs } = {}) {
  if (ttlMs) entry.expiresAt = Date.now() + ttlMs;
  const delay = Number.isFinite(Number(retryDelayMs)) ? Number(retryDelayMs) : RETRY_DELAY_MS;

  const first = await runWithSessionLimit(entry, () =>
    singleUpstreamAttempt(req, res, entry, publicHost, { transport })
  );
  if (first.status !== "retry" || res.headersSent || req.aborted) return;

  if (delay > 0) {
    await new Promise((r) => setTimeout(r, delay));
  }
  if (res.headersSent || req.aborted) return;

  const second = await runWithSessionLimit(entry, () =>
    singleUpstreamAttempt(req, res, entry, publicHost, { transport })
  );
  if (second.status === "retry" && !res.headersSent) {
    res.writeHead(second.statusCode || 502, { "content-type": "text/plain" });
    res.end(second.errorMessage || "Customer router connection interrupted.");
  }
}

function defaultTlsLoader(cfg) {
  return {
    cert: fs.readFileSync(cfg.tlsCertPath),
    key: fs.readFileSync(cfg.tlsKeyPath)
  };
}

function closeEntryServer(entry) {
  if (entry && entry.server && typeof entry.server.close === "function") {
    try { entry.server.close(); } catch (_) {}
    if (typeof entry.server.closeAllConnections === "function") {
      try { entry.server.closeAllConnections(); } catch (_) {}
    }
  }
}

async function pruneExpired({ helperRunner, now = Date.now() } = {}) {
  let removed = 0;
  for (const [key, entry] of forwards.entries()) {
    if (entry.expiresAt <= now) {
      forwards.delete(key);
      closeEntryServer(entry);
      removed++;
    }
  }
  if (removed > 0) {
    const runner = helperRunner || defaultHelperRunner;
    await runner(buildSyncInputPayload(Array.from(forwards.values())));
    console.info("[RouterDnat] expired", removed, "active:", forwards.size);
  }
  return removed;
}

function ensureLifecycleHooks() {
  if (!cleanupTimer) {
    cleanupTimer = setInterval(() => {
      void pruneExpired().catch((err) => {
        console.warn("[RouterDnat] prune failed:", err?.message || err);
      });
    }, 60 * 1000);
    if (typeof cleanupTimer.unref === "function") cleanupTimer.unref();
  }
  if (!shutdownHooksInstalled) {
    shutdownHooksInstalled = true;
    const shutdown = () => {
      for (const entry of forwards.values()) closeEntryServer(entry);
      forwards.clear();
      void defaultHelperRunner(buildSyncInputPayload([])).catch(() => {});
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  }
}

function startEphemeralHttpsListener(entry, cfg, { tlsLoader, serverFactory, transport } = {}) {
  if (typeof serverFactory === "function") {
    return serverFactory(entry, cfg);
  }
  const creds = (tlsLoader || defaultTlsLoader)(cfg);
  const server = https.createServer(
    { cert: creds.cert, key: creds.key },
    (req, res) => {
      void proxyToUpstream(req, res, entry, cfg.host, { transport, ttlMs: cfg.ttlMs });
    }
  );
  return new Promise((resolve, reject) => {
    const onErr = (err) => {
      server.removeListener("listening", onListen);
      reject(err);
    };
    const onListen = () => {
      server.removeListener("error", onErr);
      resolve(server);
    };
    server.once("error", onErr);
    server.once("listening", onListen);
    server.listen(entry.publicPort, "0.0.0.0");
  });
}

async function createOrReuseForward(
  { tenantId, customerId, targetIp, targetPort },
  { helperRunner, transport, timeoutMs, serverFactory, tlsLoader, now = Date.now() } = {}
) {
  const validated = validateDnatTarget({ targetIp, targetPort });
  const resolved = await resolveRedirectTarget(validated.targetIp, validated.targetPort, { transport, timeoutMs });
  const cfg = getConfig();
  const runner = helperRunner || defaultHelperRunner;
  if (!helperRunner) ensureLifecycleHooks();

  // Prune expired entries in memory before checking reuse/capacity.
  for (const [k, v] of forwards.entries()) {
    if (v.expiresAt <= now) {
      forwards.delete(k);
      closeEntryServer(v);
    }
  }

  const key = `${Number(tenantId)}:${Number(customerId)}:${validated.targetIp}:${resolved.targetPort}`;
  const existing = forwards.get(key);
  if (existing) {
    existing.expiresAt = now + cfg.ttlMs;
    console.info("[RouterDnat] reused", `${cfg.host}:${existing.publicPort}`, "->", `${existing.targetIp}:${existing.targetPort}`);
    return {
      dnatUrl: `https://${cfg.host}:${existing.publicPort}/`,
      publicPort: existing.publicPort,
      targetIp: existing.targetIp,
      targetPort: existing.targetPort,
      protocol: "https",
      upstreamProtocol: existing.upstreamProtocol,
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
    if (oldestKey) {
      const evicted = forwards.get(oldestKey);
      forwards.delete(oldestKey);
      closeEntryServer(evicted);
    }
  }

  let entry = null;
  let server = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const usedPorts = new Set(Array.from(forwards.values()).map((e) => e.publicPort));
    const publicPort = pickRandomUnusedPort(cfg.range, usedPorts);
    if (!publicPort) {
      throw fail("No free ephemeral HTTPS proxy ports available.", 503, "ROUTER_DNAT_PORTS_EXHAUSTED");
    }
    entry = {
      key,
      tenantId: Number(tenantId),
      customerId: Number(customerId),
      publicPort,
      targetIp: validated.targetIp,
      targetPort: resolved.targetPort,
      upstreamProtocol: resolved.protocol,
      createdAt: now,
      expiresAt: now + cfg.ttlMs,
      server: null
    };
    try {
      server = await startEphemeralHttpsListener(entry, cfg, { tlsLoader, serverFactory, transport });
      entry.server = server;
      break;
    } catch (err) {
      if (err && err.code === "EADDRINUSE" && attempt < 2) continue;
      throw fail(`Failed to bind ephemeral HTTPS proxy listener: ${err?.message || err}`, 502, "ROUTER_DNAT_BIND_FAILED");
    }
  }

  forwards.set(key, entry);
  try {
    await runner(buildSyncInputPayload(Array.from(forwards.values())));
  } catch (err) {
    forwards.delete(key);
    closeEntryServer(entry);
    throw err;
  }

  console.info(
    "[RouterDnat] created",
    `https://${cfg.host}:${entry.publicPort}/`,
    "->",
    `${entry.upstreamProtocol}://${entry.targetIp}:${entry.targetPort}`
  );

  return {
    dnatUrl: `https://${cfg.host}:${entry.publicPort}/`,
    publicPort: entry.publicPort,
    targetIp: entry.targetIp,
    targetPort: entry.targetPort,
    protocol: "https",
    upstreamProtocol: entry.upstreamProtocol,
    expiresAt: entry.expiresAt
  };
}

function clearForwards() {
  for (const entry of forwards.values()) closeEntryServer(entry);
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
  buildSyncInputPayload,
  buildProxyUpstreamHeaders,
  rewriteProxyLocation,
  rewriteProxySetCookie,
  proxyToUpstream,
  createOrReuseForward,
  pruneExpired,
  clearForwards
};
