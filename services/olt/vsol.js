'use strict';

/**
 * VSOL EPON SNMP adapter.
 *
 * The parse functions below were moved verbatim from scripts/olt-collector.js
 * (which now requires them from here) so there is exactly one copy. OID
 * bases are parameters with the verified VSOL defaults, so the collector and
 * the panel poller share the same parsing.
 */
const { walkSnmp } = require('./transports/snmp');
const { probeTcp } = require('./transports/cli');
const { VSOL_EPON_OIDS } = require('./vendors');

function valueText(v) {
  if (Buffer.isBuffer(v)) {
    const t = v.toString('utf8').trim();
    return /^-?\d+(?:\.\d+)?$/.test(t) ? t : v.toString('hex');
  }
  return v == null ? '' : String(v).trim();
}

function normalizeMac(v) {
  if (Buffer.isBuffer(v)) {
    const a = v.toString('utf8').trim();
    if (/^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(a)) v = a;
    else if (v.length === 6) v = [...v].map((b) => b.toString(16).padStart(2, '0')).join(':');
    else v = v.toString('hex');
  }
  const s = String(v || '').trim().replace(/-/g, ':').toLowerCase();
  if (/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(s)) return s;
  if (/^[0-9a-f]{12}$/.test(s)) return s.match(/../g).join(':');
  return null;
}

function decodePower(v) {
  if (v == null) return null;
  let n;
  if (Buffer.isBuffer(v)) {
    const t = v.toString('utf8').trim();
    if (/^-?\d+(?:\.\d+)?$/.test(t)) n = Number(t);
    else if (v.length > 0 && v.length <= 4) n = v.readIntBE(0, v.length);
    else return null;
  } else if (typeof v === 'number') n = v;
  else {
    const t = String(v).trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(t)) return null;
    n = Number(t);
  }
  if (!Number.isFinite(n)) return null;
  const dbm = n / 100;
  return dbm >= -50 && dbm <= 20 ? Number(dbm.toFixed(2)) : null;
}

function suffixOf(oid, base) {
  const o = String(oid).replace(/^\./, '').split('.');
  const b = String(base).replace(/^\./, '').split('.');
  if (b.some((x, i) => o[i] !== x) || o.length <= b.length) return '';
  return o.slice(b.length).join('.');
}

function indexInfo(suffix) {
  const p = String(suffix || '').split('.').filter(Boolean).map(Number);
  if (!p.length || p.some((n) => !Number.isInteger(n) || n < 0)) return null;
  let pon;
  let onu;
  if (p.length >= 2 && p[p.length - 2] >= 1 && p[p.length - 2] <= 4 && p[p.length - 1] >= 1 && p[p.length - 1] <= 64) {
    pon = p[p.length - 2];
    onu = p[p.length - 1];
  } else {
    const flat = p[p.length - 1];
    if (flat < 1 || flat > 256) return null;
    pon = Math.floor((flat - 1) / 64) + 1;
    onu = ((flat - 1) % 64) + 1;
  }
  return { pon, onu, ponPort: 'EPON0/' + pon, onuId: 'EPON0/' + pon + ':' + onu };
}

function readableText(v) {
  if (Buffer.isBuffer(v)) {
    const t = v.toString('utf8').replace(/\0/g, '').trim();
    return t && /^[\x20-\x7e]+$/.test(t) ? t : '';
  }
  return v == null ? '' : String(v).trim();
}

