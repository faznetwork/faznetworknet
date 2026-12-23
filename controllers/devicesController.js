const oltPolicy = require('../services/olt/endpointPolicy');
const db = require("../db");
const tenantContext = require("../services/tenantContext");
const mikrotikService = require("../services/mikrotikService");
const deviceCredentials = require("../services/deviceCredentials");

const TYPES = new Set(["mikrotik","olt","onu","ont","access_point","cpe","other"]);
function clean(value, max = 240) { return String(value ?? "").trim().slice(0, max); }
function sendError(res, error) {
  if (error.statusCode === 409 || error.code === '23505') {
    return res.status(409).json({ success:false, code:'DEVICE_DUPLICATE', message:'Device name or endpoint already registered.' });
  }
  console.error("[Devices API]", error?.message || error);
  return res.status(error?.statusCode || 500).json({ success: false, message: error?.message || "Device operation failed." });
}
const DEVICE_FIELDS = `id, device_type AS "deviceType", name, vendor, model,
             host(management_ip) AS "managementIp", management_port AS "managementPort", management_username AS "managementUsername", (encrypted_management_password IS NOT NULL) AS "hasManagementPassword", mac_address::text AS "macAddress",
             serial_number AS "serialNumber", location, parent_device_id AS "parentDeviceId",
             router_id AS "routerId", pop_id AS "popId", zone_id AS "zoneId",
             notes, last_seen_at AS "lastSeenAt", created_at AS "createdAt", updated_at AS "updatedAt",
             connection_mode AS "connectionMode", snmp_version AS "snmpVersion", snmp_port AS "snmpPort",
             (snmp_community_encrypted IS NOT NULL) AS "hasSnmpCommunity", protocol, technology, oid_overrides AS "oidOverrides",
             last_test_at AS "lastTestAt", last_test_status AS "lastTestStatus", last_test_message AS "lastTestMessage"`;

