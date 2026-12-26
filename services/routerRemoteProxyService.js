"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const https = require("node:https");

const PROXY_TTL_MS = 20 * 60 * 1000;
const MAX_PROXY_SESSIONS = 2048;
const PROXY_TIMEOUT_MS = 10000;
const PROXY_TOTAL_DEADLINE_MS = 15000;
const MAX_RESPONSE_BYTES = 15 * 1024 * 1024;
const ALLOWED_PORTS = new Set([80, 443, 88, 8000, 8080, 8081, 8082, 8088, 8443, 8880, 8888, 9000]);
const ALLOWED_UPSTREAM_HEADERS = new Set([
  "accept",
  "accept-language",
  "authorization",
  "content-type",
  "cookie",
  "user-agent",
  "x-requested-with"
]);

const sessions = new Map();

function fail(message, statusCode = 400, code = "ROUTER_PROXY_INVALID") {
  return Object.assign(new Error(message), { statusCode, code });
}

function parseIpv4Octets(ip) {
  const parts = String(ip || "").trim().split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return null;
  return nums;
}

function validateProxyTarget({ targetIp, targetPort, protocol = "http" }) {
  const octets = parseIpv4Octets(targetIp);
  if (!octets) throw fail("Invalid target IPv4 address for router proxy.", 403, "ROUTER_PROXY_SSRF_BLOCKED");
  const [a, b, c] = octets;

  // Strict SSRF blocklist: loopback, link-local/metadata, unspecified, multicast,
  // VPN management (10.190/16), Admin VPN (10.191.0/24), OLT (10.200/16), OLT MGMT (172.21.21/24).
  if (
    a === 0 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    a >= 224 ||
    (a === 10 && b === 190) ||
    (a === 10 && b === 191 && c === 0) ||
    (a === 10 && b === 200) ||
    (a === 172 && b === 21 && c === 21)
  ) {
    throw fail("Target IP is blocked by router proxy SSRF policy.", 403, "ROUTER_PROXY_SSRF_BLOCKED");
  }

  const port = Number(targetPort);
  if (!Number.isInteger(port) || !ALLOWED_PORTS.has(port)) {
    throw fail("Target port is not permitted for router web proxy.", 403, "ROUTER_PROXY_PORT_BLOCKED");
  }

  const proto = String(protocol || "http").trim().toLowerCase();
  if (proto !== "http" && proto !== "https") {
    throw fail("Protocol must be http or https.", 400, "ROUTER_PROXY_INVALID");
  }

  return {
    targetIp: octets.join("."),
    targetPort: port,
    protocol: proto
  };
}

function pruneExpiredSessions(now = Date.now()) {
  for (const [token, s] of sessions.entries()) {
    if (!s || s.expiresAt <= now) sessions.delete(token);
  }
  while (sessions.size >= MAX_PROXY_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (!oldest) break;
    sessions.delete(oldest);
  }
}

function createProxySession({ tenantId, customerId, targetIp, targetPort, protocol = "http", createdBy = null, now = Date.now() }) {
  const validTenant = Number(tenantId);
  if (!Number.isInteger(validTenant) || validTenant < 1) {
    throw fail("Valid tenantId is required for proxy session.", 400, "ROUTER_PROXY_INVALID");
  }
  const target = validateProxyTarget({ targetIp, targetPort, protocol });
  pruneExpiredSessions(now);
  const token = crypto.randomBytes(24).toString("hex");
  const session = {
    token,
    tenantId: validTenant,
    customerId: customerId != null ? Number(customerId) : null,
    targetIp: target.targetIp,
    targetPort: target.targetPort,
    protocol: target.protocol,
    createdBy: createdBy != null ? String(createdBy) : null,
    createdAt: now,
    expiresAt: now + PROXY_TTL_MS
  };
  sessions.set(token, session);
  return session;
}

function getProxySession(token, tenantId, now = Date.now()) {
  const cleanToken = String(token || "").trim();
  if (!/^[0-9a-f]{48}$/i.test(cleanToken)) return null;
  const session = sessions.get(cleanToken);
  if (!session) return null;
  if (session.expiresAt <= now) {
    sessions.delete(cleanToken);
    return null;
  }
  if (Number(session.tenantId) !== Number(tenantId)) return null;
  return session;
}

function rewriteLocationHeader(location, token, session) {
  const raw = String(location || "").trim();
  if (!raw) return raw;
  const prefix = `/admin/router-proxy/${token}`;
  if (raw.startsWith("/") && !raw.startsWith("//")) {
    return `${prefix}${raw}`;
  }
  try {
    const parsed = new URL(raw);
    const parsedPort = parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80);
    if (
      parsed.hostname === session.targetIp &&
      parsedPort === Number(session.targetPort)
    ) {
      return `${prefix}${parsed.pathname}${parsed.search}${parsed.hash}`;
    }
  } catch (_) {}
  return raw;
}