function macFromIndex(suffix) {
  const p = String(suffix || '').split('.').filter(Boolean).map(Number);
  const a = p.length === 7 && p[0] === 6 ? p.slice(1) : p;
  if (a.length !== 6 || a.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return a.map((n) => n.toString(16).padStart(2, '0')).join(':');
}

function parseVsolOnuPort(value) {
  const s = readableText(value);
  if (!s) return null;
  let m = s.match(/(?:EPON|PON)\s*0?\s*\/\s*(\d+)\s*[:/]\s*(?:ONU\s*)?(\d+)/i);
  if (!m) m = s.match(/(?:EPON|PON)\s*(\d+)\s*[,:\s/]\s*(?:ONU\s*)?(\d+)\b/i);
  if (!m) m = s.match(/^\s*(\d+)\s*[./:]\s*(\d+)\s*$/);
  if (!m) return null;
  const pon = Number(m[1]);
  const onu = Number(m[2]);
  if (!Number.isInteger(pon) || !Number.isInteger(onu) || pon < 1 || pon > 4 || onu < 1 || onu > 64) return null;
  return { ponPort: 'EPON0/' + pon, onuId: 'EPON0/' + pon + ':' + onu };
}

function buildLearnedMacRows({
  macRows = [],
  typeRows = [],
  portRows = [],
  macTableMacOid = VSOL_EPON_OIDS.learnedMacTable,
  macTableTypeOid = VSOL_EPON_OIDS.learnedMacTypeTable,
  macTablePortOid = VSOL_EPON_OIDS.learnedMacPortTable
} = {}) {
  const table = new Map();
  const add = (rows, base, field) => {
    for (const row of rows || []) {
      const suffix = suffixOf(row.oid, base);
      if (!suffix) continue;
      const item = table.get(suffix) || { suffix };
      item[field] = row.value;
      table.set(suffix, item);
    }
  };
  add(macRows, macTableMacOid, 'macRaw');
  add(typeRows, macTableTypeOid, 'typeRaw');
  add(portRows, macTablePortOid, 'portRaw');
  return [...table.values()]
    .map((item) => ({
      mac: normalizeMac(item.macRaw) || macFromIndex(item.suffix),
      type: valueText(item.typeRaw).toLowerCase(),
      port: readableText(item.portRaw)
    }))
    .filter((item) => item.mac && item.port && ['1', 'dynamic'].includes(item.type));
}

function statusValue(v) {
  const x = valueText(v).toLowerCase();
  if (['online', 'up', '1'].includes(x)) return 'online';
  if (['offline', 'down', '2'].includes(x)) return 'offline';
  if (['los', '3'].includes(x)) return 'los';
  return 'unknown';
}

function buildReadings({
  macRows,
  rxRows,
  txRows,
  statusRows = [],
  learnedMacRows = [],
  now = new Date(),
  macOid = VSOL_EPON_OIDS.onuMacTable,
  rxOid = VSOL_EPON_OIDS.onuRxPowerTable,
  txOid = VSOL_EPON_OIDS.onuTxPowerTable,
  statusOid = VSOL_EPON_OIDS.onuStatusTable
} = {}) {
  const map = new Map();
  const add = (rows, base, field) => {
    for (const row of rows || []) {
      const key = suffixOf(row.oid, base);
      if (!key) continue;
      const item = map.get(key) || { suffix: key };
      item[field] = row.value;
      map.set(key, item);
    }
  };
  add(macRows, macOid, 'macRaw');
  add(rxRows, rxOid, 'rxRaw');
  add(txRows, txOid, 'txRaw');
  if (statusOid) add(statusRows, statusOid, 'statusRaw');
  const learnedByOnu = new Map();
  for (const learned of learnedMacRows || []) {
    const port = parseVsolOnuPort(learned.port);
    if (!port) continue;
    const list = learnedByOnu.get(port.onuId) || new Set();
    list.add(learned.mac);
    learnedByOnu.set(port.onuId, list);
  }
  const readings = [];
  for (const item of map.values()) {
    const mac = normalizeMac(item.macRaw);
    if (!mac) continue;
    const idx = indexInfo(item.suffix);
    if (!idx) continue;
    readings.push({
      onuId: idx.onuId,
      onuMac: mac,
      ponPort: idx.ponPort,
      status: statusOid ? statusValue(item.statusRaw) : 'unknown',
      rxPowerDbm: decodePower(item.rxRaw),
      txPowerDbm: decodePower(item.txRaw),
      observedAt: (now instanceof Date ? now : new Date(now)).toISOString(),
      sourceAgent: 'faznetwork-vsol-v1600d4-snmp',
      raw: {
        snmpIndex: item.suffix,
        rxRaw: valueText(item.rxRaw),
        txRaw: valueText(item.txRaw),
        statusRaw: statusOid ? valueText(item.statusRaw) : null,
        clientMacs: [...(learnedByOnu.get(idx.onuId) || new Set())].sort()
      }
    });
  }
  return readings;
}

/** Resolve the effective OIDs for a device: verified VSOL defaults + oid_overrides. */
function resolveOids(device) {
  const overrides = (device && device.oid_overrides) || device?.oidOverrides || {};
  const resolved = { ...VSOL_EPON_OIDS };
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === null || value === undefined || value === '') {
      resolved[key] = null;
    } else if (typeof value === 'string' && Object.prototype.hasOwnProperty.call(resolved, key)) {
      resolved[key] = value.trim();
    }
  }
  return resolved;
}

function deviceHost(device) {
  return String(device?.management_ip || device?.managementIp || device?.host || '').trim();
}

function deviceSnmp(device) {
  // SNMP port: an explicitly set snmp_port wins; otherwise fall back to
  // the management port (a port-forwarded OLT is usually reached on the
  // one port the admin configured), then 161. The create form stores null
  // (not 161) when the SNMP port is left blank, so the fallback works.
  const snmpPort = Number(device?.snmp_port || device?.snmpPort || 0) || 0;
  const mgmtPort = Number(device?.management_port || device?.managementPort || 0) || 0;
  return {
    host: deviceHost(device),
    port: snmpPort || mgmtPort || 161,
    community: String(device?.snmp_community || device?.snmpCommunity || device?.community || 'public'),
    version: String(device?.snmp_version || device?.snmpVersion || 'v2c').toLowerCase(),
    v3: device?.snmp_v3 || device?.snmpV3 || {}
  };
}

/**
 * Poll a VSOL EPON device over SNMP.
 * Returns { readings, ponPortsDetected, onuCount }.
 * Throws on SNMP failure (caller turns it into a bounded diagnostic).
 */
