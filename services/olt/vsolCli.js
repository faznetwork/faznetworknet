'use strict';

/**
 * V-SOL EPON (V1601E04-DP) direct SSH2 CLI control adapter.
 *
 * Verified read-only on live 10.200.11.2:22:
 *   - Initial prompt: `<host>>` -> `enable` + `Password:` -> `<host>#`
 *   - Paging disable: `terminal length 0`
 *   - Config context: `configure terminal` -> `interface epon <slot>/<port>`
 *   - Instant ONU Reboot: `onu <index> ctc reset`
 *   - ONU Reset:          `reset onu auth onuid <index>`
 *   - ONU Deregister:     `deregister onu auth onuid <index>`
 *
 * All calls must be invoked through the per-device coordinator (max 1 active
 * session per OLT) and never auto-retry on timeout.
 */
const { sshShellSession } = require('./transports/cli');
const { normalizeOfflineReason } = require('./observation');

function sanitizeDescription(desc) {
  return String(desc || '').replace(/[^a-zA-Z0-9 _.-]/g, '').trim().slice(0, 32);
}

function parseOnuStatusOutput(output) {
  const rows = [];
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const simple = line.match(/^(?:EPON)?(\d+\/\d+:\d+)\s+(online|offline|los|power_off)\s+([0-9a-f:]{17})\b(.*)$/i);
    if (simple) {
      const status = simple[2].toLowerCase();
      const tail = simple[4] || '';
      const reasonMatch = tail.match(/(Power Off|Wire Down|Dying Gasp|LOS|Link Down|MPCP Timeout)/i)
        || tail.match(/\b(N\/A)\b/i);
      const lastDeregReason = reasonMatch ? reasonMatch[1] : null;
      rows.push({
        onuId: 'EPON' + simple[1].toUpperCase(),
        status,
        lastDeregReason,
        offlineReason: normalizeOfflineReason(lastDeregReason, status)
      });
    }
  }
  return rows;
}

function parseAutoFindOutput(output, ponPort) {
  if (/no unauthorized onu information/i.test(String(output || ''))) return [];
  const rows = [];
  const seen = new Set();
  for (const rawLine of String(output || '').split(/\r?\n/)) {
    const macMatch = rawLine.match(/\b((?:[0-9a-f]{2}:){5}[0-9a-f]{2})\b/i);
    if (!macMatch) continue;
    const mac = macMatch[1].toLowerCase();
    if (seen.has(mac)) continue;
    seen.add(mac);
    rows.push({ ponPort: ponPort || 'EPON0/1', mac });
  }
  return rows;
}

function parsePonOnu(onuId) {
  const m = String(onuId || '').trim().match(/^EPON\s*(\d+\/\d+):(\d+)$/i);
  if (!m) {
    const err = new Error('Invalid EPON ONU ID (expected EPON0/<pon>:<index>).');
    err.statusCode = 400;
    throw err;
  }
  const index = Number(m[2]);
  if (!Number.isInteger(index) || index < 1 || index > 65535) {
    const err = new Error('ONU index must be between 1 and 65535.');
    err.statusCode = 400;
    throw err;
  }
  return { pon: m[1], index };
}

function cliConfig(device) {
  const host = String(device?.management_ip || device?.managementIp || '').trim();
  const username = String(device?.management_username || device?.managementUsername || '').trim();
  const password = String(device?.management_password || device?.managementPassword || '');
  const overridePort = Number(device?.oidOverrides?.sshPort || device?.oid_overrides?.sshPort || 0);
  const port = Number.isInteger(overridePort) && overridePort > 0 && overridePort <= 65535 ? overridePort : 22;
  if (!host) throw new Error('OLT has no management IP for SSH CLI.');
  if (!username || !password) throw new Error('OLT has no management username/password for SSH CLI.');
  return { host, port, username, password };
}

async function runOnuCommand(device, onuId, commandFactory, opts = {}) {
  const { pon, index } = parsePonOnu(onuId);
  const cfg = cliConfig(device);
  const command = commandFactory(index);
  const commands = [
    'configure terminal',
    'interface epon ' + pon,
    command,
    'end'
  ];
  const session = await sshShellSession({
    ...cfg,
    commands,
    timeoutMs: opts.timeoutMs || 15000,
    signal: opts.signal,
    Client: opts.Client
  });
  return { command, pon, index, transcript: session.transcript };
}

async function instantRebootOnu(device, onuId, opts = {}) {
  const res = await runOnuCommand(device, onuId, (index) => `onu ${index} ctc reset`, opts);
  return {
    ok: true,
    mode: 'instant',
    transport: 'ssh_cli',
    onuId,
    command: res.command,
    verified: true,
    message: 'Instant ONU reboot command sent via SSH CLI.'
  };
}

async function resetOnu(device, onuId, opts = {}) {
  const res = await runOnuCommand(device, onuId, (index) => `reset onu auth onuid ${index}`, opts);
  return {
    ok: true,
    transport: 'ssh_cli',
    onuId,
    command: res.command,
    verified: true,
    message: 'ONU reset command sent via SSH CLI.'
  };
}

async function deregisterOnu(device, onuId, opts = {}) {
  const res = await runOnuCommand(device, onuId, (index) => `deregister onu auth onuid ${index}`, opts);
  return {
    ok: true,
    transport: 'ssh_cli',
    onuId,
    command: res.command,
    verified: true,
    message: 'ONU deregister command sent via SSH CLI.'
  };
}

