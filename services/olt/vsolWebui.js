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
  return Math.max(500, Math.min(Number(ms) || 8000, 30000));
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
      port: target.port,
      path,
      method,
      headers,
      timeout: boundedTimeout(timeoutMs),
      // Scoped to this single request; the OLT presents a self-signed cert.
      ...(isHttps ? { rejectUnauthorized: false } : {})
    };
    const req = (isHttps ? https : http).request(options, (res) => {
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
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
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
  let col = { mac: 1, description: 2, tx: 7, rx: 8 };
  const header = rows.find((r) => r.some((c) => /rx\s*power/i.test(c)) && r.some((c) => /onu\s*id/i.test(c)));
  if (header) {
    const find = (re, fallback) => { const i = header.findIndex((c) => re.test(c)); return i >= 0 ? i : fallback; };
    col = {
      mac: find(/mac/i, 1),
      description: find(/description/i, 2),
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
      rxPowerDbm: parseDbm(cells[col.rx]),
      txPowerDbm: parseDbm(cells[col.tx])
    });
  }
  return readings;
}

/** Parse a MAC Address Table page into [{mac, onuId, ponPort}] (ONU-learned dynamic rows only). */
function parseMacRows(html) {
  const out = [];
  for (const cells of tableRows(html)) {
    if (cells.length < 4) continue;
    const mac = normalizeMac(cells[1]);
    if (!mac) continue;
    if (cells[2] && !/dynamic/i.test(cells[2])) continue;
    const id = parseOnuId(cells[3]);
    if (!id) continue;
    out.push({ mac, onuId: id.onuId, ponPort: id.ponPort });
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
async function fetchWebuiTelemetry(device, { timeoutMs = 8000, tenantWebuiUrl = '' } = {}) {
  const target = webuiTarget(device, { tenantWebuiUrl });
  if (!target) throw new Error('OLT has no Web UI URL configured (oid_overrides.webuiUrl or the tenant olt_webui_url setting).');
  const username = String(device?.management_username || device?.managementUsername || '');
  const password = String(device?.management_password || device?.managementPassword || '');
  if (!username || !password) throw new Error('OLT has no management username/password for the Web UI.');
  let cookie = await login(target, { username, password, timeoutMs });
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
        notes.push('MAC ' + port.label + ': ' + error.message);
      }
    }
  } catch (error) {
    notes.push('MAC table unavailable: ' + error.message);
  }

  const learned = learnedMacsByOnu(macRows);
  const observedAt = new Date().toISOString();
  const readings = [...byOnu.values()].map((r) => ({
    onuId: r.onuId,
    onuMac: r.onuMac,
    ponPort: r.ponPort,
    // Present in OPM Diag with a live RX value => the ONU is optically up.
    status: r.rxPowerDbm === null ? 'unknown' : 'online',
    rxPowerDbm: r.rxPowerDbm,
    txPowerDbm: r.txPowerDbm,
    observedAt,
    sourceAgent: SOURCE_AGENT,
    raw: { description: r.description, clientMacs: learned.get(r.onuId) || [] }
  }));
  // ONUs that only appear in the MAC table (no OPM row) are not invented.
  return { readings, macRows, ponPages, macPages, notes };
}

module.exports = {
  SOURCE_AGENT,
  webuiTarget,
  fetchWebuiTelemetry,
  parseOpmRows,
  parseMacRows,
  learnedMacsByOnu,
  selectOptions,
  parseDbm,
  parseOnuId
};
