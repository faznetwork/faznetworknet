'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const db = require('../../db');
const credentials = require('../deviceCredentials');
const { buildSstpClientScript, sstpInterfaceName } = require('../vpnChrService');
const { check, integer, publicKey, validateClient, validateForward, allocate, reservedPorts } = require('./vpnAddressAllocator');

const server = 'vpn.faznetwork.com';
const publicHost = '72.62.245.143';
const lock = 'SELECT pg_advisory_xact_lock(2026122301)';

// No command string, environment overrides, credential arguments or error output.
function helper(request) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error('Linux VPN helper unavailable'));
    const child = execFile('/usr/bin/sudo', ['-n', '/usr/local/sbin/faz-vpn-helper'],
      { timeout: 15000, maxBuffer: 1024 * 1024, shell: false }, (err, stdout) => {
        if (err) return fail();
        try {
          const r = JSON.parse(stdout);
          if (r.ok !== true || !Array.isArray(r.online)) return fail();
          resolve({ online: r.online, serverKey: publicKey(r.serverKey) });
        } catch { fail(); }
      });
    child.stdin.on('error', fail);
    child.stdin.end(JSON.stringify(request));
  });
}

function setup(row, serverKey) {
  const wg = row.protocol === 'wireguard';
  const password = wg ? null : credentials.decrypt(row.encrypted_sstp_password);
  const manual = { server, publicHost, port: wg ? 51820 : 443, protocol: row.protocol,
    username: wg ? null : row.sstp_username, password, staticIp: row.static_ip,
    virtualOltIp: row.virtual_olt_ip, realOltIp: row.real_olt_ip,
    serverKey: wg ? serverKey : null, peerKey: row.wg_public_key };
  const iface = wg ? 'wg-faz' : sstpInterfaceName(row.sstp_username);
  let script;
  if (wg) {
    if (!serverKey) return { manual, script: null };
    publicKey(serverKey);
    publicKey(row.wg_public_key);
    script = [
      '# Use the existing wg-faz interface with the submitted public key.',
      '{',
      ':if ([:len [/interface wireguard find where name="wg-faz" and public-key="' + row.wg_public_key + '"]] != 1) do={ :error "WireGuard key mismatch" }',
      '/interface wireguard peers add interface=wg-faz public-key="' + serverKey + '" endpoint-address=' + server + ' endpoint-port=51820 allowed-address=10.190.0.1/32 persistent-keepalive=25s',
      '/ip address add address=' + row.static_ip + '/32 interface=wg-faz',
      '/ip route add dst-address=10.190.0.1/32 gateway=wg-faz',
      '}'
    ].join('\n');
  } else {
    script = buildSstpClientScript({ publicHost: server, username: row.sstp_username, password })
      .split('\n').filter(l => !l.startsWith('#')).join('\n')
      .replace('verify-server-certificate=yes','verify-server-certificate=yes verify-server-address-from-certificate=yes');
  }
  if (row.virtual_olt_ip) {
    const mark = 'vpnolt' + row.id;
    const markTraffic = ports => '\n/ip firewall mangle add chain=prerouting in-interface=' + iface +
      ' src-address=10.190.0.1 dst-address=' + row.virtual_olt_ip +
      ' protocol=' + ports + ' action=mark-connection new-connection-mark=' + mark + ' passthrough=no';
    script += markTraffic('tcp dst-port=80,443,22') + markTraffic('udp dst-port=161') +
      '\n/ip firewall nat add chain=dstnat in-interface=' + iface + ' connection-mark=' + mark +
      ' dst-address=' + row.virtual_olt_ip + ' action=dst-nat to-addresses=' + row.real_olt_ip +
      '\n/ip firewall nat add chain=srcnat connection-mark=' + mark +
      ' dst-address=' + row.real_olt_ip + ' action=masquerade';
  }
  return { manual, script };
}