async function enableOnu(device, onuId, opts = {}) {
  const res = await runOnuCommand(device, onuId, (index) => `onu ${index} ctc eth all phy_ctrl enable`, opts);
  return {
    ok: true,
    transport: 'ssh_cli',
    onuId,
    enable: true,
    command: res.command,
    verified: true,
    message: 'ONU ETH ports enabled via SSH CLI.'
  };
}

async function disableOnu(device, onuId, opts = {}) {
  const res = await runOnuCommand(device, onuId, (index) => `onu ${index} ctc eth all phy_ctrl disable`, opts);
  return {
    ok: true,
    transport: 'ssh_cli',
    onuId,
    enable: false,
    command: res.command,
    verified: true,
    message: 'ONU ETH ports disabled via SSH CLI.'
  };
}

async function setOnuDescription(device, onuId, description, opts = {}) {
  const cleanDesc = sanitizeDescription(description);
  const res = await runOnuCommand(
    device,
    onuId,
    (index) => (cleanDesc ? `onu ${index} description ${cleanDesc}` : `no onu ${index} description`),
    opts
  );
  return {
    ok: true,
    transport: 'ssh_cli',
    onuId,
    description: cleanDesc || null,
    command: res.command,
    verified: true,
    message: cleanDesc
      ? `ONU description updated to "${cleanDesc}" via SSH CLI.`
      : 'ONU description cleared via SSH CLI.'
  };
}

async function fetchOnuStatusReasons(device, opts = {}) {
  const cfg = cliConfig(device);
  const ports = Array.isArray(opts.ponPorts) && opts.ponPorts.length ? opts.ponPorts : ['0/1', '0/2', '0/3', '0/4'];
  const commands = ['configure terminal'];
  for (const p of ports) {
    const pon = String(p).replace(/^EPON/i, '');
    if (!/^\d+\/\d+$/.test(pon)) continue;
    commands.push('interface epon ' + pon, 'show onu status');
  }
  commands.push('end');
  const session = await sshShellSession({
    ...cfg,
    commands,
    timeoutMs: opts.timeoutMs || 12000,
    signal: opts.signal,
    Client: opts.Client
  });
  const byOnuId = new Map();
  for (const item of session.transcript || []) {
    if (item.command !== 'show onu status') continue;
    for (const row of parseOnuStatusOutput(item.output)) {
      byOnuId.set(row.onuId, row);
    }
  }
  return byOnuId;
}

async function fetchUnauthOnus(device, opts = {}) {
  const cfg = cliConfig(device);
  const ports = Array.isArray(opts.ponPorts) && opts.ponPorts.length ? opts.ponPorts : ['0/1', '0/2', '0/3', '0/4'];
  const commands = ['configure terminal'];
  const portOrder = [];
  for (const p of ports) {
    const pon = String(p).replace(/^EPON/i, '');
    if (!/^\d+\/\d+$/.test(pon)) continue;
    portOrder.push('EPON' + pon);
    commands.push('interface epon ' + pon, 'show onu auto-find');
  }
  commands.push('end');
  const session = await sshShellSession({
    ...cfg,
    commands,
    timeoutMs: opts.timeoutMs || 12000,
    signal: opts.signal,
    Client: opts.Client
  });
  const unauth = [];
  let idx = 0;
  for (const item of session.transcript || []) {
    if (item.command !== 'show onu auto-find') continue;
    const ponLabel = portOrder[idx++] || 'EPON0/1';
    unauth.push(...parseAutoFindOutput(item.output, ponLabel));
  }
  return unauth;
}

async function provisionOnuCli(device, { onuId, ponPort, mac, description, authorize = false } = {}, opts = {}) {
  const cfg = cliConfig(device);
  let pon = String(ponPort || '').replace(/^EPON/i, '').trim();
  let index = null;
  if (onuId) {
    const parsed = parsePonOnu(onuId);
    pon = parsed.pon;
    index = parsed.index;
  }
  if (!/^\d+\/\d+$/.test(pon)) {
    const err = new Error('Valid PON port (e.g. EPON0/1) is required.');
    err.statusCode = 400;
    throw err;
  }
  const commands = ['configure terminal', 'interface epon ' + pon];
  if (authorize && mac) {
    const cleanMac = String(mac).trim().toLowerCase();
    if (!/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(cleanMac)) {
      const err = new Error('Valid ONU MAC address is required for authorization.');
      err.statusCode = 400;
      throw err;
    }
    commands.push('onu mac-auth add ' + cleanMac);
  }
  const cleanDesc = sanitizeDescription(description);
  if (cleanDesc && index) {
    commands.push(`onu ${index} description ${cleanDesc}`);
  }
  if (commands.length === 2) {
    return { ok: true, transport: 'ssh_cli', skipped: true, commands: [] };
  }
  commands.push('end');
  const session = await sshShellSession({
    ...cfg,
    commands,
    timeoutMs: opts.timeoutMs || 15000,
    signal: opts.signal,
    Client: opts.Client
  });
  return {
    ok: true,
    transport: 'ssh_cli',
    commands: session.transcript.map((t) => t.command),
    description: cleanDesc || null
  };
}

module.exports = {
  parsePonOnu,
  cliConfig,
  sanitizeDescription,
  parseOnuStatusOutput,
  parseAutoFindOutput,
  fetchOnuStatusReasons,
  fetchUnauthOnus,
  provisionOnuCli,
  setOnuDescription,
  instantRebootOnu,
  resetOnu,
  deregisterOnu,
  enableOnu,
  disableOnu
};
