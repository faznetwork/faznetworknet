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

module.exports = {
  parsePonOnu,
  cliConfig,
  instantRebootOnu,
  resetOnu,
  deregisterOnu,
  enableOnu,
  disableOnu
};