async function create(tx, b) {
  const input = validateClient(b);
  check((await tx.query('SELECT id FROM tenants WHERE id=$1 FOR KEY SHARE', [input.tenant])).rows.length, 'Tenant not found');
  const { rows } = await tx.query('SELECT static_ip,host(virtual_olt_ip) AS virtual_olt_ip FROM vpn_clients');
  const secret = input.key ? null : credentials.encrypt(crypto.randomBytes(24).toString('hex'));
  const { rows: [client] } = await tx.query(
    `INSERT INTO vpn_clients (tenant_id,label,sstp_username,encrypted_sstp_password,static_ip,
       validity_days,expires_at,provider,protocol,wg_public_key,virtual_olt_ip,real_olt_ip,status,sync_pending,auto_suspend)
     VALUES ($1,$2,$3,$4,$5,$6,NOW()+$6::int*interval '1 day','linux_hybrid',$7,$8,$9,$10,'provisioned',true,$11)
     RETURNING *`, [input.tenant,input.label,input.username,secret,allocate(rows),input.days,input.protocol,
      input.key,input.olt ? allocate(rows,true) : null,input.olt,input.autoSuspend]);
  if (input.autoApiPort || input.autoOltPort) {
    const used = new Set((await tx.query('SELECT public_port FROM vpn_port_forwards WHERE chr_config_id IS NULL')).rows.map(r => +r.public_port));
    let next = 20000;
    for (const olt of [false,true]) {
      if (!(olt ? input.autoOltPort : input.autoApiPort)) continue;
      while (used.has(next) || reservedPorts.has(next)) next++;
      await addForward(tx, client, { publicPort: next++, targetIp: olt ? client.virtual_olt_ip : client.static_ip,
        targetPort: olt ? (b.oltTargetPort ?? 443) : (b.apiTargetPort ?? 8728) });
    }
  }
  return client;
}

function active(client) {
  return !client.delete_pending && !['expired','suspended'].includes(client.status) &&
    (client.auto_suspend === false || Date.parse(client.expires_at) > Date.now());
}

async function addForward(tx, client, b) {
  check(active(client), 'Client inactive');
  if (b.publicPort === undefined) {
    const {rows} = await tx.query('SELECT public_port FROM vpn_port_forwards WHERE chr_config_id IS NULL');
    const used = new Set(rows.map(r => Number(r.public_port)));
    let next = 20000;
    while (used.has(next) || reservedPorts.has(next)) next++;
    b = {...b, publicPort: next};
  }
  const f = validateForward(client,b);
  await tx.query(`INSERT INTO vpn_port_forwards(vpn_client_id,purpose,public_port,target_ip,target_port,status,protocol)
    VALUES($1,$2,$3,$4,$5,'provisioned',$6)`, [client.id, f.target === client.virtual_olt_ip ? 'olt' :
    f.destination === 8728 ? 'api' : f.destination === 8291 ? 'winbox' : 'custom', f.port,f.target,f.destination,f.protocol]);
}