function rewriteSetCookieHeader(cookieHeader, token) {
  const list = Array.isArray(cookieHeader) ? cookieHeader : [cookieHeader];
  const prefix = `/admin/router-proxy/${token}/`;
  return list.filter(Boolean).map((entry) => {
    let updated = String(entry).replace(/;\s*Domain=[^;]*/gi, "");
    if (/;\s*Path=/i.test(updated)) {
      updated = updated.replace(/;\s*Path=[^;]*/gi, `; Path=${prefix}`);
    } else {
      updated = `${updated}; Path=${prefix}`;
    }
    return updated;
  });
}

function escapeRegExp(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildTargetOriginRegex(target) {
  if (!target || !target.targetIp) return null;
  const ip = escapeRegExp(target.targetIp);
  const port = Number(target.targetPort);
  const portPart = port && port !== 80 && port !== 443
    ? `:${port}`
    : (port ? `(?::${port})?` : "");
  return new RegExp(`https?:\\/\\/${ip}${portPart}(\\/[^\\s"'<>]*)?`, "gi");
}

function rewriteHtmlBody(html, token, target = null) {
  const prefix = `/admin/router-proxy/${token}/`;
  let out = String(html || "").replace(
    /(\b(?:href|src|action)\s*=\s*)(["'])\/(?!\/)/gi,
    `$1$2${prefix}`
  );
  const originRe = buildTargetOriginRegex(target);
  if (originRe) {
    // Rewrite absolute http(s)://<targetIp>[:port]/... in href, src, action.
    out = out.replace(
      new RegExp(`(\\b(?:href|src|action)\\s*=\\s*)(["'])${originRe.source}\\2`, "gi"),
      (_m, attr, quote, pathPart = "") => `${attr}${quote}${prefix}${String(pathPart || "").replace(/^\/+/, "")}${quote}`
    );
    // Rewrite inline JS redirects pointing to http(s)://<targetIp>[:port]/...
    out = out.replace(
      new RegExp(`(\\b(?:(?:window|top|self)\\.)?location(?:\\.href)?\\s*=\\s*|\\blocation\\.(?:replace|assign)\\s*\\(\\s*)(["'])${originRe.source}\\2`, "gi"),
      (_m, lhs, quote, pathPart = "") => `${lhs}${quote}${prefix}${String(pathPart || "").replace(/^\/+/, "")}${quote}`
    );
  }
  // Rewrite <meta http-equiv="refresh" content="0; url=..."> pointing to /... or target origin.
  out = out.replace(
    /(<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*)(["'])([^"']*)\2/gi,
    (full, before, quote, content) => {
      let updatedContent = content.replace(
        /(\burl\s*=\s*)(["']?)\/(?!\/)([^\s"';>]*)\2/gi,
        (_m, u, q, p) => `${u}${q}${prefix}${p}${q}`
      );
      if (originRe) {
        updatedContent = updatedContent.replace(
          new RegExp(`(\\burl\\s*=\\s*)(["']?)${originRe.source}\\2`, "gi"),
          (_m, u, q, pathPart = "") => `${u}${q}${prefix}${String(pathPart || "").replace(/^\/+/, "")}${q}`
        );
      }
      return `${before}${quote}${updatedContent}${quote}`;
    }
  );
  if (!/<base\b/i.test(out)) {
    if (/<head(\s[^>]*)?>/i.test(out)) {
      out = out.replace(/<head(\s[^>]*)?>/i, (m) => `${m}<base href="${prefix}">`);
    } else {
      out = `<base href="${prefix}">${out}`;
    }
  }
  return out;
}

function buildUpstreamHeaders(req, session) {
  const headers = {};
  for (const [rawKey, val] of Object.entries((req && req.headers) || {})) {
    const key = String(rawKey || "").toLowerCase();
    if (!ALLOWED_UPSTREAM_HEADERS.has(key) || val === undefined) continue;
    if (key === "cookie") {
      // Strip our own admin panel session cookie so it is never leaked to customer routers.
      const filtered = String(val)
        .split(";")
        .map((s) => s.trim())
        .filter((kv) => kv && !/^faz\.sid=/i.test(kv) && !/^connect\.sid=/i.test(kv));
      if (filtered.length) headers.cookie = filtered.join("; ");
      continue;
    }
    headers[key] = val;
  }
  headers.host = (session.targetPort === 80 && session.protocol === "http") ||
    (session.targetPort === 443 && session.protocol === "https")
    ? session.targetIp
    : `${session.targetIp}:${session.targetPort}`;
  headers.connection = "close";
  // Force identity encoding so HTML/CSS/JS can be safely rewritten without decompression complexity.
  headers["accept-encoding"] = "identity";
  return headers;
}

function proxyHttpRequest(req, res, session, forwardPath = "/", { transport, timeoutMs, deadlineMs } = {}) {
  const target = validateProxyTarget(session);
  const client = transport || (target.protocol === "https" ? https : http);
  const method = String((req && req.method) || "GET").toUpperCase();
  const cleanPath = String(forwardPath || "/").startsWith("/") ? String(forwardPath || "/") : `/${forwardPath}`;
  const headers = buildUpstreamHeaders(req, target);
  const canHaveBody = method !== "GET" && method !== "HEAD";
  const bodyBuf = canHaveBody
    ? (Buffer.isBuffer(req.body) ? req.body : (typeof req.body === "string" ? Buffer.from(req.body) : null))
    : null;
  if (canHaveBody && bodyBuf && bodyBuf.length > 0) {
    headers["content-length"] = String(bodyBuf.length);
  }
  const effectiveTimeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : PROXY_TIMEOUT_MS;
  const effectiveDeadlineMs = Number(deadlineMs) > 0 ? Number(deadlineMs) : PROXY_TOTAL_DEADLINE_MS;

  return new Promise((resolve) => {
    let settled = false;
    let deadlineTimer = null;
    const done = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    const upstreamReq = client.request({
      host: target.targetIp,
      port: target.targetPort,
      method,
      path: cleanPath,
      headers,
      agent: false,
      timeout: effectiveTimeoutMs,
      ...(target.protocol === "https" ? { rejectUnauthorized: false, servername: target.targetIp } : {})
    }, (upstreamRes) => {
      const chunks = [];
      let total = 0;
      let responseFinished = false;
      upstreamRes.on("data", (chunk) => {
        total += chunk.length;
        if (total <= MAX_RESPONSE_BYTES) chunks.push(chunk);
      });
      const flushResponse = (fromClose = false) => {
        if (responseFinished || res.headersSent) return done();
        responseFinished = true;
        if (fromClose && !upstreamRes.complete && chunks.length === 0) {
          res.status(502).send("Customer router connection interrupted.");
          return done();
        }
        const rawBuf = Buffer.concat(chunks);
        const resHeaders = { ...upstreamRes.headers };
        delete resHeaders["content-length"];
        delete resHeaders["transfer-encoding"];
        delete resHeaders["content-security-policy"];
        delete resHeaders["x-frame-options"];
        resHeaders["cache-control"] = "no-store";

        if (resHeaders.location) {
          resHeaders.location = rewriteLocationHeader(resHeaders.location, session.token, target);
        }
        if (resHeaders["set-cookie"]) {
          resHeaders["set-cookie"] = rewriteSetCookieHeader(resHeaders["set-cookie"], session.token);
        }

        const ctype = String(resHeaders["content-type"] || "").toLowerCase();
        const isHtml = ctype.includes("text/html");
        let outBody = rawBuf;
        if (isHtml) {
          outBody = Buffer.from(rewriteHtmlBody(rawBuf.toString("utf8"), session.token, target), "utf8");
        }
        res.status(upstreamRes.statusCode || 200);
        for (const [k, v] of Object.entries(resHeaders)) {
          if (v !== undefined) res.setHeader(k, v);
        }
        res.setHeader("Content-Length", String(outBody.length));
        res.send(outBody);
        done();
      };
      upstreamRes.on("end", () => flushResponse(false));
      upstreamRes.on("close", () => flushResponse(true));
      upstreamRes.on("aborted", () => {
        if (!responseFinished && !res.headersSent) {
          responseFinished = true;
          res.status(502).send("Customer router connection aborted.");
        }
        done();
      });
      upstreamRes.on("error", () => {
        if (!responseFinished && !res.headersSent) {
          responseFinished = true;
          res.status(502).send("Customer router connection interrupted.");
        }
        done();
      });
    });

    deadlineTimer = setTimeout(() => {
      if (settled) return;
      try { upstreamReq.destroy(new Error("Upstream router total deadline exceeded.")); } catch (_) {}
      if (!res.headersSent) {
        res.status(504).send("Customer router request timed out.");
      }
      done();
    }, effectiveDeadlineMs);
    if (typeof deadlineTimer.unref === "function") deadlineTimer.unref();

    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("Upstream router timed out."));
    });
    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.status(504).send("Unable to reach customer router: " + String(err?.message || "timeout").slice(0, 120));
      }
      done();
    });

    if (canHaveBody && bodyBuf && bodyBuf.length > 0) upstreamReq.write(bodyBuf);
    upstreamReq.end();
  });
}

function clearProxySessions() {
  sessions.clear();
}

module.exports = {
  PROXY_TTL_MS,
  PROXY_TOTAL_DEADLINE_MS,
  ALLOWED_PORTS,
  validateProxyTarget,
  buildUpstreamHeaders,
  createProxySession,
  getProxySession,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
  rewriteHtmlBody,
  proxyHttpRequest,
  clearProxySessions
};
