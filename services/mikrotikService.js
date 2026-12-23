const RouterOS = require("node-routeros");
const { RouterOSAPI } = RouterOS;
const deviceCredentials = require("./deviceCredentials");
const net = require("node:net");
const { normalizeMacAddress } = require("../utils/macAddress");
const HOTSPOT_SERVER_PROFILE_PROPERTIES = new Set([
  "name", "hotspot-address", "dns-name", "html-directory", "html-directory-override",
  "http-proxy", "smtp-server", "login-by", "mac-auth-password", "http-cookie-lifetime",
  "ssl-certificate", "split-user-domain", "trial-uptime", "trial-user-profile", "use-radius",
  "radius-default-domain", "radius-location-id", "radius-location-name", "radius-mac-format",
  "radius-accounting", "radius-interim-update", "nas-port-type", "rate-limit"
]);

// RouterOS can send "!empty" before its normal "!done" terminator when a
// query matches no rows. node-routeros treats it as an unknown sentence and
// throws from an EventEmitter callback, which can crash the process. Ignore
// only that intermediate sentence; let the normal "!done" resolve the query
// to [] and close the channel normally.
const RouterOSChannel = RouterOS.Channel;
if (RouterOSChannel?.prototype && !RouterOSChannel.prototype.__fazHandlesEmptyReply) {
  const originalProcessPacket = RouterOSChannel.prototype.processPacket;
  RouterOSChannel.prototype.processPacket = function(packet) {
    if (Array.isArray(packet) && packet[0] === "!empty") return;
    return originalProcessPacket.call(this, packet);
  };
  Object.defineProperty(RouterOSChannel.prototype, "__fazHandlesEmptyReply", {
    value: true,
    configurable: false,
    enumerable: false,
    writable: false
  });
}

const CONNECTION_TIMEOUT_MS = 10000;
const OPERATION_TIMEOUT_MS = 10000;
const DEFAULT_PORT = 8728;
const MAX_ROUTER_TIMEOUT_MS = 60000;
// Optional per-call RouterOS timeouts (e.g. the background router-status
// prober, which must survive a slow datacenter-to-router path). Callers
// that pass nothing keep the 10 s defaults, so existing behaviour is
// unchanged.
function resolveProbeTimeouts(options) {
  const operationTimeoutMs = Number.isFinite(Number(options?.operationTimeoutMs))
    ? Math.max(250, Math.min(Number(options.operationTimeoutMs), MAX_ROUTER_TIMEOUT_MS))
    : OPERATION_TIMEOUT_MS;
  const handshakeTimeoutMs = Number.isFinite(Number(options?.handshakeTimeoutMs))
    ? Math.max(250, Math.min(Number(options.handshakeTimeoutMs), MAX_ROUTER_TIMEOUT_MS))
    : CONNECTION_TIMEOUT_MS;
  return { operationTimeoutMs, handshakeTimeoutMs };
}

// IPv4 pool matching helpers: RouterOS ranges, CIDR and single IPs.
function ipv4ToInt(value){const p=String(value||'').trim().split('.');if(p.length!==4)return null;let n=0;for(const part of p){if(!/^\d{1,3}$/.test(part))return null;const x=Number(part);if(x<0||x>255)return null;n=n*256+x;}return n>>>0;}
function ipMatchesPoolRange(ip,range){const target=ipv4ToInt(ip);if(target===null)return false;const value=String(range||'').trim(),dash=value.indexOf('-');if(dash>=0){const a=ipv4ToInt(value.slice(0,dash).trim()),b=ipv4ToInt(value.slice(dash+1).trim());return a!==null&&b!==null&&a<=b&&target>=a&&target<=b;}const slash=value.indexOf('/');if(slash>=0){const base=ipv4ToInt(value.slice(0,slash).trim()),text=value.slice(slash+1).trim();if(base===null||!/^\d{1,2}$/.test(text))return false;const prefix=Number(text);if(prefix<0||prefix>32)return false;const mask=prefix===0?0:(0xffffffff<<(32-prefix))>>>0;return(target&mask)===(base&mask);}const single=ipv4ToInt(value);return single!==null&&single===target;}
function resolvePoolFromRanges(ip,pools){if(ipv4ToInt(ip)===null||!Array.isArray(pools))return null;for(const pool of pools){const ranges=String(pool?.ranges||'').split(',').map(x=>x.trim()).filter(Boolean);if(ranges.some(r=>ipMatchesPoolRange(ip,r)))return pool.name||null;}return null;}
function normalizeHotspotMac(value){const compact=String(value??'').trim().replace(/[:-]/g,'');return /^[0-9a-fA-F]{12}$/.test(compact)?compact.match(/.{2}/g).join(':').toUpperCase():'';}

// RouterOS PPP rate-limit syntax (simple + burst forms): digits with optional
// k/M/G suffix, optional /tx, and optional space-separated burst fields.
// Reject RouterOS command metacharacters before a profile write is attempted.
function normalizeFupRateLimit(value){
  const rate=String(value??'').trim().replace(/\s+/g,' ');
  if(!rate||rate.length>128||!/^[0-9A-Za-z.\/\s]+$/.test(rate)||!/\d/.test(rate))return '';
  return rate;
}

const endpointPolicy = require('./routerEndpointPolicy');

async function connectionSettings(host,port,user,password,ssl,servername) {
  const address = await endpointPolicy.dialHost(host);
  const name = servername || (address !== host ? host : null);
  return {host:address,port,user,password,use_ssl:endpointPolicy.transport(ssl,port),...(name ? {servername:name} : {})};
}

class MikroTikService {
  constructor(routerId = null) {
    this.routerId = routerId == null ? null : String(routerId);
    // One long-lived RouterOS session per Node.js process. Every operation is
    // serialized because a RouterOS API connection must not have overlapping
    // command/reply streams.
    this._connection = null;
    this._connectionKey = null;
    this._connectionPromise = null;
    this._connectionPromiseKey = null;
    this._operationQueue = Promise.resolve();
    this._configCache = null;
    this._configCacheUntil = 0;
    this._configCacheByTenant = new Map();
    this._ipPoolCache = null;

  }

