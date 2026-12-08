'use strict';

/**
 * VSOL EPON Web UI (HTTP/HTTPS) adapter.
 *
 * Speaks HTTP(S) to a forwarded OLT Web UI TCP port (e.g. 103.54.37.182:1101)
 * instead of UDP/161 SNMP. Port 1101 is a TCP forward of the OLT web UI,
 * so SNMP to it times out — this adapter is the answer to that finding.
 *
 * HONESTY — the VSOL Web UI login URL for the installed firmware IS
 * confirmed by the user on the live OLT (V-SOL V1601E04-DP, firmware
 * V1.0.2R): the login page is /action/login.html (corrected by the
 * user on 2026-12-08 — /login.html serves a form-less page on this
 * firmware and /action/main.html is the management UI once logged
 * in). The OPM Diag and
 * learned-MAC page paths are NOT verified against a live OLT — the
 * /action/ copies below are CANDIDATES, tried alongside the existing
 * root paths, and a page whose structure is not recognised returns a
 * diagnostic (HTTP status + the path tried + what was expected) instead
 * of invented rows. After login the adapter also reads the authenticated
 * frameset / left-menu links to DISCOVER the live ONU / OPM / MAC URLs
 * (the frameset is tried at the login path, then /action/main.html,
 * then / and /index.html); discovered URLs are tried first, the
 * candidates below remain the fallback. ONU / MAC rows are read from
 * BOTH static <table> rows AND <script> data arrays (`var onuList =
 * [...]`, `ponOnuInfo`) — many VSOL firmwares render the tables from
 * JS. A page that matches neither yields a diagnostic naming the
 * discovered links and a sanitized summary of its table/script
 * structure. A page that only bounces back to login.html
 * (`window.top.location.href="login.html"`) is "Not authenticated /
 * login rejected", never a parseable page. Missing or unparseable RX power is null, never invented. This protocol is marked needs_verification in
 * services/olt/vendors.js and in the facade result.
 *
 * Reading shape matches pollVsol exactly (same fields, same Auto-Match
 * inputs): {onuId, onuMac, ponPort, status, rxPowerDbm, txPowerDbm,
 * observedAt, sourceAgent, raw:{clientMacs, pagePath}} — only sourceAgent
 * differs ('...-webui' instead of '...-snmp'), so upsertReadings,
 * inventoryRowToOnu and autoMatch.js work unchanged.
 */
const { loginWebui, fetchWebuiPage, DEFAULT_LOGIN_PATHS, extractTitle, resolveRedirectLocation, isLoginRedirectPage, describeLoginPage, parseLoginForm, fetchLoginJsDiag, extractLoginSnippet } = require('./transports/webui');
const { normalizeMac, statusValue } = require('./vsol');
const { normalizeProtocol } = require('./vendors');

const WEBUI_SOURCE_AGENT = 'faznetwork-vsol-v1600d4-webui';

// Login pages are tried in order; /action/login.html first — confirmed
// by the user as the login page on the live OLT (V-SOL V1601E04-DP,
// firmware V1.0.2R). Single source of truth: this is the transport's
// DEFAULT_LOGIN_PATHS, imported, not a second copy — LOGIN_PATHS is kept
// as an export for compatibility with existing callers/tests.
const LOGIN_PATHS = DEFAULT_LOGIN_PATHS;

// OPM Diag pages, most specific first. The first page that yields at
// least one parsed ONU row wins. The /action/ copies come first because
// the live firmware serves its UI under /action/ (login at
// /action/main.html); they are CANDIDATES, not verified facts — the
// root paths are kept as fallbacks for other firmware builds.
const ONU_PAGE_PATHS = Object.freeze([
  '/action/onu_opm_diag.html',
  '/action/opm_diag.html',
  '/action/opm.html',
  '/action/onu.html',
  '/action/pon_onu.html',
  '/action/onu_list.html',
  '/onu_opm_diag.html',
  '/opm_diag.html',
  '/opm.html',
  '/onu.html',
  '/pon_onu.html',
  '/status/onu.html'
]);

// Learned-MAC / FDB pages, most specific first. Best effort only: when
// none is recognised the poll still succeeds with empty clientMacs and a
// diagnostic note — learned MACs are enrichment, never a reason to drop
// telemetry. The /action/ copies are CANDIDATES (same /action/ UI base
// as the confirmed login page), the root paths are kept as fallbacks.
const MAC_PAGE_PATHS = Object.freeze([
  '/action/mac_table.html',
  '/action/mac.html',
  '/action/onu_mac.html',
  '/action/fdb.html',
  '/action/bridge_mac.html',
  '/mac_table.html',
  '/mac.html',
  '/onu_mac.html',
  '/fdb.html',
  '/bridge_mac.html'
]);

