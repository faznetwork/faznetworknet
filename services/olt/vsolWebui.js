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
 * V1.0.2R): the login page is /action/main.html. The OPM Diag and
 * learned-MAC page paths are NOT verified against a live OLT — the
 * /action/ copies below are CANDIDATES, tried alongside the existing
 * root paths, and a page whose structure is not recognised returns a
 * diagnostic (HTTP status + the path tried + what was expected) instead
 * of invented rows. After login the adapter also reads the authenticated
 * frameset / left-menu links to DISCOVER the live ONU / OPM / MAC URLs;
 * discovered URLs are tried first, the candidates below remain the
 * fallback. Missing or unparseable RX power is null, never invented. This protocol is marked needs_verification in
 * services/olt/vendors.js and in the facade result.
 *
 * Reading shape matches pollVsol exactly (same fields, same Auto-Match
 * inputs): {onuId, onuMac, ponPort, status, rxPowerDbm, txPowerDbm,
 * observedAt, sourceAgent, raw:{clientMacs, pagePath}} — only sourceAgent
 * differs ('...-webui' instead of '...-snmp'), so upsertReadings,
 * inventoryRowToOnu and autoMatch.js work unchanged.
 */
const { loginWebui, fetchWebuiPage, DEFAULT_LOGIN_PATHS, extractTitle, resolveRedirectLocation } = require('./transports/webui');
const { normalizeMac, statusValue } = require('./vsol');
const { normalizeProtocol } = require('./vendors');

const WEBUI_SOURCE_AGENT = 'faznetwork-vsol-v1600d4-webui';

// Login pages are tried in order; /action/main.html first — confirmed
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
  if (!tables.length) return { rows: [], tableFound: false };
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
  for (const onuId of Object.keys(macsByOnu)) {
    macsByOnu[onuId] = [...new Set(macsByOnu[onuId])].sort();
  }
  return { macsByOnu, macs: [...allMacs].sort() };
}

function fetchOptions(device, timeoutMs) {
  const webui = deviceWebui(device);
  return { ...webui, timeoutMs, rejectUnauthorized: false };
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
 * frameset instead of relying only on hardcoded candidates. After
 * login, the main page (session.loginPath) is a frameset; its menu
 * frame carries the left-navigation links. Each frame is fetched (at
 * most 4) and its links classified; frame srcs are classified too.
 * Returns {onu, opm, mac, frames, note} — paths are null when not
 * discovered. Best effort: any failure returns empty discovery, never
 * throws, so the poll always falls back to the hardcoded candidates.
 */
async function discoverWebuiPages(device, session, { timeoutMs = 5000 } = {}) {
  const empty = { onu: null, opm: null, mac: null, frames: [], note: null };
  try {
    const opts = fetchOptions(device, timeoutMs);
    const cookie = session?.cookie || '';
    const framesetPath = session?.loginPath || '/action/main.html';
    const frameset = await fetchWebuiPage({ ...opts, path: framesetPath, cookie });
    if (frameset.status !== 200) return { ...empty, note: 'frameset page ' + framesetPath + ' returned HTTP ' + frameset.status };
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
      // A frame's own URL can name its page (e.g. onu_list.html).
      record(framePath, '', framesetPath);
      let frame;
      try {
        frame = await fetchWebuiPage({ ...opts, path: framePath, cookie });
      } catch (_) {
        continue;
      }
      if (frame.status !== 200) continue;
      for (const link of extractPageLinks(frame.body)) record(link.href, link.text, framePath);
    }
    const foundKinds = ['onu', 'opm', 'mac'].filter((k) => found[k]);
    return {
      ...found,
      frames: frameSrcs.map((s) => resolveRedirectLocation(s, framesetPath)),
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
    const parsed = parseMacTable(page.body);
    if (parsed.macs.length) return { ...parsed, note: null, pagePath: path };
    const title = extractTitle(page.body);
    attempts.push(path + ' (HTTP 200, no learned-MAC rows found' + (title ? '; page title: "' + title + '"' : '') + ')');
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
  let discovered = { onu: null, opm: null, mac: null, frames: [], note: null };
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
    const candidate = parseOnuTable(page.body);
    if (!candidate.rows.length) {
      const title = extractTitle(page.body);
      attempts.push(path + ' (HTTP 200, no ONU table found — expected an OPM Diag table with ONU ID, MAC Address and RX Power (dBm) columns' + (title ? '; page title: "' + title + '"' : '') + ')');
      continue;
    }
    parsed = candidate;
    onuPagePath = path;
    break;
  }
  if (!parsed) {
    throw new Error(
      'VSOL Web UI OPM Diag page structure not recognised (tried: ' + attempts.join('; ') + '). ' +
      'Expected an ONU table with ONU ID, MAC Address and RX Power (dBm) columns. ' +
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
    discoveredPages: { onu: discovered.onu, opm: discovered.opm, mac: discovered.mac }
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
      error: message.slice(0, 500),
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