  async _getConfig(override) {
    const tenantContext = require('./tenantContext');
    const tenantId = tenantContext.getCurrentTenantId();
    const supplied = override && typeof override === 'object' ? override : {};
    const hasOverride = Object.keys(supplied).length > 0;
    const tenantCached = !hasOverride ? this._configCacheByTenant.get(tenantId) : null;
    if (!hasOverride && tenantCached && !endpointPolicy.managed(tenantCached.config.host) && Date.now() < tenantCached.until) return { ...tenantCached.config };
    if (hasOverride) {
      const host = String(supplied.host ?? '').trim();
      const port = Number(supplied.port);
      const user = String(supplied.user ?? '').trim();
      const password = String(supplied.password ?? '');
      if (!host) throw new Error('MikroTik test configuration requires an explicit host.');
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MikroTik test configuration requires a valid API port.');
      if (!user) throw new Error('MikroTik test configuration requires an API username.');
      if (!password) throw new Error('MikroTik test configuration requires an API password.');
      return connectionSettings(host,port,user,password,supplied.use_ssl,supplied.servername);
    }
    const database = require('../db');
    const result = this.routerId
      ? await database.query("SELECT id,host,api_type,api_port,username,password_encrypted,is_active,use_ssl,vpn_client_id FROM router_devices WHERE id=$1 AND is_active=TRUE AND api_type='native_api' LIMIT 2", [this.routerId])
      : await database.query("SELECT id,host,api_type,api_port,username,password_encrypted,is_active,use_ssl,vpn_client_id FROM router_devices WHERE is_active=TRUE AND api_type='native_api' ORDER BY id ASC LIMIT 2");
    const rows = result.rows || [];
    if (rows.length !== 1) {
      const error = new Error(this.routerId
        ? 'Active native API router ' + this.routerId + ' was not found uniquely.'
        : rows.length === 0
          ? 'No active native API router is configured in router_devices.'
          : 'Multiple active native API routers exist. Supply an explicit router ID.');
      error.statusCode = rows.length > 1 ? 409 : 503;
      error.code = rows.length > 1 ? 'MULTIPLE_ACTIVE_ROUTERS' : 'ROUTER_NOT_CONFIGURED';
      throw error;
    }
    const router = rows[0];
    if (endpointPolicy.managed(router.host)) await endpointPolicy.verifySaved(router,tenantContext.requireTenantId(),database);
    const host = String(router.host || '').trim();
    const port = Number(router.api_port);
    const user = String(router.username || '').trim();
    const password = deviceCredentials.decrypt(router.password_encrypted);
    if (!host) throw new Error('router_devices host is not configured.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('router_devices API port is invalid.');
    if (!user) throw new Error('router_devices API username is not configured.');
    if (!password) throw new Error('router_devices API password is not configured.');
    const config = await connectionSettings(host,port,user,password,router.use_ssl);
    this._configCacheByTenant.set(tenantId, { config, until: Date.now() + 5000 });
    if (tenantId === 1) {
      this._configCache = config;
      this._configCacheUntil = Date.now() + 5000;
    }
    return { ...config };
  }

  invalidateConfigCache() {
    this._configCache = null;
    this._configCacheUntil = 0;
    this._configCacheByTenant.clear();
  }
  _createConnection(config) {
    const connection = new RouterOSAPI({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      ...(config.use_ssl ? { tls: { rejectUnauthorized: process.env.MIKROTIK_TLS_ALLOW_SELF_SIGNED === "true" ? false : true, ...(config.servername ? { servername: config.servername } : {}) } } : {}),
      // node-routeros currently coerces timeout: 0 to its 10s default.
      // _getPersistentConnection() disables the underlying socket timer directly
      // immediately after connect() creates the socket; operation deadlines are
      // still enforced independently by _executeWithTimeout().
      timeout: 0,
      keepalive: false
    });

    // Detailed lifecycle logging is intentional: distinguish remote/socket
    // errors from a close initiated by our own reset/reconnect path.
    if (typeof connection.on === "function") {
      connection.on("error", (error) => {
        const detail = error?.message || String(error || "unknown error");
        console.error("[MikroTik Connection Error]", {
          host: config.host, port: config.port, code: error?.code || null,
          message: detail, connected: Boolean(connection.connected),
          closeReason: connection.__fazCloseReason || null
        });
        if (this._connection === connection) {
          this._resetPersistentConnection(connection, "socket error: " + detail).catch(closeError => console.error("[MikroTik Connection] Socket cleanup failed", { message: closeError?.message || String(closeError) }));
        }
      });
      connection.on("close", () => {
        console.warn("[MikroTik Connection Close]", {
          host: config.host, port: config.port,
          connected: Boolean(connection.connected),
          reason: connection.__fazCloseReason || "remote close / socket ended"
        });
        this._stopHeartbeat(connection);
        if (this._connection === connection) {
          this._connection = null;
          this._connectionKey = null;
        }
      });
    }

    // Serialize writes even when a caller uses Promise.all() inside one operation.
    // The service-level queue below serializes complete operations as well.
    const originalWrite = connection.write.bind(connection);
    let writeQueue = Promise.resolve();
    connection.write = (...args) => {
      const run = writeQueue.then(() => originalWrite(...args));
      writeQueue = run.catch(() => {});
      return run;
    };
    return connection;
  }

  _isConnectionFailure(error) {
    const message = String(error && error.message || error || "").toLowerCase();
    const code = String(error && error.code || "").toUpperCase();
    return /timeout|timed out|socket|connection|not connected|closed|reset|broken pipe|econn|enetunreach|ehostunreach|epipe|hang up/.test(message) ||
      /^(ECONN|ENET|EHOST|EPIPE|ETIMEDOUT|ERR_SOCKET)/.test(code);
  }

  _stopHeartbeat(connection) {
    if (!connection) return;
    if (connection.__fazHeartbeatTimer) {
      clearInterval(connection.__fazHeartbeatTimer);
      connection.__fazHeartbeatTimer = null;
    }
  }

  _disableSocketInactivityTimeout(connection, phase = "connect") {
    // node-routeros does not expose the Socket publicly in its TypeScript API,
    // but the runtime connector stores it as connector.socket. The socket timer
    // is set synchronously inside connection.connect(), so it can be cleared
    // immediately without disabling our independent Promise.race deadlines.
    const socket = connection?.connector?.socket;
    if (!socket || typeof socket.setTimeout !== "function") {
      console.warn("[MikroTik Socket] Could not access underlying socket to disable inactivity timeout", {
        phase, host: connection?.host || null
      });
      return false;
    }
    socket.setTimeout(0);
    if (typeof socket.setKeepAlive === "function") socket.setKeepAlive(true);
    console.log("[MikroTik Socket] inactivity timeout disabled", {
      phase, host: connection.host, port: connection.port
    });
    return true;
  }

  _startHeartbeat(connection) {
    this._stopHeartbeat(connection);
    connection.__fazHeartbeatTimer = setInterval(async () => {
      // Heartbeats join the same operation queue as application requests, so
      // they cannot interleave with a multi-command billing/customer operation.
      const heartbeat = this._operationQueue.then(async () => {
        if (this._connection !== connection || !connection.connected) return;
        try {
          await this._executeWithTimeout(
            connection.write("/system/identity/print"),
            OPERATION_TIMEOUT_MS,
            "persistent connection heartbeat"
          );
          console.debug("[MikroTik Heartbeat] ok", {
            host: connection.host, port: connection.port, at: new Date().toISOString()
          });
        } catch (error) {
          console.warn("[MikroTik Heartbeat] failed", {
            host: connection.host, port: connection.port,
            message: error?.message || String(error), code: error?.code || null
          });
          if (this._connection === connection && this._isConnectionFailure(error)) {
            this._resetPersistentConnection(connection, "heartbeat failed: " + (error?.message || error)).catch(closeError => console.error("[MikroTik Heartbeat] Socket cleanup failed", { message: closeError?.message || String(closeError) }));
          }
        }
      });
      this._operationQueue = heartbeat.catch(() => {});
      await heartbeat;
    }, 30000);
    if (typeof connection.__fazHeartbeatTimer.unref === "function") {
      connection.__fazHeartbeatTimer.unref();
    }
  }

  async _resetPersistentConnection(connection, reason = 'explicit reset / reconnect') {
    if (!connection) return;
    connection.__fazCloseReason = reason;
    this._stopHeartbeat(connection);
    if (this._connection === connection) {
      this._connection = null;
      this._connectionKey = null;
    }
    // A half-open transport may never acknowledge RouterOS logout.
    // Detach first, then tear down only this generation of the socket.
    const socket = connection.connector?.socket;
    if (socket && !socket.destroyed && typeof socket.destroy === 'function') socket.destroy();
    await this._safeClose(connection);
  }

  async _getPersistentConnection(config, handshakeTimeoutMs = CONNECTION_TIMEOUT_MS) {
    if (this._probeRetired) throw new Error('Probe client retired');
    const key = JSON.stringify({ host: config.host, port: config.port, user: config.user, password: config.password, use_ssl: Boolean(config.use_ssl) });
    if (this._connectionPromise) {
      if (this._connectionPromiseKey === key) return this._connectionPromise;
      await this._connectionPromise;
      return this._getPersistentConnection(config, handshakeTimeoutMs);
    }
    if (this._connection && this._connectionKey === key && this._connection.connected) return this._connection;
    if (this._connection) {
      await this._resetPersistentConnection(this._connection,
        this._connectionKey !== key ? 'router configuration changed' : 'persistent connection is no longer connected');
    }
    const connectPromise = (async () => {
      const connection = this._createConnection(config);
      this._connection = connection;
      this._connectionKey = key;
      try {
        const connect = connection.connect();
        this._disableSocketInactivityTimeout(connection, 'initial connect');
        await this._executeWithTimeout(connect, Math.min(Number(handshakeTimeoutMs) || CONNECTION_TIMEOUT_MS, MAX_ROUTER_TIMEOUT_MS), 'MikroTik connection handshake');
        if (this._probeRetired || this._connection !== connection) throw new Error('Connection closed during handshake');
        this._disableSocketInactivityTimeout(connection, 'after handshake');
        this._startHeartbeat(connection);
        console.log('[MikroTik Connection] persistent session established', {
          host: config.host, port: config.port, keepalive: '30s API heartbeat'
        });
        return connection;
      } catch (error) {
        try {
          await this._resetPersistentConnection(connection, 'connect/handshake failed: ' + (error?.message || error));
        } catch (closeError) {
          console.error('[MikroTik Connection] Failed to close socket after handshake failure', {
            host: config.host, port: config.port, message: closeError?.message || String(closeError)
          });
        }
        throw error;
      }
    })();
    this._connectionPromise = connectPromise;
    this._connectionPromiseKey = key;
    try {
      return await connectPromise;
    } finally {
      if (this._connectionPromise === connectPromise) {
        this._connectionPromise = null;
        this._connectionPromiseKey = null;
      }
    }
  }

  async _withConnection(operationName, operation, configOverride, operationTimeoutMs = OPERATION_TIMEOUT_MS, handshakeTimeoutMs = CONNECTION_TIMEOUT_MS) {
    const execute = async () => {
      let connection = null;
      try {
        // A short config cache avoids a PostgreSQL settings lookup for every
        // RouterOS command. Configuration changes are picked up within 5s.
        const config = await this._executeWithTimeout(
          this._getConfig(configOverride),
          CONNECTION_TIMEOUT_MS,
          "MikroTik configuration lookup"
        );
        connection = await this._getPersistentConnection(config, handshakeTimeoutMs);
        return await this._executeWithTimeout(
          Promise.resolve().then(() => operation(connection)),
          operationTimeoutMs,
          operationName
        );
      } catch (error) {
        if (connection && this._isConnectionFailure(error)) {
          // Discard a timed-out/uncertain socket so the next queued request
          // performs a fresh handshake rather than reusing a poisoned session.
          try {
            await this._resetPersistentConnection(connection, "operation failed: " + (error?.message || error));
          } catch (closeError) {
            console.error("[MikroTik Connection] Operation socket cleanup failed", {
              routerId: this.routerId,
              operationName,
              message: closeError?.message || String(closeError)
            });
          }
        }
        const details=this._extractRouterError(error);
        const wrapped=new Error(details.message);
        wrapped.cause=error;
        wrapped.category=details.category;
        wrapped.code=error&&error.code?error.code:"MIKROTIK_ERROR";
        wrapped.operation=operationName;
        throw wrapped;
      }
    };

    // Promise-chain queue is process-safe in Node's single event loop. Each
    // complete operation owns the connection until its RouterOS commands finish.
    const result = this._operationQueue.then(execute, execute);
    this._operationQueue = result.catch(() => {});
    return result;
  }
  async _executeWithTimeout(promise, ms = OPERATION_TIMEOUT_MS, operationName = "MikroTik call") {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("MikroTik socket timeout: " + operationName)), ms);
        })
      ]);
    } catch (error) {
      console.warn("[MikroTik Warning]: Call timed out or failed:", error.message);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async _safeClose(connection) {
    if (!connection) return;
    let closeResult;
    if (typeof connection.close === 'function') closeResult = connection.close();
    else if (typeof connection.disconnect === 'function') closeResult = connection.disconnect();
    else if (typeof connection.destroy === 'function') closeResult = connection.destroy();
    else if (connection.connector?.socket && typeof connection.connector.socket.destroy === 'function') {
      connection.connector.socket.destroy();
      return;
    } else throw new TypeError('RouterOS connection does not expose a supported close operation.');
    if (closeResult && typeof closeResult.then === 'function') {
      await this._executeWithTimeout(closeResult, 1500, 'closing persistent session');
    }
  }

  _firstRow(rows, operationName) { if (!Array.isArray(rows) || rows.length === 0) throw new Error("MikroTik " + operationName + " returned no data."); return rows[0]; }
  _number(value, fallback = 0) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : fallback; }
  _bool(value) { return String(value || "false").toLowerCase() === "true"; }
  _str(value) { return value === undefined || value === null ? "" : String(value); }
  _isSystemProfileName(value) {
    const name=this._str(value).trim().toLowerCase();
    return !name || name.includes("default") || name === "vpn" ||
      /^(?:template|internal|system)(?:[-_\s].*)?$/.test(name) ||
      /^(?:default|default-encryption|vpn)(?:[-_\s].*)?$/.test(name);
  }
  _writeParams(values) { return Object.entries(values).filter(([, value]) => value !== undefined && value !== null && String(value) !== "").map(([key, value]) => "=" + key + "=" + value); }

  async testConnection(configOverride, timeoutOptions) {
    const requestedTimeout=Number(configOverride?.timeout);
    const timeoutMs=configOverride&&Number.isFinite(requestedTimeout)
      ? Math.max(500,Math.min(requestedTimeout,30000))
      : OPERATION_TIMEOUT_MS;
    // An explicit timeoutOptions override (background prober) may ask for a
    // longer handshake/operation than the 10 s defaults; anything else keeps
    // the historical split (60% handshake / 40% operation of timeoutMs).
    const handshakeTimeoutMs=Number.isFinite(Number(timeoutOptions?.handshakeTimeoutMs))
      ? Math.max(250,Math.min(Number(timeoutOptions.handshakeTimeoutMs),MAX_ROUTER_TIMEOUT_MS))
      : configOverride?Math.max(250,Math.floor(timeoutMs*0.6)):CONNECTION_TIMEOUT_MS;
    const operationTimeoutMs=Number.isFinite(Number(timeoutOptions?.operationTimeoutMs))
      ? Math.max(250,Math.min(Number(timeoutOptions.operationTimeoutMs),MAX_ROUTER_TIMEOUT_MS))
      : configOverride?Math.max(250,timeoutMs-handshakeTimeoutMs):OPERATION_TIMEOUT_MS;
    return this._withConnection("connection test", async (connection) => {
      const identity = this._firstRow(await connection.write("/system/identity/print"), "identity query");
      const resources = this._firstRow(await connection.write("/system/resource/print"), "resource query");
      return {
        routerName: this._str(identity.name) || "Unknown Router",
        version: this._str(resources.version) || "Unknown",
        model: this._str(resources["board-name"]) || this._str(resources.platform) || "RouterOS device",
        boardName: this._str(resources["board-name"]) || this._str(resources.platform) || "RouterOS device",
        uptime: this._str(resources.uptime) || "unknown"
      };
    }, configOverride, operationTimeoutMs, handshakeTimeoutMs);
  }
  async getSystemResources(options) { const timeouts=resolveProbeTimeouts(options); return this._withConnection("resource query", async (connection) => { const resource = this._firstRow(await connection.write("/system/resource/print"), "resource query"); const totalMemoryBytes = this._number(resource["total-memory"]); const freeMemoryBytes = this._number(resource["free-memory"]); const totalHddBytes = this._number(resource["total-hdd-space"]); const freeHddBytes = this._number(resource["free-hdd-space"]); return { cpuLoad: this._number(resource["cpu-load"]), cpuCount: this._number(resource["cpu-count"]), cpuFrequencyMHz: this._number(resource["cpu-frequency"]), cpu: this._str(resource.cpu) || "Unknown", architectureName: this._str(resource["architecture-name"]) || "Unknown", boardName: this._str(resource["board-name"]) || "Unknown", platform: this._str(resource.platform) || "Unknown", version: this._str(resource.version) || "Unknown", buildTime: this._str(resource["build-time"]) || "Unknown", factorySoftware: this._str(resource["factory-software"]) || "Unknown", freeMemoryMb: Number((freeMemoryBytes / 1024 / 1024).toFixed(2)), totalMemoryMb: Number((totalMemoryBytes / 1024 / 1024).toFixed(2)), memoryUsedMb: Number((Math.max(0, totalMemoryBytes - freeMemoryBytes) / 1024 / 1024).toFixed(2)), memoryUsagePercent: totalMemoryBytes > 0 ? Number((((totalMemoryBytes - freeMemoryBytes) / totalMemoryBytes) * 100).toFixed(1)) : 0, freeHddMb: Number((freeHddBytes / 1024 / 1024).toFixed(2)), totalHddMb: Number((totalHddBytes / 1024 / 1024).toFixed(2)), hddUsagePercent: totalHddBytes > 0 ? Number((((totalHddBytes - freeHddBytes) / totalHddBytes) * 100).toFixed(1)) : 0, writeSectsSinceReboot: this._number(resource["write-sect-since-reboot"]), writeSectsTotal: this._number(resource["write-sect-total"]), badBlocks: this._str(resource["bad-blocks"]) || "0%", uptime: this._str(resource.uptime) || "unknown" }; }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs); }
  async getInterfaces(options) {
    const timeouts=resolveProbeTimeouts(options);
    return this._withConnection("interface query", async (connection) => {
      const rows = await connection.write("/interface/print");
      return (Array.isArray(rows) ? rows : [])
        .map((item) => ({
          name: this._str(item.name),
          type: this._str(item.type) || "unknown",
          running: this._bool(item.running),
          disabled: this._bool(item.disabled),
          comment: this._str(item.comment)
        }))
        .filter((item) => item.name);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async getBridgeHosts() {
    return this._withConnection("bridge host discovery", async (connection) => {
      const rows = await connection.write("/interface/bridge/host/print");
      return (Array.isArray(rows) ? rows : []).map((item) => ({
        macAddress: this._str(item["mac-address"]),
        interface: this._str(item["on-interface"]),
        bridge: this._str(item.bridge),
        vlanId: this._str(item.vid),
        dynamic: this._bool(item.dynamic),
        local: this._bool(item.local),
        external: this._bool(item.external)
      })).filter((item) => item.macAddress && !item.local);
    });
  }

  async getHotspotHosts() {
    return this._withConnection("Hotspot host discovery", async (connection) => {
      const rows = await connection.write("/ip/hotspot/host/print");
      return (Array.isArray(rows) ? rows : []).map((item) => ({
        macAddress: this._str(item["mac-address"]),
        address: this._str(item.address),
        authorized: this._bool(item.authorized),
        bypassed: this._bool(item.bypassed),
        idleTime: this._str(item["idle-time"])
      })).filter((item) => item.macAddress);
    });
  }

  // C2: is this device actually on the network right now? True when the
  // MAC appears in the bridge hosts, the Hotspot hosts, or an active
  // Hotspot session. Fail-closed: if any source errors, throw (the
  // caller turns it into a retryable 503) instead of guessing "absent".
  async isDeviceOnNetwork(macAddressValue) {
    const mac = normalizeHotspotMac(macAddressValue || "");
    if (!mac) return false;
    const needle = mac.toUpperCase();
    const checks = await Promise.allSettled([
      this.getBridgeHosts(),
      this.getHotspotHosts(),
      this.getActiveHotspotSessions()
    ]);
    for (const check of checks) {
      if (check.status !== "fulfilled") continue;
      for (const item of Array.isArray(check.value) ? check.value : []) {
        const found = String(item.macAddress || item.mac || "").toUpperCase();
        if (found === needle) return true;
      }
    }
    const failed = checks.find((check) => check.status === "rejected");
    if (failed) throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason || "MikroTik device check failed."));
    return false;
  }

  async getInterfaceTraffic(interfaceName, options) {
    const name = String(interfaceName || "").trim();
    if (!name || name.length > 100 || /[\r\n\0]/.test(name)) {
      throw new Error("MikroTik traffic query failed: a valid interface name is required.");
    }

    const timeouts=resolveProbeTimeouts(options);
    return this._withConnection("traffic query for " + name, async (connection) => {
      const rows = await connection.write("/interface/monitor-traffic", [
        "=interface=" + name,
        "=once="
      ]);
      const traffic = Array.isArray(rows) ? rows[0] : rows;
      if (!traffic || typeof traffic !== "object") {
        throw new Error("MikroTik traffic query returned no monitor-traffic row.");
      }

      const parseRate = (value, field) => {
        if (value === undefined || value === null || String(value).trim() === "") {
          throw new Error("MikroTik monitor-traffic response is missing " + field + ".");
        }
        if (typeof value === "number") {
          if (!Number.isFinite(value) || value < 0) throw new Error("Invalid MikroTik rate for " + field + ".");
          return value;
        }

        const text = String(value).trim().replace(/,/g, "");
        const numeric = Number(text);
        if (Number.isFinite(numeric)) {
          if (numeric < 0) throw new Error("Invalid MikroTik rate for " + field + ".");
          return numeric;
        }

        const match = text.match(/^(\d+(?:\.\d+)?)\s*([kmg]?)\s*(?:bits?|b)?(?:\/s|ps)?$/i);
        if (!match) throw new Error("Unrecognized MikroTik rate format for " + field + ": " + text);
        const multiplier = { "": 1, k: 1e3, m: 1e6, g: 1e9 }[match[2].toLowerCase()];
        const parsed = Number(match[1]) * multiplier;
        if (!Number.isFinite(parsed) || parsed < 0) throw new Error("Invalid MikroTik rate for " + field + ".");
        return parsed;
      };

      const rxValue = traffic["rx-bits-per-second"] ?? traffic.rxBitsPerSecond ?? traffic["rx-bps"] ?? traffic["rx-rate"];
      const txValue = traffic["tx-bits-per-second"] ?? traffic.txBitsPerSecond ?? traffic["tx-bps"] ?? traffic["tx-rate"];
      const rxBitsPerSecond = parseRate(rxValue, "rx-bits-per-second");
      const txBitsPerSecond = parseRate(txValue, "tx-bits-per-second");

      return {
        interface: name,
        rxBitsPerSecond,
        txBitsPerSecond,
        rxBps: rxBitsPerSecond,
        txBps: txBitsPerSecond,
        rxMbps: Number((rxBitsPerSecond / 1000000).toFixed(3)),
        txMbps: Number((txBitsPerSecond / 1000000).toFixed(3)),
        rxKbps: Number((rxBitsPerSecond / 1000).toFixed(1)),
        txKbps: Number((txBitsPerSecond / 1000).toFixed(1)),
        timestamp: new Date().toISOString()
      };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  // Match a PPPoE customer's dynamic RouterOS interface safely:
  // 1) Exact match against session.interface, <pppoe-name>, or name.
  // 2) RouterOS 7 suffixed dynamic interface (<pppoe-name-1>, <pppoe-name-2>,
  //    etc.) created when a user reconnects before the prior interface finishes
  //    tearing down. Anchored with `-<digits>>` so username "1001" can NEVER
  //    match "<pppoe-10010>" or "<pppoe-10010-1>".
  _findPppoeInterfaceRow(name, sessionInterface, interfaceRows, interfaceByName = null) {
    const cleanName = this._str(name);
    if (!cleanName) return null;
    const candidates = [this._str(sessionInterface), "<pppoe-" + cleanName + ">", cleanName].filter(Boolean);
    if (interfaceByName) {
      const exact = candidates.map((c) => interfaceByName.get(c.toLowerCase())).find(Boolean);
      if (exact) return exact;
    } else {
      const exact = candidates.map((c) => interfaceRows.find((row) => this._str(row.name).toLowerCase() === c.toLowerCase())).find(Boolean);
      if (exact) return exact;
    }
    const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const suffixRe = new RegExp("^<pppoe-" + escaped + "-(\\d+)>$", "i");
    let best = null;
    let bestRunning = false;
    let bestNum = -1;
    for (const row of interfaceRows) {
      const rowName = this._str(row.name);
      const m = rowName.match(suffixRe);
      if (!m) continue;
      const type = this._str(row.type).toLowerCase();
      if (type && type !== "pppoe-in") continue;
      const running = this._bool(row.running);
      const num = Number(m[1]) || 0;
      if (!best || (running && !bestRunning) || (running === bestRunning && num > bestNum)) {
        best = row;
        bestRunning = running;
        bestNum = num;
      }
    }
    return best;
  }

  async getPppoeLiveTraffic(username) {
    const name=String(username||"").trim();
    if(!name||name.length>100)throw new Error("A valid PPPoE username is required.");
    return this._withConnection("live PPPoE traffic for "+name,async(connection)=>{
      const sessions=await connection.write("/ppp/active/print");
      const session=(Array.isArray(sessions)?sessions:[]).find(item=>this._str(item.name).toLowerCase()===name.toLowerCase()&&this._str(item.service).toLowerCase()==="pppoe");
      if(!session)return {online:false,username:name,interface:"",download:"0 bps",upload:"0 bps",rxBitsPerSecond:0,txBitsPerSecond:0,bytesIn:0,bytesOut:0,uptime:"",ip:"",mac:"",timestamp:new Date().toISOString()};
      const interfaces=await connection.write("/interface/print");
      const interfaceRows=Array.isArray(interfaces)?interfaces:[];
      const iface=this._findPppoeInterfaceRow(name,session.interface,interfaceRows);
      let rxBitsPerSecond=0,txBitsPerSecond=0,interfaceName=this._str(iface?.name);
      if(interfaceName){
        try{
          const rows=await connection.write("/interface/monitor-traffic",["=interface="+interfaceName,"=once="]);
          const traffic=this._firstRow(rows,"live PPPoE traffic");
          rxBitsPerSecond=this._number(traffic["rx-bits-per-second"]);
          txBitsPerSecond=this._number(traffic["tx-bits-per-second"]);
        }catch(error){console.warn("[MikroTik live traffic] monitor-traffic unavailable for "+interfaceName+": "+error.message);}
      }
      const rate=value=>value>=1000000?(value/1000000).toFixed(2)+" Mbps":value>=1000?(value/1000).toFixed(1)+" Kbps":Math.round(value)+" bps";
      if(!iface)return {online:true,username:name,interface:"",download:rate(txBitsPerSecond),upload:rate(rxBitsPerSecond),rxBitsPerSecond,txBitsPerSecond,bytesIn:null,bytesOut:null,bytesAvailable:false,downloadBytes:null,uploadBytes:null,uptime:this._str(session.uptime),ip:this._str(session.address),mac:this._str(session["caller-id"]),sessionId:this._str(session[".id"]),timestamp:new Date().toISOString()};
      return {online:true,username:name,interface:interfaceName,download:rate(txBitsPerSecond),upload:rate(rxBitsPerSecond),rxBitsPerSecond,txBitsPerSecond,bytesIn:this._number(iface["rx-byte"]),bytesOut:this._number(iface["tx-byte"]),bytesAvailable:true,downloadBytes:this._number(iface["tx-byte"]),uploadBytes:this._number(iface["rx-byte"]),uptime:this._str(session.uptime),ip:this._str(session.address),mac:this._str(session["caller-id"]),sessionId:this._str(session[".id"]),timestamp:new Date().toISOString()};
    });
  }

  // Bulk version of getPppoeLiveTraffic for the usage collector: ONE
  // connection, /ppp/active/print once + /interface/print once, instead of
  // both full prints (plus monitor-traffic) per customer every 5 minutes.
  // Returns a Map keyed by lowercase username. Interface matching uses
  // _findPppoeInterfaceRow (exact match first, then RouterOS suffixed
  // <pppoe-name-N> pppoe-in fallback); a missing interface row yields null
  // bytes, never 0.
  async getPppoeUsageSnapshot() {
    return this._withConnection("bulk PPPoE usage snapshot", async (connection) => {
      const sessions = await connection.write("/ppp/active/print");
      const interfaces = await connection.write("/interface/print");
      const interfaceRows = Array.isArray(interfaces) ? interfaces : [];
      const interfaceByName = new Map();
      for (const row of interfaceRows) {
        const key = this._str(row.name).toLowerCase();
        if (key && !interfaceByName.has(key)) interfaceByName.set(key, row);
      }
      const snapshot = new Map();
      for (const session of Array.isArray(sessions) ? sessions : []) {
        if (this._str(session.service).toLowerCase() !== "pppoe") continue;
        const name = this._str(session.name);
        const key = name.toLowerCase();
        if (!key || snapshot.has(key)) continue;
        const iface = this._findPppoeInterfaceRow(name, session.interface, interfaceRows, interfaceByName);
        snapshot.set(key, {
          online: true,
          username: name,
          interface: iface ? this._str(iface.name) : "",
          downloadBytes: iface ? this._number(iface["tx-byte"]) : null,
          uploadBytes: iface ? this._number(iface["rx-byte"]) : null,
          bytesOut: iface ? this._number(iface["tx-byte"]) : null,
          bytesIn: iface ? this._number(iface["rx-byte"]) : null,
          bytesAvailable: Boolean(iface),
          uptime: this._str(session.uptime),
          ip: this._str(session.address),
          mac: this._str(session["caller-id"]),
          sessionId: this._str(session[".id"]),
          timestamp: new Date().toISOString()
        });
      }
      return snapshot;
    });
  }

  async fetchExistingProfiles(options) {
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("PPPoE profile sync", async (connection) => {
      const rows = await connection.write("/ppp/profile/print");
      return (Array.isArray(rows) ? rows : []).map((item) => {
        const rateLimit=this._str(item["rate-limit"]);
        const localAddress=this._str(item["local-address"]);
        const remoteAddress=this._str(item["remote-address"]);
        const dnsServer=this._str(item["dns-server"]);
        const changeTcpMss=this._str(item["change-tcp-mss"]) || "default";
        return {
          id:this._str(item[".id"]),
          name:this._str(item.name),
          rateLimit,
          "rate-limit":rateLimit,
          localAddress,
          "local-address":localAddress,
          remoteAddress,
          "remote-address":remoteAddress,
          dnsServer,
          "dns-server":dnsServer,
          sessionTimeout:this._str(item["session-timeout"]),
          idleTimeout:this._str(item["idle-timeout"]),
          onlyOne:this._bool(item["only-one"]),
          changeTcpMss,
          "change-tcp-mss":changeTcpMss,
          insertQueueBefore:this._str(item["insert-queue-before"]),
          "insert-queue-before":this._str(item["insert-queue-before"]),
          comment:this._str(item.comment),
          raw:item
        };
      }).filter((item) => item.name && !this._isSystemProfileName(item.name));
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  // Live PPPoE servers for the POP editor dropdown. Read-only; the caller
  // treats any failure as "router data unavailable" and leaves the fields
  // free-text/nullable so a shared server still works.
  async getPppoeServers(options) {
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("PPPoE server list", async (connection) => {
      const rows = await connection.write("/interface/pppoe-server/server/print");
      return (Array.isArray(rows) ? rows : []).map((item) => ({
        id: this._str(item[".id"]),
        serviceName: this._str(item["service-name"] || item.name),
        interface: this._str(item.interface),
        defaultProfile: this._str(item["default-profile"] || "default"),
        oneSessionPerHost: this._bool(item["one-session-per-host"]),
        maxMtu: this._str(item["max-mtu"]),
        maxMru: this._str(item["max-mru"]),
        keepaliveTimeout: this._str(item["keepalive-timeout"]),
        authentication: this._str(item.authentication),
        comment: this._str(item.comment),
        disabled: this._bool(item.disabled)
      })).filter((item) => item.serviceName);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async getPppoeSecret(username, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(username).trim();
    if(!name) return null;
    return this._withConnection("PPPoE secret lookup",async(connection)=>{
      const rows=await connection.write("/ppp/secret/print",["?name="+name]);
      const match=(Array.isArray(rows)?rows:[]).find(item=>this._str(item.name).trim().toLowerCase()===name.toLowerCase());
      if(!match) return null;
      return {
        id:this._str(match[".id"]),
        name:this._str(match.name),
        password:this._str(match.password),
        profile:this._str(match.profile),
        service:this._str(match.service)||"pppoe",
        disabled:this._bool(match.disabled),
        comment:this._str(match.comment),
        callerId:this._str(match["caller-id"]),
        localAddress:this._str(match["local-address"]),
        remoteAddress:this._str(match["remote-address"]),
        raw:match
      };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async syncPanelCustomerSecrets(customers, options) {
    const timeouts=resolveProbeTimeouts(options);
    if (!Array.isArray(customers)) throw new Error("Customer list must be an array.");

    // Snapshot RouterOS state first. Each write below uses the service queue
    // independently so a dropped API socket can be reopened for the next user.
    const [rows, profileRows] = await this._withConnection(
      "bulk panel-to-MikroTik PPPoE sync snapshot",
      async connection => Promise.all([
        connection.write("/ppp/secret/print"),
        connection.write("/ppp/profile/print")
      ]),
      undefined,
      Math.max(20000, timeouts.operationTimeoutMs),
      timeouts.handshakeTimeoutMs
    );
    const allSecrets = new Map((Array.isArray(rows) ? rows : [])
      .map(item => [this._str(item.name).trim().toLowerCase(), item]));
    const secrets = new Map((Array.isArray(rows) ? rows : [])
      .filter(item => {
        const service = this._str(item.service).trim().toLowerCase() || "any";
        return ["pppoe", "any"].includes(service);
      })
      .map(item => [this._str(item.name).trim().toLowerCase(), item]));
    const profiles = new Set((Array.isArray(profileRows) ? profileRows : [])
      .map(item => this._str(item.name).trim().toLowerCase())
      .filter(Boolean));
    const results = [];
    let updated = 0, created = 0, skipped = 0, failed = 0;

    const runRouterCommand = (operationName, command) => this._withConnection(
      operationName,
      connection => connection.write(command),
      undefined,
      timeouts.operationTimeoutMs,
      timeouts.handshakeTimeoutMs
    );
    const isPppoeSecret = item => ["pppoe", "any"].includes(
      this._str(item?.service).trim().toLowerCase() || "any"
    );

    for (const customer of customers) {
      const username = this._str(customer && customer.username).trim();
      const usernameKey = username.toLowerCase();
      if (!username) { skipped++; results.push({username,status:"skipped",reason:"Missing username."}); continue; }

      let secret = secrets.get(usernameKey);
      const conflictingSecret = allSecrets.get(usernameKey);
      const callerIdForMatch = this._str(customer.callerId || customer.caller_id || customer.macAddress || customer.mac_address).trim().toLowerCase();
      // A customer may have had their PPPoE username changed or the RouterOS
      // secret may be missing under the panel username. Match by saved MAC only
      // when the match is unique and the secret can serve PPPoE.
      if (!secret && !conflictingSecret && callerIdForMatch) {
        const macMatches = [...secrets.values()].filter(item =>
          this._str(item["caller-id"]).trim().toLowerCase() === callerIdForMatch
        );
        if (macMatches.length === 1) secret = macMatches[0];
        else if (macMatches.length > 1) {
          failed++;
          results.push({username,status:"failed",reason:"Caller ID matches multiple MikroTik PPPoE secrets; no RouterOS change was made."});
          continue;
        }
      }

      const password = this._str(customer.password || this._str(secret?.password)).trim();
      const profile = this._str(customer.profile || this._str(secret?.profile)).trim();
      if (!secret && conflictingSecret) {
        failed++;
        results.push({username,status:"failed",reason:"A MikroTik secret with this username exists for a non-PPPoE service; it was not changed."});
        continue;
      }
      if (!password) {
        failed++;
        results.push({username,status:"failed",reason:secret ? "Panel password is empty and RouterOS password could not be read." : "Cannot create the missing PPPoE secret because the Billing Panel password is empty."});
        continue;
      }
      if (!profile) {
        failed++;
        results.push({username,status:"failed",reason:"A PPP profile is required; no RouterOS change was made."});
        continue;
      }
      if (!profiles.has(profile.toLowerCase())) {
        failed++;
        results.push({username,status:"failed",reason:'MikroTik PPP profile "' + profile + '" does not exist; no RouterOS change was made.'});
        continue;
      }

      const expiryDate = this._str(customer.expiryDate || customer.expiry_date || customer.expirationDate || customer.expiration_date).trim();
      const expiryFromComment = this._str(customer.comment).match(/EXP:\s*(\d{4}-\d{2}-\d{2})/i)?.[1] || "";
      const canonicalComment = /^\d{4}-\d{2}-\d{2}$/.test(expiryDate)
        ? "EXP: " + expiryDate
        : expiryFromComment ? "EXP: " + expiryFromComment : "";
      const callerId = this._str(customer.callerId || customer.caller_id || customer.macAddress || customer.mac_address).trim();
      const rawStaticIp = this._str(customer.staticIp || customer.static_ip || customer.remoteAddress || customer.remote_address).trim();
      const staticIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(rawStaticIp) ? rawStaticIp : "";
      const paramsForSecret = current => this._writeParams({
        ...(current && this._str(current.name).trim() !== username ? {name: username} : {}),
        password,
        profile,
        ...(staticIp ? {"remote-address": staticIp} : {}),
        "caller-id": callerId || undefined,
        comment: canonicalComment,
        disabled: customer.disabled ? "yes" : "no"
      });
      const addCommand = ["/ppp/secret/add", ...this._writeParams({
        name: username, password, service: "pppoe", profile,
        ...(staticIp ? {"remote-address": staticIp} : {}),
        "caller-id": callerId || undefined, comment: canonicalComment,
        disabled: customer.disabled ? "yes" : "no"
      })];
      const setCommand = item => ["/ppp/secret/set", "=.id=" + item[".id"], ...paramsForSecret(item)];

      try {
        const wasExisting = Boolean(secret && secret[".id"]);
        if (wasExisting) {
          await runRouterCommand("update PPPoE secret " + username, setCommand(secret));
          updated++;
          results.push({username,status:"updated",profile,disabled:Boolean(customer.disabled)});
        } else {
          await runRouterCommand("create PPPoE secret " + username, addCommand);
          created++;
          results.push({username,status:"created",profile,disabled:Boolean(customer.disabled)});
        }
      } catch (error) {
        // A lost acknowledgement can happen after RouterOS has already applied
        // a write. Reconnect and inspect the live secret table before retrying,
        // so the retry is idempotent and cannot create a duplicate user.
        if (!this._isConnectionFailure(error)) {
          failed++;
          results.push({username,status:"failed",reason:error?.message||"RouterOS update failed."});
          continue;
        }
        try {
          const refreshedRows = await runRouterCommand("verify PPPoE secret after reconnect " + username, "/ppp/secret/print");
          const refreshed = Array.isArray(refreshedRows) ? refreshedRows : [];
          let current = refreshed.find(item => this._str(item.name).trim().toLowerCase() === usernameKey && isPppoeSecret(item));
          if (!current && callerIdForMatch) {
            const matches = refreshed.filter(item => isPppoeSecret(item) && this._str(item["caller-id"]).trim().toLowerCase() === callerIdForMatch);
            if (matches.length === 1) current = matches[0];
            else if (matches.length > 1) throw new Error("Caller ID matches multiple PPPoE secrets after reconnect; no retry was made.");
          }
          if (current && !current[".id"]) throw new Error("RouterOS did not return an ID for the existing PPPoE secret.");
          if (current) {
            await runRouterCommand("reconcile PPPoE secret " + username, setCommand(current));
            if (secret) updated++; else created++;
            secrets.set(usernameKey, {...current,name:username});
            allSecrets.set(usernameKey, {...current,name:username});
            results.push({username,status:secret?"updated":"created",profile,disabled:Boolean(customer.disabled),recoveredAfterReconnect:true});
          } else {
            await runRouterCommand("retry create PPPoE secret " + username, addCommand);
            created++;
            results.push({username,status:"created",profile,disabled:Boolean(customer.disabled),recoveredAfterReconnect:true});
          }
        } catch (recoveryError) {
          failed++;
          results.push({
            username,status:"failed",
            reason:"RouterOS connection failed and the account could not be confirmed after reconnect: " +
              String(recoveryError?.message || recoveryError || error?.message || "unknown API error").slice(0, 220)
          });
        }
      }
    }
    return {total:customers.length,updated,created,skipped,failed,results};
  }
  async syncPppoeExpiryComments(customers, options) {
    const timeouts=resolveProbeTimeouts(options);
    if (!Array.isArray(customers)) throw new Error("Customer list must be an array.");
    return this._withConnection("bulk PPPoE expiry comment sync", async (connection) => {
      const rows = await connection.write("/ppp/secret/print");
      const secrets = new Map((Array.isArray(rows) ? rows : [])
        .filter(item => ["pppoe", "any"].includes(this._str(item.service).trim().toLowerCase() || "any"))
        .map(item => [this._str(item.name).trim().toLowerCase(), item]));
      const results = []; let updated = 0, skipped = 0, failed = 0;
      for (const customer of customers) {
        const username = this._str(customer && customer.username).trim();
        const expiryDate = this._str(customer && customer.expiryDate).trim();
        if (!username || !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) { skipped++; results.push({username,status:"skipped",reason:"Missing username or invalid ISO expiry date."}); continue; }
        const secret = secrets.get(username.toLowerCase());
        if (!secret || !secret[".id"]) { skipped++; results.push({username,status:"skipped",reason:"PPPoE secret not found on MikroTik."}); continue; }
        try {
          const comment = "EXP: " + expiryDate;
          await connection.write("/ppp/secret/set", ["=.id=" + secret[".id"], "=comment=" + comment]);
          updated++;
          results.push({username,status:"updated",comment});
        } catch(error) {
          failed++;
          results.push({username,status:"failed",reason:error && error.message ? error.message : "RouterOS update failed."});
        }
      }
      return {total:customers.length,updated,skipped,failed,results};
    }, undefined, Math.max(90000, timeouts.operationTimeoutMs), timeouts.handshakeTimeoutMs);
  }
  async fetchExistingSecrets() {
    return this._withConnection("PPPoE secret sync", async (connection) => {
      // RouterOS defaults PPP secrets to service=any. Include those records
      // as PPPoE-capable users; querying only service=pppoe silently omitted them.
      const rows = await connection.write("/ppp/secret/print");
      return (Array.isArray(rows) ? rows : [])
        .map((item) => ({
          id: this._str(item[".id"]),
          name: this._str(item.name),
          password: this._str(item.password),
          profile: this._str(item.profile),
          service: this._str(item.service) || "any",
          callerId: this._str(item["caller-id"]),
          disabled: this._bool(item.disabled),
          comment: this._str(item.comment),
          localAddress: this._str(item["local-address"]),
          remoteAddress: this._str(item["remote-address"]),
          raw: item
        }))
        .filter((item) => item.name && ["pppoe", "any"].includes(item.service.trim().toLowerCase()));
    });
  }
  // /ppp/active/print carries NO byte counters, so session RX/TX must come
  // from the customer's PPPoE interface counters (exact <pppoe-name> match,
  // same rule as getPppoeUsageSnapshot). One extra /interface/print on the
  // same connection; missing interface -> empty bytes, never fabricated.
  async _interfaceBytesByUsername(connection) {
    const map = new Map();
    const suffixed = new Map();
    try {
      const interfaces = await connection.write("/interface/print");
      for (const row of Array.isArray(interfaces) ? interfaces : []) {
        const name = this._str(row.name);
        const counters = { bytesIn: this._str(row["rx-byte"]), bytesOut: this._str(row["tx-byte"]) };
        const match = name.match(/^<pppoe-(.+)>$/i);
        if (match) {
          const inner = match[1].toLowerCase();
          map.set(inner, counters);
          const suf = inner.match(/^(.+)-(\d+)$/);
          const type = this._str(row.type).toLowerCase();
          if (suf && (!type || type === "pppoe-in")) {
            const base = suf[1];
            const num = Number(suf[2]) || 0;
            const running = this._bool(row.running);
            const prev = suffixed.get(base);
            if (!prev || (running && !prev.running) || (running === prev.running && num > prev.num)) {
              suffixed.set(base, { counters, running, num });
            }
          }
        } else if (name) {
          map.set(name.toLowerCase(), counters);
        }
      }
      for (const [base, entry] of suffixed.entries()) {
        if (!map.has(base)) map.set(base, entry.counters);
      }
    } catch (_) { /* counters unavailable; sessions still return */ }
    return map;
  }
  async getActiveSessions(options) {
    const timeouts=resolveProbeTimeouts(options);
    return this._withConnection("active PPPoE session query", async (connection) => {
      const rows = await connection.write("/ppp/active/print");
      const ifaceBytes = await this._interfaceBytesByUsername(connection);
      return (Array.isArray(rows) ? rows : []).filter((item) => this._str(item.service).toLowerCase() === "pppoe").map((item) => { const counters = ifaceBytes.get(this._str(item.name).toLowerCase()) || {}; return { id: this._str(item[".id"]), username: this._str(item.name), service: this._str(item.service), address: this._str(item.address), uptime: this._str(item.uptime), callerId: this._str(item["caller-id"]), bytesIn: this._str(item["bytes-in"]) || counters.bytesIn || "", bytesOut: this._str(item["bytes-out"]) || counters.bytesOut || "", encoding: this._str(item.encoding), sessionId: this._str(item["session-id"]), radius: this._str(item.radius), raw: item }; }).filter((item) => item.username);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async getActiveSessionsSafe(configOverride = null, options = {}) {
    const startedAt = Date.now();
    let config = null;
    try {
      config = await this._getConfig(configOverride || undefined);
      let sessions = null;
      let lastError = null;
      // Interactive callers (Customer 360) need a tight budget: one attempt and
      // a short deadline, so a stalled router path can never push the HTTP
      // response past the browser's 7-8s timeout. Defaults preserve the old
      // behavior (2 attempts, 8s operation, 3s handshake, 600ms preflight).
      const maxAttempts = Number.isFinite(Number(options.maxAttempts)) ? Math.max(1, Math.min(3, Number(options.maxAttempts))) : 2;
      const operationTimeoutMs = Number.isFinite(Number(options.operationTimeoutMs)) ? Math.max(500, Number(options.operationTimeoutMs)) : 8000;
      const handshakeTimeoutMs = Number.isFinite(Number(options.handshakeTimeoutMs)) ? Math.max(250, Number(options.handshakeTimeoutMs)) : 3000;
      const preflightTimeoutMs = Number.isFinite(Number(options.preflightTimeoutMs)) ? Math.max(200, Number(options.preflightTimeoutMs)) : 600;

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          // A fresh socket check catches changing SSTP/VPN routes before the API query.
          await new Promise((resolve, reject) => {
            const socket = net.createConnection({ host: config.host, port: config.port });
            const timer = setTimeout(() => {
              const error = Object.assign(new Error("Router API socket preflight timed out"), { code: "ETIMEDOUT" });
              socket.destroy(error);
              reject(error);
            }, preflightTimeoutMs);
            socket.once("connect", () => {
              clearTimeout(timer);
              socket.destroy();
              resolve();
            });
            socket.once("error", error => {
              clearTimeout(timer);
              reject(error);
            });
          });

          // Every attempt reads the live PPPoE table; failed attempts never become empty session data.
          sessions = await this._withConnection("Real-time PPPoE active session query", async connection => {
            const rows = await connection.write("/ppp/active/print");
            if (!Array.isArray(rows)) {
              const error = new Error("Router returned an invalid active-session payload.");
              error.code = "INVALID_ROUTER_PAYLOAD";
              throw error;
            }
            const ifaceBytes = await this._interfaceBytesByUsername(connection);
            return rows.filter(item => this._str(item.service).toLowerCase() === "pppoe")
              .map(item => { const counters = ifaceBytes.get(this._str(item.name).toLowerCase()) || {}; return {
                id: this._str(item[".id"]), username: this._str(item.name), service: this._str(item.service),
                address: this._str(item.address), uptime: this._str(item.uptime), callerId: this._str(item["caller-id"]),
                bytesIn: this._str(item["bytes-in"]) || counters.bytesIn || "", bytesOut: this._str(item["bytes-out"]) || counters.bytesOut || "",
                encoding: this._str(item.encoding), sessionId: this._str(item["session-id"]),
                radius: this._str(item.radius), raw: item
              }; }).filter(item => item.username);
          }, config, operationTimeoutMs, handshakeTimeoutMs);
          break;
        } catch (error) {
          lastError = error;
          if (attempt >= maxAttempts || !this._isConnectionFailure(error)) break;

          console.warn("[MikroTik Active Sessions] transient live poll failure; reconnecting once", {
            host: config.host, port: config.port, code: error?.code || null,
            attempt, message: error?.message || String(error)
          });
          if (this._connection) {
            try {
              await this._resetPersistentConnection(this._connection, "retrying active-session poll: " + (error?.message || error));
            } catch (_) {}
          }
          await new Promise(resolve => setTimeout(resolve, 350));
        }
      }

      if (!Array.isArray(sessions)) throw lastError || new Error("Router API active-session poll failed.");
      return { sessions, live_sync: "ok", reachable: true, checkedAt: new Date().toISOString(), latencyMs: Date.now() - startedAt };
    } catch (error) {
      this.invalidateConfigCache();
      if (this._connection) {
        try { await this._resetPersistentConnection(this._connection, "active-session poll failed: " + (error?.message || error)); } catch (_) {}
      }
      const message = String(error?.message || error || "Router API unavailable");
      const code = error?.code || (/timed?\s*out/i.test(message) ? "ETIMEDOUT" :
        /refused/i.test(message) ? "ECONNREFUSED" : /auth|login|password/i.test(message) ? "BAD_CREDENTIALS" : "ROUTER_UNREACHABLE");
      return { sessions: [], live_sync: /ETIMEDOUT|timeout/i.test(code + " " + message) ? "timeout" : "unavailable",
        reachable: false, checkedAt: new Date().toISOString(), latencyMs: Date.now() - startedAt,
        errorCode: code, error: message.slice(0, 240) };
    }
  }

  // Read-only OLT helpers: can the router reach a private-LAN OLT, and what
  // MAC does the router see for it? Both fail soft (no throw) so an OLT
  // test can report "unreachable" instead of failing the whole request.
  async pingFromRouter(ip, { count = 2, timeoutMs = 5000 } = {}) {
    const target = this._str(ip).trim();
    if (!target) return { reachable: false, error: "Ping target IP is required." };
    try {
      const rows = await this._withConnection("router ping", (connection) =>
        connection.write("/ping", ["=address=" + target, "=count=" + Math.max(1, Math.min(Number(count) || 2, 10))]),
        undefined, Math.max(500, Math.min(Number(timeoutMs) || 5000, 60000)), 3000);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return { reachable: false, sent: 0, received: 0, packetLoss: null, avgRttMs: null, error: "Router ping returned no data." };
      const sent = this._number(row.sent, 0);
      const received = this._number(row.received, 0);
      const packetLossRaw = String(row["packet-loss"] ?? "").replace(/%$/, "").trim();
      const packetLoss = packetLossRaw === "" ? null : this._number(packetLossRaw, null);
      const avgRttRaw = String(row["avg-rtt"] ?? "").trim();
      const avgRttMs = avgRttRaw === "" ? null : this._number(avgRttRaw.replace(/ms$/i, ""), null);
      return { reachable: received > 0, sent, received, packetLoss, avgRttMs };
    } catch (error) {
      return { reachable: false, error: String(error?.message || error).slice(0, 240) };
    }
  }

  async getArpEntry(ip) {
    const target = this._str(ip).trim();
    if (!target) return null;
    try {
      const rows = await this._withConnection("router ARP lookup", (connection) =>
        connection.write("/ip/arp/print", ["?address=" + target]),
        undefined, 5000, 3000);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (!row) return null;
      return {
        macAddress: this._str(row["mac-address"]) || null,
        interface: this._str(row.interface) || null,
        dynamic: this._bool(row.dynamic)
      };
    } catch (error) {
      console.warn("[MikroTik ARP lookup] Failed for", target + ":", error.message);
      return null;
    }
  }

    async getVpnInventory() {
    return this._withConnection("VPN inventory query", async (connection) => {
      const sections = {};
      const warnings = [];
      const commands = [
        {
          key: "wireguard", label: "WireGuard",
          path: "/interface/wireguard/print",
          map: (item) => ({ id: this._str(item[".id"]), name: this._str(item.name), listenPort: this._str(item["listen-port"]), mtu: this._str(item.mtu), disabled: this._bool(item.disabled) })
        },
        {
          key: "l2tp", label: "L2TP Server",
          path: "/interface/l2tp-server/server/print",
          map: (item) => ({ enabled: item.enabled !== undefined ? this._bool(item.enabled) : !this._bool(item.disabled), useIpsec: this._str(item["use-ipsec"]), defaultProfile: this._str(item["default-profile"]), authentication: this._str(item.authentication), maxSessions: this._str(item["max-sessions"]) })
        },
        {
          key: "sstp", label: "SSTP Server",
          path: "/interface/sstp-server/server/print",
          map: (item) => ({ enabled: item.enabled !== undefined ? this._bool(item.enabled) : !this._bool(item.disabled), port: this._str(item.port), certificate: this._str(item.certificate), authentication: this._str(item.authentication), defaultProfile: this._str(item["default-profile"]), maxSessions: this._str(item["max-sessions"]) })
        },
        {
          key: "openvpn", label: "OpenVPN Server",
          path: "/interface/ovpn-server/server/print",
          map: (item) => ({ enabled: item.enabled !== undefined ? this._bool(item.enabled) : !this._bool(item.disabled), port: this._str(item.port), mode: this._str(item.mode), certificate: this._str(item.certificate), authentication: this._str(item.auth), defaultProfile: this._str(item["default-profile"]), maxSessions: this._str(item["max-sessions"]) })
        },
        {
          key: "ipsecPeers", label: "IPsec Peers",
          path: "/ip/ipsec/peer/print",
          map: (item) => ({ id: this._str(item[".id"]), name: this._str(item.name), address: this._str(item.address), localAddress: this._str(item["local-address"]), profile: this._str(item.profile), exchangeMode: this._str(item["exchange-mode"]), disabled: this._bool(item.disabled) })
        }
      ];
      for (const command of commands) {
        try {
          const rows = await connection.write(command.path);
          sections[command.key] = (Array.isArray(rows) ? rows : []).map(command.map);
        } catch (error) {
          sections[command.key] = [];
          warnings.push({ section: command.label, message: "Not available on this RouterOS version or not configured." });
        }
      }
      return { sections, warnings };
    });
  }

  async getPortForwardRules() {
    return this._withConnection("port forwarding inventory query", async (connection) => {
      const rows = await connection.write("/ip/firewall/nat/print");
      return (Array.isArray(rows) ? rows : [])
        .filter((item) => this._str(item.chain).toLowerCase() === "dstnat")
        .map((item) => ({
          id: this._str(item[".id"]),
          action: this._str(item.action),
          protocol: this._str(item.protocol),
          destinationAddress: this._str(item["dst-address"]),
          destinationPort: this._str(item["dst-port"]),
          incomingInterface: this._str(item["in-interface"]),
          targetAddress: this._str(item["to-addresses"]),
          targetPort: this._str(item["to-ports"]),
          comment: this._str(item.comment),
          disabled: this._bool(item.disabled)
        }));
    });
  }

  // Temporary public forward for Customer 360 router remote access.
  // The rule always carries our comment tag; removal verifies the tag on
  // the live rule before deleting, so foreign NAT rules are never touched.
  async createTempDstNat({ publicPort, targetIp, targetPort, comment }) {
    const port = Number(publicPort);
    const toPort = Number(targetPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid public port for temp forward.");
    if (!Number.isInteger(toPort) || toPort < 1 || toPort > 65535) throw new Error("Invalid target port for temp forward.");
    if (ipv4ToInt(targetIp) === null) throw new Error("Invalid target IP for temp forward.");
    if (!String(comment || "").startsWith("faz-temp-forward:")) throw new Error("Temp forward comment tag is required.");
    return this._withConnection("temp dst-nat create", async (connection) => {
      const existing = await connection.write("/ip/firewall/nat/print");
      const clash = (Array.isArray(existing) ? existing : []).some((item) =>
        this._str(item.chain).toLowerCase() === "dstnat" &&
        this._str(item.protocol).toLowerCase() === "tcp" &&
        this._str(item["dst-port"]) === String(port) &&
        !this._bool(item.disabled));
      if (clash) {
        throw Object.assign(new Error("Public port " + port + " is already used by another NAT rule on the router."), { statusCode: 409, code: "TEMP_PORT_IN_USE" });
      }
      await connection.write("/ip/firewall/nat/add", this._writeParams({
        chain: "dstnat",
        protocol: "tcp",
        "dst-port": String(port),
        action: "dst-nat",
        "to-addresses": String(targetIp).trim(),
        "to-ports": String(toPort),
        comment: String(comment)
      }));
      const rows = await connection.write("/ip/firewall/nat/print");
      const created = (Array.isArray(rows) ? rows : []).find((item) => this._str(item.comment) === String(comment));
      return { id: created ? this._str(created[".id"]) : null, comment: String(comment) };
    });
  }

  // Cloud fallback probe for customer-router auto-detection: ask the
  // MikroTik itself to fetch the customer router UI (the panel server in
  // the cloud cannot route to private PPPoE IPs directly). Resolves true
  // only when /tool/fetch completes; any trap/timeout means no answer.
  async probeHttpViaFetch({ ip, port, protocol = "http", timeoutMs = 700 }) {
    const toPort = Number(port);
    if (!Number.isInteger(toPort) || toPort < 1 || toPort > 65535) return false;
    if (ipv4ToInt(ip) === null) return false;
    const proto = String(protocol).toLowerCase() === "https" ? "https" : "http";
    const budgetMs = Math.max(1500, Math.min(Number(timeoutMs) || 700, 5000) + 1500);
    try {
      return await this._withConnection("customer router fetch probe", async (connection) => {
        const params = {
          url: proto + "://" + String(ip).trim() + ":" + toPort + "/",
          mode: proto,
          output: "none"
        };
        if (proto === "https") params["check-certificate"] = "no";
        await connection.write("/tool/fetch", this._writeParams(params));
        return true;
      }, undefined, budgetMs, CONNECTION_TIMEOUT_MS);
    } catch (_) {
      return false;
    }
  }

  async removeTempDstNat({ ruleId, comment }) {
    if (!String(comment || "").startsWith("faz-temp-forward:")) throw new Error("Temp forward comment tag is required.");
    return this._withConnection("temp dst-nat remove", async (connection) => {
      const rows = await connection.write("/ip/firewall/nat/print");
      const matches = (Array.isArray(rows) ? rows : []).filter((item) =>
        this._str(item.comment) === String(comment) &&
        (!ruleId || this._str(item[".id"]) === String(ruleId)));
      for (const item of matches) {
        await connection.write("/ip/firewall/nat/remove", this._writeParams({ ".id": this._str(item[".id"]) }));
      }
      return { removed: matches.length };
    });
  }

  async getHotspotUsers(options) {
    const timeouts=resolveProbeTimeouts(options);
    return this._withConnection("Hotspot user query", async (connection) => {
      const rows = await connection.write("/ip/hotspot/user/print");
      return (Array.isArray(rows) ? rows : []).map((item) => ({
        id: this._str(item[".id"]), username: this._str(item.name), password: this._str(item.password),
        profile: this._str(item.profile), disabled: this._bool(item.disabled), server: this._str(item.server),
        comment: this._str(item.comment), comment_phone: "", uptime: this._str(item.uptime),
        macAddress: this._str(item["mac-address"]),
        limitUptime: this._str(item["limit-uptime"]), limitBytesTotal: this._number(item["limit-bytes-total"]),
        bytesIn: this._number(item["bytes-in"]), bytesOut: this._number(item["bytes-out"]), raw: item
      })).filter((item) => item.username);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }


  async syncHotspotUsers(vouchers, options) {
    const timeouts=resolveProbeTimeouts(options);
    const candidates = Array.isArray(vouchers) ? vouchers : [];
    return this._withConnection("Hotspot two-way push sync", async (connection) => {
      const rows = await connection.write("/ip/hotspot/user/print");
      const routerUsers = Array.isArray(rows) ? rows : [];
      const byName = new Map();
      for (const row of routerUsers) {
        const name = this._str(row?.name).trim().toUpperCase();
        if (name && row[".id"] && !byName.has(name)) byName.set(name, row);
      }
      // Panel is the master. Each voucher is pushed in isolation: one bad
      // voucher is recorded and the batch continues. Expired candidates are
      // never (re-)created; expiry enforcement stays with the cleanup job.
      let provisioned = 0, refreshed = 0, skipped = 0;
      const failed = [];
      const expiryComment = /^Exp: [0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$/;
      const dataOnlyComment = /^FAZ\|DATA_ONLY$/i;
      for (const voucher of candidates) {
        const macAddress = normalizeHotspotMac(voucher?.macAddress || voucher?.mac_address);
        const username = this._str(voucher?.username).trim() || macAddress;
        const password = this._str(voucher?.password).trim() || username;
        const profile = this._str(voucher?.profile).trim();
        const comment = this._str(voucher?.comment).trim();
        const limitBytesTotal = Math.max(0, Math.floor(Number(voucher?.limitBytesTotal || voucher?.dataLimit || 0)));
        if (!username || !profile || (!expiryComment.test(comment) && !dataOnlyComment.test(comment))) {
          skipped++;
          continue;
        }
        if (voucher?.expired) {
          skipped++;
          continue;
        }
        try {
          const existing = byName.get(username.toUpperCase()) || (macAddress ? byName.get(macAddress) : null);
          if (existing) {
            const params = this._writeParams({
              ".id": existing[".id"], profile, comment,
              "mac-address": macAddress || undefined
            });
            // A time-only package must not keep a stale data quota from a
            // previous package: clear the field explicitly. (_writeParams
            // drops empty values, so the empty param is pushed manually.)
            if (limitBytesTotal > 0) params.push("=limit-bytes-total=" + String(limitBytesTotal));
            else params.push("=limit-bytes-total=");
            await connection.write("/ip/hotspot/user/set", params);
            refreshed++;
          } else {
            const params = this._writeParams({
              name: username, password, profile, comment,
              "mac-address": macAddress || undefined,
              server: this._str(voucher?.server).trim() || "all",
              "limit-bytes-total": limitBytesTotal > 0 ? String(limitBytesTotal) : undefined
            });
            await connection.write("/ip/hotspot/user/add", params);
            provisioned++;
          }
        } catch (error) {
          failed.push({ username, error: String(error?.message || error).slice(0, 300) });
        }
      }
      return { provisioned, refreshed, skipped, disconnected: 0, failed };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async getHotspotExpirationSnapshot(options) {
    const timeouts=resolveProbeTimeouts(options);
    return this._withConnection("Hotspot expiry snapshot", async (connection) => {
      const userRows = await connection.write("/ip/hotspot/user/print");
      const schedulerRows = await connection.write("/system/scheduler/print");
      const users = (Array.isArray(userRows) ? userRows : []).map((item) => ({
        id: this._str(item[".id"]),
        username: this._str(item.name),
        profile: this._str(item.profile),
        disabled: this._bool(item.disabled),
        comment: this._str(item.comment),
        uptime: this._str(item.uptime),
        limitUptime: this._str(item["limit-uptime"]),
        limitBytesTotal: this._number(item["limit-bytes-total"]),
        bytesIn: this._number(item["bytes-in"]),
        bytesOut: this._number(item["bytes-out"])
      })).filter((item) => item.username);
      const schedulerNames = (Array.isArray(schedulerRows) ? schedulerRows : [])
        .map((item) => this._str(item.name))
        .filter(Boolean);
      return { users, schedulerNames };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async cleanupHotspotExpirationSchedulers(options) {
    const timeouts=resolveProbeTimeouts(options);
    return this._withConnection("legacy Hotspot expiry scheduler cleanup", async (connection) => {
      const rows = await connection.write("/system/scheduler/print");
      const matches = (Array.isArray(rows) ? rows : []).filter(item => {
        const name = this._str(item?.name).trim();
        return item?.[".id"] && (/^EXP_/i.test(name) || /^faz-exp-/i.test(name));
      });
      let removed = 0, failed = 0;
      for (const scheduler of matches) {
        try {
          await connection.write("/system/scheduler/remove", ["=.id=" + scheduler[".id"]]);
          removed++;
        } catch (error) {
          if (/no such item|not found|does not exist|no item/i.test(String(error?.message || error))) {
            console.info("[Hotspot scheduler cleanup] Scheduler already absent:", scheduler.name);
            continue;
          }
          failed++;
          console.warn("[Hotspot scheduler cleanup] Could not remove " + scheduler.name + ":", error?.message || error);
        }
      }
      return { checked: (Array.isArray(rows) ? rows : []).length, removed, failed };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async disableExpiredDirectHotspotUser(usernameValue, macAddressValue) {
    const username=this._str(usernameValue).trim();
    if(!username||username.length>100)throw new Error("A valid Hotspot username is required for direct-subscriber expiry.");
    const mac=this._str(macAddressValue||username).trim().toUpperCase();
    const validMac=v=>/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(this._str(v).trim().toUpperCase());
    if(!validMac(mac))throw new Error("A valid bound MAC address is required for direct-subscriber expiry.");
    return this._withConnection("Disable expired direct Hotspot subscriber",async connection=>{
      const [userRows,activeRows,cookieRows,hostRows]=await Promise.all([connection.write("/ip/hotspot/user/print"),connection.write("/ip/hotspot/active/print"),connection.write("/ip/hotspot/cookie/print"),connection.write("/ip/hotspot/host/print")]);
      const low=v=>this._str(v).trim().toLowerCase(),un=low(username),macKey=low(mac);
      const users=(Array.isArray(userRows)?userRows:[]).filter(x=>x?.[".id"]&&(low(x.name)===un||low(x.name)===macKey));
      const sessions=(Array.isArray(activeRows)?activeRows:[]).filter(x=>x?.[".id"]&&(low(x.user)===un||low(x["mac-address"])===macKey));
      const cookies=(Array.isArray(cookieRows)?cookieRows:[]).filter(x=>x?.[".id"]&&(low(x.user)===un||low(x["mac-address"])===macKey));
      const hosts=(Array.isArray(hostRows)?hostRows:[]).filter(x=>x?.[".id"]&&(low(x["mac-address"])===macKey||low(x.address)===macKey));
      const remove=async(path,item)=>{try{await connection.write(path,["=.id="+item[".id"]]);return true;}catch(e){if(/no such item|not found|does not exist|no item/i.test(String(e?.message||e)))return false;throw e;}};
      let usersRemoved=0,sessionsRemoved=0,cookiesRemoved=0,hostsRemoved=0;
      for(const item of sessions)if(await remove("/ip/hotspot/active/remove",item))sessionsRemoved++;
      for(const item of hosts)if(await remove("/ip/hotspot/host/remove",item))hostsRemoved++;
      for(const item of cookies)if(await remove("/ip/hotspot/cookie/remove",item))cookiesRemoved++;
      for(const item of users){await connection.write("/ip/hotspot/user/remove",["=.id="+item[".id"]]);usersRemoved++;}
      return {username,macAddress:mac,directSubscriber:true,usersRemoved,sessionsRemoved,cookiesRemoved,hostsRemoved,userPreserved:false};
    });
  }
  async cleanupExpiredHotspotUser(usernameValue, macAddressValue, options) {
    const timeouts=resolveProbeTimeouts(options);
    const username = this._str(usernameValue).trim();
    if (!username || username.length > 100) throw new Error("A valid Hotspot username is required for expiration cleanup.");
    let mac = this._str(macAddressValue).trim().toUpperCase();
    const validMac = value => /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(this._str(value).trim().toUpperCase());
    // mac is optional if username is provided
    return this._withConnection("Hotspot hard expiry purge", async connection => {
      const [userRows, activeRows, cookieRows, hostRows, schedulerRows] = await Promise.all([
        connection.write("/ip/hotspot/user/print"),
        connection.write("/ip/hotspot/active/print"),
        connection.write("/ip/hotspot/cookie/print"),
        connection.write("/ip/hotspot/host/print"),
        connection.write("/system/scheduler/print")
      ]);
      const lower = value => this._str(value).trim().toLowerCase();
      const target = lower(username);
      const macs = new Set([...(validMac(username) ? [lower(username)] : []), ...(mac ? [lower(mac)] : [])]);
      const users = Array.isArray(userRows) ? userRows : [];
      const sessions = Array.isArray(activeRows) ? activeRows : [];
      const cookies = Array.isArray(cookieRows) ? cookieRows : [];
      const hosts = Array.isArray(hostRows) ? hostRows : [];
      const schedulers = Array.isArray(schedulerRows) ? schedulerRows : [];
      const active = sessions.filter(item => item?.[".id"] && (lower(item.user) === target || macs.has(lower(item["mac-address"]))));
      const ips = new Set(active.map(item => lower(item.address)).filter(Boolean));
      for (const host of hosts) if (host?.[".id"] && macs.has(lower(host["mac-address"])) && host.address) ips.add(lower(host.address));
      const cookieMatches = cookies.filter(item => item?.[".id"] && (lower(item.user) === target || macs.has(lower(item["mac-address"]))));
      const hostMatches = hosts.filter(item => {
        if (!item?.[".id"]) return false;
        return macs.has(lower(item["mac-address"])) ||
          Boolean(item.address && ips.has(lower(item.address)));
      });
      const userMatches = users.filter(item => item?.[".id"] && (lower(item.name) === target || (mac && lower(item.name) === lower(mac))));
      const schedulerNames = new Set(["EXP_" + username, "faz-exp-" + username, ...(mac ? ["EXP_" + mac, "faz-exp-" + mac] : [])].map(lower));
      const schedulerMatches = schedulers.filter(item => item?.[".id"] && schedulerNames.has(lower(item.name)));
      const remove = async (path, item) => {
        try {
          await connection.write(path, ["=.id=" + item[".id"]]);
          return true;
        } catch (error) {
          if (/no such item|not found|does not exist|no item/i.test(String(error?.message || error))) return false;
          throw error;
        }
      };
      let sessionsRemoved = 0, cookiesRemoved = 0, hostsRemoved = 0, schedulersRemoved = 0, usersRemoved = 0;
      for (const item of active) if (await remove("/ip/hotspot/active/remove", item)) sessionsRemoved++;
      for (const item of cookieMatches) if (await remove("/ip/hotspot/cookie/remove", item)) cookiesRemoved++;
      for (const item of hostMatches) if (await remove("/ip/hotspot/host/remove", item)) hostsRemoved++;
      for (const item of schedulerMatches) if (await remove("/system/scheduler/remove", item)) schedulersRemoved++;
      for (const item of userMatches) if (await remove("/ip/hotspot/user/remove", item)) usersRemoved++;

      // Fresh reads are the completion contract: successful remove responses alone
      // do not prove that all four RouterOS resource layers are absent.
      const [remainingUsers, remainingActive, remainingCookies, remainingHosts] = await Promise.all([
        connection.write("/ip/hotspot/user/print"),
        connection.write("/ip/hotspot/active/print"),
        connection.write("/ip/hotspot/cookie/print"),
        connection.write("/ip/hotspot/host/print")
      ]);
      const freshUsers = Array.isArray(remainingUsers) ? remainingUsers : [];
      const freshActive = Array.isArray(remainingActive) ? remainingActive : [];
      const freshCookies = Array.isArray(remainingCookies) ? remainingCookies : [];
      const freshHosts = Array.isArray(remainingHosts) ? remainingHosts : [];
      const remaining = {
        users: freshUsers.filter(item => lower(item.name) === target || lower(item.name) === lower(mac)),
        active: freshActive.filter(item => lower(item.user) === target || macs.has(lower(item["mac-address"]))),
        cookies: freshCookies.filter(item => lower(item.user) === target || macs.has(lower(item["mac-address"]))),
        hosts: freshHosts.filter(item => macs.has(lower(item["mac-address"])) || Boolean(item.address && ips.has(lower(item.address))))
      };
      const remainingCounts = Object.fromEntries(Object.entries(remaining).map(([key, rows]) => [key, rows.length]));
      if (Object.values(remainingCounts).some(count => count > 0)) {
        const error = new Error("RouterOS Hotspot purge verification failed: one or more target resources remain.");
        error.code = "HOTSPOT_PURGE_VERIFICATION_FAILED";
        error.statusCode = 502;
        error.remaining = remainingCounts;
        throw error;
      }
      return {
        username, macAddress: mac, sessionsRemoved, cookiesRemoved, hostsRemoved,
        schedulersRemoved, usersRemoved, userPreserved: false,
        alreadyAbsent: userMatches.length === 0, verified: true, remaining: remainingCounts
      };
    }, undefined, Math.max(10000, timeouts.operationTimeoutMs), timeouts.handshakeTimeoutMs);
  }
  async setHotspotUserComment(usernameValue, commentValue) {
    const username = this._str(usernameValue).trim();
    const comment = this._str(commentValue).slice(0, 500);
    if (!username || username.length > 100) throw new Error("A valid Hotspot username is required.");
    return this._withConnection("Hotspot user comment update", async (connection) => {
      const rows = await connection.write("/ip/hotspot/user/print");
      const item = (Array.isArray(rows) ? rows : []).find(row =>
        this._str(row.name).trim().toLowerCase() === username.toLowerCase() && row[".id"]);
      if (!item) return { username, updated: false, alreadyAbsent: true };
      await connection.write("/ip/hotspot/user/set", ["=.id=" + item[".id"], "=comment=" + comment]);
      return { username, updated: true };
    });
  }
  async updateHotspotUser(usernameValue,profileValue,commentValue,passwordValue,macAddressValue,previousUsernameValue){
    const macAddress=normalizeHotspotMac(macAddressValue||usernameValue),username=macAddress,profile=this._str(profileValue).trim(),requestedComment=this._str(commentValue).trim();
    const previousUsername=normalizeHotspotMac(previousUsernameValue||"")||username;
    if(!macAddress)throw new Error("A valid normalized device MAC address is required for Hotspot credentials.");
    if(!profile||profile.length>100)throw new Error("A valid Hotspot profile is required.");
    return this._withConnection("Hotspot user update",async connection=>{
      const [users,profiles]=await Promise.all([connection.write("/ip/hotspot/user/print"),connection.write("/ip/hotspot/user/profile/print")]);
      const user=(Array.isArray(users)?users:[]).find(r=>this._str(r.name).trim().toUpperCase()===username&&r[".id"])||(Array.isArray(users)?users:[]).find(r=>this._str(r.name).trim().toUpperCase()===previousUsername&&r[".id"]);
      if(!user)throw new Error("Hotspot user \""+username+"\" was not found on MikroTik.");
      if(!(Array.isArray(profiles)?profiles:[]).some(r=>this._str(r.name)===profile))throw new Error("Selected Hotspot profile does not exist on MikroTik.");
      const comment=this._hotspotExpiryComment({comment:requestedComment})||this._hotspotExpiryComment({comment:this._str(user.comment)});
      await connection.write("/ip/hotspot/user/set",["=.id="+user[".id"],"=name="+username,"=password="+username,"=profile="+profile,"=comment="+comment,"=mac-address="+macAddress]);
      return {username,profile,comment,passwordUpdated:true,credentials:"mac",updated:true};
    });
  }
  async getHotspotUser(usernameValue, macAddressValue = "") {
    const username=this._str(usernameValue).trim().toLowerCase();
    const targetMac=normalizeHotspotMac(macAddressValue) || normalizeHotspotMac(usernameValue);
    if(!username && !targetMac) throw new Error("A valid Hotspot username or MAC address is required.");
    return this._withConnection("Hotspot user lookup",async(connection)=>{
      const rows=await connection.write("/ip/hotspot/user/print");
      const list=Array.isArray(rows)?rows:[];
      const item=list.find(row=>username && this._str(row.name).trim().toLowerCase()===username)
        || (targetMac ? list.find(row=>normalizeHotspotMac(row["mac-address"])===targetMac || normalizeHotspotMac(row.name)===targetMac) : null);
      if(!item) return null;
      return {id:this._str(item[".id"]),username:this._str(item.name),password:this._str(item.password),profile:this._str(item.profile),disabled:this._bool(item.disabled),uptime:this._str(item.uptime),macAddress:this._str(item["mac-address"]),limitUptime:this._str(item["limit-uptime"]),limitBytesTotal:this._number(item["limit-bytes-total"]),comment:this._str(item.comment),bytesIn:this._number(item["bytes-in"]),bytesOut:this._number(item["bytes-out"]),raw:item};
    });
  }
  async getHotspotActiveSession(usernameValue, macAddressValue = "") {
    const username=this._str(usernameValue).trim().toLowerCase();
    const targetMac=normalizeHotspotMac(macAddressValue) || normalizeHotspotMac(usernameValue);
    if(!username && !targetMac) throw new Error("A valid Hotspot username or MAC address is required.");
    return this._withConnection("Hotspot active session lookup",async(connection)=>{
      const rows=await connection.write("/ip/hotspot/active/print");
      const list=Array.isArray(rows)?rows:[];
      const item=list.find(row=>username && this._str(row.user).trim().toLowerCase()===username)
        || (targetMac ? list.find(row=>normalizeHotspotMac(row["mac-address"])===targetMac || normalizeHotspotMac(row.user)===targetMac) : null);
      if(!item) return null;
      const macAddress=this._str(item["mac-address"]);
      return {id:this._str(item[".id"]),username:this._str(item.user),address:this._str(item.address),macAddress,mac:macAddress,uptime:this._str(item.uptime),bytesIn:this._number(item["bytes-in"]),bytesOut:this._number(item["bytes-out"]),sessionTimeLeft:this._str(item["session-time-left"]),idleTime:this._str(item["idle-time"]),server:this._str(item.server),profile:this._str(item.profile),raw:item};
    });
  }
  async getHotspotSubscriberLiveSnapshot({ username = "", macAddress = "" } = {}, options) {
    const timeouts = resolveProbeTimeouts(options);
    const targetUser = this._str(username).trim().toLowerCase();
    const targetMac = normalizeHotspotMac(macAddress) || normalizeHotspotMac(username);
    if (!targetUser && !targetMac) return { routerUser: null, activeSession: null, routerProfiles: [] };
    return this._withConnection("Hotspot subscriber live snapshot", async (connection) => {
      const [activeRows, userRows, profileRows] = await Promise.all([
        connection.write("/ip/hotspot/active/print").catch(() => []),
        connection.write("/ip/hotspot/user/print").catch(() => []),
        connection.write("/ip/hotspot/user/profile/print").catch(() => [])
      ]);
      const actives = Array.isArray(activeRows) ? activeRows : [];
      const activeHit = actives.find((row) => targetUser && this._str(row.user).trim().toLowerCase() === targetUser)
        || (targetMac ? actives.find((row) => normalizeHotspotMac(row["mac-address"]) === targetMac || normalizeHotspotMac(row.user) === targetMac) : null);
      const activeSession = activeHit ? {
        id: this._str(activeHit[".id"]),
        username: this._str(activeHit.user),
        address: this._str(activeHit.address),
        macAddress: this._str(activeHit["mac-address"]),
        uptime: this._str(activeHit.uptime),
        bytesIn: this._number(activeHit["bytes-in"]),
        bytesOut: this._number(activeHit["bytes-out"]),
        sessionTimeLeft: this._str(activeHit["session-time-left"]),
        idleTime: this._str(activeHit["idle-time"]),
        server: this._str(activeHit.server),
        profile: this._str(activeHit.profile),
        raw: activeHit
      } : null;

      const users = Array.isArray(userRows) ? userRows : [];
      const userHit = users.find((row) => targetUser && this._str(row.name).trim().toLowerCase() === targetUser)
        || (targetMac ? users.find((row) => normalizeHotspotMac(row["mac-address"]) === targetMac || normalizeHotspotMac(row.name) === targetMac) : null);
      const routerUser = userHit ? {
        id: this._str(userHit[".id"]),
        username: this._str(userHit.name),
        password: this._str(userHit.password),
        profile: this._str(userHit.profile),
        disabled: this._bool(userHit.disabled),
        uptime: this._str(userHit.uptime),
        macAddress: this._str(userHit["mac-address"]),
        limitUptime: this._str(userHit["limit-uptime"]),
        limitBytesTotal: this._number(userHit["limit-bytes-total"]),
        comment: this._str(userHit.comment),
        bytesIn: this._number(userHit["bytes-in"]),
        bytesOut: this._number(userHit["bytes-out"]),
        raw: userHit
      } : null;

      const routerProfiles = (Array.isArray(profileRows) ? profileRows : []).map((p) => ({
        id: this._str(p[".id"]),
        name: this._str(p.name),
        sessionTimeout: this._str(p["session-timeout"]),
        raw: p
      })).filter((p) => p.name);

      return { routerUser, activeSession, routerProfiles };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async getHotspotServers(options) {
    const timeouts=resolveProbeTimeouts(options);
    return this._withConnection("Hotspot server query", async (connection) => {
      const rows = await connection.write("/ip/hotspot/print");
      return (Array.isArray(rows) ? rows : []).map(item => ({id:this._str(item[".id"]),name:this._str(item.name),interface:this._str(item.interface),profile:this._str(item.profile),disabled:this._bool(item.disabled),raw:item})).filter(item=>item.name&&!item.disabled);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async getHotspotServerProfiles() {
    return this._withConnection("Hotspot server profile query", async (connection) => {
      const rows = await connection.write("/ip/hotspot/profile/print");
      return (Array.isArray(rows) ? rows : []).map(item => ({
        id: this._str(item[".id"]), name: this._str(item.name),
        hotspotAddress: this._str(item["hotspot-address"]), dnsName: this._str(item["dns-name"]),
        htmlDirectory: this._str(item["html-directory"]), htmlDirectoryOverride: this._str(item["html-directory-override"]),
        httpProxy: this._str(item["http-proxy"]), smtpServer: this._str(item["smtp-server"]),
        loginBy: this._str(item["login-by"]), httpCookieLifetime: this._str(item["http-cookie-lifetime"]),
        splitUserDomain: this._bool(item["split-user-domain"]),
        macAuthPassword: this._str(item["mac-auth-password"]),
        sslCertificate: this._str(item["ssl-certificate"]), trialUptime: this._str(item["trial-uptime"]),
        trialUptimeLimit: this._str(item["trial-uptime"]).split("/")[0] || "", trialUptimeReset: this._str(item["trial-uptime"]).split("/")[1] || "",
        trialUserProfile: this._str(item["trial-user-profile"]),
        useRadius: this._bool(item["use-radius"]), radiusAccounting: this._bool(item["radius-accounting"]),
        radiusDefaultDomain: this._str(item["radius-default-domain"]), radiusLocationId: this._str(item["radius-location-id"]),
        radiusLocationName: this._str(item["radius-location-name"]), radiusMacFormat: this._str(item["radius-mac-format"]),
        radiusInterimUpdate: this._str(item["radius-interim-update"]), nasPortType: this._str(item["nas-port-type"]),
        rateLimit: this._str(item["rate-limit"])
      })).filter(item => item.name && item.name.trim().toLowerCase() !== "default");
    });
  }

  async getMikrotikDirectories() {
    return this._withConnection("MikroTik directory query", async connection => {
      const rows = await connection.write("/file/print"), files = Array.isArray(rows) ? rows : [];
      const directories = files.filter(item => {
        const type = this._str(item.type).trim().toLowerCase();
        return ["directory", "disk"].includes(type);
      }).map(item => this._str(item.name).trim()).filter(Boolean);
      return [...new Set(directories)].sort((a, b) => a.localeCompare(b));
    });
  }

  async getHotspotServerProfileOptions() {
    return this._withConnection("Hotspot server profile option query", async connection => {
      const certificates = await connection.write("/certificate/print");
      const userProfiles = await connection.write("/ip/hotspot/user/profile/print");
      return {
        certificates: [...new Set((Array.isArray(certificates) ? certificates : []).map(item => this._str(item.name).trim()).filter(Boolean))].sort(),
        userProfiles: [...new Set((Array.isArray(userProfiles) ? userProfiles : []).map(item => this._str(item.name).trim()).filter(Boolean))].sort()
      };
    });
  }

  async createHotspotServerProfile(data) {
    const name=this._str(data?.name).trim();
    if(!name)throw Object.assign(new Error("Hotspot server profile name is required."),{statusCode:400});
    if(name.toLowerCase()==="default")throw Object.assign(new Error("The built-in default Hotspot server profile cannot be created."),{statusCode:400});
      const loginBy=this._normalizeHotspotServerLoginBy(data?.loginBy);
    return this._withConnection("Hotspot server profile creation",async connection=>{
      const existing=await connection.write("/ip/hotspot/profile/print");
      if((Array.isArray(existing)?existing:[]).some(item=>this._str(item.name).trim().toLowerCase()===name.toLowerCase()))throw Object.assign(new Error("A Hotspot server profile with this name already exists."),{statusCode:409});
      const params=this._hotspotServerProfileParams(data, {name}, {loginBy,useRadius:data.useRadius===true});
      await connection.write("/ip/hotspot/profile/add",params);
      return {name,...this._hotspotServerProfileResult(data,loginBy)};
    });
  }

  _normalizeHotspotServerLoginBy(value) {
    const allowed=new Set(["mac","http-pap","http-chap","https","cookie","mac-cookie","trial"]);
    const values=(Array.isArray(value)?value:this._str(value).split(",")).map(item=>this._str(item).trim().toLowerCase()).filter(Boolean);
    const unique=[...new Set(values)];
    if(!unique.length||unique.some(item=>!allowed.has(item)))throw Object.assign(new Error("Select one or more supported Login-By methods."),{statusCode:400});
    return unique.join(",");
  }

  _hotspotServerProfileParams(data, identity = {}, context = {}) {
    const durationPattern = /^(?:(?:\d+(?:\.\d+)?)(?:w|d|h|m|s)\s*)*\d{1,3}:\d{2}:\d{2}$|^(?:\d+(?:\.\d+)?)(?:w|d|h|m|s)$/i;
    const timeValue = (value, field, allowReceived = false) => {
      const text=this._str(value).trim();
      if(!text)return "";
      if(allowReceived&&text.toLowerCase()==="received")return "received";
      if(!durationPattern.test(text))throw Object.assign(new Error(field+" must be a RouterOS time value, such as 3d 00:00:00."),{statusCode:400});
      return text;
    };
    const values={};
    const put=(key,value,allowBlank=false)=>{
      if(!HOTSPOT_SERVER_PROFILE_PROPERTIES.has(key)&&key!==".id")return;
      if(value===undefined||value===null)return;
      const normalized=typeof value==="string"?value.trim():value;
      if(!allowBlank&&String(normalized).trim()==="")return;
      values[key]=normalized;
    };
    for(const [key,value] of Object.entries(identity))put(key,value);

    const activeLoginBy=String(context.loginBy||data.loginBy||"").split(",").map(value=>value.trim().toLowerCase()).filter(Boolean);
    if(Object.prototype.hasOwnProperty.call(data,"loginBy"))put("login-by",this._normalizeHotspotServerLoginBy(data.loginBy));
    const fields={
      hotspotAddress:"hotspot-address",dnsName:"dns-name",htmlDirectory:"html-directory",
      htmlDirectoryOverride:"html-directory-override",httpProxy:"http-proxy",smtpServer:"smtp-server",
      httpCookieLifetime:"http-cookie-lifetime",sslCertificate:"ssl-certificate",
      trialUserProfile:"trial-user-profile",radiusDefaultDomain:"radius-default-domain",
      radiusLocationId:"radius-location-id",radiusLocationName:"radius-location-name",
      radiusMacFormat:"radius-mac-format",radiusInterimUpdate:"radius-interim-update",
      nasPortType:"nas-port-type",rateLimit:"rate-limit"
    };
    const allowBlank=context.allowBlank===true;
    for(const [input,key] of Object.entries(fields)){
      if(["trialUserProfile","radiusDefaultDomain","radiusLocationId","radiusLocationName","radiusMacFormat","radiusInterimUpdate","nasPortType"].includes(input))continue;
      if(!Object.prototype.hasOwnProperty.call(data,input))continue;
      const value=this._str(data[input]).trim();
      if(input==="sslCertificate"&&value.toLowerCase()==="none"){if(allowBlank)put(key,"none");continue;}
      if(input==="rateLimit"&&value.length>128)throw Object.assign(new Error("Rate Limit is too long."),{statusCode:400});
      put(key,value,allowBlank);
    }
    if(activeLoginBy.includes("mac")&&Object.prototype.hasOwnProperty.call(data,"macAuthPassword"))put("mac-auth-password",this._str(data.macAuthPassword),allowBlank);
    if(Object.prototype.hasOwnProperty.call(data,"splitUserDomain"))put("split-user-domain",data.splitUserDomain===true?"yes":"no");

    const useRadius=Object.prototype.hasOwnProperty.call(data,"useRadius")?data.useRadius===true:context.useRadius===true;
    if(Object.prototype.hasOwnProperty.call(data,"useRadius"))put("use-radius",data.useRadius===true?"yes":"no");
    if(useRadius){
      for(const input of ["radiusDefaultDomain","radiusLocationId","radiusLocationName","radiusMacFormat","radiusInterimUpdate","nasPortType"]){
        if(!Object.prototype.hasOwnProperty.call(data,input))continue;
        const key=fields[input],value=this._str(data[input]).trim();
        put(key,input==="radiusInterimUpdate"?timeValue(value,"Interim Update",true):value,allowBlank);
      }
      if(Object.prototype.hasOwnProperty.call(data,"radiusAccounting"))put("radius-accounting",data.radiusAccounting===true?"yes":"no");
    }

    if(activeLoginBy.includes("trial")){
      const limit=timeValue(data.trialUptimeLimit,"Trial Uptime Limit"),reset=timeValue(data.trialUptimeReset,"Trial Uptime Reset");
      if(limit&&reset)put("trial-uptime",limit+"/"+reset);
      if(Object.prototype.hasOwnProperty.call(data,"trialUserProfile"))put("trial-user-profile",data.trialUserProfile,allowBlank);
    }
    const entries=allowBlank
      ? Object.entries(values).filter(([,value])=>value!==undefined&&value!==null).map(([key,value])=>"="+key+"="+value)
      : this._writeParams(values);
    return entries.filter(parameter=>{
      const key=/^=([^=]+)=/.exec(parameter)?.[1];
      return key===".id"||HOTSPOT_SERVER_PROFILE_PROPERTIES.has(key);
    });
  }

  _hotspotServerProfileResult(data, loginBy) {
    return {
      hotspotAddress:data.hotspotAddress||"",dnsName:data.dnsName||"",htmlDirectory:data.htmlDirectory||"",
      htmlDirectoryOverride:data.htmlDirectoryOverride||"",loginBy,httpCookieLifetime:data.httpCookieLifetime||"",
      httpProxy:data.httpProxy||"",smtpServer:data.smtpServer||"",macAuthPassword:data.macAuthPassword||"",
      sslCertificate:data.sslCertificate||"",trialUptimeLimit:data.trialUptimeLimit||"",trialUptimeReset:data.trialUptimeReset||"",trialUserProfile:data.trialUserProfile||"",
      splitUserDomain:data.splitUserDomain===true,
      radiusDefaultDomain:data.radiusDefaultDomain||"",radiusLocationId:data.radiusLocationId||"",radiusLocationName:data.radiusLocationName||"",radiusMacFormat:data.radiusMacFormat||"",
      useRadius:data.useRadius===true,radiusAccounting:data.radiusAccounting===true,
      radiusInterimUpdate:data.radiusInterimUpdate||"",nasPortType:data.nasPortType||"",rateLimit:data.rateLimit||""
    };
  }

  async updateHotspotServerProfile(identifier,data) {
    const key=this._str(identifier).trim();
    if(!key)throw Object.assign(new Error("Hotspot server profile ID is required."),{statusCode:400});
    return this._withConnection("Hotspot server profile update",async connection=>{
      const rows=await connection.write("/ip/hotspot/profile/print"),items=Array.isArray(rows)?rows:[];
      const item=items.find(row=>this._str(row[".id"])===key)||items.find(row=>this._str(row.name).trim().toLowerCase()===key.toLowerCase());
      if(!item||!item[".id"])throw Object.assign(new Error("Hotspot server profile was not found on MikroTik."),{statusCode:404});
      if(this._str(item.name).trim().toLowerCase()==="default")throw Object.assign(new Error("The built-in default Hotspot server profile is protected."),{statusCode:400});
      const loginBy=Object.prototype.hasOwnProperty.call(data||{},"loginBy")?this._normalizeHotspotServerLoginBy(data.loginBy):this._str(item["login-by"]);
      const params=this._hotspotServerProfileParams(data,{".id":item[".id"]},{loginBy,allowBlank:true,useRadius:Object.prototype.hasOwnProperty.call(data||{},"useRadius")?data.useRadius===true:this._bool(item["use-radius"])});
      await connection.write("/ip/hotspot/profile/set",params);
      return {id:this._str(item[".id"]),name:this._str(item.name),...this._hotspotServerProfileResult(data,loginBy)};
    });
  }

  async deleteHotspotServerProfile(identifier, options) {
    const key = this._str(identifier).trim();
    if (!key) throw Object.assign(new Error("Hotspot server profile name or ID is required."), { statusCode: 400 });
    if (key.toLowerCase() === "default") {
      throw Object.assign(new Error("The built-in default Hotspot server profile cannot be deleted."), { statusCode: 400, code: "HOTSPOT_SERVER_PROFILE_PROTECTED" });
    }
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("Hotspot server profile deletion", async connection => {
      const rows = await connection.write("/ip/hotspot/profile/print");
      const items = Array.isArray(rows) ? rows : [];
      const item = items.find(row => this._str(row[".id"]) === key) || items.find(row => this._str(row.name).trim().toLowerCase() === key.toLowerCase());
      if (!item || !item[".id"]) return { deleted: false, alreadyAbsent: true, name: key };
      if (this._str(item.name).trim().toLowerCase() === "default") {
        throw Object.assign(new Error("The built-in default Hotspot server profile cannot be deleted."), { statusCode: 400, code: "HOTSPOT_SERVER_PROFILE_PROTECTED" });
      }
      try {
        await connection.write("/ip/hotspot/profile/remove", ["=.id=" + item[".id"]]);
      } catch (err) {
        const msg = this._extractRouterError(err) || String(err?.message || err);
        if (/in use|referenced/i.test(msg)) {
          throw Object.assign(new Error("This server profile is currently assigned to a Hotspot server on MikroTik."), { statusCode: 409, code: "HOTSPOT_SERVER_PROFILE_IN_USE" });
        }
        throw err;
      }
      return { deleted: true, id: this._str(item[".id"]), name: this._str(item.name) };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async ensureHotspotUserProfileMacCookie(nameValue, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name = this._str(nameValue).trim();
    if (!name) throw new Error("HotSpot user profile name is required.");
    return this._withConnection("HotSpot user profile MAC-cookie sync", async (connection) => {
      const readProfile = async () => {
        const rows = await connection.write("/ip/hotspot/user/profile/print");
        return (Array.isArray(rows) ? rows : []).find(row => this._str(row.name) === name);
      };
      const item = await readProfile();
      if (!item || !item[".id"]) throw new Error("HotSpot user profile \"" + name + "\" was not found on MikroTik.");
      const needsUpdate = this._str(item["add-mac-cookie"]).toLowerCase() !== "true" ||
        this._str(item["mac-cookie-timeout"]).trim().toLowerCase() !== "1d";
      if (needsUpdate) {
        await connection.write("/ip/hotspot/user/profile/set", [
          "=.id=" + item[".id"],
          "=add-mac-cookie=yes",
          "=mac-cookie-timeout=1d"
        ]);
      }
      const verified = await readProfile();
      if (!verified || this._str(verified["add-mac-cookie"]).toLowerCase() !== "true" ||
          this._str(verified["mac-cookie-timeout"]).trim().toLowerCase() !== "1d") {
        throw new Error("RouterOS did not retain add-mac-cookie=yes and mac-cookie-timeout=1d for HotSpot user profile \"" + name + "\".");
      }
      return { name, updated: needsUpdate, addMacCookie: true, macCookieTimeout: "1d" };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async ensureHotspotServerProfileAuth(nameValue, modeValue = "seamless", options) {
    const timeouts=resolveProbeTimeouts(options);
    const name = this._str(nameValue).trim();
    if (!name) throw new Error("Hotspot server profile name is required.");
    // RouterOS has no mac-as-username boolean on a HotSpot Server Profile.
    // MAC-cookie lifetime belongs to the HotSpot User Profile.
    // The unified Hotspot credential model always uses MAC login plus PAP/CHAP and MAC-cookie.
    // Ignore legacy per-server mode values so a sync cannot silently reintroduce a conflicting auth model.
    const mode = "seamless";
    const expectedLoginBy = ["mac", "http-pap", "http-chap", "mac-cookie"];
    const normalizeLoginBy = value => this._str(value).split(",").map(part => part.trim().toLowerCase()).filter(Boolean).sort().join(",");
    return this._withConnection("Hotspot server profile authentication sync", async (connection) => {
      const rows = await connection.write("/ip/hotspot/profile/print");
      const item = (Array.isArray(rows) ? rows : []).find(row => this._str(row.name) === name);
      if (!item || !item[".id"]) throw new Error("Hotspot server profile \"" + name + "\" was not found on MikroTik.");
      const expected = expectedLoginBy.slice().sort().join(",");
      let updated = false;
      if (normalizeLoginBy(item["login-by"]) !== expected) {
        await connection.write("/ip/hotspot/profile/set", ["=.id=" + item[".id"], "=login-by=" + expectedLoginBy.join(",")]);
        updated = true;
      }
      const verifiedRows = await connection.write("/ip/hotspot/profile/print");
      const verified = (Array.isArray(verifiedRows) ? verifiedRows : []).find(row => this._str(row.name) === name);
      if (!verified || normalizeLoginBy(verified["login-by"]) !== expected) throw new Error("RouterOS did not retain the requested login-by mode for HotSpot server profile \"" + name + "\".");
      return { name, mode, updated, loginBy: this._str(verified["login-by"]) };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async getHotspotProfiles(options) {
    const timeouts=resolveProbeTimeouts(options);
    return this._withConnection("Hotspot profile query", async (connection) => {
      const rows = await connection.write("/ip/hotspot/user/profile/print");
      return (Array.isArray(rows) ? rows : []).map((item) => ({ id:this._str(item[".id"]), name: this._str(item.name), rateLimit: this._str(item["rate-limit"]), sharedUsers: this._str(item["shared-users"]), sessionTimeout: this._str(item["session-timeout"]), idleTimeout: this._str(item["idle-timeout"]), keepaliveTimeout: this._str(item["keepalive-timeout"]), statusAutorefresh: this._str(item["status-autorefresh"]), raw: item })).filter((item) => item.name && !this._isSystemProfileName(item.name));
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async createHotspotProfile(data, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(data.name).trim();
    if(!name) throw new Error("Hotspot profile name is required.");
    if(this._isSystemProfileName(name)) throw new Error("System/internal profile names are reserved.");
    return this._withConnection("Hotspot profile creation",async(connection)=>{
      const params=this._writeParams({name,"rate-limit":data.rateLimit,"shared-users":data.sharedUsers||1,"session-timeout":data.clearSessionTimeout?undefined:data.sessionTimeout,"keepalive-timeout":data.keepaliveTimeout,"on-login":data.onLogin});
      await connection.write("/ip/hotspot/user/profile/add",params); return {name};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async updateHotspotProfile(data, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(data.name).trim();
    if(!name) throw new Error("Hotspot profile name is required.");
    if(this._isSystemProfileName(name)) throw new Error("System/internal MikroTik profiles are protected and cannot be edited.");
    return this._withConnection("Hotspot profile update",async(connection)=>{
      const rows=await connection.write("/ip/hotspot/user/profile/print");
      const item=(Array.isArray(rows)?rows:[]).find(x=>this._str(x.name)===name);
      if(!item||!item[".id"]) throw new Error("Hotspot profile \""+name+"\" was not found on MikroTik.");
      const params=this._writeParams({".id":item[".id"],"rate-limit":data.rateLimit,"shared-users":data.sharedUsers||1,"session-timeout":data.clearSessionTimeout?undefined:data.sessionTimeout,"keepalive-timeout":data.keepaliveTimeout,"on-login":data.onLogin});
      // Empty rate-limit must be sent explicitly on update to remove any old throttle.
      if(data.rateLimit !== undefined && (data.rateLimit === null || String(data.rateLimit).trim() === "")) params.push("=rate-limit=");
      if(data.clearSessionTimeout)params.push("=session-timeout=");
      await connection.write("/ip/hotspot/user/profile/set",params); return {name,id:this._str(item[".id"])};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async deleteHotspotProfile(nameValue, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(nameValue).trim();
    if(!name) { const error=new Error("Hotspot profile name is required."); error.code="HOTSPOT_PROFILE_NAME_REQUIRED"; error.statusCode=400; throw error; }
    if(name.toLowerCase()==="default" || this._isSystemProfileName(name)) {
      const error=new Error("The built-in default Hotspot profile is protected and cannot be deleted.");
      error.code="HOTSPOT_PROFILE_PROTECTED"; error.statusCode=400; throw error;
    }
    return this._withConnection("Hotspot profile deletion",async(connection)=>{
      const rows=await connection.write("/ip/hotspot/user/profile/print");
      const item=(Array.isArray(rows)?rows:[]).find(x=>this._str(x.name)===name);
      if(!item||!item[".id"]) { const error=new Error("Hotspot profile \""+name+"\" was not found on MikroTik."); error.code="HOTSPOT_PROFILE_NOT_FOUND"; error.statusCode=404; throw error; }
      // Check all configured Hotspot users, including disabled/inactive users.
      const users=await connection.write("/ip/hotspot/user/print");
      const assigned=(Array.isArray(users)?users:[]).filter(user=>this._str(user.profile).trim().toLowerCase()===name.toLowerCase());
      if(assigned.length) {
        const error=new Error("Cannot delete profile: Profile is currently assigned to users. Delete or reassign those users first.");
        error.code="HOTSPOT_PROFILE_IN_USE"; error.statusCode=409; error.details={profile:name,assignedUserCount:assigned.length}; throw error;
      }
      try { await connection.write("/ip/hotspot/user/profile/remove",["=.id="+item[".id"]]); }
      catch(cause) {
        const message=this._str(cause?.message||cause), inUse=/in use|used by|referenced|profile.*user/i.test(message);
        const error=new Error(inUse?"Cannot delete profile: Profile is currently assigned to users. Delete or reassign those users first.":"MikroTik rejected Hotspot profile deletion: "+message);
        error.code=inUse?"HOTSPOT_PROFILE_IN_USE":"HOTSPOT_PROFILE_DELETE_FAILED"; error.statusCode=inUse?409:502; error.cause=cause; throw error;
      }
      return {name,id:this._str(item[".id"])};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  _hotspotExpiryComment(data) {
    const supplied=this._str(data?.comment).trim();
    if(/^Exp: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(supplied)||supplied==="FAZ|DATA_ONLY")return supplied;
    // Legacy date-only comments are made explicit; new duration comments are exact to the second.
    const date=this._str(data?.expiryDate).trim();
    if(/^Exp: \d{4}-\d{2}-\d{2}$/.test(supplied))return supplied+" 23:59:59";
    if(/^\d{4}-\d{2}-\d{2}$/.test(date))return "Exp: "+date+" 23:59:59";
    const validity=this._str(data?.validity).trim();
    const match=validity.match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i);
    if(!match)return "";
    const amount=Number(match[1]),u=match[2].toLowerCase();
    const unitMs=u.startsWith("m")?60*1000:u.startsWith("h")?60*60*1000:u.startsWith("w")?7*24*60*60*1000:24*60*60*1000;
    const expiry=new Date(Date.now()+amount*unitMs);
    const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(expiry);
    const field=type=>parts.find(part=>part.type===type)?.value||"00";
    return "Exp: "+field("year")+"-"+field("month")+"-"+field("day")+" "+field("hour")+":"+field("minute")+":"+field("second");
  }

  async createHotspotUser(data) {
    const macAddress=normalizeHotspotMac(data.macAddress||data.mac_address||data.username),username=macAddress,password=macAddress,profile=this._str(data.profile).trim();
    if(!macAddress)throw new Error("A valid device MAC address is required; Hotspot username and password must both equal the normalized MAC.");
    if(!profile)throw new Error("Hotspot profile is required.");
    const comment=this._hotspotExpiryComment(data);
    return this._withConnection("Hotspot user creation",async connection=>{
      const params=this._writeParams({name:username,password,profile,server:data.server||"all","limit-bytes-total":data.dataLimit||data.limitBytesTotal||data["limit-bytes-total"],"mac-address":macAddress,comment});
      await connection.write("/ip/hotspot/user/add",params);
      return {username,password,macAddress,credentials:"mac"};
    });
  }
  async kickActiveHotspotUser(username,idValue) {
    const name=this._str(username).trim(), requestedId=this._str(idValue).trim();
    if(!name&&!requestedId) throw new Error("Hotspot username or session id is required.");
    return this._withConnection("active Hotspot user kick", async (connection) => {
      let matches=[];
      if(requestedId) matches=[{".id":requestedId,user:name}];
      else {
        const rows=await connection.write("/ip/hotspot/active/print");
        matches=(Array.isArray(rows)?rows:[]).filter((item)=>this._str(item.user)===name && item[".id"]);
      }
      for(const session of matches) await connection.write("/ip/hotspot/active/remove",["=.id="+session[".id"]]);
      return {username:name,kicked:matches.length>0,count:matches.length,id:requestedId||this._str(matches[0]?.[".id"])};
    });
  }

  async forceProvisionHotspotUser(data, options) {
    const timeouts=resolveProbeTimeouts(options);
    const macAddress=normalizeHotspotMac(data.macAddress||data.mac_address||data.username),profile=this._str(data.profile).trim(),validity=this._str(data.validity).trim(),limitBytesTotal=Math.max(0,Number(data.limitBytesTotal)||0),previousUsername=this._str(data.previousUsername).trim(),comment=this._hotspotExpiryComment(data),serverName=this._str(data.server||"all").trim()||"all";
    if(!macAddress||!profile||(!validity&&!limitBytesTotal))throw new Error("Force provisioning requires a valid MAC, profile, and time validity or a data quota.");
    return this._withConnection("Admin force Hotspot provisioning",async connection=>{
      const [users,profiles,hotspotServers,hotspotServerProfiles]=await Promise.all([
        connection.write("/ip/hotspot/user/print"),
        connection.write("/ip/hotspot/user/profile/print"),
        connection.write("/ip/hotspot/print"),
        connection.write("/ip/hotspot/profile/print")
      ]);
      if(!(Array.isArray(profiles)?profiles:[]).some(item=>this._str(item.name).trim()===profile))throw new Error("Selected Hotspot profile does not exist on MikroTik.");
      const servers=Array.isArray(hotspotServers)?hotspotServers:[],serverProfiles=Array.isArray(hotspotServerProfiles)?hotspotServerProfiles:[];
      const applicableServers=serverName.toLowerCase()==="all"?servers:servers.filter(item=>this._str(item.name).trim()===serverName);
      const applicableProfileNames=applicableServers.map(item=>this._str(item.profile).trim()).filter(Boolean);
      const macAuthEnabled=serverProfiles.some(item=>applicableProfileNames.includes(this._str(item.name).trim())&&this._str(item["login-by"]||item.loginBy).split(",").map(value=>value.trim().toLowerCase()).includes("mac"));
      const allUsers=Array.isArray(users)?users:[],user=allUsers.find(item=>this._str(item.name).trim().toUpperCase()===macAddress)||allUsers.find(item=>previousUsername&&this._str(item.name).trim().toUpperCase()===previousUsername.toUpperCase());
      const params=this._writeParams({name:macAddress,password:macAddress,profile,server:serverName,"limit-bytes-total":String(Math.floor(limitBytesTotal)),"mac-address":macAddress,comment,disabled:"no"});
      if(user&&user[".id"]){
        await connection.write("/ip/hotspot/user/set",["=.id="+user[".id"],...params]);
        if(data.resetCounters===true)await connection.write("/ip/hotspot/user/reset-counters",["=.id="+user[".id"]]);
      }else{
        await connection.write("/ip/hotspot/user/add",params);
      }

      // Disconnect only sessions bound to the target MAC/current or previous username.
      // Force provisioning changes the RouterOS credential/profile, so stale active
      // sessions must be removed before the voucher is reported ready for MAC auth.
      const identityNames=new Set([macAddress,previousUsername].map(value=>this._str(value).trim().toUpperCase()).filter(Boolean));
      const matchesIdentity=item=>identityNames.has(this._str(item.user).trim().toUpperCase())||normalizeHotspotMac(item["mac-address"])===macAddress;
      const activeRows=await connection.write("/ip/hotspot/active/print");
      let clearedActiveSessions=0;
      for(const session of (Array.isArray(activeRows)?activeRows:[]).filter(item=>item[".id"]&&matchesIdentity(item))) {
        await connection.write("/ip/hotspot/active/remove",["=.id="+session[".id"]]);
        clearedActiveSessions++;
      }
      const cookieRows=await connection.write("/ip/hotspot/cookie/print");
      let clearedCookies=0;
      for(const cookie of (Array.isArray(cookieRows)?cookieRows:[]).filter(item=>item[".id"]&&matchesIdentity(item))) {
        await connection.write("/ip/hotspot/cookie/remove",["=.id="+cookie[".id"]]);
        clearedCookies++;
      }
      return {username:macAddress,password:macAddress,macAddress,profile,validity,limitBytesTotal,created:!user,resetCounters:Boolean(user&&data.resetCounters===true),credentials:"mac",clearedActiveSessions,clearedCookies,macAuthEnabled};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async rechargeHotspotUser(data, options) {
    const timeouts=resolveProbeTimeouts(options);
    const macAddress=normalizeHotspotMac(data.macAddress||data.mac_address||data.username),username=macAddress,password=macAddress,profile=this._str(data.profile).trim(),validity=this._str(data.validity).trim(),limitBytesTotal=Math.max(0,Number(data.limitBytesTotal)||0),previousUsername=this._str(data.previousUsername).trim();
    if(!macAddress||!profile||(!validity&&!limitBytesTotal))throw new Error("Hotspot recharge requires a valid device MAC, profile, and time validity or a data quota.");
    const limits={"limit-uptime":undefined,"limit-bytes-total":String(Math.floor(limitBytesTotal)),"mac-address":macAddress};
    const comment=this._hotspotExpiryComment(data);
    return this._withConnection("Hotspot user recharge",async(connection)=>{
      const rows=await connection.write("/ip/hotspot/user/print");
      let matches=(Array.isArray(rows)?rows:[]).filter(item=>this._str(item.name).trim().toUpperCase()===username&&item[".id"]);
      if(!matches.length&&previousUsername&&previousUsername!==username)matches=(Array.isArray(rows)?rows:[]).filter(item=>this._str(item.name)===previousUsername&&item[".id"]);
      if(matches.length){
        const item=matches[0];
        const params=this._writeParams({".id":item[".id"],name:username,password,profile,disabled:false,...limits,comment});
        if(password==="")params.push("=password=");
        await connection.write("/ip/hotspot/user/set",params);
        await connection.write("/ip/hotspot/user/reset-counters",["=.id="+item[".id"]]);
        return {username,password,macAddress,profile,validity,limitBytesTotal,created:false,renamedFrom:previousUsername&&previousUsername!==username?previousUsername:null,credentials:"mac"};
      }
      const params=this._writeParams({name:username,password,profile,server:data.server||"all",...limits,comment});
      if(password==="")params.push("=password=");
      await connection.write("/ip/hotspot/user/add",params);
      return {username,password,macAddress,profile,validity,limitBytesTotal,created:true,credentials:"mac"};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async removeHotspotUser(username) {
    const name=this._str(username).trim(); if(!name) throw new Error("Hotspot username is required.");
    return this._withConnection("Hotspot user removal", async (connection) => {
      const rows=await connection.write("/ip/hotspot/user/print");
      const matches=(Array.isArray(rows)?rows:[]).filter((item)=>this._str(item.name)===name && item[".id"]);
      if(!matches.length) throw new Error("Hotspot user \""+name+"\" was not found on MikroTik.");
      for(const item of matches) await connection.write("/ip/hotspot/user/remove", ["=.id="+item[".id"]]);
      return { username:name, removed:matches.length };
    });
  }
  async getActiveHotspotSessions() {
    return this._withConnection("active Hotspot session query", async (connection) => {
      const rows=await connection.write("/ip/hotspot/active/print");
      return (Array.isArray(rows)?rows:[]).map((item)=>({ id:this._str(item[".id"]), username:this._str(item.user), address:this._str(item.address), macAddress:this._str(item["mac-address"]), uptime:this._str(item.uptime), bytesIn:this._number(item["bytes-in"]), bytesOut:this._number(item["bytes-out"]), sessionTimeLeft:this._str(item["session-time-left"]), idleTime:this._str(item["idle-time"]), server:this._str(item.server), profile:this._str(item.profile), raw:item })).filter((item)=>item.username&&item.id);
    });
  }

  async disconnectHotspotActiveSessions({ username = "", macAddress = "", sessionId = "" } = {}, options) {
    const timeouts = resolveProbeTimeouts(options);
    const targetUser = this._str(username).trim().toLowerCase();
    const targetMac = normalizeHotspotMac(macAddress);
    const targetId = this._str(sessionId).trim();
    if (!targetUser && !targetMac && !targetId) throw new Error("A Hotspot username, MAC address, or session ID is required.");
    return this._withConnection("Hotspot active session disconnect", async (connection) => {
      const rows = await connection.write("/ip/hotspot/active/print");
      const matches = (Array.isArray(rows) ? rows : []).filter((item) => {
        if (!item || !item[".id"]) return false;
        if (targetId && this._str(item[".id"]).trim() === targetId) return true;
        if (targetUser && this._str(item.user).trim().toLowerCase() === targetUser) return true;
        if (targetMac && normalizeHotspotMac(item["mac-address"]) === targetMac) return true;
        return false;
      });
      let disconnected = 0;
      for (const session of matches) {
        await connection.write("/ip/hotspot/active/remove", ["=.id=" + session[".id"]]);
        disconnected++;
      }
      return { disconnected };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async clearHotspotUserMac(usernameValue, options) {
    const timeouts = resolveProbeTimeouts(options);
    const target = this._str(usernameValue).trim().toLowerCase();
    if (!target) throw new Error("Hotspot username is required.");
    return this._withConnection("Hotspot user MAC unlock", async (connection) => {
      const rows = await connection.write("/ip/hotspot/user/print");
      const matches = (Array.isArray(rows) ? rows : []).filter((item) => item && item[".id"] && this._str(item.name).trim().toLowerCase() === target);
      let updated = 0;
      for (const user of matches) {
        await connection.write("/ip/hotspot/user/set", ["=.id=" + user[".id"], "=mac-address="]);
        updated++;
      }
      return { updated };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async getRouterIdentity(options) {
    const timeouts = resolveProbeTimeouts(options);
    try {
      return await this._withConnection("MikroTik identity query", async (connection) => {
        const rows = await connection.write("/system/identity/print");
        const name = this._str(Array.isArray(rows) ? rows[0]?.name : rows?.name).trim();
        return name || "MikroTik";
      }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
    } catch (error) {
      console.warn("[MikroTik] Router identity unavailable; using fallback:", error?.message || error);
      return "MikroTik";
    }
  }

  async getIpPools(options) {
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("IP pool query", async (connection) => {
      const rows = await connection.write("/ip/pool/print");
      return (Array.isArray(rows) ? rows : []).map((item) => ({
        id: this._str(item[".id"]),
        name: this._str(item.name),
        ranges: this._str(item.ranges),
        nextPool: this._str(item["next-pool"]) || "none",
        raw: item
      })).filter((item) => item.name && item.id);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async getPoolNameForIp(ip){if(ipv4ToInt(ip)===null)return null;const now=Date.now();if(!this._ipPoolCache||now-this._ipPoolCache.loadedAt>=60000){const pools=await this.getIpPools();this._ipPoolCache={loadedAt:now,pools};}return resolvePoolFromRanges(ip,this._ipPoolCache.pools);}

  async getUsedIpPools() {
    return this._withConnection("IP pool allocation query", async (connection) => {
      const rows = await connection.write("/ip/pool/used/print");
      return (Array.isArray(rows) ? rows : []).map((item) => ({
        id: this._str(item[".id"]),
        pool: this._str(item.pool),
        address: this._str(item.address),
        owner: this._str(item.owner),
        info: this._str(item.info)
      })).filter((item) => item.pool && item.address);
    });
  }

  async createIpPool(data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const name=this._str(data.name).trim(), ranges=this._str(data.ranges).trim(), nextPool=this._str(data.nextPool).trim() || "none";
    if(!name||!ranges) throw new Error("IP pool name and ranges are required.");
    return this._withConnection("IP pool creation",async(connection)=>{
      await connection.write("/ip/pool/add",this._writeParams({name,ranges,"next-pool":nextPool}));
      return {name,ranges,nextPool};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  _extractRouterError(error) {
    const candidates=[error,error?.cause,error?.error,error?.response,error?.data].filter(Boolean);
    for(const item of candidates){
      const message=this._str(item?.message||item?.["=message"]||item?.error).trim();
      const category=this._str(item?.category||item?.["=category"]).trim();
      if(message)return {message,category};
    }
    return {message:"MikroTik rejected the IP pool operation.",category:""};
  }
  async _findIpPool(connection,identifier) {
    const key=this._str(identifier).trim(), rows=await connection.write("/ip/pool/print"), items=Array.isArray(rows)?rows:[];
    const match=items.find(item=>this._str(item[".id"])===key)||items.find(item=>this._str(item.name)===key);
    if(!match||!match[".id"]) throw new Error('MikroTik IP pool "'+key+'" was not found.');
    if(/^default(?:[-_].*)?$/i.test(this._str(match.name))) throw new Error("The default system IP pool cannot be modified.");
    return match;
  }
  async updateIpPool(originalName,data, options) {
     const timeouts = resolveProbeTimeouts(options);
     const key=this._str(originalName).trim();
     const name=this._str(data.name).trim(), ranges=this._str(data.ranges).trim();
     const nextPool=this._str(data.nextPool).trim();
     if(!key) throw new Error("Pool identifier and ranges are required");
     if(!name||!ranges) throw new Error("IP pool name and ranges are required.");
     return this._withConnection("IP pool update",async(connection)=>{
       // Resolve the current RouterOS ID from this live session.
       const item=await this._findIpPool(connection,key);
       const targetId=this._str(item[".id"]).trim();
       const targetNextPool=nextPool&&nextPool.toLowerCase()!=="none"?nextPool:"none";
       const params=[
         "=.id="+targetId,
         "=name="+name,
         "=ranges="+ranges,
         "=next-pool="+targetNextPool
       ];
       await connection.write("/ip/pool/set",params);
       return {id:targetId,name,ranges,nextPool:targetNextPool};
     }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
   }
   async deleteIpPool(originalName, options) {
     const timeouts = resolveProbeTimeouts(options);
     const key=this._str(originalName).trim();
     if(!key) throw new Error("Pool identifier is required");
     return this._withConnection("IP pool deletion",async(connection)=>{
       // Resolve the current RouterOS ID by exact pool name in the same session.
       const item=await this._findIpPool(connection,key);
       const targetId=this._str(item[".id"]).trim();
       await connection.write("/ip/pool/remove",["=.id="+targetId]);
       return {id:targetId,name:this._str(item.name).trim()};
     }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
   }
  // RouterOS Simple Queues are first-match: a static aggregate queue
  // (e.g. subnet target) above dynamic <pppoe-user> queues intercepts
  // traffic first and bypasses package/FUP rate-limit entirely.
  // insert-queue-before=first puts each dynamic queue at the top.
  // Older RouterOS may reject the parameter; retry once without it.
  async _writePppProfile(connection, command, params) {
    try {
      return await connection.write(command, [...params, "=insert-queue-before=first"]);
    } catch (error) {
      const message = this._str(error?.message || error).toLowerCase();
      if (!/insert-queue|unknown|invalid|no such|unsupported|bad parameter/.test(message)) throw error;
      return connection.write(command, params);
    }
  }

  async createProfile(data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const name=this._str(data.name).trim();
    if(!name)throw new Error("Profile name is required.");
    if(this._isSystemProfileName(name))throw new Error("System/internal profile names are reserved.");
    return this._withConnection("PPPoE profile creation",async(connection)=>{
      const params=this._writeParams({
        name,
        "rate-limit":data.rateLimit,
        "local-address":data.localAddress,
        "remote-address":data.remoteAddress,
        "dns-server":data.dnsServer,
        "change-tcp-mss":data.changeTcpMss||"default"
      });
      await this._writePppProfile(connection,"/ppp/profile/add",params);
      return {name};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async updateProfile(identifier,data, options){
    const timeouts = resolveProbeTimeouts(options);
    const key=this._str(identifier).trim();
    if(this._isSystemProfileName(data?.name)||this._isSystemProfileName(key)) throw new Error("System/internal MikroTik PPP profiles are protected and cannot be edited.");
    return this._withConnection("PPPoE profile update",async(connection)=>{
      const rows=await connection.write("/ppp/profile/print");
      const items=Array.isArray(rows)?rows:[];
      const item=items.find(x=>this._str(x[".id"])===key)||items.find(x=>this._str(x.name)===key);
      if(!item||!item[".id"])throw new Error("PPPoE profile not found.");
      if(this._isSystemProfileName(item.name)||this._isSystemProfileName(data?.name))throw new Error("System/internal MikroTik PPP profiles are protected and cannot be edited.");
      const params=[
        "=.id="+item[".id"],
        "=name="+this._str(data.name).trim(),
        "=local-address="+this._str(data.localAddress??data["local-address"]),
        "=remote-address="+this._str(data.remoteAddress??data["remote-address"]),
        "=dns-server="+this._str(data.dnsServer??data["dns-server"]),
        "=change-tcp-mss="+(this._str(data.changeTcpMss??data["change-tcp-mss"])||"default"),
        "=rate-limit="+this._str(data.rateLimit??data["rate-limit"])
      ];
      await this._writePppProfile(connection,"/ppp/profile/set",params);
      return {id:this._str(item[".id"]),name:this._str(data.name).trim()};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async isProfileInUse(profileName, options){
    const timeouts = resolveProbeTimeouts(options);
    const name=this._str(profileName).trim();
    if(!name)return false;
    return this._withConnection("PPPoE profile usage check",async(connection)=>{
      const rows=await connection.write("/ppp/secret/print");
      return (Array.isArray(rows)?rows:[]).some(item=>this._str(item.profile).trim().toLowerCase()===name.toLowerCase());
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async removeProfile(identifier, options){
    const timeouts = resolveProbeTimeouts(options);
    const key=this._str(identifier).trim();
    if(this._isSystemProfileName(key)) throw new Error("System/internal MikroTik PPP profiles are protected and cannot be deleted.");
    return this._withConnection("PPPoE profile removal",async(connection)=>{
      const rows=await connection.write("/ppp/profile/print");
      const items=Array.isArray(rows)?rows:[];
      const item=items.find(x=>this._str(x[".id"])===key)||items.find(x=>this._str(x.name)===key);
      if(!item||!item[".id"])throw new Error("PPPoE profile not found.");
      const profileName=this._str(item.name);
      if(this._isSystemProfileName(profileName))throw new Error("System/internal MikroTik PPP profiles are protected and cannot be deleted.");
      try{
        await connection.write("/ppp/profile/remove",["=.id="+item[".id"]]);
      }catch(error){
        const message=this._str(error?.message||error).trim();
        if(/used|in use|reference|referenced/i.test(message))throw new Error('MikroTik profile "'+profileName+'" is in use and cannot be deleted. Disconnect or reassign its users first.');
        throw error;
      }
      return {id:this._str(item[".id"]),name:profileName,removed:true};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async createSecret(data, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name = this._str(data.username).trim(); const password = this._str(data.password); const profile = this._str(data.profile).trim();
    if (!name || !password || !profile) throw new Error("Username, password, and profile are required.");
    return this._withConnection("PPPoE user creation", async (connection) => { const params = this._writeParams({ name, password, profile, service: "pppoe", "remote-address": data.allowStaticRemoteAddress ? this._validStaticRemoteAddress(data.remoteAddress) : undefined, "caller-id": data.callerId, comment: data.comment, disabled: data.disabled ? "yes" : undefined }); await connection.write("/ppp/secret/add", params); return { username: name }; }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async renewSecret(username, data) {
    const name = this._str(username).trim();
    const comment = this._str(data?.comment).trim();
    if (!name || !comment) throw new Error("PPPoE username and renewal comment are required.");
    return this._withConnection("PPPoE user renewal", async (connection) => {
      const secret = await this._findSecret(connection, name);
      const params = ["=.id=" + secret[".id"], "=comment=" + comment, "=disabled=" + (data?.disabled ? "yes" : "no")];
      const cmdArray=["/ppp/secret/set",...params];
      await connection.write(cmdArray);
      return { username: name, id: this._str(secret[".id"]), disabled: Boolean(data?.disabled), comment };
    });
  }

  async removeCustomer(username) {
    const name = this._str(username).trim();
    if (!name) throw new Error("PPPoE username is required.");
    return this._withConnection("PPPoE customer removal", async (connection) => {
      // Remove active sessions even if the secret was already removed manually.
      const activeRows = await connection.write("/ppp/active/print");
      const active = (Array.isArray(activeRows) ? activeRows : []).filter(item =>
        this._str(item.name).trim().toLowerCase() === name.toLowerCase() && item[".id"]
      );
      for (const session of active) {
        await connection.write("/ppp/active/remove", ["=.id=" + session[".id"]]);
      }

      const secretRows = await connection.write("/ppp/secret/print");
      const secret = (Array.isArray(secretRows) ? secretRows : []).find(item =>
        this._str(item.name).trim().toLowerCase() === name.toLowerCase()
      );
      if (secret && secret[".id"]) {
        await connection.write("/ppp/secret/remove", ["=.id=" + secret[".id"]]);
      }

      // Confirm RouterOS has no matching secret before reporting success.
      const remainingRows = await connection.write("/ppp/secret/print");
      const remains = (Array.isArray(remainingRows) ? remainingRows : []).some(item =>
        this._str(item.name).trim().toLowerCase() === name.toLowerCase()
      );
      if (remains) {
        throw new Error('MikroTik still reports PPPoE secret "' + name + '" after removal.');
      }
      return {
        username: name,
        secretId: this._str(secret?.[".id"]),
        terminatedSessions: active.length,
        removed: Boolean(secret),
        alreadyAbsent: !secret,
        verifiedAbsent: true
      };
    });
  }

  async removeSecret(username) {
    const name = this._str(username).trim();
    if (!name) throw new Error("PPPoE username is required.");

    return this._withConnection("PPPoE user removal", async (connection) => {
      const secret = await this._findSecret(connection, name);
      await connection.write("/ppp/secret/remove", ["=.id=" + secret[".id"]]);
      return { username: name, removed: true };
    });
  }
  async _findSecret(connection, username) { const rows = await connection.write("/ppp/secret/print"); const match = (Array.isArray(rows) ? rows : []).find((item) => this._str(item.name) === username); if (!match || !match[".id"]) throw new Error("PPPoE user \"" + username + "\" was not found on MikroTik."); return match; }
  async updateSecretIdentity(username, data, options) {
    const timeouts=resolveProbeTimeouts(options);
    const oldName = this._str(username).trim();
    const newName = this._str(data?.username).trim();
    if (!oldName || !newName) throw new Error("Current and new PPPoE username are required.");
    return this._withConnection("PPPoE user identity update", async (connection) => {
      const secret = await this._findSecret(connection, oldName);
      const params = [
        "=.id=" + secret[".id"],
        "=name=" + newName,
        "=password=" + this._str(data?.password),
        "=profile=" + this._str(data?.profile),
        ...(data?.allowStaticRemoteAddress && this._validStaticRemoteAddress(data?.remoteAddress)
          ? ["=remote-address=" + this._validStaticRemoteAddress(data?.remoteAddress)]
          : []),
        "=comment=" + this._str(data?.comment),
        "=disabled=" + (data?.disabled ? "yes" : "no")
      ];
      const cmdArray=["/ppp/secret/set",...params];
      await connection.write(cmdArray);
      return { username: newName, previousUsername: oldName, id: this._str(secret[".id"]) };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  _validStaticRemoteAddress(value){
    const ip=this._str(value).trim();
    if(!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip))return undefined;
    if(!ip.split(".").every(octet=>Number(octet)>=0&&Number(octet)<=255))return undefined;
    return ip;
  }

  async updateSecret(username,data,options){
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(username).trim();
    return this._withConnection("PPPoE user update",async(connection)=>{
      const secret=await this._findSecret(connection,name);
      const params=this._writeParams({
        password:data.password,
        profile:data.profile,
        "remote-address":data.allowStaticRemoteAddress ? this._validStaticRemoteAddress(data.remoteAddress) : undefined,
        "caller-id":data.callerId,
        comment:data.comment,
        disabled:data.disabled?"yes":"no"
      });
      const cmdArray=["/ppp/secret/set","=.id="+secret[".id"],...params];
      await connection.write(cmdArray);
      return {username:name};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  // Set (or clear) only the PPPoE secret's caller-id — the MAC lock.
  // _writeParams drops empty values, so clearing the lock must push the
  // empty param manually (same pattern as limit-bytes-total in the hotspot
  // user sync). An empty callerId clears the lock; a MAC locks to it.
  // Nothing else on the secret (password, profile, disabled, comment) is
  // touched here, so lock/unlock never disturbs renew, quarantine or kick.
  async setSecretCallerId(username, callerId, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name = this._str(username).trim();
    if (!name) throw new Error("PPPoE username is required.");
    const supplied = callerId === undefined || callerId === null ? "" : String(callerId).trim();
    const normalized = normalizeMacAddress(callerId);
    if (supplied !== "" && !normalized) throw new Error("Invalid MAC address. Use AA:BB:CC:DD:EE:FF.");
    return this._withConnection("PPPoE caller-id update", async (connection) => {
      const secret = await this._findSecret(connection, name);
      const params = ["=.id=" + secret[".id"], normalized ? "=caller-id=" + normalized : "=caller-id="];
      await connection.write("/ppp/secret/set", params);
      return { username: name, callerId: normalized || "" };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  // Set or clear ONLY the PPPoE secret's remote-address (Static IP) and verify
  // by re-reading /ppp/secret on the same RouterOS connection.
  // RouterOS 7 requires /ppp/secret/unset value-name=remote-address to clear
  // back to Dynamic pool assignment; falls back to empty set only if unset is
  // unsupported on an older router.
  async setSecretRemoteAddress(username, ip, options) {
    const timeouts = resolveProbeTimeouts(options);
    const name = this._str(username).trim();
    if (!name) throw new Error("PPPoE username is required.");
    const supplied = ip === undefined || ip === null ? "" : String(ip).trim();
    const normalizedIp = supplied ? this._validStaticRemoteAddress(supplied) : "";
    if (supplied !== "" && !normalizedIp) throw new Error("Invalid IPv4 address.");
    return this._withConnection("PPPoE remote-address update", async (connection) => {
      const secret = await this._findSecret(connection, name);
      const secretId = secret[".id"];
      if (normalizedIp) {
        await connection.write("/ppp/secret/set", ["=.id=" + secretId, "=remote-address=" + normalizedIp]);
      } else {
        try {
          await connection.write("/ppp/secret/unset", ["=.id=" + secretId, "=value-name=remote-address"]);
        } catch (unsetErr) {
          const msg = this._str(unsetErr?.message || unsetErr).toLowerCase();
          if (/no such command|unknown command/i.test(msg)) {
            await connection.write("/ppp/secret/set", ["=.id=" + secretId, "=remote-address="]);
          } else {
            throw unsetErr;
          }
        }
      }
      // Read-back verification: never report success unless MikroTik actually holds the target state.
      const after = await this._findSecret(connection, name);
      const verifiedIp = this._str(after["remote-address"]).trim();
      if (normalizedIp) {
        if (verifiedIp !== normalizedIp) {
          throw new Error('MikroTik did not confirm remote-address ' + normalizedIp + ' for "' + name + '" (actual: "' + (verifiedIp || "empty") + '").');
        }
      } else if (verifiedIp && verifiedIp !== "0.0.0.0") {
        throw new Error('MikroTik did not clear remote-address for "' + name + '" (still: "' + verifiedIp + '").');
      }
      return { username: name, remoteAddress: normalizedIp || "", verified: true };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async ensureExpiredProfile(){
    const name="EXPIRED-PROFILE";
    const existing=await this.fetchExistingProfiles();
    const profile=(Array.isArray(existing)?existing:[]).find(item=>String(item.name||"").toLowerCase()===name.toLowerCase());
    if(!profile){
      await this.createProfile({name,rateLimit:"1k/1k",changeTcpMss:"default"});
      return {name,rateLimit:"1k/1k",created:true};
    }
    if(String(profile.rateLimit||"").trim()!=="1k/1k"||String(profile.insertQueueBefore||"").trim()!=="first"){
      await this.updateProfile(profile.id||name,{name,rateLimit:"1k/1k",localAddress:profile.localAddress||"",remoteAddress:profile.remoteAddress||"",dnsServer:profile.dnsServer||"",changeTcpMss:profile.changeTcpMss||"default"});
    }
    return {name,rateLimit:"1k/1k",created:false};
  }


  // FUP throttle profile: create if missing, otherwise keep the EXACT
  // RouterOS profile name and sync rate-limit + inherited addressing fields.
  // RouterOS profile names are case-sensitive in /ppp/secret, so returning
  // the live exact name prevents a false mismatch and a broken PPPoE session.
  async ensureFupProfile(data, options){
    const configuredName=this._str(data?.name).trim();
    const rateLimit=normalizeFupRateLimit(data?.rateLimit);
    if(!configuredName||!rateLimit)throw new Error("Valid FUP profile name and RouterOS rate-limit are required.");
    if(this._isSystemProfileName(configuredName))throw new Error("FUP throttle profile name is reserved.");
    const existing=await this.fetchExistingProfiles(options);
    const list=Array.isArray(existing)?existing:[];
    const profile=list.find(item=>String(item.name||"").toLowerCase()===configuredName.toLowerCase());
    const exactName=profile?this._str(profile.name).trim():configuredName;
    const inheritName=this._str(data?.inheritFrom).trim();
    const base=inheritName?list.find(item=>String(item.name||"").toLowerCase()===inheritName.toLowerCase()):null;
    const localAddress=this._str(data?.localAddress).trim()||this._str(base?.localAddress).trim();
    const remoteAddress=this._str(data?.remoteAddress).trim()||this._str(base?.remoteAddress).trim();
    const dnsServer=this._str(data?.dnsServer).trim()||this._str(base?.dnsServer).trim();
    const changeTcpMss=this._str(data?.changeTcpMss).trim()||this._str(base?.changeTcpMss).trim()||"default";
    const desired={name:exactName,rateLimit,localAddress,remoteAddress,dnsServer,changeTcpMss};
    if(!profile){
      await this.createProfile(desired,options);
      return {name:exactName,rateLimit,created:true,updated:false};
    }
    const needsUpdate=this._str(profile.rateLimit).trim()!==rateLimit
      ||this._str(profile.localAddress).trim()!==localAddress
      ||this._str(profile.remoteAddress).trim()!==remoteAddress
      ||this._str(profile.dnsServer).trim()!==dnsServer
      ||this._str(profile.changeTcpMss).trim()!==changeTcpMss
      ||this._str(profile.insertQueueBefore).trim()!=="first";
    if(needsUpdate)await this.updateProfile(profile.id||exactName,desired,options);
    return {name:exactName,rateLimit,created:false,updated:needsUpdate};
  }

  async getSecretProfile(username,options){
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(username).trim();
    if(!name)throw new Error("PPPoE username is required.");
    return this._withConnection("PPPoE secret profile read",async(connection)=>{
      const secret=await this._findSecret(connection,name);
      return {username:name,profile:this._str(secret.profile).trim()};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async changeSecretProfile(username,profileName,options){
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(username).trim();
    const profile=this._str(profileName).trim();
    if(!name||!profile)throw new Error("PPPoE username and profile are required.");
    return this._withConnection("PPPoE package profile change",async(connection)=>{
      const secret=await this._findSecret(connection,name);
      const cmdArray=["/ppp/secret/set","=.id="+secret[".id"],"=profile="+profile];
      await connection.write(cmdArray);
      const verified=await this._findSecret(connection,name);
      if(this._str(verified.profile).trim().toLowerCase()!==profile.toLowerCase()){
        throw new Error("RouterOS profile read-back mismatch for "+name+": expected "+profile+", found "+(this._str(verified.profile).trim()||"(empty)")+".");
      }
      return {username:name,profile,verified:true};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async removeFupQueue(username, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(username).trim();
    if(!name) return {removed:0};
    return this._withConnection("FUP queue cleanup", async(connection)=>{
      const rows=await connection.write("/queue/simple/print");
      const targets=new Set(["<pppoe-"+name.toLowerCase()+">","fup-"+name.toLowerCase(),name.toLowerCase()]);
      let removed=0;
      for(const q of (Array.isArray(rows)?rows:[])){
        if(q[".id"] && targets.has(this._str(q.name).trim().toLowerCase()) && q.dynamic!=="true"){
          await connection.write("/queue/simple/remove",["=.id="+q[".id"]]); removed++;
        }
      }
      return {username:name,removed};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async removeFupProfileIfUnused(profileName, options = {}) {
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(profileName).trim();
    const exclude=this._str(options?.excludeProfile).trim().toLowerCase();
    if(!name) return {removed:false,reason:"empty"};
    if(exclude && name.toLowerCase()===exclude) return {removed:false,reason:"excluded_package_profile"};
    if(this._isSystemProfileName(name) || /^expired(-profile)?$/i.test(name)) {
      return {removed:false,reason:"protected_profile"};
    }
    return this._withConnection("FUP profile cleanup", async(connection)=>{
      const profiles=await connection.write("/ppp/profile/print");
      const target=(Array.isArray(profiles)?profiles:[]).find(p=>this._str(p.name).trim().toLowerCase()===name.toLowerCase());
      if(!target || !target[".id"]) return {removed:false,name,reason:"not_found"};
      const exactName=this._str(target.name).trim();
      if(this._isSystemProfileName(exactName)) return {removed:false,name:exactName,reason:"protected_profile"};
      const secrets=await connection.write("/ppp/secret/print");
      const stillAssigned=(Array.isArray(secrets)?secrets:[]).filter(s=>this._str(s.profile).trim().toLowerCase()===exactName.toLowerCase());
      if(stillAssigned.length>0) {
        return {removed:false,name:exactName,reason:"in_use",stillAssignedCount:stillAssigned.length};
      }
      await connection.write("/ppp/profile/remove",["=.id="+target[".id"]]);
      return {removed:true,id:this._str(target[".id"]),name:exactName};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async toggleSecret(username, disabled, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name=this._str(username).trim();
    return this._withConnection("PPPoE user toggle",async(connection)=>{
      const secret=await this._findSecret(connection,name);
      const cmdArray=["/ppp/secret/set","=.id="+secret[".id"],"=disabled="+(disabled?"yes":"no")];
      await connection.write(cmdArray);
      return {username:name,disabled:Boolean(disabled)};
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  async kickActiveUser(username, options) {
    const timeouts=resolveProbeTimeouts(options);
    const name = this._str(username).trim();
    if (!name) throw new Error("PPPoE username is required to disconnect a session.");
    return this._withConnection("active PPPoE user kick", async (connection) => {
      const rows = await connection.write("/ppp/active/print");
      const normalizedName = name.toLowerCase();
      const matches = (Array.isArray(rows) ? rows : []).filter((item) =>
        this._str(item.name).trim().toLowerCase() === normalizedName &&
        this._str(item.service).trim().toLowerCase() === "pppoe" && Boolean(item[".id"])
      );
      if (!matches.length) return { username: name, kicked: false, count: 0, message: "Customer is already offline; no active PPPoE session was found." };
      for (const session of matches) await connection.write("/ppp/active/remove", ["=.id=" + session[".id"]]);
      return { username: name, kicked: true, count: matches.length, message: "Active PPPoE session disconnected. The customer device can reconnect automatically." };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }
  // =========================================================================
  // Winbox-Replacement RouterOS 7 Management Methods (per-router runtimePool)
  // =========================================================================

  _writeParamsWithOptionalEmpty(values, allowEmptyKeys = []) {
    const emptySet = new Set(allowEmptyKeys);
    const out = [];
    for (const [key, value] of Object.entries(values || {})) {
      if (value === undefined || value === null) continue;
      const text = String(value);
      if (text === "" && !emptySet.has(key)) continue;
      out.push("=" + key + "=" + text);
    }
    return out;
  }

  _requireRouterIdParam(idValue, label = "item") {
    const id = this._str(idValue).trim();
    if (!id || /[\r\n\0]/.test(id)) throw Object.assign(new Error("A valid MikroTik " + label + " ID is required."), { statusCode: 400 });
    return id;
  }

  _firewallBasePath(tableValue) {
    const table = String(tableValue || "").trim().toLowerCase();
    if (!["filter", "nat", "mangle"].includes(table)) {
      throw Object.assign(new Error("Firewall table must be filter, nat, or mangle."), { statusCode: 400 });
    }
    return "/ip/firewall/" + table;
  }

  _mapFirewallRule(item, idx, table) {
    return {
      id: this._str(item[".id"]),
      index: idx,
      table,
      chain: this._str(item.chain),
      action: this._str(item.action),
      protocol: this._str(item.protocol),
      srcAddress: this._str(item["src-address"]),
      dstAddress: this._str(item["dst-address"]),
      srcAddressList: this._str(item["src-address-list"]),
      dstAddressList: this._str(item["dst-address-list"]),
      srcPort: this._str(item["src-port"]),
      dstPort: this._str(item["dst-port"]),
      inInterface: this._str(item["in-interface"]),
      outInterface: this._str(item["out-interface"]),
      inInterfaceList: this._str(item["in-interface-list"]),
      outInterfaceList: this._str(item["out-interface-list"]),
      connectionState: this._str(item["connection-state"]),
      connectionNatState: this._str(item["connection-nat-state"]),
      toAddresses: this._str(item["to-addresses"]),
      toPorts: this._str(item["to-ports"]),
      newPacketMark: this._str(item["new-packet-mark"]),
      newConnectionMark: this._str(item["new-connection-mark"]),
      newRoutingMark: this._str(item["new-routing-mark"]),
      passthrough: item.passthrough !== undefined ? this._bool(item.passthrough) : null,
      bytes: this._number(item.bytes),
      packets: this._number(item.packets),
      disabled: this._bool(item.disabled),
      dynamic: this._bool(item.dynamic),
      invalid: this._bool(item.invalid),
      comment: this._str(item.comment)
    };
  }

  async getLiveTelemetrySnapshot(options) {
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("live router telemetry", async (connection) => {
      const safe = async (cmd) => {
        try { const rows = await connection.write(cmd); return Array.isArray(rows) ? rows : []; }
        catch (_) { return null; }
      };
      const [resourceRows, identityRows, pppActiveRows, hotspotActiveRows] = await Promise.all([
        safe("/system/resource/print"),
        safe("/system/identity/print"),
        safe("/ppp/active/print"),
        safe("/ip/hotspot/active/print")
      ]);
      if (![resourceRows,identityRows,pppActiveRows,hotspotActiveRows].some(Boolean)) throw new Error('Router telemetry unavailable');
      const resource = resourceRows?.[0] || {};
      const identity = identityRows?.[0] || {};
      const totalMemoryBytes = this._number(resource["total-memory"]);
      const freeMemoryBytes = this._number(resource["free-memory"]);
      const memoryAvailable = totalMemoryBytes > 0 && resource['free-memory'] != null && Number.isFinite(Number(resource['free-memory']));
      const usedMemoryBytes = Math.max(0, totalMemoryBytes - freeMemoryBytes);
      const pppoeActiveCount = (pppActiveRows || []).filter(s => {
        const svc = this._str(s.service || "pppoe").toLowerCase();
        return !svc || svc === "pppoe";
      }).length;
      const vpnActiveCount = Math.max(0, (pppActiveRows || []).length - pppoeActiveCount);
      return {
        identity: this._str(identity.name) || "MikroTik",
        boardName: this._str(resource["board-name"] || resource.platform) || "RouterOS",
        version: this._str(resource.version) || "Unknown",
        architecture: this._str(resource["architecture-name"]) || "",
        cpuLoad: resource["cpu-load"] == null ? null : this._number(resource["cpu-load"]),
        cpuCount: this._number(resource["cpu-count"]) || null,
        uptime: this._str(resource.uptime) || "unknown",
        totalMemoryMb: !memoryAvailable ? null : Number((totalMemoryBytes / 1048576).toFixed(1)),
        usedMemoryMb: !memoryAvailable ? null : Number((usedMemoryBytes / 1048576).toFixed(1)),
        freeMemoryMb: !memoryAvailable ? null : Number((freeMemoryBytes / 1048576).toFixed(1)),
        memoryUsagePercent: memoryAvailable ? Number(((usedMemoryBytes / totalMemoryBytes) * 100).toFixed(1)) : null,
        activePppoeSessions: pppActiveRows ? pppoeActiveCount : null,
        activeHotspotSessions: hotspotActiveRows?.length ?? null,
        activeVpnSessions: pppActiveRows ? vpnActiveCount : null,
        activeSessionsTotal: pppActiveRows && hotspotActiveRows ? pppoeActiveCount + hotspotActiveRows.length : null,
        checkedAt: new Date().toISOString()
      };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async collectManageableResources(options) {
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("router resource sync", async (connection) => {
      const warnings = [];
      const safe = async (cmd, label) => {
        try { const rows = await connection.write(cmd); return Array.isArray(rows) ? rows : []; }
        catch (err) { warnings.push(label + ": " + String(err?.message || err).slice(0, 120)); return []; }
      };
      const interfacesRaw = await safe("/interface/print", "interfaces");
      const vlansRaw = await safe("/interface/vlan/print", "vlans");
      const bridgesRaw = await safe("/interface/bridge/print", "bridges");
      const bridgePortsRaw = await safe("/interface/bridge/port/print", "bridge-ports");
      const ipAddressesRaw = await safe("/ip/address/print", "ip-addresses");
      const dhcpServersRaw = await safe("/ip/dhcp-server/print", "dhcp-servers");
      const dhcpNetworksRaw = await safe("/ip/dhcp-server/network/print", "dhcp-networks");
      const interfaceListsRaw = await safe("/interface/list/print", "interface-lists");
      const interfaceListMembersRaw = await safe("/interface/list/member/print", "interface-list-members");
      const pppoeServersRaw = await safe("/interface/pppoe-server/server/print", "pppoe-servers");
      const pppProfilesRaw = await safe("/ppp/profile/print", "ppp-profiles");
      const hotspotServersRaw = await safe("/ip/hotspot/print", "hotspot-servers");
      const hotspotProfilesRaw = await safe("/ip/hotspot/profile/print", "hotspot-server-profiles");
      const hotspotUserProfilesRaw = await safe("/ip/hotspot/user/profile/print", "hotspot-user-profiles");
      const hotspotWalledGardenRaw = await safe("/ip/hotspot/walled-garden/print", "hotspot-walled-garden");
      const ipPoolsRaw = await safe("/ip/pool/print", "ip-pools");
      const servicesRaw = await safe("/ip/service/print", "ip-services");
      const fwFilterRaw = await safe("/ip/firewall/filter/print", "firewall-filter");
      const fwNatRaw = await safe("/ip/firewall/nat/print", "firewall-nat");
      const fwMangleRaw = await safe("/ip/firewall/mangle/print", "firewall-mangle");

      const managedServiceNames = new Set(["api", "api-ssl", "winbox", "ssh", "www", "www-ssl", "ftp", "telnet"]);
      const seenServiceKeys = new Set();
      const mappedServices = [];
      for (const s of servicesRaw) {
        const name = this._str(s.name).trim().toLowerCase();
        const port = Number(s.port);
        if (!managedServiceNames.has(name) || !Number.isInteger(port) || port < 1 || port > 65535) continue;
        const key = `${name}:${port}`;
        if (seenServiceKeys.has(key)) continue;
        seenServiceKeys.add(key);
        mappedServices.push({
          name,
          port,
          disabled: this._bool(s.disabled),
          address: this._str(s.address)
        });
      }

      return {
        interfaces: interfacesRaw.map(i => ({
          id: this._str(i[".id"]),
          name: this._str(i.name),
          type: this._str(i.type || "unknown"),
          mtu: this._str(i.mtu || i["actual-mtu"]),
          macAddress: this._str(i["mac-address"]),
          running: this._bool(i.running),
          disabled: this._bool(i.disabled),
          dynamic: this._bool(i.dynamic),
          comment: this._str(i.comment)
        })).filter(i => i.name),
        vlans: vlansRaw.map(v => ({
          id: this._str(v[".id"]),
          name: this._str(v.name),
          vlanId: this._number(v["vlan-id"]),
          interface: this._str(v.interface),
          mtu: this._str(v.mtu),
          running: this._bool(v.running),
          disabled: this._bool(v.disabled),
          comment: this._str(v.comment)
        })).filter(v => v.name),
        bridges: bridgesRaw.map(b => ({
          id: this._str(b[".id"]),
          name: this._str(b.name),
          protocolMode: this._str(b["protocol-mode"] || "rstp"),
          vlanFiltering: this._bool(b["vlan-filtering"]),
          pvid: this._number(b.pvid) || 1,
          mtu: this._str(b.mtu || b["actual-mtu"]),
          running: this._bool(b.running),
          disabled: this._bool(b.disabled),
          comment: this._str(b.comment)
        })).filter(b => b.name),
        bridgePorts: bridgePortsRaw.map(p => ({
          id: this._str(p[".id"]),
          bridge: this._str(p.bridge),
          interface: this._str(p.interface),
          pvid: this._number(p.pvid) || 1,
          hw: this._bool(p.hw),
          disabled: this._bool(p.disabled),
          dynamic: this._bool(p.dynamic),
          comment: this._str(p.comment)
        })).filter(p => p.bridge && p.interface),
        pppoeServers: pppoeServersRaw.map(s => ({
          id: this._str(s[".id"]),
          serviceName: this._str(s["service-name"] || s.name),
          interface: this._str(s.interface),
          defaultProfile: this._str(s["default-profile"] || "default"),
          oneSessionPerHost: this._bool(s["one-session-per-host"]),
          maxMtu: this._str(s["max-mtu"]),
          maxMru: this._str(s["max-mru"]),
          keepaliveTimeout: this._str(s["keepalive-timeout"]),
          authentication: this._str(s.authentication),
          comment: this._str(s.comment),
          disabled: this._bool(s.disabled)
        })).filter(s => s.serviceName),
        pppProfiles: pppProfilesRaw.map(p => ({
          name: this._str(p.name),
          localAddress: this._str(p["local-address"]),
          remoteAddress: this._str(p["remote-address"]),
          rateLimit: this._str(p["rate-limit"])
        })).filter(p => p.name),
        hotspotServers: hotspotServersRaw.map(h => ({
          id: this._str(h[".id"]),
          name: this._str(h.name),
          interface: this._str(h.interface),
          addressPool: this._str(h["address-pool"]),
          profile: this._str(h.profile || "default"),
          idleTimeout: this._str(h["idle-timeout"]),
          keepaliveTimeout: this._str(h["keepalive-timeout"]),
          addressesPerMac: this._str(h["addresses-per-mac"]),
          comment: this._str(h.comment),
          disabled: this._bool(h.disabled)
        })).filter(h => h.name),
        hotspotServerProfiles: hotspotProfilesRaw.map(hp => ({
          name: this._str(hp.name),
          dnsName: this._str(hp["dns-name"]),
          hotspotAddress: this._str(hp["hotspot-address"])
        })).filter(hp => hp.name),
        ipPools: ipPoolsRaw.map(p => ({
          id: this._str(p[".id"]),
          name: this._str(p.name),
          ranges: this._str(p.ranges),
          nextPool: this._str(p["next-pool"])
        })).filter(p => p.name),
        ipAddresses: ipAddressesRaw.filter(a => !this._bool(a.dynamic)).map(a => ({
          id: this._str(a[".id"]),
          address: this._str(a.address),
          network: this._str(a.network),
          interface: this._str(a.interface),
          disabled: this._bool(a.disabled),
          dynamic: false,
          comment: this._str(a.comment)
        })).filter(a => a.address && a.interface),
        dhcpServers: dhcpServersRaw.map(d => ({
          id: this._str(d[".id"]),
          name: this._str(d.name),
          interface: this._str(d.interface),
          addressPool: this._str(d["address-pool"]),
          leaseTime: this._str(d["lease-time"]),
          disabled: this._bool(d.disabled),
          comment: this._str(d.comment)
        })).filter(d => d.name),
        dhcpNetworks: dhcpNetworksRaw.map(n => ({
          id: this._str(n[".id"]),
          address: this._str(n.address),
          gateway: this._str(n.gateway),
          dnsServer: this._str(n["dns-server"]),
          comment: this._str(n.comment)
        })).filter(n => n.address),
        interfaceLists: interfaceListsRaw.filter(l => !this._bool(l.builtin) && !this._bool(l.dynamic)).map(l => ({
          id: this._str(l[".id"]),
          name: this._str(l.name),
          comment: this._str(l.comment)
        })).filter(l => l.name),
        interfaceListMembers: interfaceListMembersRaw.filter(m => !this._bool(m.dynamic)).map(m => ({
          id: this._str(m[".id"]),
          list: this._str(m.list),
          interface: this._str(m.interface),
          disabled: this._bool(m.disabled)
        })).filter(m => m.list && m.interface),
        hotspotUserProfiles: hotspotUserProfilesRaw.map(up => ({
          id: this._str(up[".id"]),
          name: this._str(up.name),
          addressPool: this._str(up["address-pool"]),
          rateLimit: this._str(up["rate-limit"]),
          sharedUsers: this._str(up["shared-users"]),
          keepaliveTimeout: this._str(up["keepalive-timeout"])
        })).filter(up => up.name),
        hotspotWalledGarden: hotspotWalledGardenRaw.filter(w => !this._bool(w.dynamic)).map(w => ({
          id: this._str(w[".id"]),
          dstHost: this._str(w["dst-host"]),
          dstPort: this._str(w["dst-port"]),
          action: this._str(w.action || "allow"),
          comment: this._str(w.comment),
          disabled: this._bool(w.disabled)
        })).filter(w => w.dstHost || w.dstPort),
        services: mappedServices,
        firewall: {
          filter: fwFilterRaw.map((item, idx) => this._mapFirewallRule(item, idx, "filter")),
          nat: fwNatRaw.map((item, idx) => this._mapFirewallRule(item, idx, "nat")),
          mangle: fwMangleRaw.map((item, idx) => this._mapFirewallRule(item, idx, "mangle"))
        },
        warnings,
        syncedAt: new Date().toISOString()
      };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  // --- PPPoE Servers CRUD (/interface/pppoe-server/server) ---
  async createPppoeServer(data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const serviceName = this._str(data?.serviceName || data?.service_name).trim();
    const iface = this._str(data?.interface).trim();
    if (!serviceName || !iface) throw Object.assign(new Error("PPPoE service name and interface are required."), { statusCode: 400 });
    return this._withConnection("PPPoE server create", async (connection) => {
      const params = this._writeParams({
        "service-name": serviceName,
        interface: iface,
        "default-profile": this._str(data?.defaultProfile || data?.default_profile || "default").trim(),
        "one-session-per-host": data?.oneSessionPerHost === true || data?.one_session_per_host === true ? "yes" : "no",
        "max-mtu": this._str(data?.maxMtu || data?.max_mtu).trim() || undefined,
        "max-mru": this._str(data?.maxMru || data?.max_mru).trim() || undefined,
        "keepalive-timeout": this._str(data?.keepaliveTimeout || data?.keepalive_timeout).trim() || undefined,
        authentication: this._str(data?.authentication).trim() || undefined,
        comment: this._str(data?.comment).trim() || undefined,
        disabled: data?.disabled === true ? "yes" : "no"
      });
      await connection.write("/interface/pppoe-server/server/add", params);
      return { serviceName, interface: iface };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async updatePppoeServer(idValue, data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "PPPoE server");
    return this._withConnection("PPPoE server update", async (connection) => {
      const params = ["=.id=" + id, ...this._writeParamsWithOptionalEmpty({
        "service-name": data?.serviceName ?? data?.service_name,
        interface: data?.interface,
        "default-profile": data?.defaultProfile ?? data?.default_profile,
        "one-session-per-host": data?.oneSessionPerHost !== undefined || data?.one_session_per_host !== undefined
          ? ((data.oneSessionPerHost === true || data.one_session_per_host === true) ? "yes" : "no")
          : undefined,
        "max-mtu": data?.maxMtu ?? data?.max_mtu,
        "max-mru": data?.maxMru ?? data?.max_mru,
        "keepalive-timeout": data?.keepaliveTimeout ?? data?.keepalive_timeout,
        authentication: data?.authentication,
        comment: data?.comment,
        disabled: data?.disabled !== undefined ? (data.disabled === true ? "yes" : "no") : undefined
      }, ["comment"])];
      await connection.write("/interface/pppoe-server/server/set", params);
      return { id };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async togglePppoeServer(idValue, disabled, options) {
    return this.updatePppoeServer(idValue, { disabled: Boolean(disabled) }, options);
  }

  async deletePppoeServer(idValue, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "PPPoE server");
    return this._withConnection("PPPoE server remove", async (connection) => {
      await connection.write("/interface/pppoe-server/server/remove", ["=.id=" + id]);
      return { id, deleted: true };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  // --- Hotspot Servers CRUD (/ip/hotspot) ---
  async getHotspotServersAll(options) {
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("Hotspot server list", async (connection) => {
      const rows = await connection.write("/ip/hotspot/print");
      return (Array.isArray(rows) ? rows : []).map(item => ({
        id: this._str(item[".id"]),
        name: this._str(item.name),
        interface: this._str(item.interface),
        addressPool: this._str(item["address-pool"]),
        profile: this._str(item.profile || "default"),
        idleTimeout: this._str(item["idle-timeout"]),
        keepaliveTimeout: this._str(item["keepalive-timeout"]),
        addressesPerMac: this._str(item["addresses-per-mac"]),
        comment: this._str(item.comment),
        disabled: this._bool(item.disabled)
      })).filter(item => item.name);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async createHotspotServer(data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const name = this._str(data?.name).trim();
    const iface = this._str(data?.interface).trim();
    if (!name || !iface) throw Object.assign(new Error("Hotspot server name and interface are required."), { statusCode: 400 });
    return this._withConnection("Hotspot server create", async (connection) => {
      const params = this._writeParams({
        name,
        interface: iface,
        "address-pool": this._str(data?.addressPool || data?.address_pool || "none").trim(),
        profile: this._str(data?.profile || "default").trim(),
        "idle-timeout": this._str(data?.idleTimeout || data?.idle_timeout).trim() || undefined,
        "keepalive-timeout": this._str(data?.keepaliveTimeout || data?.keepalive_timeout).trim() || undefined,
        "addresses-per-mac": this._str(data?.addressesPerMac || data?.addresses_per_mac).trim() || undefined,
        comment: this._str(data?.comment).trim() || undefined,
        disabled: data?.disabled === true ? "yes" : "no"
      });
      await connection.write("/ip/hotspot/add", params);
      return { name, interface: iface };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async updateHotspotServer(idValue, data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "Hotspot server");
    return this._withConnection("Hotspot server update", async (connection) => {
      const params = ["=.id=" + id, ...this._writeParamsWithOptionalEmpty({
        name: data?.name,
        interface: data?.interface,
        "address-pool": data?.addressPool ?? data?.address_pool,
        profile: data?.profile,
        "idle-timeout": data?.idleTimeout ?? data?.idle_timeout,
        "keepalive-timeout": data?.keepaliveTimeout ?? data?.keepalive_timeout,
        "addresses-per-mac": data?.addressesPerMac ?? data?.addresses_per_mac,
        comment: data?.comment,
        disabled: data?.disabled !== undefined ? (data.disabled === true ? "yes" : "no") : undefined
      }, ["comment"])];
      await connection.write("/ip/hotspot/set", params);
      return { id };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async toggleHotspotServer(idValue, disabled, options) {
    return this.updateHotspotServer(idValue, { disabled: Boolean(disabled) }, options);
  }

  async deleteHotspotServer(idValue, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "Hotspot server");
    return this._withConnection("Hotspot server remove", async (connection) => {
      await connection.write("/ip/hotspot/remove", ["=.id=" + id]);
      return { id, deleted: true };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  // --- VLANs CRUD (/interface/vlan) ---
  async getVlans(options) {
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("VLAN list", async (connection) => {
      const rows = await connection.write("/interface/vlan/print");
      return (Array.isArray(rows) ? rows : []).map(v => ({
        id: this._str(v[".id"]),
        name: this._str(v.name),
        vlanId: this._number(v["vlan-id"]),
        interface: this._str(v.interface),
        mtu: this._str(v.mtu),
        running: this._bool(v.running),
        disabled: this._bool(v.disabled),
        comment: this._str(v.comment)
      })).filter(v => v.name);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async createVlan(data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const name = this._str(data?.name).trim();
    const iface = this._str(data?.interface).trim();
    const vlanId = Number(data?.vlanId ?? data?.vlan_id);
    if (!name || !iface) throw Object.assign(new Error("VLAN name and parent interface are required."), { statusCode: 400 });
    if (!Number.isInteger(vlanId) || vlanId < 1 || vlanId > 4094) {
      throw Object.assign(new Error("VLAN ID must be an integer between 1 and 4094."), { statusCode: 400 });
    }
    return this._withConnection("VLAN create", async (connection) => {
      const params = this._writeParams({
        name,
        "vlan-id": String(vlanId),
        interface: iface,
        mtu: this._str(data?.mtu).trim() || undefined,
        comment: this._str(data?.comment).trim() || undefined,
        disabled: data?.disabled === true ? "yes" : "no"
      });
      await connection.write("/interface/vlan/add", params);
      return { name, vlanId, interface: iface };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async updateVlan(idValue, data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "VLAN");
    const vlanRaw = data?.vlanId ?? data?.vlan_id;
    let vlanStr;
    if (vlanRaw !== undefined && vlanRaw !== null && String(vlanRaw).trim() !== "") {
      const parsed = Number(vlanRaw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 4094) {
        throw Object.assign(new Error("VLAN ID must be an integer between 1 and 4094."), { statusCode: 400 });
      }
      vlanStr = String(parsed);
    }
    return this._withConnection("VLAN update", async (connection) => {
      const params = ["=.id=" + id, ...this._writeParamsWithOptionalEmpty({
        name: data?.name,
        "vlan-id": vlanStr,
        interface: data?.interface,
        mtu: data?.mtu,
        comment: data?.comment,
        disabled: data?.disabled !== undefined ? (data.disabled === true ? "yes" : "no") : undefined
      }, ["comment"])];
      await connection.write("/interface/vlan/set", params);
      return { id };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async toggleVlan(idValue, disabled, options) {
    return this.updateVlan(idValue, { disabled: Boolean(disabled) }, options);
  }

  async deleteVlan(idValue, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "VLAN");
    return this._withConnection("VLAN remove", async (connection) => {
      await connection.write("/interface/vlan/remove", ["=.id=" + id]);
      return { id, deleted: true };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  // --- Bridges & Bridge Ports CRUD (/interface/bridge, /interface/bridge/port) ---
  async getBridges(options) {
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("Bridge list", async (connection) => {
      const rows = await connection.write("/interface/bridge/print");
      return (Array.isArray(rows) ? rows : []).map(b => ({
        id: this._str(b[".id"]),
        name: this._str(b.name),
        protocolMode: this._str(b["protocol-mode"] || "rstp"),
        vlanFiltering: this._bool(b["vlan-filtering"]),
        pvid: this._number(b.pvid) || 1,
        mtu: this._str(b.mtu || b["actual-mtu"]),
        running: this._bool(b.running),
        disabled: this._bool(b.disabled),
        comment: this._str(b.comment)
      })).filter(b => b.name);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async createBridge(data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const name = this._str(data?.name).trim();
    if (!name) throw Object.assign(new Error("Bridge name is required."), { statusCode: 400 });
    return this._withConnection("Bridge create", async (connection) => {
      const params = this._writeParams({
        name,
        "protocol-mode": this._str(data?.protocolMode || data?.protocol_mode || "rstp").trim(),
        "vlan-filtering": data?.vlanFiltering === true || data?.vlan_filtering === true ? "yes" : "no",
        pvid: data?.pvid ? String(Number(data.pvid)) : undefined,
        comment: this._str(data?.comment).trim() || undefined
      });
      await connection.write("/interface/bridge/add", params);
      return { name };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async updateBridge(idValue, data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "Bridge");
    return this._withConnection("Bridge update", async (connection) => {
      const params = ["=.id=" + id, ...this._writeParamsWithOptionalEmpty({
        name: data?.name,
        "protocol-mode": data?.protocolMode ?? data?.protocol_mode,
        "vlan-filtering": data?.vlanFiltering !== undefined || data?.vlan_filtering !== undefined
          ? ((data.vlanFiltering === true || data.vlan_filtering === true) ? "yes" : "no")
          : undefined,
        pvid: data?.pvid !== undefined && data?.pvid !== "" ? String(Number(data.pvid)) : undefined,
        comment: data?.comment,
        disabled: data?.disabled !== undefined ? (data.disabled === true ? "yes" : "no") : undefined
      }, ["comment"])];
      await connection.write("/interface/bridge/set", params);
      return { id };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async deleteBridge(idValue, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "Bridge");
    return this._withConnection("Bridge remove", async (connection) => {
      await connection.write("/interface/bridge/remove", ["=.id=" + id]);
      return { id, deleted: true };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async getBridgePorts(options) {
    const timeouts = resolveProbeTimeouts(options);
    return this._withConnection("Bridge port list", async (connection) => {
      const rows = await connection.write("/interface/bridge/port/print");
      return (Array.isArray(rows) ? rows : []).map(p => ({
        id: this._str(p[".id"]),
        bridge: this._str(p.bridge),
        interface: this._str(p.interface),
        pvid: this._number(p.pvid) || 1,
        hw: this._bool(p.hw),
        disabled: this._bool(p.disabled),
        dynamic: this._bool(p.dynamic),
        comment: this._str(p.comment)
      })).filter(p => p.bridge && p.interface);
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async addBridgePort(data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const bridge = this._str(data?.bridge).trim();
    const iface = this._str(data?.interface).trim();
    if (!bridge || !iface) throw Object.assign(new Error("Bridge and interface are required."), { statusCode: 400 });
    return this._withConnection("Bridge port add", async (connection) => {
      const params = this._writeParams({
        bridge,
        interface: iface,
        pvid: data?.pvid ? String(Number(data.pvid)) : undefined,
        comment: this._str(data?.comment).trim() || undefined
      });
      await connection.write("/interface/bridge/port/add", params);
      return { bridge, interface: iface };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async updateBridgePort(idValue, data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "Bridge port");
    return this._withConnection("Bridge port update", async (connection) => {
      const params = ["=.id=" + id, ...this._writeParamsWithOptionalEmpty({
        bridge: data?.bridge,
        interface: data?.interface,
        pvid: data?.pvid !== undefined && data?.pvid !== "" ? String(Number(data.pvid)) : undefined,
        comment: data?.comment,
        disabled: data?.disabled !== undefined ? (data.disabled === true ? "yes" : "no") : undefined
      }, ["comment"])];
      await connection.write("/interface/bridge/port/set", params);
      return { id };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async removeBridgePort(idValue, options) {
    const timeouts = resolveProbeTimeouts(options);
    const id = this._requireRouterIdParam(idValue, "Bridge port");
    return this._withConnection("Bridge port remove", async (connection) => {
      await connection.write("/interface/bridge/port/remove", ["=.id=" + id]);
      return { id, deleted: true };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  // --- Firewall Filter / NAT / Mangle CRUD (/ip/firewall/{filter,nat,mangle}) ---
  async getFirewallRules(tableValue, options) {
    const timeouts = resolveProbeTimeouts(options);
    const base = this._firewallBasePath(tableValue);
    const table = String(tableValue).trim().toLowerCase();
    return this._withConnection("Firewall " + table + " list", async (connection) => {
      const rows = await connection.write(base + "/print");
      return (Array.isArray(rows) ? rows : []).map((item, idx) => this._mapFirewallRule(item, idx, table));
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async addFirewallRule(tableValue, data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const base = this._firewallBasePath(tableValue);
    const chain = this._str(data?.chain).trim();
    const action = this._str(data?.action).trim();
    if (!chain || !action) throw Object.assign(new Error("Firewall rule chain and action are required."), { statusCode: 400 });
    return this._withConnection("Firewall " + tableValue + " add", async (connection) => {
      const params = this._writeParams({
        chain,
        action,
        protocol: this._str(data?.protocol).trim() || undefined,
        "src-address": this._str(data?.srcAddress ?? data?.src_address).trim() || undefined,
        "dst-address": this._str(data?.dstAddress ?? data?.dst_address).trim() || undefined,
        "src-address-list": this._str(data?.srcAddressList ?? data?.src_address_list).trim() || undefined,
        "dst-address-list": this._str(data?.dstAddressList ?? data?.dst_address_list).trim() || undefined,
        "src-port": this._str(data?.srcPort ?? data?.src_port).trim() || undefined,
        "dst-port": this._str(data?.dstPort ?? data?.dst_port).trim() || undefined,
        "in-interface": this._str(data?.inInterface ?? data?.in_interface).trim() || undefined,
        "out-interface": this._str(data?.outInterface ?? data?.out_interface).trim() || undefined,
        "in-interface-list": this._str(data?.inInterfaceList ?? data?.in_interface_list).trim() || undefined,
        "out-interface-list": this._str(data?.outInterfaceList ?? data?.out_interface_list).trim() || undefined,
        "connection-state": this._str(data?.connectionState ?? data?.connection_state).trim() || undefined,
        "to-addresses": this._str(data?.toAddresses ?? data?.to_addresses).trim() || undefined,
        "to-ports": this._str(data?.toPorts ?? data?.to_ports).trim() || undefined,
        "new-packet-mark": this._str(data?.newPacketMark ?? data?.new_packet_mark).trim() || undefined,
        "new-connection-mark": this._str(data?.newConnectionMark ?? data?.new_connection_mark).trim() || undefined,
        "new-routing-mark": this._str(data?.newRoutingMark ?? data?.new_routing_mark).trim() || undefined,
        passthrough: data?.passthrough !== undefined && data?.passthrough !== null && data?.passthrough !== ""
          ? (data.passthrough === true || data.passthrough === "yes" ? "yes" : "no")
          : undefined,
        "place-before": this._str(data?.placeBefore ?? data?.place_before).trim() || undefined,
        comment: this._str(data?.comment).trim() || undefined,
        disabled: data?.disabled === true ? "yes" : "no"
      });
      await connection.write(base + "/add", params);
      return { chain, action };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async updateFirewallRule(tableValue, idValue, data, options) {
    const timeouts = resolveProbeTimeouts(options);
    const base = this._firewallBasePath(tableValue);
    const id = this._requireRouterIdParam(idValue, "firewall rule");
    return this._withConnection("Firewall " + tableValue + " update", async (connection) => {
      const params = ["=.id=" + id, ...this._writeParamsWithOptionalEmpty({
        chain: data?.chain,
        action: data?.action,
        protocol: data?.protocol,
        "src-address": data?.srcAddress ?? data?.src_address,
        "dst-address": data?.dstAddress ?? data?.dst_address,
        "src-address-list": data?.srcAddressList ?? data?.src_address_list,
        "dst-address-list": data?.dstAddressList ?? data?.dst_address_list,
        "src-port": data?.srcPort ?? data?.src_port,
        "dst-port": data?.dstPort ?? data?.dst_port,
        "in-interface": data?.inInterface ?? data?.in_interface,
        "out-interface": data?.outInterface ?? data?.out_interface,
        "in-interface-list": data?.inInterfaceList ?? data?.in_interface_list,
        "out-interface-list": data?.outInterfaceList ?? data?.out_interface_list,
        "connection-state": data?.connectionState ?? data?.connection_state,
        "to-addresses": data?.toAddresses ?? data?.to_addresses,
        "to-ports": data?.toPorts ?? data?.to_ports,
        "new-packet-mark": data?.newPacketMark ?? data?.new_packet_mark,
        "new-connection-mark": data?.newConnectionMark ?? data?.new_connection_mark,
        "new-routing-mark": data?.newRoutingMark ?? data?.new_routing_mark,
        passthrough: data?.passthrough !== undefined && data?.passthrough !== null && data?.passthrough !== ""
          ? (data.passthrough === true || data.passthrough === "yes" ? "yes" : "no")
          : undefined,
        comment: data?.comment,
        disabled: data?.disabled !== undefined ? (data.disabled === true ? "yes" : "no") : undefined
      }, ["comment", "src-address", "dst-address", "src-port", "dst-port", "in-interface", "out-interface", "to-addresses", "to-ports"])];
      await connection.write(base + "/set", params);
      return { id };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  async toggleFirewallRule(tableValue, idValue, disabled, options) {
    return this.updateFirewallRule(tableValue, idValue, { disabled: Boolean(disabled) }, options);
  }

  async deleteFirewallRule(tableValue, idValue, options) {
    const timeouts = resolveProbeTimeouts(options);
    const base = this._firewallBasePath(tableValue);
    const id = this._requireRouterIdParam(idValue, "firewall rule");
    return this._withConnection("Firewall " + tableValue + " remove", async (connection) => {
      await connection.write(base + "/remove", ["=.id=" + id]);
      return { id, deleted: true };
    }, undefined, timeouts.operationTimeoutMs, timeouts.handshakeTimeoutMs);
  }

  // Used only by the status prober for a discarded, dedicated read client.
  retireProbeClient() {
    this._probeRetired = true;
    this._resetPersistentConnection(this._connection, 'probe deadline').catch(() => {});
  }

  async close() {
    await this._operationQueue;
    const pendingConnection = this._connectionPromise;
    if (pendingConnection) {
      try {
        await pendingConnection;
      } catch (error) {
        console.warn('[MikroTik Connection] Pending handshake ended during runtime close', {
          routerId: this.routerId, message: error?.message || String(error)
        });
      }
    }
    const connection = this._connection;
    this._connection = null;
    this._connectionKey = null;
    this._connectionPromise = null;
    this._connectionPromiseKey = null;
    this.invalidateConfigCache();
    this._ipPoolCache = null;

    if (connection) await this._safeClose(connection);
  }
}

const RouterRuntimePool = require('./RouterRuntimePool');
const canonicalRuntime = new MikroTikService();
canonicalRuntime.ipv4ToInt = ipv4ToInt;
canonicalRuntime.ipMatchesPoolRange = ipMatchesPoolRange;
canonicalRuntime.resolvePoolFromRanges = resolvePoolFromRanges;
canonicalRuntime.normalizeHotspotMac = normalizeHotspotMac;
const runtimePool = new RouterRuntimePool({
  createRuntime: router => new MikroTikService(String(router.id)),
  maxRuntimes: Number.parseInt(process.env.MIKROTIK_MAX_ROUTER_RUNTIMES || '100', 10)
});
const activeSessionFailureLogAt = new Map();
// In-process last-known sessions protect dashboards from brief VPN/WAN flaps.
const ACTIVE_SESSION_FAILURE_LOG_INTERVAL_MS = 60000;

async function resolveActiveRouter(routerId) {
  const database = require('../db');
  const suppliedId = routerId == null || String(routerId).trim() === '' ? null : String(routerId).trim();
  if (suppliedId && !/^[1-9]\d*$/.test(suppliedId)) {
    throw Object.assign(new TypeError('A positive integer router ID is required.'), { statusCode: 400, code: 'INVALID_ROUTER_ID' });
  }
  const result = suppliedId
    ? await database.query(
        "SELECT id,router_name,host,api_type,api_port,username,password_encrypted,is_active,use_ssl,timeout_ms,status FROM router_devices WHERE id=$1 AND is_active=TRUE AND api_type='native_api' LIMIT 2",
        [suppliedId]
      )
    : await database.query(
        "SELECT id,router_name,host,api_type,api_port,username,password_encrypted,is_active,use_ssl,timeout_ms,status FROM router_devices WHERE is_active=TRUE AND api_type='native_api' ORDER BY id ASC LIMIT 2"
      );
  const rows = result.rows || [];
  if (rows.length !== 1) {
    const error = new Error(rows.length === 0
      ? (suppliedId ? 'Selected router was not found, inactive, or is not a native API router.' : 'No active native API router is configured.')
      : 'Multiple active native API routers exist. Select a router by ID.');
    error.statusCode = rows.length > 1 ? 409 : (suppliedId ? 404 : 503);
    error.code = rows.length > 1 ? 'MULTIPLE_ACTIVE_ROUTERS' : 'ROUTER_NOT_FOUND';
    throw error;
  }
  return rows[0];
}
async function getAllActiveSessionsWithStatus() {
  const database = require('../db');
  const result = await database.query(
    "SELECT id,router_name,host,api_port,username,password_encrypted,use_ssl,vpn_client_id FROM router_devices " +
    "WHERE is_active=TRUE AND api_type='native_api' ORDER BY id ASC"
  );
  const routers = result.rows || [];
  const outcomes = await Promise.all(routers.map(async router => {
    const routerId = String(router.id);
    try {
      const runtime = await runtimePool.getRuntime(router);
      if (endpointPolicy.managed(router.host)) {
        await endpointPolicy.verifySaved(router,require('./tenantContext').requireTenantId(),database);
      }
      // Reuse this fresh row for the poll instead of issuing a second DB lookup inside the API timeout window.
      const config = {
        host: String(router.host || '').trim(),
        port: Number(router.api_port),
        user: String(router.username || '').trim(),
        password: deviceCredentials.decrypt(router.password_encrypted),
        use_ssl: endpointPolicy.transport(router.use_ssl,router.api_port)
      };
      const report = await runtime.getActiveSessionsSafe(config);
      if (report.reachable) {
        activeSessionFailureLogAt.delete(routerId);
        return { router, sessions: report.sessions, reachable: true, latencyMs: report.latencyMs, lastSyncAt: report.checkedAt };
      }
      const now = Date.now(), lastLoggedAt = activeSessionFailureLogAt.get(routerId) || 0;
      if (now - lastLoggedAt >= ACTIVE_SESSION_FAILURE_LOG_INTERVAL_MS) {
        console.warn('[MikroTik Active Sessions] Router API unavailable', {
          routerId, routerName: String(router.router_name || ''), code: report.errorCode || null,
          message: report.error || 'Router API unavailable'
        });
        activeSessionFailureLogAt.set(routerId, now);
      }
      return { router, sessions: [], reachable: false, latencyMs: report.latencyMs, lastSyncAt: report.checkedAt,
        error: { id: routerId, name: String(router.router_name || ''), code: report.errorCode || "ROUTER_UNREACHABLE",
          message: report.error || "Router API unavailable", reachable: false } };
    } catch (error) {
      return { router, sessions: [], reachable: false, error: { id: routerId,
        name: String(router.router_name || ''), code: error?.code || "ROUTER_UNREACHABLE",
        message: String(error?.message || error).slice(0, 240), reachable: false } };
    }
  }));
  const reachableRouterCount = outcomes.filter(item => item.reachable).length;
  const failedRouters = outcomes.filter(item => !item.reachable).map(item => item.error);
  const sessions = outcomes.flatMap(({ router, sessions: rows }) => rows.map(session => ({
    ...session, routerId: String(router.id), routerName: String(router.router_name || ''), connectionState: 'online'
  })));
  const liveSync = routers.length === 0 ? 'unavailable' : failedRouters.length === 0 ? 'ok' :
    reachableRouterCount > 0 ? 'partial' : 'unavailable';
  return { sessions, liveSync, routerCount: routers.length, reachableRouterCount,
    failedRouterCount: failedRouters.length, failedRouters,
    lastSyncAt: outcomes.map(item => item.lastSyncAt).filter(Boolean).sort().at(-1) || null,
    latencyMs: outcomes.filter(item => item.reachable).map(item => item.latencyMs).filter(Number.isFinite).reduce((a,b)=>a+b,0),
    activeCount: liveSync === 'ok' ? sessions.length : null };
}
async function getAllActiveSessions() {
  const result = await getAllActiveSessionsWithStatus();
  return result.sessions;
}
async function getMikroTikService(routerId) {
  const router = await resolveActiveRouter(routerId);
  return runtimePool.getRuntime(router);
}
const mikrotikService = new Proxy(canonicalRuntime, {
  get(target, property, receiver) {
    if (property === 'getActiveSessions' || property === 'getAllActiveSessions') return getAllActiveSessions;
    if (property === 'getAllActiveSessionsWithStatus') return getAllActiveSessionsWithStatus;
    if (property === 'resolveActiveRouter') return resolveActiveRouter;
    if (property === 'getMikroTikService') return Object.prototype.hasOwnProperty.call(target, property) ? target[property].bind(target) : getMikroTikService;
    if (property === 'runtimePool') return runtimePool;
    if (property === 'MikroTikService') return MikroTikService;
    const value = Reflect.get(target, property, receiver);
    if (typeof value !== 'function' || typeof property !== 'string') return value;
    if (property.startsWith('_') || property === 'constructor' || property === 'close' || property === 'invalidateConfigCache') {
      return value.bind(target);
    }
    if (Object.prototype.hasOwnProperty.call(target, property)) return value.bind(target);
    if (property === 'testConnection') {
      return (...args) => {
        if (args[0] && typeof args[0] === 'object' && Object.keys(args[0]).length) return value.apply(target, args);
        return getMikroTikService().then(runtime => {
          if (runtime === mikrotikService) throw new Error('MikroTik runtime resolved to the service proxy; refusing recursive testConnection call.');
          return runtime.testConnection();
        });
      };
    }
    return (...args) => getMikroTikService().then(runtime => {
      // A test stub (or misconfiguration) can make runtimePool.getRuntime
      // return the service proxy itself. Calling a method on it would
      // re-enter this trap forever and explode the process with unbounded
      // promises ("Map maximum size exceeded"). Fail fast instead: callers
      // treat a rejected secret/session read as "router unreadable".
      if (runtime === mikrotikService) throw new Error('MikroTik runtime resolved to the service proxy; refusing recursive ' + property + ' call.');
      return runtime[property](...args);
    });
  }
});
module.exports = mikrotikService;