// Commit durable desired state before touching the host. A failed apply leaves a retry marker.
async function change(action, b, id) {
  return db.withTransaction(async tx => {
    await tx.query(lock);
    if (action === 'create') return create(tx,b);
    const clientId = integer(id,1,Number.MAX_SAFE_INTEGER);
    const { rows: [row] } = await tx.query("SELECT * FROM vpn_clients WHERE id=$1 AND provider='linux_hybrid' FOR UPDATE",[clientId]);
    check(row && +row.tenant_id === integer(b.tenantId,1,Number.MAX_SAFE_INTEGER),'VPN client not found');
    check(!row.delete_pending || action === 'delete', 'Revocation pending');
    if (action === 'toggle') {
      check(typeof b.enabled === 'boolean' && (!b.enabled || active(row)), 'Invalid state or inactive client');
      const changed = await tx.query(`UPDATE vpn_port_forwards SET enabled=$3,status=$4,updated_at=NOW()
        WHERE id=$1 AND vpn_client_id=$2 AND chr_config_id IS NULL`,
        [integer(b.forwardId,1,Number.MAX_SAFE_INTEGER),clientId,b.enabled,b.enabled?'provisioned':'disabled']);
      check(changed.rowCount,'Forward not found');
    } else if (action === 'forward') await addForward(tx,row,b);
    else if (action === 'removeForward') {
      const removed = await tx.query('DELETE FROM vpn_port_forwards WHERE id=$1 AND vpn_client_id=$2 AND chr_config_id IS NULL',
        [integer(b.forwardId,1,Number.MAX_SAFE_INTEGER),clientId]);
      check(removed.rowCount,'Forward not found');
    } else if (action === 'renew') {
      await tx.query("UPDATE vpn_clients SET expires_at=GREATEST(NOW(),expires_at)+$2::int*interval '1 day',status='provisioned' WHERE id=$1",
        [clientId,integer(b.days ?? 30,1,3650)]);
    } else {
      check(['delete','suspend','resume'].includes(action),'Unsupported action');
      if (action === 'resume') check(row.auto_suspend === false || Date.parse(row.expires_at)>Date.now(),'Renew expired client first');
      await tx.query('UPDATE vpn_clients SET status=$2 WHERE id=$1',[clientId,action === 'resume'?'provisioned':'suspended']);
    }
    await tx.query('UPDATE vpn_clients SET sync_pending=true,sync_failed=false,delete_pending=$2,updated_at=NOW() WHERE id=$1',[clientId,action==='delete']);
    return row;
  });
}

async function reconcile({ run = helper, transaction = db.withTransaction } = {}) {
  const result = await transaction(async tx => {
    await tx.query(lock);
    const { rows } = await tx.query("SELECT * FROM vpn_clients WHERE provider='linux_hybrid' ORDER BY id FOR UPDATE");
    const rules = (await tx.query('SELECT * FROM vpn_port_forwards WHERE chr_config_id IS NULL AND enabled')).rows;
    const clients = rows.filter(active)
      .map(r => ({ id:String(r.id), tenant:String(r.tenant_id), protocol:r.protocol, ip:r.static_ip, alias:r.virtual_olt_ip,
        key:r.wg_public_key, username:r.sstp_username, password:r.protocol==='sstp'?credentials.decrypt(r.encrypted_sstp_password):null,
        forwards:rules.filter(f=>String(f.vpn_client_id)===String(r.id)).map(f=>validateForward(r,{
          targetIp:f.target_ip,publicPort:f.public_port,targetPort:f.target_port,protocol:f.protocol
        })) }));
    let result;
    try {
      result = await run({ op:'sync',clients });
    } catch {
      await tx.query("UPDATE vpn_clients SET sync_failed=true WHERE provider='linux_hybrid' AND NOT sync_failed");
      return null;
    }
    await tx.query("UPDATE vpn_clients SET sync_pending=false,sync_failed=false WHERE provider='linux_hybrid' AND (sync_pending OR sync_failed)");
    await tx.query("DELETE FROM vpn_clients WHERE provider='linux_hybrid' AND delete_pending AND status='suspended'");
    return result;
  });
  if (!result) throw new Error('Gateway sync failed');
  return result;
}

async function expire(query, sync = reconcile) {
  const due = await query(`UPDATE vpn_clients SET status='expired',sync_pending=true,updated_at=NOW()
    WHERE provider='linux_hybrid' AND auto_suspend AND expires_at<=NOW() AND status NOT IN ('expired','suspended') RETURNING id`);
  await query(`UPDATE vpn_port_forwards SET enabled=false,status='disabled' WHERE chr_config_id IS NULL AND enabled
    AND vpn_client_id IN (SELECT id FROM vpn_clients WHERE provider='linux_hybrid' AND status='expired')`);
  await sync();
  return due.rowCount;
}

module.exports = { change, reconcile, expire, helper, setup, create, addForward, publicHost };
