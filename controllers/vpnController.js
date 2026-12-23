'use strict';

const { dispatch } = require('../services/vpn/linuxVpnRequests');
const db = require('../db');
const deviceCredentials = require('../services/deviceCredentials');
const vpnChrService = require('../services/vpnChrService');

const clean = (v, max = 255) => String(v ?? '').trim().slice(0, max);
const parseId = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n >= 1 ? n : null; };
const sendError = (res, status, message) => res.status(status).json({ success: false, message });

function sanitizeConfig(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    publicHost: row.public_host || '',
    apiPort: Number(row.api_port || 8728),
    apiUsername: row.api_username || '',
    hasApiPassword: Boolean(row.encrypted_api_password),
    useTls: Boolean(row.use_tls),
    sstpPort: Number(row.sstp_port || 443),
    ipPoolName: row.ip_pool_name,
    ipPoolCidr: row.ip_pool_cidr,
    poolStartIp: row.pool_start_ip,
    poolEndIp: row.pool_end_ip,
    localAddress: row.local_address,
    pppProfileName: row.ppp_profile_name,
    certificateName: row.certificate_name,
    portForwardStart: Number(row.port_forward_start || 10000),
    status: vpnChrService.isChrConfigured(row) ? (row.status || 'ready') : 'pending_chr',
    configured: vpnChrService.isChrConfigured(row),
    lastCheckedAt: row.last_checked_at || null,
    lastError: row.last_error || null,
    updatedAt: row.updated_at || null
  };
}

async function readChrConfig() {
  const found = await db.query('SELECT * FROM vpn_chr_config ORDER BY id ASC LIMIT 1');
  return found.rows?.[0] || {id:null,status:'pending_chr'};
}

async function ensureDefaultChrConfig() {
  const found = await db.query('SELECT * FROM vpn_chr_config ORDER BY id ASC LIMIT 1');
  if (found.rows?.[0]) return found.rows[0];
  const created = await db.query(
    `INSERT INTO vpn_chr_config (name, status) VALUES ('Primary CHR Hub', 'pending_chr') RETURNING *`
  );
  return created.rows[0];
}

async function computeNextAllocations(config) {
  const [ipsRes, portsRes] = await Promise.all([
    db.query('SELECT static_ip FROM vpn_clients WHERE chr_config_id=$1', [config.id]),
    db.query('SELECT public_port FROM vpn_port_forwards WHERE chr_config_id=$1', [config.id])
  ]);
  let nextStaticIp = null;
  let nextPublicPort = null;
  try {
    nextStaticIp = vpnChrService.allocateNextStaticIp({
      poolStartIp: config.pool_start_ip,
      poolEndIp: config.pool_end_ip,
      localAddress: config.local_address,
      usedIps: (ipsRes.rows || []).map((r) => r.static_ip)
    });
  } catch (_) { nextStaticIp = null; }
  try {
    nextPublicPort = vpnChrService.allocateNextPublicPort({
      portForwardStart: config.port_forward_start,
      usedPorts: (portsRes.rows || []).map((r) => r.public_port)
    });
  } catch (_) { nextPublicPort = null; }
  return { nextStaticIp, nextPublicPort };
}

async function provisionPendingForConfig(config) {
  const summary = { clientsProvisioned: 0, forwardsProvisioned: 0, errors: [] };
  if (!vpnChrService.isChrConfigured(config)) return summary;

  const pendingClients = await db.query(
    `SELECT * FROM vpn_clients
      WHERE chr_config_id=$1 AND status='pending_chr' AND expires_at > NOW()
      ORDER BY id ASC`,
    [config.id]
  );
  for (const client of pendingClients.rows || []) {
    try {
      const res = await vpnChrService.upsertChrSecret(config, client);
      await db.query(
        `UPDATE vpn_clients SET status='provisioned', chr_secret_id=COALESCE($2, chr_secret_id), updated_at=NOW() WHERE id=$1`,
        [client.id, res.chrSecretId]
      );
      summary.clientsProvisioned += 1;
    } catch (err) {
      summary.errors.push('Client ' + client.sstp_username + ': ' + (err?.message || err));
    }
  }

  const pendingForwards = await db.query(
    `SELECT * FROM vpn_port_forwards
      WHERE chr_config_id=$1 AND status='pending_chr' AND enabled=TRUE
      ORDER BY id ASC`,
    [config.id]
  );
  for (const fwd of pendingForwards.rows || []) {
    try {
      const res = await vpnChrService.upsertChrNatRule(config, fwd);
      await db.query(
        `UPDATE vpn_port_forwards SET status='provisioned', chr_nat_rule_id=COALESCE($2, chr_nat_rule_id), updated_at=NOW() WHERE id=$1`,
        [fwd.id, res.chrNatRuleId]
      );
      summary.forwardsProvisioned += 1;
    } catch (err) {
      summary.errors.push('Port ' + fwd.public_port + ': ' + (err?.message || err));
    }
  }
  return summary;
}