async function oltAssignments(body, stored = {}, { requireRouter = false } = {}) {
  const tenantId = tenantContext.requireTenantId();
  const values = {};
  for (const [key, column, table, max] of [
    ["routerId", "router_id", "router_devices", Number.MAX_SAFE_INTEGER],
    ["popId", "pop_id", "pops", Number.MAX_SAFE_INTEGER],
    ["zoneId", "zone_id", "zones", 2147483647]
  ]) {
    const raw = Object.hasOwn(body, key) ? body[key] : Object.hasOwn(body, column) ? body[column] : stored[key];
    if (raw == null || raw === "") {
      values[key] = null;
      continue;
    }
    const id = Number(raw);
    if (!["string", "number"].includes(typeof raw) || !/^[1-9]\d*$/.test(String(raw)) ||
        !Number.isSafeInteger(id) || id > max) {
      throw Object.assign(new Error(`Invalid ${key} for this tenant.`), { statusCode: 400 });
    }
    const found = await db.query(`SELECT id${table === "pops" ? ", router_id" : ""} FROM ${table} WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
    if (!found.rowCount) {
      throw Object.assign(new Error(`Invalid ${key} for this tenant.`), { statusCode: 400 });
    }
    if (table === "pops" && values.routerId && found.rows[0].router_id != null && Number(found.rows[0].router_id) !== values.routerId) {
      throw Object.assign(new Error("Selected POP belongs to a different MikroTik router."), { statusCode: 400 });
    }
    values[key] = id;
  }
  if (requireRouter && !values.routerId) {
    throw Object.assign(new Error("MikroTik Router is required for an OLT device."), { statusCode: 400 });
  }
  return values;
}

function applyOltEndpointOverrides(base, body) {
  const next = { ...(base && typeof base === 'object' ? base : {}) };
  if (Object.hasOwn(body, 'webuiUrl')) {
    const raw = clean(body.webuiUrl, 512);
    if (!raw) {
      delete next.webuiUrl;
    } else {
      let parsed;
      try { parsed = new URL(raw); } catch {
        throw Object.assign(new Error('Enter a valid Web UI URL (http:// or https://).'), { statusCode: 400 });
      }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw Object.assign(new Error('Enter a valid Web UI URL without credentials or query parameters.'), { statusCode: 400 });
      }
      next.webuiUrl = raw;
    }
  }
  if (Object.hasOwn(body, 'sshPort')) {
    if (body.sshPort === '' || body.sshPort == null) {
      delete next.sshPort;
    } else {
      const p = Number(body.sshPort);
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw Object.assign(new Error('SSH port must be from 1 to 65535.'), { statusCode: 400 });
      }
      if (p === 22) delete next.sshPort;
      else next.sshPort = p;
    }
  }
  return next;
}

exports.list = async (req, res) => {
  try {
    const tenantId = tenantContext.requireTenantId();
    const type = clean(req.query?.type, 24).toLowerCase();
    if (type && !TYPES.has(type)) return res.status(400).json({ success: false, message: "Select a supported device type." });
    const params = type ? [tenantId, type] : [tenantId];
    const result = await db.query(`
      SELECT ${DEVICE_FIELDS}
      FROM network_devices WHERE tenant_id=$1${type ? " AND device_type=$2" : ""} ORDER BY device_type, lower(name), id
    `, params);
    res.json({ success: true, devices: result.rows });
  } catch (error) { sendError(res, error); }
};
exports.get = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, message: "Invalid device ID." });
    const result = await db.query(`SELECT ${DEVICE_FIELDS} FROM network_devices WHERE tenant_id=$1 AND id=$2`,
      [tenantContext.requireTenantId(), id]);
    if (!result.rowCount) return res.status(404).json({ success: false, message: "Device not found." });
    return res.json({ success: true, device: result.rows[0] });
  } catch (error) { sendError(res, error); }
};
exports.create = async (req, res) => {
  try {
    const body = req.body || {};
    const deviceType = clean(body.deviceType, 24).toLowerCase();
    const name = clean(body.name, 120);
    if (!TYPES.has(deviceType)) return res.status(400).json({ success: false, message: "Select a supported device type." });
    if (!name) return res.status(400).json({ success: false, message: "Device name is required." });
    let managementInput = clean(body.managementIp, 512);
    const mac = clean(body.macAddress, 32).replace(/-/g, ":");
    let managementPort = body.managementPort === "" || body.managementPort == null ? null : Number(body.managementPort);
    // Be tolerant of IPv4:port pasted into the IP field. The database inet
    // column must receive only the IP; the dedicated port field remains source
    // of truth when supplied.
    const ipv4WithPort = managementInput.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/);
    if (ipv4WithPort) {
      managementInput = ipv4WithPort[1];
      // MikroTik API port is configured once in shared Core/API settings,
      // never on an inventory record. Only OLT records may keep a per-device port.
      if (deviceType === "olt" && managementPort === null) managementPort = Number(ipv4WithPort[2]);
    }
    if (deviceType === "mikrotik") managementPort = null;
    const managementUsername = clean(body.managementUsername, 160) || null;
    const managementPassword = String(body.managementPassword ?? "");
    if (managementPort !== null && (!Number.isInteger(managementPort) || managementPort < 1 || managementPort > 65535)) return res.status(400).json({ success: false, message: "Management port must be from 1 to 65535." });
    if (managementPassword.length > 1024) return res.status(400).json({ success: false, message: "Management password is too long." });
    if (deviceType !== "olt" && deviceType !== "mikrotik" && (managementUsername || managementPassword || managementPort !== null)) return res.status(400).json({ success: false, message: "Per-device management credentials are currently supported for OLT devices only." });
    // MikroTik inventory must never store duplicate API credentials or per-device ports;
    // its connection details are owned by the shared Core/API settings.
    const encryptedManagementPassword = deviceType === "olt" && managementPassword ? deviceCredentials.encrypt(managementPassword) : null;
    let ip = managementInput;
    // PostgreSQL inet stores an address, not a browser URL. Accept an IP-based
    // HTTP(S) URL in the form and persist only its host address.
    if (/^https?:\/\//i.test(managementInput)) {
      try {
        const parsed = new URL(managementInput);
        if (parsed.username || parsed.password || parsed.search || parsed.hash) {
          return res.status(400).json({ success: false, message: "Enter the browser URL without credentials, query parameters, or fragments." });
        }
        ip = parsed.hostname.replace(/^\[|\]$/g, "");
        if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) && !ip.includes(":")) {
          return res.status(400).json({ success: false, message: "Use an IP-based browser URL. Configure its port and login path in OLT Management." });
        }
      } catch {
        return res.status(400).json({ success: false, message: "Enter a valid management IP address or browser URL." });
      }
    }
    if (ip && !/^(?:\d{1,3}\.){3}\d{1,3}$/.test(ip) && !ip.includes(":")) return res.status(400).json({ success: false, message: "Enter a valid IPv4 or IPv6 management address, or an IP-based browser URL." });

    if (deviceType === "mikrotik") {
      const duplicate = await db.query(
        `SELECT id,name,host(management_ip) AS "managementIp"
           FROM network_devices
          WHERE device_type='mikrotik'
            AND (lower(name)=lower($1) OR ($2::inet IS NOT NULL AND management_ip=$2::inet))
          ORDER BY id LIMIT 1`,
        [name, ip || null]
      );
      if (duplicate.rowCount) return res.status(409).json({success:false,code:"DEVICE_DUPLICATE",message:"A MikroTik device with this name or IP already exists.",duplicate:duplicate.rows[0]});
    }    if (mac && !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac)) return res.status(400).json({ success: false, message: "Enter a valid MAC address." });
    // OLT-only fields. They are ignored for other device types and are never
    // returned with the (encrypted) SNMP community value. The OLT form is
    // simple: the protocol is always SNMP and there is no connection mode —
    // the stored columns keep their safe defaults ('snmp' / 'direct').
    const connectionMode = "direct";
    let snmpVersion = "v2c";
    let snmpPort = null;
    let snmpCommunityEncrypted = null;
    const protocol = "snmp";
    let technology = "epon";
    let oidOverrides = {};
    if (deviceType === "olt") {
      const rawSnmpVersion = clean(body.snmpVersion, 10).toLowerCase();
      if (rawSnmpVersion && !["v2c", "v3"].includes(rawSnmpVersion)) return res.status(400).json({ success: false, message: "snmpVersion must be 'v2c' or 'v3'." });
      if (rawSnmpVersion) snmpVersion = rawSnmpVersion;
      // A blank SNMP port stays null (not 161): the VSOL adapter then
      // falls back to the management port, which is the port the admin
      // actually configured to reach a port-forwarded OLT.
      if (body.snmpPort === "" || body.snmpPort == null) snmpPort = null;
      else {
        snmpPort = Number(body.snmpPort);
        if (!Number.isInteger(snmpPort) || snmpPort < 1 || snmpPort > 65535) return res.status(400).json({ success: false, message: "SNMP port must be from 1 to 65535." });
      }
      const snmpCommunity = String(body.snmpCommunity ?? "");
      if (snmpCommunity.length > 1024) return res.status(400).json({ success: false, message: "SNMP community is too long." });
      if (snmpCommunity) snmpCommunityEncrypted = deviceCredentials.encrypt(snmpCommunity);
      const rawTechnology = clean(body.technology, 10).toLowerCase();
      if (rawTechnology && !["epon", "gpon"].includes(rawTechnology)) return res.status(400).json({ success: false, message: "technology must be 'epon' or 'gpon'." });
      if (rawTechnology) technology = rawTechnology;
      if (body.oidOverrides !== undefined && body.oidOverrides !== null && body.oidOverrides !== "") {
        let parsed = body.oidOverrides;
        if (typeof parsed === "string") {
          try { parsed = JSON.parse(parsed); } catch { return res.status(400).json({ success: false, message: "oidOverrides must be a valid JSON object." }); }
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return res.status(400).json({ success: false, message: "oidOverrides must be a JSON object." });
        oidOverrides = parsed;
      }
      oidOverrides = applyOltEndpointOverrides(oidOverrides, body);
    }
    const { routerId, popId, zoneId } = deviceType === "olt" ? await oltAssignments(body, {}, { requireRouter: true }) : {};
    const parentId = body.parentDeviceId ? Number(body.parentDeviceId) : null;
    const insert = client => client.query(`
      INSERT INTO network_devices
        (device_type, name, vendor, model, management_ip, management_port, management_username, encrypted_management_password, mac_address, serial_number, location, parent_device_id, notes,
         connection_mode, snmp_version, snmp_port, snmp_community_encrypted, technology, oid_overrides, protocol, router_id, pop_id, zone_id)
      VALUES ($1,$2,$3,$4,$5::inet,$6,$7,$8,$9::macaddr,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,$21,$22,$23)
      RETURNING ${DEVICE_FIELDS}`, [deviceType,name,clean(body.vendor,120)||null,clean(body.model,120)||null,ip||null,deviceType === "olt" ? managementPort : null,deviceType === "olt" ? managementUsername : null,encryptedManagementPassword,mac||null,clean(body.serialNumber,160)||null,clean(body.location,240)||null,Number.isSafeInteger(parentId)&&parentId>0?parentId:null,clean(body.notes,2000)||null,connectionMode,snmpVersion,snmpPort,snmpCommunityEncrypted,technology,JSON.stringify(oidOverrides),protocol,routerId,popId,zoneId]);
    const result = deviceType === "olt" ? await oltPolicy.save(db, {
      tenantId:tenantContext.requireTenantId(), name, managementIp:ip, managementPort,
      managementUsername, connectionMode, protocol, snmpPort, oidOverrides
    }, null, insert) : await insert(db);
    res.status(201).json({ success: true, device: result.rows[0] });
  } catch (error) { sendError(res, error); }
};
exports.update = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({success:false,message:"Invalid device ID."});
    const body = req.body || {};
    const name = clean(body.name,120);
    const location = clean(body.location,240) || null;
    const vendor = clean(body.vendor,120) || null;
    const model = clean(body.model,120) || null;
    const host = clean(body.managementIp,512);
    if (!name) return res.status(400).json({success:false,message:"Device name is required."});
    const existing = await db.query(
      `SELECT device_type AS "deviceType", router_id AS "routerId", pop_id AS "popId", zone_id AS "zoneId",
              host(management_ip) AS "managementIp",
              snmp_version AS "snmpVersion",
              snmp_port AS "snmpPort", management_port AS "managementPort",
              management_username AS "managementUsername", technology,
              id, tenant_id AS "tenantId", connection_mode AS "connectionMode", protocol,
              oid_overrides AS "oidOverrides", xmin::text AS revision,
              encrypted_management_password IS NOT NULL AS "hasManagementPassword",
              snmp_community_encrypted IS NOT NULL AS "hasSnmpCommunity"
         FROM network_devices WHERE id=$1 AND tenant_id=$2 LIMIT 1`,
      [id, tenantContext.requireTenantId()]
    );
    if (!existing.rowCount) return res.status(404).json({success:false,message:"Device not found."});
    if (existing.rows[0].deviceType === "olt") {
      // OLT branch: the MikroTik-only UPDATE below is untouched.
      // Fields absent from the request keep their stored values.
      const stored = existing.rows[0];
      const mac = clean(body.macAddress, 32).replace(/-/g, ":");
      if (mac && !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac)) return res.status(400).json({ success: false, message: "Enter a valid MAC address." });
      let oltIp = null;
      const hostToValidate = host || stored.managementIp || "";
      if (hostToValidate) {
        const ipv4WithPort = hostToValidate.match(/^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/);
        oltIp = ipv4WithPort ? ipv4WithPort[1] : hostToValidate;
        const ipv4Parts = oltIp.split(".");
        const validIpv4 = ipv4Parts.length === 4 && ipv4Parts.every((part) => /^[0-9]{1,3}$/.test(part) && Number(part) <= 255);
        if (!validIpv4 && !oltIp.includes(":")) return res.status(400).json({success:false,message:"Enter a valid IPv4 or IPv6 management address."});
      }
      let oltPort = body.managementPort === "" ? null : body.managementPort == null ? stored.managementPort : Number(body.managementPort);
      if (oltPort !== null && (!Number.isInteger(oltPort) || oltPort < 1 || oltPort > 65535)) return res.status(400).json({ success: false, message: "Management port must be from 1 to 65535." });
      const connectionMode = stored.connectionMode || "direct";
      if ((body.connectionMode != null && body.connectionMode !== connectionMode) ||
          (body.protocol != null && body.protocol !== stored.protocol) || body.transport != null) {
        return res.status(400).json({success:false,message:"Unsupported OLT transport change."});
      }
      const snmpVersion = clean(body.snmpVersion, 10).toLowerCase() || stored.snmpVersion || "v2c";
      if (snmpVersion && !["v2c", "v3"].includes(snmpVersion)) return res.status(400).json({ success: false, message: "snmpVersion must be 'v2c' or 'v3'." });
      let snmpPort = body.snmpPort === "" ? null : body.snmpPort == null ? stored.snmpPort : Number(body.snmpPort);
      if (snmpPort !== null && (!Number.isInteger(snmpPort) || snmpPort < 1 || snmpPort > 65535)) return res.status(400).json({ success: false, message: "SNMP port must be from 1 to 65535." });
      const technology = clean(body.technology, 10).toLowerCase() || stored.technology || "epon";
      if (technology && !["epon", "gpon"].includes(technology)) return res.status(400).json({ success: false, message: "technology must be 'epon' or 'gpon'." });
      const protocol = stored.protocol || "snmp";
      let oidOverrides = null;
      if (body.oidOverrides !== undefined && body.oidOverrides !== null && body.oidOverrides !== "") {
        let parsed = body.oidOverrides;
        if (typeof parsed === "string") {
          try { parsed = JSON.parse(parsed); } catch { return res.status(400).json({ success: false, message: "oidOverrides must be a valid JSON object." }); }
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return res.status(400).json({ success: false, message: "oidOverrides must be a JSON object." });
        oidOverrides = parsed;
      }
      if (Object.hasOwn(body, "webuiUrl") || Object.hasOwn(body, "sshPort")) {
        oidOverrides = applyOltEndpointOverrides(oidOverrides ?? stored.oidOverrides, body);
      }
      const managementPassword = String(body.managementPassword ?? "");
      if (managementPassword.length > 1024) return res.status(400).json({ success: false, message: "Management password is too long." });
      const snmpCommunity = body.snmpCommunity === undefined ? undefined : String(body.snmpCommunity ?? "");
      if (snmpCommunity !== undefined && snmpCommunity.length > 1024) return res.status(400).json({ success: false, message: "SNMP community is too long." });
      // Credentials are re-encrypted only when a new value is supplied;
      // an absent field keeps the stored value.
      const { routerId, popId, zoneId } = await oltAssignments(body, stored);
      const sets = [
        "name=$2", "vendor=$3", "model=$4", "management_ip=$5::inet", "management_port=$6",
        "management_username=$7", "location=$8", "notes=$9", "updated_at=NOW()",
        "mac_address=$10::macaddr", "serial_number=$11",
        "connection_mode=$12", "snmp_version=$13", "snmp_port=$14", "technology=$15",
        "protocol=$16", "router_id=$17", "pop_id=$18", "zone_id=$19"
      ];
      const params = [
        id, name, vendor, model, oltIp, oltPort,
        body.managementUsername === undefined ? stored.managementUsername : (clean(body.managementUsername, 160) || null), location, clean(body.notes, 2000) || null,
        mac || null, clean(body.serialNumber, 160) || null,
        connectionMode || "direct", snmpVersion || "v2c", snmpPort, technology || null,
        protocol, routerId, popId, zoneId
      ];
      if (managementPassword.trim()) {
        sets.push("encrypted_management_password=$" + (params.length + 1));
        params.push(deviceCredentials.encrypt(managementPassword));
      }
      if (snmpCommunity?.trim()) {
        sets.push("snmp_community_encrypted=$" + (params.length + 1));
        params.push(snmpCommunity ? deviceCredentials.encrypt(snmpCommunity) : null);
      }
      if (oidOverrides !== null) {
        sets.push("oid_overrides=$" + (params.length + 1) + "::jsonb");
        params.push(JSON.stringify(oidOverrides));
      }
      const tenantId = tenantContext.requireTenantId();
      const next = { tenantId, name, managementIp:oltIp, managementPort:oltPort, managementUsername:params[6],
        snmpVersion, snmpPort, protocol, connectionMode, oidOverrides:oidOverrides ?? stored.oidOverrides };
      params.push(tenantId, stored.revision);
      const oltResult = await oltPolicy.save(db, next, stored, client => {
        oltPolicy.requireCredentials(next, stored, body);
        return client.query(
        `UPDATE network_devices SET ${sets.join(", ")}
          WHERE id=$1 AND device_type='olt' AND tenant_id=$${params.length-1} AND xmin::text=$${params.length}
          RETURNING ${DEVICE_FIELDS}`,
          params
        );
      });
      if (!oltResult.rowCount) return res.status(409).json({success:false,message:"OLT changed. Reload before editing."});
      return res.json({success:true,device:oltResult.rows[0],message:"OLT inventory record updated."});
    }
    const ipParts = host.split(".");
    if (ipParts.length !== 4 || ipParts.some(part => !/^[0-9]{1,3}$/.test(part) || Number(part) > 255)) return res.status(400).json({success:false,message:"Enter a valid IPv4 address."});
    const conflict = await db.query(
      `SELECT id,name,host(management_ip) AS "managementIp" FROM network_devices
        WHERE device_type='mikrotik' AND id<>$1
          AND (lower(name)=lower($2) OR management_ip=$3::inet) LIMIT 1`,
      [id,name,host]
    );
    if (conflict.rowCount) return res.status(409).json({success:false,code:"DEVICE_DUPLICATE",message:"Another MikroTik device already uses this name or IP.",duplicate:conflict.rows[0]});
    const result = await db.query(
      `UPDATE network_devices SET name=$2,vendor=$3,model=$4,management_ip=$5::inet,location=$6,notes=$7,updated_at=NOW()
        WHERE id=$1 AND device_type='mikrotik'
        RETURNING id,device_type AS "deviceType",name,vendor,model,host(management_ip) AS "managementIp",location,notes,last_seen_at AS "lastSeenAt",created_at AS "createdAt",updated_at AS "updatedAt"`,
      [id,name,vendor,model,host,location,clean(body.notes,2000)||null]
    );
    if (!result.rowCount) return res.status(404).json({success:false,message:"MikroTik device not found."});
    return res.json({success:true,device:result.rows[0],message:"MikroTik inventory record updated."});
  } catch (error) { sendError(res,error); }
};
exports.remove = async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, message: "Invalid device ID." });
    const result = await db.query("DELETE FROM network_devices WHERE id=$1 RETURNING id", [id]);
    if (!result.rowCount) return res.status(404).json({ success: false, message: "Device not found." });
    res.json({ success: true, deletedId: id });
  } catch (error) { sendError(res, error); }
};
exports.discoverMikrotik = async (req, res) => {
  try {
    // Discovery is deliberately read-only: no RouterOS configuration is changed.
    const requestedId = String(req.query?.deviceId || req.query?.routerId || '').trim();
    const runtime = requestedId ? await mikrotikService.getMikroTikService(requestedId) : await mikrotikService.getMikroTikService();
    const discoveryService = require('../services/mikrotikDiscoveryService');
    const [discovery, bridgeHosts] = await Promise.all([
      discoveryService.collectRouterDiscovery(runtime),
      runtime.getBridgeHosts ? runtime.getBridgeHosts().catch(() => []) : Promise.resolve([])
    ]);
    res.set('Cache-Control', 'no-store').json({
      success: true,
      readOnly: true,
      checkedAt: discovery.checkedAt,
      router: {
        routerName: discovery.system.identity,
        version: discovery.system.version,
        boardName: discovery.system.boardName
      },
      resources: discovery.system,
      interfaces: discovery.interfaces,
      bridgeHosts,
      discovery,
      notes: [
        "Discovery is strictly read-only — no RouterOS configuration is modified.",
        "WAN/Input vs LAN/Output roles are derived dynamically from interface lists, default routes, bridges, and active services."
      ]
    });
  } catch (error) {
    res.status(503).json({ success: false, message: error?.message || "MikroTik discovery failed." });
  }
};


exports.discoverNetworkMap = async (req, res) => {
  let runId = null;
  try {
    // Read-only collection: this endpoint never provisions or changes RouterOS.
    const [sessions, bridgeHosts, router] = await Promise.all([
      mikrotikService.getActiveSessions(),
      mikrotikService.getBridgeHosts().catch((error) => {
        console.warn("[Network mapping] Bridge-host discovery unavailable:", error.message);
        return [];
      }),
      mikrotikService.testConnection()
    ]);
    const deviceResult = await db.query(
      "SELECT id FROM network_devices WHERE device_type='mikrotik' ORDER BY id LIMIT 1"
    );
    const deviceId = deviceResult.rows[0]?.id || null;
    const runResult = await db.query(
      "INSERT INTO network_discovery_runs (device_id,run_type,status,details) VALUES ($1,'manual','running',$2::jsonb) RETURNING id",
      [deviceId, JSON.stringify({ router, collector: "mikrotik-read-only" })]
    );
    runId = runResult.rows[0].id;
    let matched = 0;
    let unmatched = 0;
    for (const session of sessions) {
      const username = clean(session.username, 100);
      if (!username) continue;
      const customerResult = await db.query(
        "SELECT id,username FROM customers WHERE lower(username)=lower($1) LIMIT 2",
        [username]
      );
      const customer = customerResult.rows.length === 1 ? customerResult.rows[0] : null;
      const status = customer ? "matched" : customerResult.rows.length > 1 ? "ambiguous" : "unmatched";
      const value = {
        username,
        ip: clean(session.address, 64) || null,
        routerMac: clean(session.callerId, 100) || null,
        uptime: clean(session.uptime, 100) || null,
        service: clean(session.service, 40) || "pppoe"
      };
      await db.query(
        `INSERT INTO network_observations
          (discovery_run_id,source_device_id,customer_id,observation_type,identity_type,identity_value,observed_value,match_status,match_confidence,evidence)
         VALUES ($1,$2,$3,'pppoe_session','pppoe_username',$4,$5::jsonb,$6,$7,$8::jsonb)`,
        [runId, deviceId, customer?.id || null, username, JSON.stringify(value), status,
          customer ? 1 : null, JSON.stringify({ rule: customer ? "exact_case_insensitive_pppoe_username" : "no_unique_customer_match", source: "mikrotik_ppp_active" })]
      );
      if (customer) matched++; else unmatched++;
    }
    // Bridge host MACs are observations only. Never infer that a learned MAC
    // is an ONU or a particular customer without independent evidence.
    for (const host of bridgeHosts) {
      await db.query(
        `INSERT INTO network_observations
          (discovery_run_id,source_device_id,observation_type,identity_type,identity_value,observed_value,match_status,evidence)
         VALUES ($1,$2,'bridge_host','mac_address',$3,$4::jsonb,'unmatched',$5::jsonb)`,
        [runId, deviceId, clean(host.macAddress, 32),
          JSON.stringify({ interface: host.interface || null, bridge: host.bridge || null, vlanId: host.vlanId || null, dynamic: Boolean(host.dynamic) }),
          JSON.stringify({ rule: "no_customer_identity_inferred", source: "mikrotik_bridge_host" })]
      );
      unmatched++;
    }
    await db.query(
      "UPDATE network_discovery_runs SET status='succeeded',finished_at=NOW(),discovered_count=$2,matched_count=$3,unmatched_count=$4 WHERE id=$1",
      [runId, sessions.length + bridgeHosts.length, matched, unmatched]
    );
    if (deviceId) await db.query("UPDATE network_devices SET last_seen_at=NOW(),updated_at=NOW() WHERE id=$1", [deviceId]);
    return res.json({
      success: true,
      readOnly: true,
      runId,
      checkedAt: new Date().toISOString(),
      counts: { activePppoeSessions: sessions.length, bridgeHostMacs: bridgeHosts.length, matchedCustomers: matched, unmatchedObservations: unmatched },
      notes: [
        "Router MAC is sourced from MikroTik PPPoE caller-id; it is not treated as ONU MAC.",
        "Bridge host MACs are retained as unmatched observations until independent evidence identifies them.",
        "OLT/PON/ONU collection is not yet active; vendor-specific adapter and protocol access are required."
      ]
    });
  } catch (error) {
    if (runId) {
      try {
        await db.query("UPDATE network_discovery_runs SET status='failed',finished_at=NOW(),error_message=$2 WHERE id=$1", [runId, clean(error.message, 1000)]);
      } catch (writeError) {
        console.error("[Network mapping] Could not mark discovery run failed:", writeError.message);
      }
    }
    console.error("[Network mapping discovery]", error?.message || error);
    return res.status(503).json({ success: false, message: "Network discovery failed. No MikroTik configuration was changed." });
  }
};

exports.getLiveTelemetry = async (req, res) => {
  try {
    const cacheService = require("../services/routerResourceCacheService");
    const tenantId = cacheService.parseTenantId(req) || tenantContext.parseValidTenantId(req?.session?.tenantId);
    if (!tenantId) {
      return res.status(400).json({ success: false, code: "TENANT_REQUIRED", message: "Valid tenant context is required." });
    }
    const routerId = cacheService.parseRouterId(req.params.id);
    if (!routerId) {
      return res.status(400).json({ success: false, code: "INVALID_ROUTER_ID", message: "Valid router ID is required." });
    }
    const iface = typeof req.query?.iface === "string" ? req.query.iface.trim() : "";
    const force = req.query?.force === "1" || req.query?.force === "true";
    const data = await cacheService.getLiveNocTelemetry({ tenantId, routerId, iface, force });
    return res.set("Cache-Control", "no-store").json({ success: true, ...data });
  } catch (error) {
    return res.status(error?.statusCode || 500).set("Cache-Control", "no-store").json({
      success: false,
      code: error?.code || "LIVE_TELEMETRY_FAILED",
      message: error?.message || "Unable to fetch live router telemetry."
    });
  }
};

exports.getLiveTraffic = async (req, res) => {
  const cache = require("../services/routerResourceCacheService");
  const tenantId = cache.parseTenantId(req);
  const routerId = cache.parseRouterId(req.params.id);
  const iface = req.query?.interface;
  res.set("Cache-Control", "no-store");
  if (!tenantId || !routerId || typeof iface !== "string" || !iface.trim() ||
      iface.length > 100 || /[,\x00-\x1f\x7f]/.test(iface) || /^all$/i.test(iface.trim())) {
    return res.status(400).json({ success: false, code: "INVALID_TRAFFIC_REQUEST" });
  }
  try {
    const rates = await cache.getLiveTraffic(tenantId, routerId, iface.trim());
    return res.json({ success: true, ...rates });
  } catch (error) {
    const status = [400, 403, 404].includes(error.statusCode) ? error.statusCode : 502;
    return res.status(status).json({ success: false, code: "TRAFFIC_UNAVAILABLE" });
  }
};