function deviceWebui(device) {
  const protocol = normalizeProtocol(device?.protocol || device?.deviceProtocol);
  const scheme = protocol === 'web-http' ? 'http' : 'https';
  const port = Number(device?.management_port || device?.managementPort || 0) || (scheme === 'http' ? 80 : 443);
  return {
    host: String(device?.management_ip || device?.managementIp || device?.host || '').trim(),
    port,
    username: String(device?.management_username || device?.managementUsername || device?.username || ''),
    password: String(device?.management_password || device?.managementPassword || device?.password || ''),
    protocol,
    scheme
  };
}

function stripTags(html) {
  return String(html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
}

function parseDbm(text) {
  if (text == null) return null;
  const match = String(text).match(/(-?\d+(?:\.\d+)?)/);
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || n < -50 || n > 20) return null;
  return Math.round(n * 100) / 100;
}

/** Split an HTML document into tables; each table is a list of rows; each row a list of cell texts. */
function extractTables(html) {
  const tables = [];
  const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table\s*>/gi;
  let tableMatch;
  while ((tableMatch = tableRe.exec(String(html || ''))) !== null) {
    const rows = [];
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi;
    let rowMatch;
    while ((rowMatch = rowRe.exec(tableMatch[1])) !== null) {
      const cells = [];
      const cellRe = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]\s*>/gi;
      let cellMatch;
      while ((cellMatch = cellRe.exec(rowMatch[1])) !== null) cells.push(stripTags(cellMatch[1]));
      if (cells.length) rows.push(cells);
    }
    if (rows.length) tables.push(rows);
  }
  return tables;
}

const ONU_ID_RE = /(?:EPON\s*0?\/\s*(\d+)\s*[:/]\s*(\d+)|PON\s*0?\/\s*(\d+)\s*[:/]\s*(\d+))/i;
const MAC_RE = /(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}|[0-9a-f]{12}/i;

function parseOnuId(text) {
  const m = String(text || '').match(ONU_ID_RE);
  if (!m) return null;
  const pon = Number(m[1] ?? m[3]);
  const onu = Number(m[2] ?? m[4]);
  if (!Number.isInteger(pon) || !Number.isInteger(onu) || pon < 1 || pon > 4 || onu < 1 || onu > 64) return null;
  return { pon, onu, ponPort: 'EPON0/' + pon, onuId: 'EPON0/' + pon + ':' + onu };
}

/**
 * Parse ONU rows out of an OPM Diag page's HTML.
 * Returns {rows: [{onuId, onuMac, ponPort, status, rxPowerDbm, txPowerDbm}],
 * tableFound: boolean}. A row needs an ONU ID and a MAC to count; RX/TX
 * are null when the cell is missing or unparseable — never invented.
 * No table at all, or a table with no ONU rows, yields rows: [] so the
 * caller can report "no ONU table found" as a diagnostic.
 */
function parseOnuTable(html) {
  const tables = extractTables(html);
  if (!tables.length) {
    // No static <table>: the firmware may render ONU rows from JS data
    // arrays instead (see parseOnuJsData).
    const jsRows = parseOnuJsData(html);
    return { rows: jsRows, tableFound: jsRows.length > 0 };
  }
  const byId = new Map();
  for (const rows of tables) {
    let header = null;
    for (const cells of rows) {
      const joined = cells.join(' ');
      if (!header && /onu/i.test(joined) && (/rx/i.test(joined) || /power/i.test(joined) || /opm/i.test(joined))) {
        header = {
          onu: cells.findIndex((c) => /onu\s*id/i.test(c)),
          mac: cells.findIndex((c) => /mac/i.test(c)),
          rx: cells.findIndex((c) => /rx/i.test(c)),
          tx: cells.findIndex((c) => /tx/i.test(c) && !/tx\s*bias/i.test(c)),
          status: cells.findIndex((c) => /status|state/i.test(c))
        };
        continue;
      }
      const id = parseOnuId(joined);
      if (!id) continue;
      const macCell = header && header.mac >= 0 ? cells[header.mac] : joined;
      const macMatch = String(macCell).match(MAC_RE);
      const mac = normalizeMac(macMatch ? macMatch[0] : null);
      if (!mac) continue;
      let rx = null;
      let tx = null;
      if (header && header.rx >= 0) rx = parseDbm(cells[header.rx]);
      if (header && header.tx >= 0) tx = parseDbm(cells[header.tx]);
      if (rx == null && tx == null) {
        // No usable header mapping: the documented OPM Diag column order
        // is ... TX Power, RX Power (dBm), so the last dBm value in the
        // row is RX and the one before it is TX.
        const dbmValues = cells
          .map((c) => String(c).match(/(-?\d+(?:\.\d+)?)\s*dBm/i))
          .filter(Boolean)
          .map((m) => parseDbm(m[1]));
        if (dbmValues.length) rx = dbmValues[dbmValues.length - 1];
        if (dbmValues.length > 1) tx = dbmValues[dbmValues.length - 2];
      }
      let status = 'unknown';
      if (header && header.status >= 0) status = statusValue(cells[header.status]);
      else {
        const statusCell = cells.find((c) => /\bonline\b|\boffline\b|\blos\b/i.test(c));
        if (statusCell) status = statusValue(statusCell);
      }
      if (!byId.has(id.onuId)) {
        byId.set(id.onuId, {
          onuId: id.onuId,
          onuMac: mac,
          ponPort: id.ponPort,
          status,
          rxPowerDbm: rx,
          txPowerDbm: tx
        });
      }
    }
  }
  if (!byId.size) {
    // Tables exist but hold no ONU rows: fall back to JS data arrays.
    for (const row of parseOnuJsData(html)) {
      if (!byId.has(row.onuId)) byId.set(row.onuId, row);
    }
  }
  return { rows: [...byId.values()], tableFound: true };
}