async function getChrConfig(req, res) {
  try {
    const config = await readChrConfig();
    const [alloc, countsRes] = await Promise.all([
      computeNextAllocations(config),
      db.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status='pending_chr')::int AS pending,
                COUNT(*) FILTER (WHERE status IN ('provisioned','online','offline'))::int AS active,
                COUNT(*) FILTER (WHERE status IN ('expired','suspended'))::int AS expired_or_suspended
           FROM vpn_clients WHERE chr_config_id=$1`,
        [config.id]
      )
    ]);
    return res.set('Cache-Control', 'no-store').json({
      success: true,
      config: sanitizeConfig(config),
      nextStaticIp: alloc.nextStaticIp,
      nextPublicPort: alloc.nextPublicPort,
      counts: countsRes.rows?.[0] || { total: 0, pending: 0, active: 0, expired_or_suspended: 0 }
    });
  } catch (error) {
    console.error('[VPN CHR Config GET]', error?.message || error);
    return sendError(res, 503, 'Unable to load CHR Hub configuration.');
  }
}

async function saveChrConfig(req, res) {
  try {
    const existing = await ensureDefaultChrConfig();
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const name = clean(b.name || existing.name || 'Primary CHR Hub', 120);
    const publicHost = clean(b.publicHost ?? b.public_host ?? existing.public_host ?? '', 255) || null;
    const apiPort = Number(b.apiPort ?? b.api_port ?? existing.api_port ?? 8728);
    const apiUsername = clean(b.apiUsername ?? b.api_username ?? existing.api_username ?? '', 120) || null;
    const rawPassword = String(b.apiPassword ?? b.api_password ?? '');
    const encryptedApiPassword = rawPassword
      ? deviceCredentials.encrypt(rawPassword)
      : existing.encrypted_api_password;
    const useTls = b.useTls !== undefined ? Boolean(b.useTls) : (b.use_tls !== undefined ? Boolean(b.use_tls) : Boolean(existing.use_tls));
    const sstpPort = Number(b.sstpPort ?? b.sstp_port ?? existing.sstp_port ?? 443);
    const ipPoolName = clean(b.ipPoolName ?? b.ip_pool_name ?? existing.ip_pool_name ?? 'vpn-sstp-pool', 100);
    const ipPoolCidr = clean(b.ipPoolCidr ?? b.ip_pool_cidr ?? existing.ip_pool_cidr ?? '10.99.0.0/24', 64);
    const poolStartIp = clean(b.poolStartIp ?? b.pool_start_ip ?? existing.pool_start_ip ?? '10.99.0.10', 45);
    const poolEndIp = clean(b.poolEndIp ?? b.pool_end_ip ?? existing.pool_end_ip ?? '10.99.0.250', 45);
    const localAddress = clean(b.localAddress ?? b.local_address ?? existing.local_address ?? '10.99.0.1', 45);
    const pppProfileName = clean(b.pppProfileName ?? b.ppp_profile_name ?? existing.ppp_profile_name ?? 'vpn-sstp-profile', 100);
    const certificateName = clean(b.certificateName ?? b.certificate_name ?? existing.certificate_name ?? 'sstp-server-cert', 120);
    const portForwardStart = Number(b.portForwardStart ?? b.port_forward_start ?? existing.port_forward_start ?? 10000);

    if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) return sendError(res, 400, 'API port must be between 1 and 65535.');
    if (!Number.isInteger(sstpPort) || sstpPort < 1 || sstpPort > 65535) return sendError(res, 400, 'SSTP port must be between 1 and 65535.');
    if (!Number.isInteger(portForwardStart) || portForwardStart < 1024 || portForwardStart > 65000) return sendError(res, 400, 'Port forward start must be between 1024 and 65000.');
    if (!vpnChrService.isValidIpv4(poolStartIp) || !vpnChrService.isValidIpv4(poolEndIp) || !vpnChrService.isValidIpv4(localAddress)) {
      return sendError(res, 400, 'Pool start IP, end IP, and local address must be valid IPv4 addresses.');
    }
    if (vpnChrService.ipToInt(poolStartIp) > vpnChrService.ipToInt(poolEndIp)) {
      return sendError(res, 400, 'Pool start IP must be less than or equal to pool end IP.');
    }

    const nextStatus = (publicHost && apiUsername && encryptedApiPassword) ? 'ready' : 'pending_chr';
    const saved = await db.query(
      `UPDATE vpn_chr_config
          SET name=$2, public_host=$3, api_port=$4, api_username=$5, encrypted_api_password=$6,
              use_tls=$7, sstp_port=$8, ip_pool_name=$9, ip_pool_cidr=$10,
              pool_start_ip=$11, pool_end_ip=$12, local_address=$13,
              ppp_profile_name=$14, certificate_name=$15, port_forward_start=$16,
              status=$17, last_error=NULL, updated_at=NOW()
        WHERE id=$1
        RETURNING *`,
      [
        existing.id, name, publicHost, apiPort, apiUsername, encryptedApiPassword,
        useTls, sstpPort, ipPoolName, ipPoolCidr,
        poolStartIp, poolEndIp, localAddress,
        pppProfileName, certificateName, portForwardStart, nextStatus
      ]
    );
    const updated = saved.rows[0];
    const alloc = await computeNextAllocations(updated);
    return res.json({
      success: true,
      message: nextStatus === 'pending_chr'
        ? 'CHR Hub saved in Pending CHR mode. Add Public IP & API credentials when your Cloud VPS is ready.'
        : 'CHR Hub configuration saved. You can now Test Connection or Bootstrap SSTP Server.',
      config: sanitizeConfig(updated),
      nextStaticIp: alloc.nextStaticIp,
      nextPublicPort: alloc.nextPublicPort
    });
  } catch (error) {
    console.error('[VPN CHR Config PUT]', error?.message || error);
    return sendError(res, error?.statusCode || 503, error?.message || 'Unable to save CHR Hub configuration.');
  }
}

async function testChr(req, res) {
  try {
    const config = await ensureDefaultChrConfig();
    if (!vpnChrService.isChrConfigured(config)) {
      return res.json({
        success: false,
        status: 'pending_chr',
        message: 'Waiting for Cloud VPS Public IP & API credentials (Pending CHR mode).'
      });
    }
    try {
      const diag = await vpnChrService.testChrConnection(config);
      await db.query(
        `UPDATE vpn_chr_config SET status='connected', last_checked_at=NOW(), last_error=NULL, updated_at=NOW() WHERE id=$1`,
        [config.id]
      );
      return res.json({ success: true, status: 'connected', ...diag });
    } catch (connErr) {
      const msg = String(connErr?.message || connErr).slice(0, 400);
      await db.query(
        `UPDATE vpn_chr_config SET status='error', last_checked_at=NOW(), last_error=$2, updated_at=NOW() WHERE id=$1`,
        [config.id, msg]
      );
      return res.status(502).json({ success: false, status: 'error', message: 'CHR connection failed: ' + msg });
    }
  } catch (error) {
    return sendError(res, 503, error?.message || 'CHR test failed.');
  }
}

async function bootstrapChr(req, res) {
  try {
    const config = await ensureDefaultChrConfig();
    if (!vpnChrService.isChrConfigured(config)) {
      return sendError(res, 409, 'Configure the CHR Public IP and API credentials before bootstrapping SSTP Server.');
    }
    const boot = await vpnChrService.bootstrapChrSstp(config);
    await db.query(
      `UPDATE vpn_chr_config SET status='connected', last_checked_at=NOW(), last_error=NULL, updated_at=NOW() WHERE id=$1`,
      [config.id]
    );
    const provisioned = await provisionPendingForConfig(config);
    return res.json({
      success: true,
      message: 'SSTP Server bootstrapped on CHR.',
      steps: boot.steps,
      provisioned
    });
  } catch (error) {
    console.error('[VPN CHR Bootstrap]', error?.message || error);
    return sendError(res, 502, 'CHR SSTP bootstrap failed: ' + String(error?.message || error).slice(0, 240));
  }
}

async function provisionAllPending(req, res) {
  try {
    const config = await ensureDefaultChrConfig();
    if (!vpnChrService.isChrConfigured(config)) {
      return sendError(res, 409, 'CHR Hub is in Pending CHR mode — save Public IP and API credentials first.');
    }
    const provisioned = await provisionPendingForConfig(config);
    return res.json({
      success: true,
      message: `Provisioned ${provisioned.clientsProvisioned} VPN client(s) and ${provisioned.forwardsProvisioned} port forward(s) to CHR.`,
      ...provisioned
    });
  } catch (error) {
    console.error('[VPN CHR Provision All]', error?.message || error);
    return sendError(res, 503, error?.message || 'Failed to provision pending VPN records.');
  }
}

async function listClients(req, res) {
  try {
    const config = await readChrConfig();
    const [clientsRes, forwardsRes, activeSessions] = await Promise.all([
      db.query('SELECT * FROM vpn_clients WHERE chr_config_id=$1 ORDER BY id DESC', [config.id]),
      db.query('SELECT * FROM vpn_port_forwards WHERE chr_config_id=$1 ORDER BY public_port ASC', [config.id]),
      vpnChrService.getActiveSstpSessions(config).catch(() => [])
    ]);

    const activeByUser = new Map();
    for (const s of activeSessions || []) {
      if (s.username) activeByUser.set(s.username.toLowerCase(), s);
    }
    const forwardsByClient = new Map();
    for (const f of forwardsRes.rows || []) {
      const list = forwardsByClient.get(String(f.vpn_client_id)) || [];
      list.push({
        id: f.id,
        purpose: f.purpose,
        publicPort: Number(f.public_port),
        targetIp: f.target_ip,
        targetPort: Number(f.target_port),
        protocol: f.protocol,
        comment: f.comment || '',
        enabled: Boolean(f.enabled),
        status: f.status
      });
      forwardsByClient.set(String(f.vpn_client_id), list);
    }

    const clients = (clientsRes.rows || []).map((row) => {
      const live = activeByUser.get(String(row.sstp_username || '').toLowerCase()) || null;
      const derivedStatus = live ? 'online' : row.status;
      return {
        id: row.id,
        chrConfigId: row.chr_config_id,
        tenantId: row.tenant_id,
        resellerId: row.reseller_id,
        label: row.label,
        sstpUsername: row.sstp_username,
        staticIp: row.static_ip,
        validityDays: Number(row.validity_days || 30),
        activatedAt: row.activated_at,
        expiresAt: row.expires_at,
        autoSuspend: Boolean(row.auto_suspend),
        status: derivedStatus,
        dbStatus: row.status,
        liveSession: live,
        notes: row.notes || '',
        portForwards: forwardsByClient.get(String(row.id)) || [],
        createdAt: row.created_at
      };
    });

    const alloc = await computeNextAllocations(config);
    return res.set('Cache-Control', 'no-store').json({
      success: true,
      config: sanitizeConfig(config),
      nextStaticIp: alloc.nextStaticIp,
      nextPublicPort: alloc.nextPublicPort,
      clients
    });
  } catch (error) {
    console.error('[VPN Clients GET]', error?.message || error);
    return sendError(res, 503, 'Unable to load VPN clients.');
  }
}

async function createClient(req, res) {
  try {
    const config = await ensureDefaultChrConfig();
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const label = clean(b.label || b.ispName || b.isp_name || '', 160);
    if (!label) return sendError(res, 400, 'Tenant / ISP label is required.');

    let sstpUsername = clean(b.sstpUsername || b.sstp_username || b.username || '', 100);
    if (!sstpUsername) {
      const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'tenant';
      sstpUsername = 'vpn-' + slug + '-' + String(Date.now()).slice(-4);
    }
    if (!/^[a-zA-Z0-9._-]{3,80}$/.test(sstpUsername)) {
      return sendError(res, 400, 'SSTP username must be 3–80 alphanumeric/._- characters.');
    }

    const plainPassword = clean(b.sstpPassword || b.sstp_password || b.password || '', 120) || vpnChrService.generateSstpPassword(16);
    const encryptedPassword = deviceCredentials.encrypt(plainPassword);
    const validityDays = Math.max(1, Math.min(3650, Number(b.validityDays ?? b.validity_days ?? 30) || 30));
    const autoSuspend = b.autoSuspend !== undefined ? Boolean(b.autoSuspend) : (b.auto_suspend !== undefined ? Boolean(b.auto_suspend) : true);
    const tenantId = parseId(b.tenantId ?? b.tenant_id);
    const resellerId = parseId(b.resellerId ?? b.reseller_id);
    const notes = clean(b.notes || '', 1000) || null;
    const autoApiPort = b.autoApiPort === true;
    const autoOltPort = b.autoOltPort === true;
    const apiTargetPort = Math.max(1, Math.min(65535, Number(b.apiTargetPort || 8728) || 8728));
    const oltTargetPort = Math.max(1, Math.min(65535, Number(b.oltTargetPort || 443) || 443));

    const [usedIpsRes, usedPortsRes] = await Promise.all([
      db.query('SELECT static_ip FROM vpn_clients WHERE chr_config_id=$1', [config.id]),
      db.query('SELECT public_port FROM vpn_port_forwards WHERE chr_config_id=$1', [config.id])
    ]);
    const staticIp = vpnChrService.allocateNextStaticIp({
      poolStartIp: config.pool_start_ip,
      poolEndIp: config.pool_end_ip,
      localAddress: config.local_address,
      usedIps: (usedIpsRes.rows || []).map((r) => r.static_ip)
    });

    const expiresAt = new Date(Date.now() + validityDays * 86400000);
    const createdClientRes = await db.query(
      `INSERT INTO vpn_clients
         (chr_config_id, tenant_id, reseller_id, label, sstp_username, encrypted_sstp_password,
          static_ip, validity_days, activated_at, expires_at, auto_suspend, status, notes, provider)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),$9,$10,'pending_chr',$11,'chr')
       RETURNING *`,
      [
        config.id, tenantId, resellerId, label, sstpUsername, encryptedPassword,
        staticIp, validityDays, expiresAt, autoSuspend, notes
      ]
    );
    const client = createdClientRes.rows[0];

    const usedPorts = (usedPortsRes.rows || []).map((r) => Number(r.public_port));
    const createdForwards = [];
    const defaultForwards = [];
    if (autoApiPort) defaultForwards.push({ purpose: 'api', targetPort: apiTargetPort, comment: `${label} MikroTik API` });
    if (autoOltPort) defaultForwards.push({ purpose: 'olt', targetPort: oltTargetPort, comment: `${label} OLT Web UI` });

    for (const spec of defaultForwards) {
      const publicPort = vpnChrService.allocateNextPublicPort({
        portForwardStart: config.port_forward_start,
        usedPorts
      });
      usedPorts.push(publicPort);
      const fwdRes = await db.query(
        `INSERT INTO vpn_port_forwards
           (chr_config_id, vpn_client_id, purpose, public_port, target_ip, target_port, protocol, comment, enabled, status)
         VALUES ($1,$2,$3,$4,$5,$6,'tcp',$7,TRUE,'pending_chr')
         RETURNING *`,
        [config.id, client.id, spec.purpose, publicPort, staticIp, spec.targetPort, spec.comment]
      );
      createdForwards.push(fwdRes.rows[0]);
    }

    let chrSync = { synced: false, pendingChr: !vpnChrService.isChrConfigured(config), error: null };
    if (vpnChrService.isChrConfigured(config)) {
      try {
        const sec = await vpnChrService.upsertChrSecret(config, client);
        await db.query(
          `UPDATE vpn_clients SET status='provisioned', chr_secret_id=COALESCE($2, chr_secret_id), updated_at=NOW() WHERE id=$1`,
          [client.id, sec.chrSecretId]
        );
        client.status = 'provisioned';
        for (const fwd of createdForwards) {
          const nat = await vpnChrService.upsertChrNatRule(config, fwd);
          await db.query(
            `UPDATE vpn_port_forwards SET status='provisioned', chr_nat_rule_id=COALESCE($2, chr_nat_rule_id), updated_at=NOW() WHERE id=$1`,
            [fwd.id, nat.chrNatRuleId]
          );
          fwd.status = 'provisioned';
        }
        chrSync = { synced: true, pendingChr: false, error: null };
      } catch (err) {
        chrSync = { synced: false, pendingChr: false, error: String(err?.message || err).slice(0, 240) };
      }
    }

    const brand = await require("../services/appSettings").getBrandSettings().catch(() => ({}));
    const companyName = require("../services/tenantBrand").fallbackCompanyName(brand.company_name);
    const script = vpnChrService.buildSstpClientScript({
      publicHost: config.public_host,
      sstpPort: config.sstp_port,
      username: client.sstp_username,
      password: plainPassword,
      label: client.label,
      companyName
    });

    return res.set('Cache-Control','no-store').status(201).json({
      success: true,
      message: chrSync.synced
        ? 'Tenant VPN account created and provisioned on CHR.'
        : chrSync.pendingChr
          ? 'Tenant VPN account staged in Pending CHR mode (will provision once Public IP is configured).'
          : 'Tenant VPN account saved; CHR provisioning deferred (' + chrSync.error + ').',
      client: {
        id: client.id,
        label: client.label,
        sstpUsername: client.sstp_username,
        staticIp: client.static_ip,
        validityDays: client.validity_days,
        expiresAt: client.expires_at,
        autoSuspend: client.auto_suspend,
        status: client.status,
        portForwards: createdForwards.map((f) => ({
          id: f.id, purpose: f.purpose, publicPort: Number(f.public_port), targetIp: f.target_ip, targetPort: Number(f.target_port), protocol: f.protocol, status: f.status
        }))
      },
      manual: {server:config.public_host, port:config.sstp_port, username:client.sstp_username, password:plainPassword, staticIp:client.static_ip},
      script,
      chrSync
    });
  } catch (error) {
    if (error && error.code === '23505') return sendError(res, 409, 'A VPN client with this username or static IP already exists.');
    console.error('[VPN Client POST]', error?.message || error);
    return sendError(res, error?.statusCode || 503, error?.message || 'Unable to create VPN client.');
  }
}

async function getClientScript(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid VPN client ID.');
    const found = await db.query(
      `SELECT vc.*, cfg.public_host, cfg.sstp_port
         FROM vpn_clients vc
         JOIN vpn_chr_config cfg ON cfg.id = vc.chr_config_id
        WHERE vc.id=$1 LIMIT 1`,
      [id]
    );
    const row = found.rows?.[0];
    if (!row) return sendError(res, 404, 'VPN client not found.');
    const plainPassword = deviceCredentials.decrypt(row.encrypted_sstp_password);
    const brand = await require("../services/appSettings").getBrandSettings().catch(() => ({}));
    const companyName = require("../services/tenantBrand").fallbackCompanyName(brand.company_name);
    const script = vpnChrService.buildSstpClientScript({
      publicHost: row.public_host,
      sstpPort: row.sstp_port,
      username: row.sstp_username,
      password: plainPassword,
      label: row.label,
      companyName
    });
    return res.set('Cache-Control', 'no-store').json({
      success: true,
      manual: {server:row.public_host, port:row.sstp_port, username:row.sstp_username, password:plainPassword, staticIp:row.static_ip},
      clientId: row.id,
      username: row.sstp_username,
      staticIp: row.static_ip,
      publicHost: row.public_host || null,
      sstpPort: Number(row.sstp_port || 443),
      script
    });
  } catch (error) {
    return sendError(res, 503, error?.message || 'Unable to generate client script.');
  }
}

async function renewClient(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid VPN client ID.');
    const days = Math.max(1, Math.min(3650, Number(req.body?.days ?? 30) || 30));
    const found = await db.query(
      `SELECT vc.*, cfg.public_host, cfg.api_port, cfg.api_username, cfg.encrypted_api_password,
              cfg.use_tls, cfg.ppp_profile_name
         FROM vpn_clients vc
         JOIN vpn_chr_config cfg ON cfg.id = vc.chr_config_id
        WHERE vc.id=$1 LIMIT 1`,
      [id]
    );
    const row = found.rows?.[0];
    if (!row) return sendError(res, 404, 'VPN client not found.');
    const baseMs = Math.max(Date.now(), new Date(row.expires_at || 0).getTime() || 0);
    const nextExpiry = new Date(baseMs + days * 86400000);
    const configured = vpnChrService.isChrConfigured(row);
    const nextStatus = configured ? 'provisioned' : 'pending_chr';

    await db.query(
      `UPDATE vpn_clients SET expires_at=$2, validity_days=$3, status=$4, updated_at=NOW() WHERE id=$1`,
      [row.id, nextExpiry, days, nextStatus]
    );

    let chrSynced = false;
    if (configured) {
      try {
        await vpnChrService.upsertChrSecret(row, { ...row, status: 'provisioned' });
        chrSynced = true;
      } catch (err) {
        console.warn('[VPN Renew] CHR re-enable deferred:', err?.message || err);
      }
    }
    return res.json({
      success: true,
      message: `Renewed for +${days} days (new expiry: ${nextExpiry.toISOString().slice(0, 10)}).`,
      expiresAt: nextExpiry.toISOString(),
      status: nextStatus,
      chrSynced
    });
  } catch (error) {
    return sendError(res, 503, error?.message || 'Unable to renew VPN client.');
  }
}

async function setClientSuspended(req, res, suspend) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid VPN client ID.');
    const found = await db.query(
      `SELECT vc.*, cfg.public_host, cfg.api_port, cfg.api_username, cfg.encrypted_api_password,
              cfg.use_tls, cfg.ppp_profile_name
         FROM vpn_clients vc
         JOIN vpn_chr_config cfg ON cfg.id = vc.chr_config_id
        WHERE vc.id=$1 LIMIT 1`,
      [id]
    );
    const row = found.rows?.[0];
    if (!row) return sendError(res, 404, 'VPN client not found.');
    const configured = vpnChrService.isChrConfigured(row);
    const nextStatus = suspend ? 'suspended' : (configured ? 'provisioned' : 'pending_chr');
    await db.query('UPDATE vpn_clients SET status=$2, updated_at=NOW() WHERE id=$1', [row.id, nextStatus]);
    let chrSynced = false;
    if (configured) {
      try {
        await vpnChrService.setChrSecretDisabled(row, row, suspend);
        chrSynced = true;
      } catch (err) {
        console.warn('[VPN Suspend/Resume] CHR update failed:', err?.message || err);
      }
    }
    return res.json({
      success: true,
      status: nextStatus,
      chrSynced,
      message: suspend ? 'VPN client suspended.' : 'VPN client resumed.'
    });
  } catch (error) {
    return sendError(res, 503, error?.message || 'Unable to update VPN client status.');
  }
}

const suspendClient = (req, res) => setClientSuspended(req, res, true);
const resumeClient = (req, res) => setClientSuspended(req, res, false);

async function deleteClient(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid VPN client ID.');
    const found = await db.query(
      `SELECT vc.*, cfg.public_host, cfg.api_port, cfg.api_username, cfg.encrypted_api_password, cfg.use_tls
         FROM vpn_clients vc
         JOIN vpn_chr_config cfg ON cfg.id = vc.chr_config_id
        WHERE vc.id=$1 LIMIT 1`,
      [id]
    );
    const row = found.rows?.[0];
    if (!row) return sendError(res, 404, 'VPN client not found.');
    if (vpnChrService.isChrConfigured(row)) {
      const fwds = await db.query('SELECT * FROM vpn_port_forwards WHERE vpn_client_id=$1', [row.id]);
      for (const f of fwds.rows || []) {
        await vpnChrService.removeChrNatRule(row, f).catch(() => {});
      }
      await vpnChrService.removeChrSecret(row, row).catch(() => {});
    }
    await db.query('DELETE FROM vpn_clients WHERE id=$1', [row.id]);
    return res.json({ success: true, message: 'VPN client and its port forwards removed.' });
  } catch (error) {
    return sendError(res, 503, error?.message || 'Unable to delete VPN client.');
  }
}

async function listPortForwards(req, res) {
  try {
    const config = await readChrConfig();
    const [fwdsRes, clientsRes] = await Promise.all([
      db.query(
        `SELECT f.*, vc.label AS client_label, vc.sstp_username
           FROM vpn_port_forwards f
           JOIN vpn_clients vc ON vc.id = f.vpn_client_id
          WHERE f.chr_config_id=$1
          ORDER BY f.public_port ASC`,
        [config.id]
      ),
      db.query('SELECT id, label, sstp_username, static_ip, status FROM vpn_clients WHERE chr_config_id=$1 ORDER BY id DESC', [config.id])
    ]);
    const alloc = await computeNextAllocations(config);
    return res.set('Cache-Control', 'no-store').json({
      success: true,
      config: sanitizeConfig(config),
      nextPublicPort: alloc.nextPublicPort,
      clients: clientsRes.rows || [],
      forwards: (fwdsRes.rows || []).map((f) => ({
        id: f.id,
        vpnClientId: f.vpn_client_id,
        clientLabel: f.client_label,
        sstpUsername: f.sstp_username,
        purpose: f.purpose,
        publicPort: Number(f.public_port),
        targetIp: f.target_ip,
        targetPort: Number(f.target_port),
        protocol: f.protocol,
        comment: f.comment || '',
        enabled: Boolean(f.enabled),
        status: f.status,
        createdAt: f.created_at
      }))
    });
  } catch (error) {
    return sendError(res, 503, 'Unable to load managed CHR port forwards.');
  }
}

async function createPortForward(req, res) {
  try {
    const config = await ensureDefaultChrConfig();
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const clientId = parseId(b.vpnClientId ?? b.vpn_client_id);
    if (!clientId) return sendError(res, 400, 'Select a VPN client.');
    const clientRes = await db.query('SELECT * FROM vpn_clients WHERE id=$1 AND chr_config_id=$2 LIMIT 1', [clientId, config.id]);
    const client = clientRes.rows?.[0];
    if (!client) return sendError(res, 404, 'VPN client not found.');

    const purpose = ['api', 'olt', 'winbox', 'custom'].includes(String(b.purpose || '').toLowerCase())
      ? String(b.purpose).toLowerCase()
      : 'custom';
    const protocol = String(b.protocol || 'tcp').toLowerCase() === 'udp' ? 'udp' : 'tcp';
    const targetPort = Number(b.targetPort ?? b.target_port);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      return sendError(res, 400, 'Target port must be between 1 and 65535.');
    }

    let publicPort = b.publicPort || b.public_port ? Number(b.publicPort || b.public_port) : null;
    if (publicPort === null) {
      const usedRes = await db.query('SELECT public_port FROM vpn_port_forwards WHERE chr_config_id=$1', [config.id]);
      publicPort = vpnChrService.allocateNextPublicPort({
        portForwardStart: config.port_forward_start,
        usedPorts: (usedRes.rows || []).map((r) => r.public_port)
      });
    }
    if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535) {
      return sendError(res, 400, 'Public port must be between 1 and 65535.');
    }

    const comment = clean(b.comment || `${client.label} ${purpose.toUpperCase()}`, 255);
    const ins = await db.query(
      `INSERT INTO vpn_port_forwards
         (chr_config_id, vpn_client_id, purpose, public_port, target_ip, target_port, protocol, comment, enabled, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,'pending_chr')
       RETURNING *`,
      [config.id, client.id, purpose, publicPort, client.static_ip, targetPort, protocol, comment]
    );
    const fwd = ins.rows[0];

    if (vpnChrService.isChrConfigured(config)) {
      try {
        const nat = await vpnChrService.upsertChrNatRule(config, fwd);
        await db.query(
          `UPDATE vpn_port_forwards SET status='provisioned', chr_nat_rule_id=COALESCE($2, chr_nat_rule_id), updated_at=NOW() WHERE id=$1`,
          [fwd.id, nat.chrNatRuleId]
        );
        fwd.status = 'provisioned';
      } catch (err) {
        console.warn('[VPN Forward POST] CHR sync deferred:', err?.message || err);
      }
    }
    return res.status(201).json({ success: true, forward: fwd });
  } catch (error) {
    if (error && error.code === '23505') return sendError(res, 409, 'This public port is already allocated on the CHR hub.');
    return sendError(res, 503, error?.message || 'Unable to create port forward.');
  }
}

async function togglePortForward(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid port forward ID.');
    const found = await db.query(
      `SELECT f.*, cfg.public_host, cfg.api_port, cfg.api_username, cfg.encrypted_api_password, cfg.use_tls
         FROM vpn_port_forwards f
         JOIN vpn_chr_config cfg ON cfg.id = f.chr_config_id
        WHERE f.id=$1 LIMIT 1`,
      [id]
    );
    const row = found.rows?.[0];
    if (!row) return sendError(res, 404, 'Port forward not found.');
    const enabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !row.enabled;
    const configured = vpnChrService.isChrConfigured(row);
    const nextStatus = enabled ? (configured ? 'provisioned' : 'pending_chr') : 'disabled';
    await db.query('UPDATE vpn_port_forwards SET enabled=$2, status=$3, updated_at=NOW() WHERE id=$1', [row.id, enabled, nextStatus]);
    if (configured) {
      await vpnChrService.upsertChrNatRule(row, { ...row, enabled }).catch(() => {});
    }
    return res.json({ success: true, enabled, status: nextStatus });
  } catch (error) {
    return sendError(res, 503, error?.message || 'Unable to update port forward.');
  }
}

async function deletePortForward(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return sendError(res, 400, 'Invalid port forward ID.');
    const found = await db.query(
      `SELECT f.*, cfg.public_host, cfg.api_port, cfg.api_username, cfg.encrypted_api_password, cfg.use_tls
         FROM vpn_port_forwards f
         JOIN vpn_chr_config cfg ON cfg.id = f.chr_config_id
        WHERE f.id=$1 LIMIT 1`,
      [id]
    );
    const row = found.rows?.[0];
    if (!row) return sendError(res, 404, 'Port forward not found.');
    if (vpnChrService.isChrConfigured(row)) {
      await vpnChrService.removeChrNatRule(row, row).catch(() => {});
    }
    await db.query('DELETE FROM vpn_port_forwards WHERE id=$1', [row.id]);
    return res.json({ success: true, message: 'Port forward removed.' });
  } catch (error) {
    return sendError(res, 503, error?.message || 'Unable to delete port forward.');
  }
}

module.exports = {
  getChrConfig,
  saveChrConfig,
  testChr,
  bootstrapChr,
  provisionAllPending,
  listClients: dispatch('list', listClients),
  createClient: dispatch('create', createClient),
  getClientScript: dispatch('script', getClientScript),
  renewClient: dispatch('renew', renewClient),
  suspendClient: dispatch('suspend', suspendClient),
  resumeClient: dispatch('resume', resumeClient),
  deleteClient: dispatch('delete', deleteClient),
  listPortForwards: dispatch('list', listPortForwards),
  createPortForward: dispatch('forward', createPortForward),
  togglePortForward: dispatch('toggle', togglePortForward),
  deletePortForward: dispatch('removeForward', deletePortForward)
};
