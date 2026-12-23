'use strict';

const db = require('../../db');
const linux = require('./linuxVpnProvider');
const { allocate, integer, check } = require('./vpnAddressAllocator');

async function inventory(res) {
  const live = await linux.helper({ op:'status' }).catch(() => null);
  const rows = (await db.query(`SELECT id, tenant_id, label, protocol, static_ip, virtual_olt_ip, real_olt_ip,
    sstp_username, status, expires_at, auto_suspend, sync_failed, delete_pending, sync_pending FROM vpn_clients WHERE provider='linux_hybrid' ORDER BY id DESC`)).rows;
  const forwards = (await db.query(`SELECT f.id, f.vpn_client_id, f.public_port, f.target_port, f.target_ip, f.protocol, f.purpose, f.enabled
    FROM vpn_port_forwards f JOIN vpn_clients c ON c.id=f.vpn_client_id
    WHERE f.chr_config_id IS NULL AND c.provider='linux_hybrid' ORDER BY public_port`)).rows;
  const clients = rows.map(r => ({
    id:r.id, tenantId:r.tenant_id, label:r.label, protocol:r.protocol, staticIp:r.static_ip,
    virtualOltIp:r.virtual_olt_ip, realOltIp:r.real_olt_ip, expiresAt:r.expires_at, dbStatus:r.status,
    username:r.protocol === 'sstp' ? r.sstp_username : null,
    autoSuspend:r.auto_suspend, deletePending:r.delete_pending,
    online:live ? live.online.includes(r.static_ip) : null,
    status:r.sync_failed ? 'sync_failed' : r.sync_pending ? 'sync_pending' :
      ['suspended','expired'].includes(r.status) ? r.status : !live ? 'gateway_unavailable' : 'provisioned'
  }));
  let nextStaticIp = null;
  try { nextStaticIp = allocate(rows); } catch { /* pool full */ }
  return res.json({ success:true,publicHost:linux.publicHost,serverKey:live?.serverKey,
    available:!!live,clients,forwards,nextStaticIp });
}

function dispatch(action, legacy) {
  return async (req,res) => {
    const b = req.body || {};
    if (req.method && action !== 'list' && action !== 'create' && !b.provider && !req.query?.provider)
      return res.status(400).json({success:false,message:'VPN provider required.'});
    const provider = b.provider ?? req.query?.provider ?? (action === 'create' ? 'linux_hybrid' : 'chr');
    if (['chr','mikrotik_chr'].includes(provider)) {
      if (action === 'create' && b.protocol && b.protocol !== 'sstp')
        return res.status(400).json({ success:false,message:'CHR supports SSTP only.' });
      return legacy(req,res);
    }
    res.set('Cache-Control','no-store');
    try {
      check(provider === 'linux_hybrid','Unknown VPN provider');
      if (action === 'list') return await inventory(res);
      if (action === 'script') {
        const id = integer(req.params.id,1,Number.MAX_SAFE_INTEGER);
        const tenant = integer(req.query.tenantId,1,Number.MAX_SAFE_INTEGER);
        const row = (await db.query("SELECT * FROM vpn_clients WHERE id=$1 AND tenant_id=$2 AND provider='linux_hybrid'",[id,tenant])).rows[0];
        check(row,'Client not found');
        const live = row.protocol === 'wireguard' ? await linux.helper({ op:'status' }).catch(()=>null) : null;
        return res.json({ success:true,...linux.setup(row,live?.serverKey) });
      }
      const forwarded = ['forward','removeForward','toggle'].includes(action);
      const row = await linux.change(action,{ ...b, forwardId:req.params?.id },forwarded ? b.vpnClientId : req.params?.id);
      const live = await linux.reconcile().catch(()=>null);
      const setup = action === 'create' ? linux.setup(row,live?.serverKey) : {};
      return res.status(!live ? 202 : action === 'create' ? 201 : 200).json({
        success:true,clientId:row.id,pending:!live,...setup,
        message:live ? 'Gateway updated.' : action === 'delete' ?
          'Revocation pending. Automatic retry scheduled.' : 'Gateway sync pending. Changes are not yet confirmed.'
      });
    } catch (err) {
      const duplicate = err.code === '23505';
      return res.status(err.validation ? 400 : duplicate ? 409 : 503).json({ success:false,
        message:err.validation ? err.message : duplicate ? 'Address, username, peer key or port already assigned.' : 'VPN service unavailable.' });
    }
  };
}

module.exports = { dispatch };