/**
 * Parse a learned-MAC / FDB page's HTML into {macsByOnu, macs}.
 * Rows attribute a learned downstream MAC to an ONU ID; rows without an
 * ONU ID are ignored (a learned MAC that cannot be attributed to an ONU
 * must never be attached to the wrong one).
 */
function parseMacTable(html) {
  const tables = extractTables(html);
  const macsByOnu = {};
  const allMacs = new Set();
  for (const rows of tables) {
    for (const cells of rows) {
      const joined = cells.join(' ');
      const id = parseOnuId(joined);
      if (!id) continue;
      const macMatch = joined.match(MAC_RE);
      const mac = normalizeMac(macMatch ? macMatch[0] : null);
      if (!mac) continue;
      (macsByOnu[id.onuId] = macsByOnu[id.onuId] || []).push(mac);
      allMacs.add(mac);
    }
  }
  if (!allMacs.size) {
    // No static table rows: the firmware may render learned MACs from
    // JS data arrays instead (see parseMacJsData).
    const jsMacs = parseMacJsData(html);
    return jsMacs;
  }
  for (const onuId of Object.keys(macsByOnu)) {
    macsByOnu[onuId] = [...new Set(macsByOnu[onuId])].sort();
  }
  return { macsByOnu, macs: [...allMacs].sort() };
}

function fetchOptions(device, timeoutMs) {
  const webui = deviceWebui(device);
  return { ...webui, timeoutMs, rejectUnauthorized: false };
}

/**
 * JavaScript-rendered data: many VSOL firmwares build the ONU / OPM /
 * MAC tables dynamically from JS arrays in <script> tags (e.g.
 * `var onuList = [...]` or `ponOnuInfo`) instead of static <table>
 * rows — a page can return HTTP 200 with the title "OLT Web
 * Management Interface" and no <table> at all while still carrying
 * every ONU row in JS. The helpers below extract those arrays and
 * normalize them into the same row shape as the table parser.
 * Safety: a JS row only counts when it holds BOTH a valid ONU ID and
 * a MAC address; RX/TX are null when absent — never invented.
 */

/** Extract the bodies of all <script> blocks in an HTML page. */
function extractScriptBodies(html) {
  const bodies = [];
  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = scriptRe.exec(String(html || ''))) !== null) {
    if (m[1] && m[1].trim()) bodies.push(m[1]);
  }
  return bodies;
}

