'use strict';

/**
 * V-SOL EPON Web UI reader (read-only).
 *
 * Why: on V-SOL V1600D4 firmware the SNMP RX-power column answers for only a
 * few ONUs, while the Web UI "ONU OPM Diag" page lists live RX/TX dBm for
 * every ONU that is optically up, and the "MAC Address Table" page lists the
 * downstream (customer router) MACs learned behind each EPON0/x:y ONU.
 *
 * Verified against a live V1601E04-DP (firmware V1.0.2R), 2026-12-09:
 *   - login:   POST /action/main.html   user=..&pass=..&who=100
 *              (form posts to main.html; the session is bound to the client
 *              IP, no cookie is issued; a Set-Cookie is honoured if present)
 *   - OPM:     GET  /action/onuopmdiag.html  -> <select name="select"> PON list
 *              POST /action/onuopmdiag.html  select=<ponValue>
 *              rows: ONU ID | MAC | Description | Distance | Temp | Voltage |
 *                    TX Bias | TX Power | RX Power (dBm)
 *   - FDB:     GET  /action/macinfo.html     -> <select name="macport">
 *              POST /action/macinfo.html     macport=<portValue>
 *              rows: VLAN | MAC | Type | Port (EPON0/x:y for ONU-learned MACs)
 *
 * The Web UI location is per device: `oid_overrides.webuiUrl`
 * (e.g. "https://103.54.37.182:1101"); the login is the device's stored
 * management username/password. TLS verification is disabled ONLY for the
 * https.request issued by this module (OLTs use self-signed certificates);
 * it is never changed process-wide.
 */
const https = require('node:https');
const http = require('node:http');
const { normalizeMac } = require('./vsol');

const SOURCE_AGENT = 'faznetwork-vsol-webui';
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function boundedTimeout(ms) {
  return Math.max(500, Math.min(Number(ms) || 8000, 15000));
}

/** Resolve {scheme, host, port} from device.oid_overrides.webuiUrl (or opts.tenantWebuiUrl), or null. */
function webuiTarget(device, { tenantWebuiUrl = '' } = {}) {
  const overrides = device?.oid_overrides || device?.oidOverrides || {};
  let raw = '';
  for (const key of ['webuiUrl', 'webUiUrl', 'web_ui_url']) {
    if (typeof overrides[key] === 'string' && overrides[key].trim()) {
      raw = overrides[key].trim();
      break;
    }
  }
  if (!raw && typeof overrides.webuiHost === 'string' && overrides.webuiHost.trim()) {
    const scheme = overrides.webuiScheme === 'http' ? 'http' : 'https';
    const port = Number(overrides.webuiPort) || (scheme === 'http' ? 80 : 443);
    raw = scheme + '://' + overrides.webuiHost.trim() + ':' + port;
  }
  // Per-tenant fallback: the requesting tenant's own olt_webui_url setting.
  // There is deliberately NO global OLT_WEBUI_URL env fallback — one global
  // URL would point every tenant's refresh at the same (root) OLT Web UI.
  if (!raw && typeof tenantWebuiUrl === 'string' && tenantWebuiUrl.trim()) {
    raw = tenantWebuiUrl.trim();
  }
  if (!raw) return null;
  let url;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : 'https://' + raw);
  } catch (_) {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!url.hostname) return null;
  const scheme = url.protocol === 'http:' ? 'http' : 'https';
  const port = Number(url.port) || (scheme === 'http' ? 80 : 443);
  return { scheme, host: url.hostname, port };
}

function cookieFrom(headers, previous) {
  const jar = new Map();
  for (const part of String(previous || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) jar.set(k, v.join('='));
  }
  for (const line of [].concat(headers?.['set-cookie'] || [])) {
    const [k, ...v] = String(line).split(';')[0].trim().split('=');
    if (k) jar.set(k, v.join('='));
  }
  return [...jar.entries()].map(([k, v]) => k + '=' + v).join('; ');
}

