'use strict';

/**
 * MikroTik CHR Multi-Tenant SSTP Hub & Port Forwarding Service.
 *
 * - Never hardcodes any Public IP, subnet, port, certificate name, or tenant.
 * - Encrypts all CHR API passwords and client SSTP passwords at rest via
 *   services/deviceCredentials.js (AES-256-GCM).
 * - Works cleanly in `pending_chr` mode when no Cloud VPS Public IP is set yet;
 *   automatically provisions staged clients & NAT rules once CHR is configured.
 */
const crypto = require('node:crypto');
const { RouterOSAPI } = require('node-routeros');
const deviceCredentials = require('./deviceCredentials');

function isValidIpv4(ip) {
  const parts = String(ip || '').trim().split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

function ipToInt(ip) {
  if (!isValidIpv4(ip)) return null;
  const p = String(ip).trim().split('.').map(Number);
  return (((p[0] << 24) >>> 0) + ((p[1] << 16) >>> 0) + ((p[2] << 8) >>> 0) + p[3]) >>> 0;
}

function intToIp(num) {
  const n = num >>> 0;
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function allocateNextStaticIp({ poolStartIp, poolEndIp, localAddress = '', usedIps = [] } = {}) {
  const start = ipToInt(poolStartIp);
  const end = ipToInt(poolEndIp);
  if (start === null || end === null || start > end) {
    throw new Error('Invalid CHR IP pool range (' + poolStartIp + ' - ' + poolEndIp + ').');
  }
  const used = new Set((usedIps || []).map((ip) => String(ip || '').trim()));
  if (localAddress) used.add(String(localAddress).trim());
  for (let cur = start; cur <= end; cur++) {
    const candidate = intToIp(cur);
    if (!used.has(candidate)) return candidate;
  }
  throw new Error('CHR IP pool is exhausted (' + poolStartIp + ' - ' + poolEndIp + ').');
}

function allocateNextPublicPort({ portForwardStart = 10000, usedPorts = [] } = {}) {
  const start = Math.max(1024, Math.min(65000, Number(portForwardStart) || 10000));
  const used = new Set((usedPorts || []).map((p) => Number(p)).filter((p) => Number.isInteger(p)));
  for (let port = start; port <= 65535; port++) {
    if (!used.has(port)) return port;
  }
  throw new Error('No available public port left in range starting at ' + start + '.');
}

function generateSstpPassword(length = 16) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function isChrConfigured(config) {
  return Boolean(
    config &&
    String(config.public_host || '').trim() &&
    String(config.api_username || '').trim() &&
    String(config.encrypted_api_password || '').trim()
  );
}

function escapeRouterOsString(value) {
  return String(value ?? '').replace(/[\r\n]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$');
}

/**
 * Generate a ready-to-paste RouterOS SSTP client script for a tenant router.
 * Uses `<CHR_PUBLIC_IP>` placeholder until the CHR Public IP is saved.
 */
function sstpInterfaceName(username) {
  return ('sstp-faz-' + String(username || 'client').replace(/[^a-zA-Z0-9_-]/g, '')).slice(0, 48);
}

function buildSstpClientScript({ publicHost, sstpPort = 443, username, password, label = '', companyName = '' } = {}) {
  const host = String(publicHost || '').trim() || '<CHR_PUBLIC_IP>';
  const port = Number(sstpPort) || 443;
  const ifaceName = sstpInterfaceName(username);
  if (!/^[a-zA-Z0-9.:-]+$/.test(host) && host !== '<CHR_PUBLIC_IP>') throw new Error('Invalid VPN host');
  const safeUser = escapeRouterOsString(username);
  const safePass = escapeRouterOsString(password);
  companyName = require('./tenantBrand').fallbackCompanyName(companyName);
  const safeComment = escapeRouterOsString(companyName + ' CHR Hub' + (label ? ' - ' + label : ''));
  return [
    '# MikroTik SSTP Client Setup',
    host === '<CHR_PUBLIC_IP>' ? '# NOTE: Replace <CHR_PUBLIC_IP> once the Cloud VPS Public IP is configured in VPN Server.' : '# Hub: ' + host + ':' + port,
    `/interface sstp-client add name="${ifaceName}" connect-to="${host}:${port}" user="${safeUser}" password="${safePass}" authentication=mschap2 verify-server-certificate=yes add-default-route=no disabled=no comment="${safeComment}"`
  ].join('\n');
}

async function withChrConnection(config, fn, { timeoutSeconds = 12 } = {}) {
  if (!isChrConfigured(config)) {
    throw new Error('CHR Hub is in Pending CHR mode — configure Public IP and API credentials first.');
  }
  const password = deviceCredentials.decrypt(config.encrypted_api_password);
  const apiOptions = {
    host: String(config.public_host).trim(),
    port: Number(config.api_port) || 8728,
    user: String(config.api_username).trim(),
    password,
    timeout: timeoutSeconds
  };
  if (config.use_tls) {
    // Scoped strictly to this single CHR TLS connection.
    apiOptions.tls = { rejectUnauthorized: false };
  }
  const conn = new RouterOSAPI(apiOptions);
  try {
    await conn.connect();
    return await fn(conn);
  } finally {
    try { await conn.close(); } catch (_) { /* already closed */ }
  }
}

async function testChrConnection(config) {
  return withChrConnection(config, async (conn) => {
    const [identRows, sstpRows] = await Promise.all([
      conn.write('/system/identity/print').catch(() => []),
      conn.write('/interface/sstp-server/server/print').catch(() => [])
    ]);
    const identity = Array.isArray(identRows) && identRows[0]?.name ? String(identRows[0].name) : 'MikroTik CHR';
    const sstp = Array.isArray(sstpRows) && sstpRows[0] ? sstpRows[0] : {};
    return {
      reachable: true,
      identity,
      sstpEnabled: String(sstp.enabled || '').toLowerCase() === 'true',
      sstpPort: Number(sstp.port) || null,
      certificate: String(sstp.certificate || '') || null
    };
  });
}

/**
 * Idempotently bootstrap IP Pool, Self-Signed SSL Certificate, PPP Profile,
 * and SSTP Server on the MikroTik CHR hub.
 */
async function bootstrapChrSstp(config) {
  return withChrConnection(config, async (conn) => {
    const steps = [];
    const poolName = String(config.ip_pool_name || 'vpn-sstp-pool').trim();
    const poolRange = `${String(config.pool_start_ip).trim()}-${String(config.pool_end_ip).trim()}`;
    const profileName = String(config.ppp_profile_name || 'vpn-sstp-profile').trim();
    const certName = String(config.certificate_name || 'sstp-server-cert').trim();
    const localAddr = String(config.local_address || '10.99.0.1').trim();
    const sstpPort = Number(config.sstp_port) || 443;

    // 1. IP Pool
    const pools = await conn.write('/ip/pool/print').catch(() => []);
    const existingPool = (Array.isArray(pools) ? pools : []).find((p) => p.name === poolName);
    if (!existingPool) {
      await conn.write('/ip/pool/add', [`=name=${poolName}`, `=ranges=${poolRange}`]);
      steps.push('Created IP pool ' + poolName + ' (' + poolRange + ')');
    } else if (existingPool.ranges !== poolRange) {
      await conn.write('/ip/pool/set', [`=.id=${existingPool['.id']}`, `=ranges=${poolRange}`]);
      steps.push('Updated IP pool ' + poolName + ' (' + poolRange + ')');
    } else {
      steps.push('IP pool ' + poolName + ' already configured');
    }

    // 2. Self-signed SSL Certificate for SSTP
    const certs = await conn.write('/certificate/print').catch(() => []);
    const existingCert = (Array.isArray(certs) ? certs : []).find((c) => c.name === certName);
    if (!existingCert) {
      const cn = String(config.public_host || 'chr-vpn.local').trim();
      await conn.write('/certificate/add', [
        `=name=${certName}`,
        `=common-name=${cn}`,
        '=key-size=2048',
        '=days-valid=3650',
        '=key-usage=digital-signature,key-encipherment,tls-server'
      ]);
      await conn.write('/certificate/sign', [`=numbers=${certName}`]);
      steps.push('Created & signed certificate ' + certName);
    } else {
      steps.push('Certificate ' + certName + ' already exists');
    }

    // 3. PPP Profile
    const profiles = await conn.write('/ppp/profile/print').catch(() => []);
    const existingProfile = (Array.isArray(profiles) ? profiles : []).find((p) => p.name === profileName);
    if (!existingProfile) {
      await conn.write('/ppp/profile/add', [
        `=name=${profileName}`,
        `=local-address=${localAddr}`,
        `=remote-address=${poolName}`,
        '=use-encryption=yes',
        '=only-one=yes',
        '=insert-queue-before=first'
      ]);
      steps.push('Created PPP profile ' + profileName);
    } else {
      await conn.write('/ppp/profile/set', [
        `=.id=${existingProfile['.id']}`,
        `=local-address=${localAddr}`,
        `=remote-address=${poolName}`,
        '=use-encryption=yes',
        '=insert-queue-before=first'
      ]);
      steps.push('Updated PPP profile ' + profileName);
    }

    // 4. Enable SSTP Server
    await conn.write('/interface/sstp-server/server/set', [
      '=enabled=yes',
      `=port=${sstpPort}`,
      `=certificate=${certName}`,
      `=default-profile=${profileName}`,
      '=authentication=mschap2'
    ]);
    steps.push('Enabled SSTP server on port ' + sstpPort);

    return { ok: true, steps };
  }, { timeoutSeconds: 25 });
}

async function upsertChrSecret(config, client) {
  const plainPassword = deviceCredentials.decrypt(client.encrypted_sstp_password);
  const disabled = ['expired', 'suspended'].includes(String(client.status || '').toLowerCase());
  const comment = `FAZ-VPN #${client.id} | ${String(client.label || '').slice(0, 80)}`;
  return withChrConnection(config, async (conn) => {
    const rows = await conn.write('/ppp/secret/print').catch(() => []);
    const match = (Array.isArray(rows) ? rows : []).find(
      (r) => (client.chr_secret_id && r['.id'] === client.chr_secret_id) ||
        String(r.name || '').toLowerCase() === String(client.sstp_username || '').toLowerCase()
    );
    const args = [
      `=name=${client.sstp_username}`,
      `=password=${plainPassword}`,
      '=service=sstp',
      `=profile=${config.ppp_profile_name || 'vpn-sstp-profile'}`,
      `=remote-address=${client.static_ip}`,
      `=disabled=${disabled ? 'yes' : 'no'}`,
      `=comment=${comment}`
    ];
    if (match && match['.id']) {
      await conn.write('/ppp/secret/set', [`=.id=${match['.id']}`, ...args]);
      return { chrSecretId: match['.id'] };
    }
    const added = await conn.write('/ppp/secret/add', args);
    const id = Array.isArray(added) ? (added[0]?.ret || added[0]?.['.id'] || null) : (added?.ret || null);
    return { chrSecretId: id };
  });
}

async function setChrSecretDisabled(config, client, disabled) {
  return withChrConnection(config, async (conn) => {
    const secrets = await conn.write('/ppp/secret/print').catch(() => []);
    const match = (Array.isArray(secrets) ? secrets : []).find(
      (r) => (client.chr_secret_id && r['.id'] === client.chr_secret_id) ||
        String(r.name || '').toLowerCase() === String(client.sstp_username || '').toLowerCase()
    );
    if (match && match['.id']) {
      await conn.write('/ppp/secret/set', [`=.id=${match['.id']}`, `=disabled=${disabled ? 'yes' : 'no'}`]);
    }
    let dropped = 0;
    if (disabled) {
      const active = await conn.write('/ppp/active/print').catch(() => []);
      for (const s of (Array.isArray(active) ? active : [])) {
        if (String(s.name || '').toLowerCase() === String(client.sstp_username || '').toLowerCase() && s['.id']) {
          await conn.write('/ppp/active/remove', [`=.id=${s['.id']}`]);
          dropped += 1;
        }
      }
    }
    return { updated: Boolean(match), dropped };
  });
}

async function removeChrSecret(config, client) {
  return withChrConnection(config, async (conn) => {
    const active = await conn.write('/ppp/active/print').catch(() => []);
    for (const s of (Array.isArray(active) ? active : [])) {
      if (String(s.name || '').toLowerCase() === String(client.sstp_username || '').toLowerCase() && s['.id']) {
        await conn.write('/ppp/active/remove', [`=.id=${s['.id']}`]).catch(() => {});
      }
    }
    const secrets = await conn.write('/ppp/secret/print').catch(() => []);
    const match = (Array.isArray(secrets) ? secrets : []).find(
      (r) => (client.chr_secret_id && r['.id'] === client.chr_secret_id) ||
        String(r.name || '').toLowerCase() === String(client.sstp_username || '').toLowerCase()
    );
    if (match && match['.id']) {
      await conn.write('/ppp/secret/remove', [`=.id=${match['.id']}`]);
    }
    return { removed: Boolean(match) };
  });
}

async function upsertChrNatRule(config, forward) {
  const comment = forward.comment || `FAZ-FWD #${forward.id} (${forward.purpose}) -> ${forward.target_ip}:${forward.target_port}`;
  return withChrConnection(config, async (conn) => {
    const rules = await conn.write('/ip/firewall/nat/print').catch(() => []);
    const match = (Array.isArray(rules) ? rules : []).find(
      (r) => (forward.chr_nat_rule_id && r['.id'] === forward.chr_nat_rule_id) ||
        (String(r.chain || '').toLowerCase() === 'dstnat' &&
         String(r.protocol || '').toLowerCase() === String(forward.protocol || 'tcp').toLowerCase() &&
         String(r['dst-port'] || '') === String(forward.public_port))
    );
    const args = [
      '=chain=dstnat',
      '=action=dst-nat',
      `=protocol=${forward.protocol || 'tcp'}`,
      `=dst-port=${forward.public_port}`,
      `=to-addresses=${forward.target_ip}`,
      `=to-ports=${forward.target_port}`,
      `=disabled=${forward.enabled === false ? 'yes' : 'no'}`,
      `=comment=${comment}`
    ];
    if (match && match['.id']) {
      await conn.write('/ip/firewall/nat/set', [`=.id=${match['.id']}`, ...args]);
      return { chrNatRuleId: match['.id'] };
    }
    const added = await conn.write('/ip/firewall/nat/add', args);
    const id = Array.isArray(added) ? (added[0]?.ret || added[0]?.['.id'] || null) : (added?.ret || null);
    return { chrNatRuleId: id };
  });
}

async function removeChrNatRule(config, forward) {
  return withChrConnection(config, async (conn) => {
    const rules = await conn.write('/ip/firewall/nat/print').catch(() => []);
    const match = (Array.isArray(rules) ? rules : []).find(
      (r) => (forward.chr_nat_rule_id && r['.id'] === forward.chr_nat_rule_id) ||
        (String(r.chain || '').toLowerCase() === 'dstnat' &&
         String(r['dst-port'] || '') === String(forward.public_port))
    );
    if (match && match['.id']) {
      await conn.write('/ip/firewall/nat/remove', [`=.id=${match['.id']}`]);
    }
    return { removed: Boolean(match) };
  });
}

async function getActiveSstpSessions(config) {
  if (!isChrConfigured(config)) return [];
  return withChrConnection(config, async (conn) => {
    const rows = await conn.write('/ppp/active/print').catch(() => []);
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => String(r.service || '').toLowerCase() === 'sstp')
      .map((r) => ({
        id: String(r['.id'] || ''),
        username: String(r.name || ''),
        address: String(r.address || ''),
        callerId: String(r['caller-id'] || ''),
        uptime: String(r.uptime || '')
      }));
  });
}

module.exports = {
  sstpInterfaceName,
  isValidIpv4,
  ipToInt,
  intToIp,
  allocateNextStaticIp,
  allocateNextPublicPort,
  generateSstpPassword,
  isChrConfigured,
  buildSstpClientScript,
  testChrConnection,
  bootstrapChrSstp,
  upsertChrSecret,
  setChrSecretDisabled,
  removeChrSecret,
  upsertChrNatRule,
  removeChrNatRule,
  getActiveSstpSessions
};