/** Variable names assigned in script bodies (diagnostics only). */
function findScriptVarNames(html) {
  const names = new Set();
  const nameRe = /(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=/g;
  let m;
  for (const body of extractScriptBodies(html)) {
    while ((m = nameRe.exec(body)) !== null) names.add(m[1]);
  }
  return [...names];
}

/**
 * Extract the balanced bracketed value starting at `start` (which must
 * point at '[' or '{'): walks the string tracking bracket depth while
 * skipping over '...', "..." and `...` literals (with backslash
 * escapes). Returns the substring, or null when unbalanced.
 */
function extractBalancedValue(text, start) {
  const open = text[start];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Parse a JS array/object literal: strict JSON first, then a light single-quote / unquoted-key normalization. */
function parseJsLiteral(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    try {
      const normalized = text
        .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, s) => '"' + s.replace(/"/g, '\\"') + '"')
        .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":');
      return JSON.parse(normalized);
    } catch (_) {
      return null;
    }
  }
}

/**
 * Extract data values assigned in <script> blocks: every
 * `var/let/const name = [...]` or `name = {...}` whose value parses.
 * Only names that look data-ish are kept (onu/opm/pon/fdb/mac/data/
 * list/info/table/row/client) — a login handler or a chart config is
 * not ONU data. Returns [{name, value}].
 */
function extractJsDataValues(html) {
  const found = [];
  const assignRe = /(?:var|let|const)?\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*=\s*(\[|\{)/g;
  for (const body of extractScriptBodies(html)) {
    let m;
    while ((m = assignRe.exec(body)) !== null) {
      const name = m[1];
      if (!/onu|opm|pon|fdb|mac|data|list|info|table|row|client/i.test(name)) continue;
      const bracketAt = m.index + m[0].length - 1;
      const literal = extractBalancedValue(body, bracketAt);
      if (!literal) continue;
      const value = parseJsLiteral(literal);
      if (value == null) continue;
      found.push({ name, value });
      // Skip past the extracted literal: the regex would otherwise
      // keep scanning inside the array it just consumed.
      assignRe.lastIndex = bracketAt + literal.length;
    }
  }
  return found;
}

/**
 * Normalize a parsed JS value into candidate rows. Each row is
 * {keys: {lowercaseKey: value}, fields: [all scalar values]} so both
 * object records ({onuId, mac, rxPower}) and positional arrays
 * (["EPON0/1:2", "aa:bb:...", "2.10 dBm", "-20.50 dBm", "Online"])
 * are handled by the same row reader.
 */
function jsRowsFromValue(value) {
  const rows = [];
  const toRow = (item) => {
    if (Array.isArray(item)) {
      return { keys: {}, fields: item.filter((v) => v != null && typeof v !== 'object') };
    }
    if (item && typeof item === 'object') {
      const keys = {};
      const fields = [];
      for (const [k, v] of Object.entries(item)) {
        if (v != null && typeof v !== 'object') {
          keys[String(k).toLowerCase()] = v;
          fields.push(v);
        }
      }
      return { keys, fields };
    }
    return null;
  };
  if (Array.isArray(value)) {
    for (const item of value) {
      const row = toRow(item);
      if (row) rows.push(row);
    }
  } else if (value && typeof value === 'object') {
    const values = Object.values(value);
    if (values.some((v) => v && typeof v === 'object')) {
      for (const item of values) {
        const row = toRow(item);
        if (row) rows.push(row);
      }
    } else {
      const row = toRow(value);
      if (row) rows.push(row);
    }
  }
  return rows;
}

/** Find an ONU ID in a JS row: "EPON0/1:2" text first, then numeric {pon, onu} keys. */
function findOnuIdInRow(row) {
  const text = row.fields.map((v) => String(v)).join(' ');
  const id = parseOnuId(text);
  if (id) return id;
  const ponKey = Object.keys(row.keys).find((k) => /^pon$|^pon_id$|^ponport$/.test(k));
  const onuKey = Object.keys(row.keys).find((k) => /^onu$|^onu_id$|^onuindex$|^onuno$/.test(k));
  const pon = ponKey != null ? Number(row.keys[ponKey]) : NaN;
  const onu = onuKey != null ? Number(row.keys[onuKey]) : NaN;
  if (Number.isInteger(pon) && Number.isInteger(onu) && pon >= 1 && pon <= 4 && onu >= 1 && onu <= 64) {
    return { pon, onu, ponPort: 'EPON0/' + pon, onuId: 'EPON0/' + pon + ':' + onu };
  }
  return null;
}

/** Read one JS row as an ONU record. Null unless it holds a valid ONU ID and a MAC. */
function readOnuJsRow(row) {
  const text = row.fields.map((v) => String(v)).join(' ');
  const id = findOnuIdInRow(row);
  if (!id) return null;
  const macMatch = text.match(MAC_RE);
  const mac = normalizeMac(macMatch ? macMatch[0] : null);
  if (!mac) return null;
  let rx = null;
  let tx = null;
  const rxKey = Object.keys(row.keys).find((k) => /rx|receive|optical/.test(k));
  const txKey = Object.keys(row.keys).find((k) => /tx|transmit/.test(k));
  if (rxKey != null) rx = parseDbm(row.keys[rxKey]);
  if (txKey != null) tx = parseDbm(row.keys[txKey]);
  if (rx == null && tx == null) {
    // Positional fallback, same rule as the table parser: the last dBm
    // value in the row is RX, the one before it is TX.
    const dbmValues = row.fields
      .map((v) => String(v).match(/(-?\d+(?:\.\d+)?)\s*dBm/i))
      .filter(Boolean)
      .map((m) => parseDbm(m[1]));
    if (dbmValues.length) rx = dbmValues[dbmValues.length - 1];
    if (dbmValues.length > 1) tx = dbmValues[dbmValues.length - 2];
  }
  let status = 'unknown';
  const statusKey = Object.keys(row.keys).find((k) => /status|state/.test(k));
  if (statusKey != null) status = statusValue(row.keys[statusKey]);
  else {
    const statusField = row.fields.find((v) => /\bonline\b|\boffline\b|\blos\b/i.test(String(v)));
    if (statusField != null) status = statusValue(statusField);
  }
  return { onuId: id.onuId, onuMac: mac, ponPort: id.ponPort, status, rxPowerDbm: rx, txPowerDbm: tx };
}

/** Parse ONU rows out of <script> data arrays. Returns [{onuId, onuMac, ponPort, status, rxPowerDbm, txPowerDbm}]. */
function parseOnuJsData(html) {
  const byId = new Map();
  for (const { value } of extractJsDataValues(html)) {
    for (const row of jsRowsFromValue(value)) {
      const parsed = readOnuJsRow(row);
      if (parsed && !byId.has(parsed.onuId)) byId.set(parsed.onuId, parsed);
    }
  }
  return [...byId.values()];
}

/** Read one JS row as a learned-MAC record. Null unless it holds a valid ONU ID and a MAC. */
function readMacJsRow(row) {
  const text = row.fields.map((v) => String(v)).join(' ');
  const id = findOnuIdInRow(row);
  if (!id) return null;
  // The learned MAC is the MAC in the row: when a row holds two MACs
  // (the ONU's own MAC first, the learned downstream MAC second), the
  // LAST one is the learned MAC.
  const macs = text.match(new RegExp(MAC_RE.source, 'gi')) || [];
  if (!macs.length) return null;
  const mac = normalizeMac(macs[macs.length - 1]);
  if (!mac) return null;
  return { onuId: id.onuId, mac };
}

/** Parse learned-MAC rows out of <script> data arrays. Returns {macsByOnu, macs}. */
function parseMacJsData(html) {
  const macsByOnu = {};
  const allMacs = new Set();
  for (const { value } of extractJsDataValues(html)) {
    for (const row of jsRowsFromValue(value)) {
      const parsed = readMacJsRow(row);
      if (!parsed) continue;
      (macsByOnu[parsed.onuId] = macsByOnu[parsed.onuId] || []).push(parsed.mac);
      allMacs.add(parsed.mac);
    }
  }
  for (const onuId of Object.keys(macsByOnu)) macsByOnu[onuId] = [...new Set(macsByOnu[onuId])].sort();
  return { macsByOnu, macs: [...allMacs].sort() };
}

/**
 * Safe, sanitized summary of what an unparseable page actually
 * contains, for the diagnostic: table count + first-table headers,
 * script count + assigned variable names, and a short visible-text
 * snippet. No field values, no cookies, no credentials — headers and
 * variable names only, plus visible text truncated to 200 chars.
 */
function describePageStructure(html) {
  const parts = [];
  const tables = extractTables(html);
  parts.push('tables: ' + tables.length);
  if (tables.length && tables[0].length) {
    parts.push('first table headers: [' + tables[0][0].slice(0, 8).join(', ') + ']');
  }
  const scriptBodies = extractScriptBodies(html);
  const varNames = findScriptVarNames(html).slice(0, 8);
  parts.push('scripts: ' + scriptBodies.length + (varNames.length ? ' (vars: ' + varNames.join(', ') + ')' : ''));
  const text = stripTags(html).replace(/\s+/g, ' ').trim().slice(0, 200);
  if (text) parts.push('text: "' + text + '"');
  return parts.join('; ');
}

/** Extract <frame>/<iframe> src values from a frameset page, in order. */
function extractFrameSrcs(html) {
  const srcs = [];
  const frameRe = /<(?:frame|iframe)\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m;
  while ((m = frameRe.exec(String(html || ''))) !== null) {
    const src = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (src) srcs.push(src);
  }
  return srcs;
}

/** Extract {href, text} pairs from <a href> links in an HTML page. */
function extractPageLinks(html) {
  const links = [];
  const linkRe = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
  let m;
  while ((m = linkRe.exec(String(html || ''))) !== null) {
    const href = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!href || href.startsWith('#') || /^javascript:/i.test(href)) continue;
    const text = stripTags(m[4] || '').replace(/\s+/g, ' ').trim();
    links.push({ href, text });
  }
  return links;
}

/**
 * Classify a discovered page by its menu link text (then its URL):
 * 'onu' (ONU list), 'opm' (optical power / OPM diag), 'mac' (learned
 * MAC / FDB table), or null. OPM is checked before ONU because a link
 * like "ONU OPM Diag" is an optical-power page, not the ONU list.
 */
function classifyDiscoveredPage(href, text) {
  const label = String(text || '').toLowerCase();
  const path = String(href || '').toLowerCase();
  if (/opm|optical\s*power|optical\s*info|rx\s*power/.test(label) || /opm|optical/.test(path)) return 'opm';
  if (/\bonu\b/.test(label) || /onu/.test(path)) return 'onu';
  if (/\bmac\b|fdb|bridge/.test(label) || /mac|fdb|bridge/.test(path)) return 'mac';
  return null;
}

/**
 * Discover the ONU / OPM / MAC page URLs from the authenticated
 * frameset instead of relying only on hardcoded candidates. The
 * frameset may live at the login path, the site root, or the index
 * page — each is tried until one yields frames or menu links. Each
 * frame is fetched (at most 4) and its links classified; frame srcs
 * are classified too. Returns {onu, opm, mac, frames, framesetPath,
 * note} — paths are null when not discovered. Best effort: any
 * failure returns empty discovery, never throws, so the poll always
 * falls back to the hardcoded candidates.
 */
async function discoverWebuiPages(device, session, { timeoutMs = 5000 } = {}) {
  const empty = { onu: null, opm: null, mac: null, frames: [], framesetPath: null, note: null };
  try {
    const opts = fetchOptions(device, timeoutMs);
    const cookie = session?.cookie || '';
    const framesetCandidates = [...new Set([session?.loginPath || '/action/main.html', '/action/main.html', '/', '/index.html'])];
    let frameset = null;
    let framesetPath = null;
    let sawLoginRedirect = false;
    for (const candidate of framesetCandidates) {
      let page;
      try {
        page = await fetchWebuiPage({ ...opts, path: candidate, cookie });
      } catch (_) {
        continue;
      }
      if (page.status !== 200) continue;
      // A bounce back to login.html is not a frameset: the session is
      // not authenticated, and this candidate names no pages.
      if (isLoginRedirectPage(page.body)) {
        sawLoginRedirect = true;
        continue;
      }
      if (!extractFrameSrcs(page.body).length && !extractPageLinks(page.body).length) continue;
      frameset = page;
      framesetPath = candidate;
      break;
    }
    if (!frameset) return { ...empty, note: 'no frameset/menu page found (tried: ' + framesetCandidates.join(', ') + ')' + (sawLoginRedirect ? '; a candidate returned a login redirect (window.top.location.href="login.html") — the session is not authenticated' : '') };
    const frameSrcs = extractFrameSrcs(frameset.body).slice(0, 4);
    const found = { onu: null, opm: null, mac: null };
    const record = (href, text, basePath) => {
      const kind = classifyDiscoveredPage(href, text);
      if (!kind || found[kind]) return;
      found[kind] = resolveRedirectLocation(href, basePath);
    };
    // The frameset page itself may carry navigation links (a firmware
    // that serves a plain menu page at the same URL instead of frames).
    for (const link of extractPageLinks(frameset.body)) record(link.href, link.text, framesetPath);
    for (const src of frameSrcs) {
      if (found.onu && found.opm && found.mac) break;
      const framePath = resolveRedirectLocation(src, framesetPath);
      const before = { ...found };
      // A frame's own URL can name its page (e.g. onu_list.html).
      record(framePath, '', framesetPath);
      let frame;
      try {
        frame = await fetchWebuiPage({ ...opts, path: framePath, cookie });
      } catch (_) {
        continue;
      }
      if (frame.status !== 200) continue;
      if (isLoginRedirectPage(frame.body)) {
        // The frame bounced to login.html: the session is not
        // authenticated, and this frame's URL names nothing.
        for (const k of ['onu', 'opm', 'mac']) found[k] = before[k];
        continue;
      }
      for (const link of extractPageLinks(frame.body)) record(link.href, link.text, framePath);
    }
    const foundKinds = ['onu', 'opm', 'mac'].filter((k) => found[k]);
    return {
      ...found,
      frames: frameSrcs.map((s) => resolveRedirectLocation(s, framesetPath)),
      framesetPath,
      note: foundKinds.length === 3 ? null : 'frameset discovery found ' + (foundKinds.map((k) => k + ': ' + found[k]).join(', ') || 'nothing') + '; falling back to hardcoded candidates for the rest'
    };
  } catch (error) {
    return { ...empty, note: 'frameset discovery failed: ' + error.message };
  }
}

/**
 * Fetch the learned-MAC table over the Web UI. Best effort: when no MAC
 * page is recognised it returns an empty table with a diagnostic note —
 * never invented MACs, and never a reason to fail the poll.
 * Returns {macsByOnu, macs, note}.
 */
async function getMacTable(device, session = null, { timeoutMs = 5000, discoveredPaths = [] } = {}) {
  const opts = fetchOptions(device, timeoutMs);
  let cookie = session?.cookie || '';
  // Reuse the caller's session whenever one was passed — even a
  // cookie-less one (VSOL IP-bound sessions issue no cookie, so
  // `cookie === ''` does NOT mean "not logged in"). Only log in when
  // no session object was supplied at all.
  if (!session) {
    const login = await loginWebui({ ...opts, loginPaths: LOGIN_PATHS });
    cookie = login.cookie;
  }
  const attempts = [];
  const macCandidates = [...new Set([...(discoveredPaths || []).filter(Boolean), ...MAC_PAGE_PATHS])];
  for (const path of macCandidates) {
    let page;
    try {
      page = await fetchWebuiPage({ ...opts, path, cookie });
    } catch (error) {
      attempts.push(path + ' (request failed: ' + error.message + ')');
      continue;
    }
    if (page.status !== 200) {
      attempts.push(path + ' (HTTP ' + page.status + ')');
      continue;
    }
    if (isLoginRedirectPage(page.body)) {
      attempts.push(path + ' (HTTP 200, login redirect — window.top.location.href="login.html"; the session is not authenticated)');
      continue;
    }
    const parsed = parseMacTable(page.body);
    if (parsed.macs.length) return { ...parsed, note: null, pagePath: path };
    const title = extractTitle(page.body);
    attempts.push(path + ' (HTTP 200, no learned-MAC rows found' + (title ? '; page title: "' + title + '"' : '') + '; page structure: ' + describePageStructure(page.body) + ')');
  }
  return {
    macsByOnu: {},
    macs: [],
    note: 'No learned-MAC page recognised on the Web UI (tried: ' + attempts.join('; ') + '). ' +
      'Learned downstream MACs are unavailable, so Auto-Match rule (2) cannot use Web UI data for this device; rules (1) and (3) still apply.',
    pagePath: null
  };
}

/**
 * Poll a VSOL EPON device over the Web UI.
 * Returns {readings, ponPortsDetected, onuCount, macTableNote, discoveredPages}.
 * After login the ONU / OPM / MAC URLs are discovered from the
 * authenticated frameset / menu links and tried FIRST; the hardcoded
 * candidates are the fallback. Throws a diagnostic error when the OPM
 * Diag page structure is not recognised — never an empty success.
 */
async function pollWebui(device, { timeoutMs = 5000 } = {}) {
  const webui = deviceWebui(device);
  if (!webui.host) throw new Error('VSOL device has no management IP.');
  const opts = fetchOptions(device, timeoutMs);
  const login = await loginWebui({ ...opts, loginPaths: LOGIN_PATHS });
  let discovered = { onu: null, opm: null, mac: null, frames: [], framesetPath: null, note: null };
  try {
    discovered = await discoverWebuiPages(device, login, { timeoutMs });
  } catch (_) {
    // Discovery is best effort; the hardcoded candidates are the fallback.
  }
  const onuCandidates = [...new Set([discovered.onu, discovered.opm, ...ONU_PAGE_PATHS].filter(Boolean))];
  const attempts = [];
  let parsed = null;
  let onuPagePath = null;
  for (const path of onuCandidates) {
    let page;
    try {
      page = await fetchWebuiPage({ ...opts, path, cookie: login.cookie });
    } catch (error) {
      attempts.push(path + ' (request failed: ' + error.message + ')');
      continue;
    }
    if (page.status !== 200) {
      attempts.push(path + ' (HTTP ' + page.status + ')');
      continue;
    }
    if (isLoginRedirectPage(page.body)) {
      // The session died between login and this fetch (or the login
      // never established one): every protected page bounces back to
      // login.html. This is "Not authenticated / login rejected" —
      // never "no ONU table found", and there is no point trying the
      // remaining candidates: they will all bounce the same way.
      // Before throwing, fetch GET /action/login.html once more (best
      // effort) and describe what it actually serves — the exact
      // <form> action, <input> field names/types, CAPTCHA detection,
      // <script> function names, and the actual sanitized <form> /
      // login <script> snippet — so the diagnostic names the live
      // login flow instead of only saying the session is dead. Field
      // VALUES are never included (describeLoginPage never emits them
      // and the snippet masks values), so no password or token can
      // leak. /login.html is the fallback when /action/login.html
      // does not answer 200. If the fetch fails, the auth error
      // stands on its own.
      let loginPageDiag = '';
      try {
        let loginPage = await fetchWebuiPage({ ...opts, path: '/action/login.html', cookie: login.cookie });
        let servedPath = '/action/login.html';
        if (loginPage.status !== 200) {
          loginPage = await fetchWebuiPage({ ...opts, path: '/login.html', cookie: login.cookie });
          servedPath = '/login.html';
        }
        if (loginPage.status === 200) {
          // When the login page has no <form>, the firmware logs in
          // from its own JS — surface the login AJAX call too (same
          // helper as the login step uses).
          let loginJsDiag = '';
          if (!parseLoginForm(loginPage.body)) {
            loginJsDiag = await fetchLoginJsDiag({ ...opts, cookie: login.cookie }, loginPage.body, servedPath);
          }
          const pageSnippet = extractLoginSnippet(loginPage.body, 600);
          loginPageDiag = ' Login page served (GET ' + servedPath + '): ' + describeLoginPage(loginPage.body) + (loginJsDiag ? ' ' + loginJsDiag : '') + (pageSnippet ? ' login page snippet: ' + pageSnippet : '') + '.';
        }
      } catch (_) {
        // Best effort only — a failed re-fetch must never mask the
        // "Not authenticated / login rejected" error.
      }
      throw new Error(
        'Not authenticated / login rejected: the OLT returned window.top.location.href="login.html" for ' + path + ' — the login did not establish a session, so every protected page bounces back to login.html.' +
        loginPageDiag +
        ' Check the management username/password stored for this OLT and run Test Connection again.'
      );
    }

    const candidate = parseOnuTable(page.body);
    if (!candidate.rows.length) {
      const title = extractTitle(page.body);
      attempts.push(path + ' (HTTP 200, no ONU table found — expected an OPM Diag table with ONU ID, MAC Address and RX Power (dBm) columns' + (title ? '; page title: "' + title + '"' : '') + '; page structure: ' + describePageStructure(page.body) + ')');
      continue;
    }
    parsed = candidate;
    onuPagePath = path;
    break;
  }
  if (!parsed) {
    // The discovered-pages sentence comes FIRST: Test Connection
    // truncates the error to a bounded length, and the discovered
    // links are the most actionable part of this diagnostic.
    throw new Error(
      'VSOL Web UI OPM Diag page structure not recognised. ' +
      'Discovered pages from the frameset: ' + (discovered.onu || discovered.opm || discovered.mac ? 'onu=' + (discovered.onu || '-') + ' opm=' + (discovered.opm || '-') + ' mac=' + (discovered.mac || '-') + ' (frameset: ' + (discovered.framesetPath || '?') + ')' : 'none — ' + (discovered.note || 'discovery found no frame/menu links')) + '. ' +
      'Expected an ONU table with ONU ID, MAC Address and RX Power (dBm) columns (static <table> rows or a <script> data array like `var onuList = [...]`). ' +
      'Tried: ' + attempts.join('; ') + '. ' +
      'The OPM Diag page path for this firmware is not confirmed — check it on the live OLT.'
    );
  }
  let macTable = { macsByOnu: {}, macs: [], note: null };
  try {
    macTable = await getMacTable(device, login, { timeoutMs, discoveredPaths: discovered.mac ? [discovered.mac] : [] });
  } catch (error) {
    macTable = { macsByOnu: {}, macs: [], note: 'Learned-MAC page lookup failed: ' + error.message };
  }
  const observedAt = new Date().toISOString();
  const readings = parsed.rows.map((row) => ({
    onuId: row.onuId,
    onuMac: row.onuMac,
    ponPort: row.ponPort,
    status: row.status,
    rxPowerDbm: row.rxPowerDbm,
    txPowerDbm: row.txPowerDbm,
    observedAt,
    sourceAgent: WEBUI_SOURCE_AGENT,
    raw: {
      clientMacs: [...(macTable.macsByOnu[row.onuId] || [])].sort(),
      pagePath: onuPagePath
    }
  }));
  return {
    readings,
    ponPortsDetected: new Set(readings.map((r) => r.ponPort)).size,
    onuCount: readings.length,
    macTableNote: macTable.note || null,
    discoveredPages: { onu: discovered.onu, opm: discovered.opm, mac: discovered.mac },
    discoveredFramesetPath: discovered.framesetPath || null
  };
}

/** Bounded probe: does the device answer the Web UI and yield ONU rows? */
async function testWebui(device, { timeoutMs = 8000 } = {}) {
  const checkedAt = new Date().toISOString();
  const webui = deviceWebui(device);
  try {
    const result = await pollWebui(device, { timeoutMs });
    return {
      supported: true,
      reachable: true,
      protocol: webui.protocol,
      authOk: true,
      vendor: 'vsol',
      technology: 'epon',
      ponPortsDetected: result.ponPortsDetected,
      onuCount: result.onuCount,
      discoveredPages: result.discoveredPages || null,
      discoveredFramesetPath: result.discoveredFramesetPath || null,
      error: null,
      checkedAt
    };
  } catch (error) {
    const message = String(error?.message || error);
    return {
      supported: true,
      reachable: false,
      protocol: webui.protocol,
      authOk: error?.authOk === false ? false : null,
      vendor: 'vsol',
      technology: 'epon',
      ponPortsDetected: 0,
      onuCount: 0,
      // 2000 chars: the poll error now leads with the discovered-pages
      // sentence and the "Not authenticated" error carries the login
      // page's form action, fields, CAPTCHA status and script
      // functions — both are the most actionable parts and must
      // survive truncation.
      error: message.slice(0, 2000),
      checkedAt
    };
  }
}

module.exports = {
  WEBUI_SOURCE_AGENT,
  LOGIN_PATHS,
  ONU_PAGE_PATHS,
  MAC_PAGE_PATHS,
  deviceWebui,
  parseDbm,
  parseOnuTable,
  parseMacTable,
  extractScriptBodies,
  findScriptVarNames,
  extractJsDataValues,
  parseOnuJsData,
  parseMacJsData,
  describePageStructure,
  extractFrameSrcs,
  extractPageLinks,
  classifyDiscoveredPage,
  discoverWebuiPages,
  getMacTable,
  pollWebui,
  testWebui,
  // Aliases matching the task's naming: testConnection / syncOnus.
  testConnection: testWebui,
  syncOnus: pollWebui
};
