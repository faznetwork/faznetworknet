'use strict';

const { isIPv4 } = require('node:net');
const crypto = require('node:crypto');
const reservedPorts = new Set([3000, 5432, 8291, 8728, 8729, 21102, 21443, 51820]);

function check(ok, message) {
  if (!ok) throw Object.assign(new Error(message), { validation: true });
}

function integer(v, min, max) {
  check(['string','number'].includes(typeof v) && /^[1-9]\d*$/.test(String(v)) &&
    Number(v) >= min && Number(v) <= max, 'Expected an integer between ' + min + ' and ' + max);
  return Number(v);
}

function port(v, external = false) {
  const p = integer(v, 1, 65535);
  check(p >= 1024 || (!external && [22,80,161,443].includes(p)), 'Unsupported management port');
  check(!external || !reservedPorts.has(p), 'Public port reserved by gateway');
  return p;
}

function protocolFor(protocol = 'sstp', version = 6) {
  const v = integer(version, 6, 7);
  check(protocol === 'sstp' || (v === 7 && protocol === 'wireguard'), 'WireGuard requires RouterOS v7. Otherwise select SSTP.');
  return protocol;
}

function publicKey(key) {
  check(typeof key === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(key) &&
    Buffer.from(key, 'base64').toString('base64') === key, 'Invalid WireGuard public key');
  // Reject low-order inputs as well as improperly encoded keys.
  try {
    const publicKey = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: Buffer.from(key,'base64').toString('base64url') }, format: 'jwk' });
    crypto.diffieHellman({ privateKey: crypto.generateKeyPairSync('x25519').privateKey, publicKey });
  } catch { check(false, 'Invalid WireGuard public key'); }
  return key;
}

function validateClient(b) {
  const protocol = protocolFor(b.protocol, b.routerOsVersion);
  const username = b.sstpUsername || 'vpn' + crypto.randomBytes(9).toString('hex');
  check(typeof username === 'string' && /^[a-zA-Z0-9]{3,48}$/.test(username), 'Use 3–48 letters or digits for the username');
  const label = typeof b.label === 'string' && b.label.trim();
  check(label && label.length <= 160, 'Tenant label required');
  const olt = b.realOltIp || null;
  if (olt) check(isIPv4(olt) && /^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(olt)
    && !/^10\.(190|191|200|201)\./.test(olt), 'Use a private OLT address outside the VPN ranges');
  const wg = protocol === 'wireguard';
  check(!b.staticIp && !b.virtualOltIp && !b.sstpPassword && (wg || !b.wgPublicKey), 'Unexpected VPN parameters');
  check(!b.autoOltPort || olt, 'Set the real OLT address first');
  check(b.autoSuspend === undefined || typeof b.autoSuspend === 'boolean', 'Invalid auto-suspend');
  return { autoSuspend: b.autoSuspend !== false, tenant: integer(b.tenantId, 1, Number.MAX_SAFE_INTEGER), label, username, olt, protocol,
    days: integer(b.validityDays ?? 30, 1, 3650), key: wg ? publicKey(b.wgPublicKey) : null,
    autoApiPort: b.autoApiPort === true, autoOltPort: b.autoOltPort === true };
}

function allocate(rows, olt = false) {
  const used = new Set(rows.map(r => olt ? r.virtual_olt_ip : r.static_ip));
  for (let n = olt ? 2 : 12; n < 255; n++) {
    if (n === 11) continue;
    const ip = olt ? '10.200.' + n + '.2' : '10.190.' + (n >> 8) + '.' + (n & 255);
    if (!used.has(ip)) return ip;
  }
  check(false, 'VPN address pool exhausted');
}

function validateForward(client, f) {
  const target = f.targetIp;
  check(isIPv4(target) && (target === client.static_ip || target === client.virtual_olt_ip),
    'Target must belong to this VPN client');
  const protocol = f.protocol ?? 'tcp';
  check(['tcp','udp'].includes(protocol) && (Number(f.targetPort) !== 161 || protocol === 'udp'), 'Use UDP for SNMP');
  return { protocol, target, port: port(f.publicPort, true), destination: port(f.targetPort) };
}

module.exports = { check, integer, port, protocolFor, publicKey, validateClient, allocate, validateForward, reservedPorts };