function request(target, { method = 'GET', path = '/', body = null, cookie = '', timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const isHttps = target.scheme === 'https';
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    if (body != null) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const options = {
      host: target.host,
      signal: target.signal,
      // Never let DNS resolve a hostname to a managed VPN address.
      lookup(host, options, callback) {
        require('../routerEndpointPolicy').dialHost(host).then(ip =>
          options.all ? callback(null, [{address:ip,family:4}]) : callback(null,ip,4), callback);
      },
      port: target.port,
      path,
      method,
      headers,
      timeout: boundedTimeout(timeoutMs),
      // Scoped to this single request; the OLT presents a self-signed cert.
      ...(isHttps ? { rejectUnauthorized: false } : {})
    };
    target.signal?.throwIfAborted();
    const req = (isHttps ? https : http).request(options, (res) => {
      res.on('error', reject);
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) { req.destroy(new Error('OLT Web UI response too large.')); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('OLT Web UI request timed out.')));
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

function cellText(html) {
  // Preserve <input value="..."> text: V-SOL systeminfo renders the system
  // name as a hostname input, so stripping tags alone loses the value.
  const withInputs = String(html || '').replace(
    /<input\b[^>]*\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi,
    (m, dq, sq, bare) => ' ' + (dq ?? sq ?? bare ?? '') + ' '
  );
  return decodeEntities(withInputs.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** Every <tr> of the document as an array of cell texts. */
function tableRows(html) {
  const rows = [];
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi;
  let rowMatch;
  while ((rowMatch = rowRe.exec(String(html || ''))) !== null) {
    const cells = [];
    const cellRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/gi;
    let cellMatch;
    while ((cellMatch = cellRe.exec(rowMatch[1])) !== null) cells.push(cellText(cellMatch[1]));
    if (cells.length) rows.push(cells);
  }
  return rows;
}

function parseNumber(text) {
  const m = String(text ?? '').match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

function parseDbm(text) {
  const m = String(text ?? '').match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  if (!Number.isFinite(n) || n < -50 || n > 10) return null;
  return Math.round(n * 100) / 100;
}

function parseOnuId(text) {
  const m = String(text || '').match(/^\s*EPON\s*0?\s*\/\s*(\d+)\s*:\s*(\d+)\s*$/i);
  if (!m) return null;
  return { ponPort: 'EPON0/' + Number(m[1]), onuId: 'EPON0/' + Number(m[1]) + ':' + Number(m[2]) };
}

/** <option value="N">label</option> pairs of the <select name="..."> element. */
function selectOptions(html, name) {
  const sel = String(html || '').match(new RegExp('<select\\b[^>]*name\\s*=\\s*["\']?' + name + '["\']?[^>]*>([\\s\\S]*?)</select>', 'i'));
  if (!sel) return [];
  const out = [];
  const re = /<option\b[^>]*value\s*=\s*["']?([^"'\s>]*)["']?[^>]*>([\s\S]*?)<\/option>/gi;
  let m;
  while ((m = re.exec(sel[1])) !== null) out.push({ value: m[1], label: cellText(m[2]) });
  return out;
}

/**
 * Parse an ONU OPM Diag page into readings. Column order is read from the
 * header row (ONU ID / MAC / Description / ... TX Power / RX Power); the
 * documented order is the fallback. "N/A" or blank power -> null (never
 * invented).
 */
function parseOpmRows(html) {
  const rows = tableRows(html);
  let col = { mac: 1, description: 2, distance: 3, temperature: 4, voltage: 5, bias: 6, tx: 7, rx: 8 };
  const header = rows.find((r) => r.some((c) => /rx\s*power/i.test(c)) && r.some((c) => /onu\s*id/i.test(c)));
  if (header) {
    const find = (re, fallback) => { const i = header.findIndex((c) => re.test(c)); return i >= 0 ? i : fallback; };
    col = {
      mac: find(/mac/i, 1),
      description: find(/description/i, 2),
      distance: find(/distance/i, 3),
      temperature: find(/temp/i, 4),
      voltage: find(/voltage/i, 5),
      bias: find(/bias/i, 6),
      tx: find(/tx\s*power/i, 7),
      rx: find(/rx\s*power/i, 8)
    };
  }
  const readings = [];
  for (const cells of rows) {
    const id = parseOnuId(cells[0]);
    if (!id) continue;
    const mac = normalizeMac(cells[col.mac]);
    if (!mac) continue;
    readings.push({
      onuId: id.onuId,
      ponPort: id.ponPort,
      onuMac: mac,
      description: cells[col.description] || null,
      distanceM: parseNumber(cells[col.distance]),
      temperatureC: parseNumber(cells[col.temperature]),
      voltageV: parseNumber(cells[col.voltage]),
      biasMa: parseNumber(cells[col.bias]),
      rxPowerDbm: parseDbm(cells[col.rx]),
      txPowerDbm: parseDbm(cells[col.tx])
    });
  }
  return readings;
}

/** Parse a MAC Address Table page into [{vlanId, mac, onuId, ponPort}] (ONU-learned dynamic rows only). */
function parseMacRows(html) {
  const out = [];
  for (const cells of tableRows(html)) {
    if (cells.length < 4) continue;
    const mac = normalizeMac(cells[1]);
    if (!mac) continue;
    if (cells[2] && !/dynamic/i.test(cells[2])) continue;
    const id = parseOnuId(cells[3]);
    if (!id) continue;
    const rawVlan = Number(String(cells[0] || '').trim());
    const vlanId = Number.isInteger(rawVlan) && rawVlan >= 1 && rawVlan <= 4094 ? rawVlan : null;
    out.push({ vlanId, mac, onuId: id.onuId, ponPort: id.ponPort });
  }
  return out;
}

/** Group learned MACs per ONU id (de-duplicated, sorted). */
function learnedMacsByOnu(macRows) {
  const map = new Map();
  for (const row of macRows || []) {
    const set = map.get(row.onuId) || new Set();
    set.add(row.mac);
    map.set(row.onuId, set);
  }
  return new Map([...map.entries()].map(([k, v]) => [k, [...v].sort()]));
}

/** Extract primary learned VLAN ID per ONU id from MAC table rows. */
function learnedVlansByOnu(macRows) {
  const map = new Map();
  for (const row of macRows || []) {
    if (row.vlanId && !map.has(row.onuId)) map.set(row.onuId, row.vlanId);
  }
  return map;
}

function extractSessionKey(html) {
  const m = String(html || '').match(/SessionKey\.value\s*=\s*['"]([^'"]*)['"]/i);
  return m ? m[1] : '';
}

function looksLoggedOut(html) {
  return /name\s*=\s*["']?pass["']?/i.test(html) && /login_check|lgform/i.test(html);
}

async function login(target, { username, password, timeoutMs }) {
  const body = 'user=' + encodeURIComponent(username) + '&pass=' + encodeURIComponent(password) + '&who=100';
  const res = await request(target, { method: 'POST', path: '/action/main.html', body, timeoutMs });
  if (res.status >= 400) throw new Error('OLT Web UI login failed (HTTP ' + res.status + ').');
  if (looksLoggedOut(res.body)) throw new Error('OLT Web UI login rejected (check the OLT management username/password).');
  return cookieFrom(res.headers, '');
}

/**
 * Read live OPM Diag (all ONUs) and the ONU-learned MAC table.
 * Returns { readings, macRows, ponPages, macPages, notes }.
 * OPM failure throws; the MAC table is enrichment and degrades to a note.
 */
async function fetchWebuiTelemetry(device, { timeoutMs = 8000, tenantWebuiUrl = '', signal } = {}) {
  const target = webuiTarget(device, { tenantWebuiUrl });
  if (!target) throw new Error('OLT has no Web UI URL configured (oid_overrides.webuiUrl or the tenant olt_webui_url setting).');
  const username = String(device?.management_username || device?.managementUsername || '');
  const password = String(device?.management_password || device?.managementPassword || '');
  if (!username || !password) throw new Error('OLT has no management username/password for the Web UI.');
  target.signal = signal;
  signal?.throwIfAborted();
  let cookie = await login(target, { username, password, timeoutMs });
  try {
  const notes = [];

  const call = async (method, path, body) => {
    const res = await request(target, { method, path, body, cookie, timeoutMs });
    cookie = cookieFrom(res.headers, cookie);
    if (res.status >= 400) throw new Error('OLT Web UI ' + path + ' failed (HTTP ' + res.status + ').');
    if (looksLoggedOut(res.body)) throw new Error('OLT Web UI session was rejected for ' + path + '.');
    return res.body;
  };

  // ---- OPM Diag: one POST per PON (the page shows one PON at a time).
  const opmLanding = await call('GET', '/action/onuopmdiag.html');
  const opmSessionKey = extractSessionKey(opmLanding);
  const ponValues = selectOptions(opmLanding, 'select').filter((o) => /^pon\s*\d+$/i.test(o.label));
  const byOnu = new Map();
  for (const r of parseOpmRows(opmLanding)) byOnu.set(r.onuId, r);
  let ponPages = 1;
  for (const pon of ponValues) {
    try {
      const formBody = 'select=' + encodeURIComponent(pon.value) + '&who=100&onuid=0' + (opmSessionKey ? '&SessionKey=' + encodeURIComponent(opmSessionKey) : '');
      const html = await call('POST', '/action/onuopmdiag.html', formBody);
      ponPages += 1;
      for (const r of parseOpmRows(html)) byOnu.set(r.onuId, r);
    } catch (error) {
      signal?.throwIfAborted();
      notes.push('OPM ' + pon.label + ': ' + error.message);
    }
  }
  if (!byOnu.size) throw new Error('OLT Web UI ONU OPM Diag page returned no ONU rows.');

  // ---- MAC Address Table: one POST per EPON port (enrichment only).
  const macRows = [];
  let macPages = 0;
  try {
    const macLanding = await call('GET', '/action/macinfo.html');
    const macSessionKey = extractSessionKey(macLanding);
    const ports = selectOptions(macLanding, 'macport').filter((o) => /^epon\s*0?\/\d+$/i.test(o.label));
    for (const port of ports) {
      try {
        const formBody = 'macport=' + encodeURIComponent(port.value) + '&who=100' + (macSessionKey ? '&SessionKey=' + encodeURIComponent(macSessionKey) : '');
        const html = await call('POST', '/action/macinfo.html', formBody);
        macPages += 1;
        macRows.push(...parseMacRows(html));
      } catch (error) {
        signal?.throwIfAborted();
        notes.push('MAC ' + port.label + ': ' + error.message);
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    notes.push('MAC table unavailable: ' + error.message);
  }

  const learned = learnedMacsByOnu(macRows);
  const vlans = learnedVlansByOnu(macRows);
  const observedAt = new Date().toISOString();
  const readings = [...byOnu.values()].map((r) => ({
    onuId: r.onuId,
    onuMac: r.onuMac,
    ponPort: r.ponPort,
    description: r.description || null,
    vlanId: vlans.get(r.onuId) || null,
    // Present in OPM Diag with a live RX value => the ONU is optically up.
    status: r.rxPowerDbm === null ? 'unknown' : 'online',
    rxPowerDbm: r.rxPowerDbm,
    txPowerDbm: r.txPowerDbm,
    observedAt,
    sourceAgent: SOURCE_AGENT,
    raw: { description: r.description, vlanId: vlans.get(r.onuId) || null, clientMacs: learned.get(r.onuId) || [] }
  }));
  // ONUs that only appear in the MAC table (no OPM row) are not invented.
  return { readings, macRows, ponPages, macPages, notes };
  } finally {
    try { await request(target, { method: 'GET', path: '/action/login.html', cookie, timeoutMs: Math.min(timeoutMs, 5000) }); } catch (_) { /* best-effort logout */ }
  }
}

/* ------------------------------------------------------------------ */
/* OLT Management Hub: system info, alarms, PON ports, ONU detail and  */
/* write actions. Page/field names from read-only discovery on a live  */
/* V1601E04-DP (2026-12-15):                                           */
/*   systeminfo.html  name/serial/HW/FW/MAC/model/uptime/CPU/memory    */
/*   alarminfo.html   alarm log (couter/alarmtype/search fields)       */
/*   poninfo.html     PON optical temp/voltage/bias/TX + link/traffic  */
/*   onuopmdiag.html  ONU distance/temp/voltage/bias/TX/RX             */
/*   onuConfirm.html  port_id/mac/onu_id/auth_mode/loid/password       */
/*   onuReboot.html   reboot_enable/port_id/add_onu_id_range           */
/*   reboot.html      whichfun(0) -> who=0 ; configfile.html           */
/*                    whichfun(2) save config, who=100                 */
/*   srvWan.html      EXISTS: WAN/PPPoE profile config (Phase 2 note;   */
/*                    HGU ONU WAN/PPPoE remote management lives there)  */
/* Live menu discovery (2026-12-15) found NO immediate ONU reboot,     */
/* enable/disable or deregister page. onuReboot.html is a SCHEDULED    */
/* reboot form only; enable/disable + deregister therefore throw       */
/* OLT_ACTION_UNSUPPORTED instead of faking success. Every write is    */
/* response-verified by assertVsolSuccess (login page / alert /        */
/* failure text / missing page marker throws, never blind ok).         */
/* VLAN: vlan.html (addMode/add_vlan_id/add_vlan_des/                  */
/* add_vlan_id_range who=0; edit who=1; delete who=2), srvVlan.html    */
/* (profid/ethid/vlanCheckbox/mode/default_vlan/                       */
/* pvid_prio_srv_value/tran/tranto who=0), portvlan.html.           */
/* ------------------------------------------------------------------ */

function vsolError(message, code) {
  const error = new Error(message);
  if (code) error.code = code;
  return error;
}

const VSOL_FAILURE_RE = /\b(operation|set|config|save|submit|action|request)?\s*(failed|failure)\b|\berror\s*[:!]|\binvalid\b[^<]{0,60}\b(value|input|parameter|vlan|onu|mac)\b|not allowed|permission denied|access denied|rejected/i;

/**
 * Strict write verification. V-SOL answers a form POST with HTML, so a
 * 200 alone proves nothing (the old code returned ok:true blindly and
 * the panel showed "Done" while the OLT did nothing). Throw when the
 * response is the login page, carries an alert()/failure message, or
 * does not contain the expected page marker (opts.expect RegExp).
 */
function assertVsolSuccess(html, page, opts = {}) {
  const body = String(html || '');
  if (!body.trim()) throw vsolError('OLT returned an empty response for ' + page + '; action not confirmed.', 'OLT_RESPONSE_UNCONFIRMED');
  if (looksLoggedOut(body) || /please\s+(login|log in)/i.test(body)) {
    throw vsolError('OLT session was rejected (login page returned) for ' + page + '; action not done.', 'OLT_SESSION_REJECTED');
  }
  const alerts = [...body.matchAll(/alert\s*\(\s*['"]([^'"]*)['"]\s*\)/gi)].map((m) => m[1]);
  for (const alertText of alerts) {
    if (VSOL_FAILURE_RE.test(alertText)) {
      throw vsolError('OLT rejected ' + page + ': ' + alertText.slice(0, 160), 'OLT_ACTION_REJECTED');
    }
  }
  const text = cellText(body.replace(/<script[\s\S]*?<\/script>/gi, ' '));
  const failure = text.match(VSOL_FAILURE_RE);
  if (failure) {
    throw vsolError('OLT rejected ' + page + ': ' + text.slice(Math.max(0, failure.index - 40), failure.index + 80).trim(), 'OLT_ACTION_REJECTED');
  }
  if (opts.expect && !opts.expect.test(body)) {
    throw vsolError('OLT response for ' + page + ' did not confirm success; action not confirmed.', 'OLT_RESPONSE_UNCONFIRMED');
  }
  return true;
}

function formEncode(fields) {
  return Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(String(v)))
    .join('&');
}

/** Split "EPON0/1:5" -> { pon: 1, index: 5, ponPort, onuId } or null. */
function onuParts(onuId) {
  const id = parseOnuId(onuId);
  if (!id) return null;
  const m = id.onuId.match(/EPON0\/(\d+):(\d+)/);
  return { pon: Number(m[1]), index: Number(m[2]), ponPort: id.ponPort, onuId: id.onuId };
}

const SYSTEM_LABELS = [
  ['name', /system name|device name|hostname/i],
  ['serialNumber', /serial number|serial/i],
  ['hardwareVersion', /hardware version/i],
  ['firmwareVersion', /firmware version/i],
  ['macAddress', /mac address|^mac$/i],
  ['model', /device model|model/i],
  ['softwareCreatedTime', /software created time/i],
  ['systemTime', /system time/i],
  ['uptime', /running time|uptime/i],
  ['cpuPercent', /cpu usage|cpu/i],
  ['memoryPercent', /memory usage|memory/i],
  ['temperatureC', /temperature/i]
];

/**
 * Label-anchored extraction from the flat page text. The live V1601E04-DP
 * systeminfo page does not render simple label|value rows (the name is an
 * <input>, fields share rows / nested layout tables), so a row-cell map
 * shifts values onto the wrong labels. Instead: find every known label in
 * the text, and take the text between it and the next known label as its
 * value.
 */
function labelAnchoredValues(html) {
  const text = cellText(html);
  const hits = [];
  for (const [field, re] of SYSTEM_LABELS) {
    const m = new RegExp(re.source, 'i').exec(text);
    if (m) hits.push({ field, start: m.index, end: m.index + m[0].length });
  }
  hits.sort((a, b) => a.start - b.start);
  const values = {};
  hits.forEach((hit, i) => {
    const stop = i + 1 < hits.length ? hits[i + 1].start : text.length;
    const value = text.slice(hit.end, stop).replace(/^[\s:|-]+/, '').trim();
    if (value && values[hit.field] === undefined) values[hit.field] = value;
  });
  return values;
}

/** Parse systeminfo.html into a system summary (missing fields stay null). */
function parseSystemInfo(html) {
  const v = labelAnchoredValues(html);
  const clean = (value) => {
    const text = String(value || '').trim();
    return text ? text.split(/\s{2,}/)[0].trim() || null : null;
  };
  return {
    name: clean(v.name),
    serialNumber: clean(v.serialNumber),
    hardwareVersion: clean(v.hardwareVersion),
    firmwareVersion: clean(v.firmwareVersion),
    macAddress: normalizeMac(v.macAddress || ''),
    model: clean(v.model),
    uptime: clean(v.uptime),
    cpuPercent: parseNumber(v.cpuPercent),
    memoryPercent: parseNumber(v.memoryPercent),
    temperatureC: parseNumber(v.temperatureC)
  };
}

const DATE_TIME_RE = /\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2})?|\d{1,2}[-/]\d{1,2}[-/]\d{4}[ ]\d{1,2}:\d{2}(?::\d{2})?/;

/** Parse alarminfo.html alarm log rows. Only rows carrying a real
 * date/time are alarms; header/legend/filter rows are dropped. */
function parseAlarms(html) {
  const rows = tableRows(html);
  const headerIdx = rows.findIndex((r) => r.some((c) => /alarm/i.test(c)) && r.some((c) => /time|date/i.test(c)));
  const header = headerIdx >= 0 ? rows[headerIdx] : null;
  const find = (re, fallback) => {
    if (!header) return fallback;
    const i = header.findIndex((c) => re.test(c));
    return i >= 0 ? i : fallback;
  };
  const col = {
    time: find(/time|date/i, 0),
    type: find(/type/i, 1),
    level: find(/level|severity/i, 2),
    source: find(/source|port|object/i, 3),
    message: find(/description|message|content/i, 4)
  };
  const alarms = [];
  rows.forEach((cells, i) => {
    if (i === headerIdx || cells.length < 2) return;
    const dateCell = cells.findIndex((c) => DATE_TIME_RE.test(c));
    if (dateCell < 0) return; // header / filter / legend row, not an alarm
    const at = (idx) => (idx === col.time ? cells[dateCell] : cells[idx]) || null;
    alarms.push({
      time: (cells[dateCell].match(DATE_TIME_RE) || [cells[dateCell]])[0],
      type: at(col.type),
      level: at(col.level),
      source: at(col.source),
      message: at(col.message) || cells[cells.length - 1] || null
    });
  });
  return alarms;
}

/**
 * Parse poninfo.html. The live page has separate optical and link/traffic
 * tables with one row per PON in each; merge them by PON so each port
 * appears once with optical temp/voltage/bias/TX plus link Up/Down.
 */
function parsePonPorts(html) {
  const rows = tableRows(html);
  const byPort = new Map();
  let header = null;
  const ensure = (ponPort) => {
    if (!byPort.has(ponPort)) {
      byPort.set(ponPort, {
        ponPort, temperatureC: null, voltageV: null, biasMa: null,
        txPowerDbm: null, linkStatus: null
      });
    }
    return byPort.get(ponPort);
  };
  for (const cells of rows) {
    const isHeader = cells.some((c) => /temp|voltage|bias|tx|link|status|traffic|bytes|rate/i.test(c))
      && !cells.some((c) => /^EPON\s*0?\s*\/\s*\d+$/i.test(c.trim()));
    if (isHeader) { header = cells; continue; }
    const portIdx = cells.findIndex((c) => /^(?:EPON\s*0?\s*\/\s*)?(\d+)$/i.test(c.trim())
      || /^PON\s*\d+$/i.test(c.trim()));
    if (portIdx < 0) continue;
    const num = Number((cells[portIdx].match(/(\d+)\s*$/) || [])[1]);
    if (!num) continue;
    const port = ensure('EPON0/' + num);
    const find = (re) => (header ? header.findIndex((c) => re.test(c)) : -1);
    const setNum = (field, re, parse) => {
      const i = find(re);
      if (i >= 0 && i !== portIdx && port[field] === null) port[field] = parse(cells[i]);
    };
    setNum('temperatureC', /temp/i, parseNumber);
    setNum('voltageV', /voltage/i, parseNumber);
    setNum('biasMa', /bias/i, parseNumber);
    setNum('txPowerDbm', /tx/i, parseDbm);
    // Link status: header column first, else any Up/Down cell in the row.
    const linkIdx = find(/link|status/i);
    const linkCell = (linkIdx >= 0 && cells[linkIdx]) || cells.find((c) => /^(link\s*)?(up|down)$/i.test(c.trim()));
    if (linkCell) {
      const m = String(linkCell).match(/\b(up|down)\b/i);
      if (m) port.linkStatus = m[1].toLowerCase() === 'up' ? 'Up' : 'Down';
    }
    // No optical header seen (single combined table): positional fallback.
    if (!header && port.temperatureC === null) {
      const nums = cells.slice(portIdx + 1).map(parseNumber).filter((n) => n !== null);
      if (nums.length >= 4) {
        [port.temperatureC, port.voltageV, port.biasMa] = nums;
        port.txPowerDbm = parseDbm(String(nums[3]));
      }
    }
  }
  return [...byPort.values()].sort((a, b) => a.ponPort.localeCompare(b.ponPort, undefined, { numeric: true }));
}

/* Payload builders (exported for tests). who=100 is the normal form    */
/* submit code; whichfun(n) on reboot/config pages sets who=n.         */
function buildOnuRebootPayload(onuId, opts = {}) {
  const parts = onuParts(onuId);
  if (!parts) throw new Error('Invalid ONU ID (expected EPON0/<pon>:<index>).');
  // onuReboot.html is the SCHEDULED reboot form (there is no immediate
  // ONU reboot page in the V-SOL menu). Exact discovered fields;
  // whichfun(0) sets who=0. Defaults: monthly fix-time schedule.
  const day = Number.isInteger(Number(opts.day)) && Number(opts.day) >= 1 && Number(opts.day) <= 31 ? Number(opts.day) : 1;
  const hour = Number.isInteger(Number(opts.hour)) && Number(opts.hour) >= 0 && Number(opts.hour) <= 23 ? Number(opts.hour) : 0;
  const minute = Number.isInteger(Number(opts.minute)) && Number(opts.minute) >= 0 && Number(opts.minute) <= 59 ? Number(opts.minute) : 0;
  return formEncode({
    reboot_enable: 1,
    port_id: parts.pon,
    add_onu_id_range: String(parts.index),
    autoSave_enable: 0,
    save_fix_time_day: day,
    save_fix_time_hour: hour,
    save_fix_time_min: minute,
    who: 0
  });
}

function unsupportedAction(action) {
  return vsolError(
    action + ' is not supported by this V-SOL OLT Web UI: no such page exists in the OLT menu ' +
    '(only scheduled ONU reboot, manual ONU confirm and MAC white/black list). Nothing was changed on the OLT.',
    'OLT_ACTION_UNSUPPORTED'
  );
}

/**
 * srvWan.html WAN-connect profile payload for HGU ONU PPPoE setup.
 * Field names from read-only discovery of the live V1601E04-DP page:
 * wan_profid, wanTypeS, current_WanId, wanType (bridge/route), natEnable,
 * connMode (DHCP/Static/PPPOE), ipAddress/ipNetmask/gateway/masterDns/
 * slaveDns, ppoeProxy, pppoeUsername, pppoePassword, pppoeServname,
 * pppoeMode, vlanMode, vlanId, vlanCos, qinqenable, service mode.
 * Submit is response-verified in setupOnuPppoe (strict marker +
 * username echo); profile-to-ONU binding semantics remain as
 * discovered from the form, not live-proven on a customer ONU.
 */
function buildSrvWanPppoePayload(onuId, opts = {}) {
  const parts = onuParts(onuId);
  if (!parts) throw new Error('Invalid ONU ID (expected EPON0/<pon>:<index>).');
  const username = String(opts.pppoeUsername || '').trim();
  const password = String(opts.pppoePassword || '');
  if (!username || username.length > 64 || /\s/.test(username)) {
    throw new Error('PPPoE username is required (max 64 chars, no spaces).');
  }
  if (!password || password.length > 64) throw new Error('PPPoE password is required (max 64 chars).');
  const vlanId = opts.vlanId === undefined || opts.vlanId === null || opts.vlanId === '' ? 0 : Number(opts.vlanId);
  if (!Number.isInteger(vlanId) || vlanId < 0 || vlanId > 4095) throw new Error('VLAN ID must be 0-4095.');
  const vlanCos = opts.vlanCos === undefined || opts.vlanCos === null || opts.vlanCos === '' ? 0 : Number(opts.vlanCos);
  if (!Number.isInteger(vlanCos) || vlanCos < 0 || vlanCos > 7) throw new Error('VLAN CoS must be 0-7.');
  const profileId = Number.isInteger(Number(opts.wanProfileId)) && Number(opts.wanProfileId) > 0 ? Number(opts.wanProfileId) : 1;
  const wanId = Number.isInteger(Number(opts.currentWanId)) && Number(opts.currentWanId) > 0 ? Number(opts.currentWanId) : 1;
  const serviceModes = ['Internet', 'Other', 'Multicast', 'Tr069', 'Tr069_Internet', 'Tr069_VoIP', 'VoIP_Internet', 'Tr069_VoIP_Internet'];
  const serviceMode = serviceModes.includes(String(opts.serviceMode || '')) ? String(opts.serviceMode) : 'Internet';
  return formEncode({
    wan_profid: profileId,
    wanTypeS: 'route',
    current_WanId: wanId,
    wanType: 'route',
    natEnable: opts.natEnable === false ? 'Disable' : 'Enable',
    connMode: 'PPPOE',
    ipAddress: '',
    ipNetmask: '',
    gateway: '',
    masterDns: '',
    slaveDns: '',
    ppoeProxy: 'Disable',
    pppoeUsername: username,
    pppoePassword: password,
    pppoeServname: String(opts.pppoeServiceName || '').trim().slice(0, 64),
    pppoeMode: 'Auto',
    vlanMode: vlanId > 0 ? 'Tag' : 'Disable',
    vlanId,
    vlanCos,
    qinqenable: 'Disable',
    serviceMode,
    who: 100
  });
}


/** Parse vlan.html VLAN table rows into [{vlanId, description}]. */
function parseVlans(html) {
  const byId = new Map();
  for (const cells of tableRows(html)) {
    if (cells.length < 2) continue;
    const idIdx = cells.findIndex((c) => /^\d{1,4}$/.test(c.trim()));
    if (idIdx < 0) continue;
    const vlanId = Number(cells[idIdx]);
    if (vlanId < 1 || vlanId > 4094) continue;
    const description = cells.slice(idIdx + 1).find((c) => c && !/^\d+$/.test(c.trim()) && !/^(delete|edit|modify|remove)$/i.test(c.trim())) || null;
    if (!description && cells.length < 3) continue;
    if (!byId.has(vlanId)) byId.set(vlanId, { vlanId, description });
  }
  return [...byId.values()].sort((a, b) => a.vlanId - b.vlanId);
}

function validVlanId(value, { allowZero = false } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < (allowZero ? 0 : 1) || n > 4094) {
    throw new Error('VLAN ID must be ' + (allowZero ? '0-4094' : '1-4094') + '.');
  }
  return n;
}

/** vlan.html add form (who=0 via whichfun(0)). */
function buildCreateVlanPayload(opts = {}) {
  const vlanId = validVlanId(opts.vlanId);
  const description = String(opts.description || '').trim().slice(0, 64);
  if (/["'<>]/.test(description)) throw new Error('VLAN description contains invalid characters.');
  return formEncode({
    addMode: 0,
    add_vlan_id: vlanId,
    add_vlan_des: description,
    add_vlan_id_range: '',
    who: 0
  });
}

const ONU_VLAN_MODES = ['Transparent', 'tag', 'Translation', 'Aggregation', 'Trunk'];

/** srvVlan.html ONU service VLAN profile form (who=0). */
function buildOnuVlanPayload(onuId, opts = {}) {
  const parts = onuParts(onuId);
  if (!parts) throw new Error('Invalid ONU ID (expected EPON0/<pon>:<index>).');
  const vlanId = validVlanId(opts.vlanId, { allowZero: true });
  const cos = opts.vlanCos === undefined || opts.vlanCos === '' ? 0 : Number(opts.vlanCos);
  if (!Number.isInteger(cos) || cos < 0 || cos > 7) throw new Error('VLAN CoS must be 0-7.');
  const mode = ONU_VLAN_MODES.includes(String(opts.mode || '')) ? String(opts.mode) : 'tag';
  const profileId = Number.isInteger(Number(opts.profileId)) && Number(opts.profileId) > 0 ? Number(opts.profileId) : 1;
  const ethId = Number.isInteger(Number(opts.ethId)) && Number(opts.ethId) > 0 ? Number(opts.ethId) : 1;
  return formEncode({
    profid: profileId,
    ethid: ethId,
    vlanCheckbox: 1,
    mode,
    default_vlan: vlanId,
    pvid_prio_srv_value: cos,
    tran_vlan_id: '',
    tranto_vlan_id: '',
    who: 0
  });
}

/** Read srvVlan.html current profile values (input value / selected option). */
function parseSrvVlan(html) {
  const body = String(html || '');
  const inputValue = (name) => {
    const m = body.match(new RegExp('<input\\b[^>]*name\\s*=\\s*["\']?' + name + '["\']?[^>]*>', 'i'));
    if (!m) return null;
    const v = m[0].match(/\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    return v ? (v[1] ?? v[2] ?? v[3] ?? '') : '';
  };
  const defaultVlan = inputValue('default_vlan');
  return {
    profileId: parseNumber(inputValue('profid')),
    ethId: parseNumber(inputValue('ethid')),
    mode: (selectOptions(body, 'mode').find((o) => /selected/i.test(body.slice(Math.max(0, body.indexOf(o.value) - 80), body.indexOf(o.value) + 80))) || {}).label || null,
    defaultVlan: defaultVlan === null || defaultVlan === '' ? null : parseNumber(defaultVlan),
    cos: parseNumber(inputValue('pvid_prio_srv_value'))
  };
}

function buildSaveConfigPayload() {
  return formEncode({ who: 100 });
}

function buildRebootOltPayload() {
  // reboot.html whichfun(0) sets who=0 before submit.
  return formEncode({ who: 0 });
}

/**
 * One Web UI session: login, run fn(call), ALWAYS logout in finally so
 * V-SOL web session slots never leak. call(method, path, body) returns
 * the response HTML and throws on HTTP/session rejection.
 */
async function withWebuiSession(device, { timeoutMs = 8000, tenantWebuiUrl = '', signal } = {}, fn) {
  const target = webuiTarget(device, { tenantWebuiUrl });
  if (!target) throw new Error('OLT has no Web UI URL configured (oid_overrides.webuiUrl or the tenant olt_webui_url setting).');
  const username = String(device?.management_username || device?.managementUsername || '');
  const password = String(device?.management_password || device?.managementPassword || '');
  if (!username || !password) throw new Error('OLT has no management username/password for the Web UI.');
  target.signal = signal;
  signal?.throwIfAborted();
  let cookie = await login(target, { username, password, timeoutMs });
  const call = async (method, path, body) => {
    const res = await request(target, { method, path, body, cookie, timeoutMs });
    cookie = cookieFrom(res.headers, cookie);
    if (res.status >= 400) throw new Error('OLT Web UI ' + path + ' failed (HTTP ' + res.status + ').');
    if (looksLoggedOut(res.body)) throw new Error('OLT Web UI session was rejected for ' + path + '.');
    return res.body;
  };
  try {
    return await fn(call);
  } finally {
    try { await request(target, { method: 'GET', path: '/action/login.html', cookie, timeoutMs: Math.min(timeoutMs, 5000) }); } catch (_) { /* best-effort logout */ }
  }
}

async function getSystemInfo(device, opts = {}) {
  return withWebuiSession(device, opts, async (call) => parseSystemInfo(await call('GET', '/action/systeminfo.html')));
}

async function getAlarms(device, opts = {}) {
  return withWebuiSession(device, opts, async (call) => parseAlarms(await call('GET', '/action/alarminfo.html')));
}

async function getPonPorts(device, opts = {}) {
  return withWebuiSession(device, opts, async (call) => parsePonPorts(await call('GET', '/action/poninfo.html')));
}

/** Live ONU detail from onuopmdiag.html for one ONU id. */
async function getOnuDetails(device, onuId, opts = {}) {
  const parts = onuParts(onuId);
  if (!parts) throw new Error('Invalid ONU ID (expected EPON0/<pon>:<index>).');
  return withWebuiSession(device, opts, async (call) => {
    const landing = await call('GET', '/action/onuopmdiag.html');
    const sessionKey = extractSessionKey(landing);
    const pon = selectOptions(landing, 'select').find((o) => new RegExp('^pon\\s*' + parts.pon + '$', 'i').test(o.label));
    let rows = parseOpmRows(landing);
    if (pon) {
      const body = formEncode({ select: pon.value, who: 100, onuid: 0, SessionKey: sessionKey || undefined });
      rows = parseOpmRows(await call('POST', '/action/onuopmdiag.html', body));
    }
    const row = rows.find((r) => r.onuId === parts.onuId) || null;
    if (!row) return { onuId: parts.onuId, ponPort: parts.ponPort, found: false };
    return { ...row, found: true };
  });
}

async function rebootOnu(device, onuId, opts = {}) {
  const payload = buildOnuRebootPayload(onuId, opts.schedule || {});
  return withWebuiSession(device, opts, async (call) => {
    const html = await call('POST', '/action/onuReboot.html', payload);
    assertVsolSuccess(html, 'onuReboot.html', { expect: /onuReboot|reboot_enable|add_onu_id_range/i });
    return {
      ok: true, onuId: onuParts(onuId).onuId, verified: true, scheduled: true,
      message: 'Scheduled ONU reboot saved on the OLT. This V-SOL has no immediate ONU reboot page, so the ONU was NOT rebooted now.'
    };
  });
}

async function setOnuEnabled(device, onuId, mac, enable, opts = {}) {
  void device; void mac; void opts;
  if (!onuParts(onuId)) throw new Error('Invalid ONU ID (expected EPON0/<pon>:<index>).');
  throw unsupportedAction((enable ? 'Enable' : 'Disable') + ' ONU');
}

async function deregisterOnu(device, onuId, mac, opts = {}) {
  void device; void mac; void opts;
  if (!onuParts(onuId)) throw new Error('Invalid ONU ID (expected EPON0/<pon>:<index>).');
  throw unsupportedAction('Reset / deregister ONU');
}

async function setupOnuPppoe(device, onuId, wanOpts = {}, opts = {}) {
  const payload = buildSrvWanPppoePayload(onuId, wanOpts);
  const username = String(wanOpts.pppoeUsername || '').trim();
  return withWebuiSession(device, opts, async (call) => {
    const html = await call('POST', '/action/srvWan.html', payload);
    assertVsolSuccess(html, 'srvWan.html', { expect: /srvWan|pppoeUsername|connMode/i });
    if (username && !html.includes(username)) {
      throw vsolError('OLT srvWan response did not echo the PPPoE username; setup not confirmed.', 'OLT_RESPONSE_UNCONFIRMED');
    }
    return { ok: true, onuId: onuParts(onuId).onuId, verified: true };
  });
}

async function getVlans(device, opts = {}) {
  return withWebuiSession(device, opts, async (call) => parseVlans(await call('GET', '/action/vlan.html')));
}

async function createVlan(device, vlanOpts = {}, opts = {}) {
  const payload = buildCreateVlanPayload(vlanOpts);
  const vlanId = validVlanId(vlanOpts.vlanId);
  return withWebuiSession(device, opts, async (call) => {
    const html = await call('POST', '/action/vlan.html', payload);
    assertVsolSuccess(html, 'vlan.html', { expect: /vlan|add_vlan_id/i });
    // Re-read: only claim success when the VLAN is really in the table.
    const vlans = parseVlans(await call('GET', '/action/vlan.html'));
    if (!vlans.some((v) => v.vlanId === vlanId)) {
      throw vsolError('VLAN ' + vlanId + ' was not found on the OLT after create; not confirmed.', 'OLT_RESPONSE_UNCONFIRMED');
    }
    return { ok: true, vlanId, verified: true, vlans };
  });
}

async function getOnuVlan(device, opts = {}) {
  return withWebuiSession(device, opts, async (call) => parseSrvVlan(await call('GET', '/action/srvVlan.html')));
}

async function setOnuVlan(device, onuId, vlanOpts = {}, opts = {}) {
  const payload = buildOnuVlanPayload(onuId, vlanOpts);
  const vlanId = validVlanId(vlanOpts.vlanId, { allowZero: true });
  return withWebuiSession(device, opts, async (call) => {
    const html = await call('POST', '/action/srvVlan.html', payload);
    assertVsolSuccess(html, 'srvVlan.html', { expect: /srvVlan|default_vlan|profid/i });
    const current = parseSrvVlan(await call('GET', '/action/srvVlan.html'));
    if (current.defaultVlan === null || Number(current.defaultVlan) !== vlanId) {
      throw vsolError('OLT srvVlan re-read shows default VLAN ' + (current.defaultVlan ?? 'unknown') + ', expected ' + vlanId + '; not confirmed.', 'OLT_RESPONSE_UNCONFIRMED');
    }
    return { ok: true, onuId: onuParts(onuId).onuId, vlanId, verified: true, current };
  });
}

async function saveConfig(device, opts = {}) {
  return withWebuiSession(device, opts, async (call) => {
    const html = await call('POST', '/action/configfile.html', buildSaveConfigPayload());
    assertVsolSuccess(html, 'configfile.html', { expect: /configfile|save/i });
    return { ok: true, verified: true };
  });
}

async function rebootOlt(device, opts = {}) {
  return withWebuiSession(device, opts, async (call) => {
    const html = await call('POST', '/action/reboot.html', buildRebootOltPayload());
    assertVsolSuccess(html, 'reboot.html', { expect: /reboot|restart|please wait/i });
    return { ok: true, verified: true };
  });
}

module.exports = {
  SOURCE_AGENT,
  webuiTarget,
  fetchWebuiTelemetry,
  parseOpmRows,
  parseMacRows,
  learnedMacsByOnu,
  learnedVlansByOnu,
  selectOptions,
  parseDbm,
  parseNumber,
  parseOnuId,
  onuParts,
  parseSystemInfo,
  parseAlarms,
  parsePonPorts,
  buildOnuRebootPayload,
  assertVsolSuccess,
  unsupportedAction,
  parseVlans,
  buildCreateVlanPayload,
  buildOnuVlanPayload,
  parseSrvVlan,
  buildSrvWanPppoePayload,
  buildSaveConfigPayload,
  buildRebootOltPayload,
  withWebuiSession,
  getSystemInfo,
  getAlarms,
  getPonPorts,
  getOnuDetails,
  rebootOnu,
  setOnuEnabled,
  deregisterOnu,
  setupOnuPppoe,
  getVlans,
  createVlan,
  getOnuVlan,
  setOnuVlan,
  saveConfig,
  rebootOlt
};