async function pollVsol(device, { timeoutMs = 5000 } = {}) {
  const oids = resolveOids(device);
  const snmpConfig = deviceSnmp(device);
  if (!snmpConfig.host) throw new Error('VSOL device has no management IP.');
  if (!oids.onuMacTable || !oids.onuRxPowerTable || !oids.onuTxPowerTable) {
    throw new Error('VSOL device is missing required ONU OID slots (onuMacTable, onuRxPowerTable, onuTxPowerTable).');
  }
  const base = { ...snmpConfig, timeoutMs };
  const [macRows, rxRows, txRows, statusRows] = await Promise.all([
    walkSnmp({ ...base, oid: oids.onuMacTable }),
    walkSnmp({ ...base, oid: oids.onuRxPowerTable }),
    walkSnmp({ ...base, oid: oids.onuTxPowerTable }),
    oids.onuStatusTable ? walkSnmp({ ...base, oid: oids.onuStatusTable }) : Promise.resolve([])
  ]);
  let learnedMacRows = [];
  if (oids.learnedMacTable && oids.learnedMacTypeTable && oids.learnedMacPortTable) {
    try {
      const [macs, types, ports] = await Promise.all([
        walkSnmp({ ...base, oid: oids.learnedMacTable }),
        walkSnmp({ ...base, oid: oids.learnedMacTypeTable }),
        walkSnmp({ ...base, oid: oids.learnedMacPortTable })
      ]);
      learnedMacRows = buildLearnedMacRows({
        macRows: macs,
        typeRows: types,
        portRows: ports,
        macTableMacOid: oids.learnedMacTable,
        macTableTypeOid: oids.learnedMacTypeTable,
        macTablePortOid: oids.learnedMacPortTable
      });
    } catch (error) {
      // Learned-MAC table is enrichment only; telemetry continues without it.
      console.warn('[OLT vsol] Learned MAC table unavailable; continuing without clientMacs:', error.message);
    }
  }
  const readings = buildReadings({
    macRows,
    rxRows,
    txRows,
    statusRows,
    learnedMacRows,
    macOid: oids.onuMacTable,
    rxOid: oids.onuRxPowerTable,
    txOid: oids.onuTxPowerTable,
    statusOid: oids.onuStatusTable
  });
  return {
    readings,
    ponPortsDetected: new Set(readings.map((r) => r.ponPort)).size,
    onuCount: readings.length
  };
}

/** Bounded probe: does the device answer SNMP and yield ONU rows? */
async function testVsol(device, { timeoutMs = 8000 } = {}) {
  const checkedAt = new Date().toISOString();
  try {
    const result = await pollVsol(device, { timeoutMs });
    return {
      supported: true,
      reachable: true,
      protocol: 'snmp',
      authOk: true,
      vendor: 'vsol',
      technology: 'epon',
      ponPortsDetected: result.ponPortsDetected,
      onuCount: result.onuCount,
      error: null,
      checkedAt
    };
  } catch (error) {
    let message = String(error?.message || error);
    // A bare SNMP failure does not say why. The common cause on this
    // network is a TCP port-forward (the OLT web UI / Telnet, e.g. public
    // port 1101) being mistaken for an SNMP (UDP) forward: UDP packets to
    // a TCP-only port are dropped, so the walk times out. Probe the same
    // host:port over TCP and say so plainly, so the admin can fix the
    // forward or switch to the via-MikroTik (local collector push) mode
    // instead of re-testing a port that can never answer SNMP. Config
    // errors (no IP, missing OIDs) and auth errors are not probed.
    if (!/no management IP|missing required ONU OID|auth|community|usm|priv/i.test(message)) {
      try {
        const snmpConfig = deviceSnmp(device);
        const tcpOpen = await probeTcp({ host: snmpConfig.host, port: snmpConfig.port, timeoutMs: 3000 });
        if (tcpOpen) {
          message += ' Port ' + snmpConfig.port + ' accepts TCP connections (this is the OLT web UI / Telnet forward), not UDP/SNMP. Direct SNMP polling from the panel needs a UDP port-forward to the OLT\'s SNMP (161). Use the via-MikroTik connection mode with a local collector push instead.';
        } else {
          message += ' Port ' + snmpConfig.port + ' did not accept a TCP connection either — the OLT may be offline, or the port is not forwarded.';
        }
      } catch (_) {
        // The TCP probe must never hide the original SNMP error.
      }
    }
    return {
      supported: true,
      reachable: false,
      protocol: 'snmp',
      authOk: /auth|community|usm|priv/i.test(message) ? false : null,
      vendor: 'vsol',
      technology: 'epon',
      ponPortsDetected: 0,
      onuCount: 0,
      error: message.slice(0, 500),
      checkedAt
    };
  }
}

module.exports = {
  VSOL_EPON_OIDS,
  valueText,
  readableText,
  normalizeMac,
  decodePower,
  suffixOf,
  indexInfo,
  statusValue,
  macFromIndex,
  parseVsolOnuPort,
  buildLearnedMacRows,
  buildReadings,
  resolveOids,
  deviceSnmp,
  pollVsol,
  testVsol
};
