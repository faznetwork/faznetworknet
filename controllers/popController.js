'use strict';

const db = require('../db');
const tenantContext = require('../services/tenantContext');
const hotspotPackageSync = require('../services/resellerHotspotPackageSyncService');
const { countLiveOnline, liveOnlineUsernameSet } = require('../services/liveOnlineUsernames');

function validId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function sanitizePopForReseller(pop) {
  if (!pop || typeof pop !== 'object') return pop;
  const clean = { ...pop };
  delete clean.router_host;
  delete clean.olt_ip;
  for (const key of Object.keys(clean)) {
    if (/owner_income|wholesale/i.test(key)) {
      delete clean[key];
    }
  }
  return clean;
}

function serviceError(message, statusCode = 400, code) {
  return Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });
}

function parseBoolean(value, field) {
  if (value === true || value === 1 || ['true', '1', 'on', 'yes'].includes(String(value).toLowerCase())) return true;
  if (value === false || value === 0 || ['false', '0', 'off', 'no'].includes(String(value).toLowerCase())) return false;
  throw serviceError(field + ' must be a boolean value.');
}

function parse(body = {}, partial = false) {
  const data = {};
  const fields = [
    'name', 'area_zone', 'pop_type', 'reseller_id', 'olt_id', 'router_id', 'vlan_id', 'pppoe_enabled',
    'pppoe_ip_pool', 'pppoe_server', 'pppoe_interface', 'hotspot_enabled', 'hotspot_server',
    'hotspot_interface', 'hotspot_vlan_id', 'hotspot_ip_pool',
    'commission_type', 'commission_rate'
  ];
  for (const field of fields) {
    const supplied = Object.prototype.hasOwnProperty.call(body, field);
    if (partial && !supplied) continue;
    if (!partial && !supplied && (field === 'pppoe_enabled' || field === 'hotspot_enabled')) {
      data[field] = field === 'pppoe_enabled';
      continue;
    }
    const value = body[field];
    if (field === 'name' || field === 'area_zone' || field === 'pppoe_server' || field === 'pppoe_interface' || field === 'hotspot_server' || field === 'hotspot_interface') {
      data[field] = String(value || '').trim();
    } else if (field === 'pop_type') {
      const normalized = String(value || '').trim().toLowerCase();
      if (!normalized) {
        if (!partial) data.pop_type = 'own';
      } else {
        if (!['own', 'reseller'].includes(normalized)) throw serviceError('pop_type must be own or reseller.');
        data.pop_type = normalized;
      }
    } else if (field === 'reseller_id' || field === 'olt_id' || field === 'router_id') {
      const raw = field === 'router_id' && (value == null || value === '') ? body.router_device_id : value;
      data[field] = raw == null || raw === '' ? null : validId(raw);
      if (raw != null && raw !== '' && data[field] === null) throw serviceError('Invalid ' + field + '.');
    } else if (field === 'vlan_id' || field === 'hotspot_vlan_id') {
      data[field] = value == null || value === '' ? null : Number(value);
      if (data[field] !== null && (!Number.isInteger(data[field]) || data[field] < 1 || data[field] > 4094)) {
        throw serviceError('VLAN ID must be between 1 and 4094.');
      }
    } else if (field === 'pppoe_enabled' || field === 'hotspot_enabled') {
      data[field] = parseBoolean(value, field);
    } else if (field === 'pppoe_server' || field === 'pppoe_interface') {
      data[field] = String(value || '').trim() || null;
    } else if (field === 'pppoe_ip_pool') {
      const supplied = Object.prototype.hasOwnProperty.call(body, 'pppoe_ip_pool')
        ? body.pppoe_ip_pool
        : body.mikrotik_ip_pool;
      if (!partial || Object.prototype.hasOwnProperty.call(body, 'pppoe_ip_pool') || Object.prototype.hasOwnProperty.call(body, 'mikrotik_ip_pool')) {
        data.pppoe_ip_pool = String(supplied || '').trim() || null;
      }
    } else if (field === 'hotspot_ip_pool') {
      data.hotspot_ip_pool = String(value || '').trim() || null;
    } else if (field === 'commission_type') {
      data[field] = String(value || 'percentage').trim().toLowerCase();
    } else if (field === 'commission_rate') {
      data[field] = Number(value ?? 0);
    }
  }

  if (data.pop_type === 'own') {
    data.reseller_id = null;
  } else if (data.reseller_id != null && data.pop_type === undefined) {
    data.pop_type = 'reseller';
  } else if (!partial && data.pop_type === undefined) {
    data.pop_type = data.reseller_id != null ? 'reseller' : 'own';
  }
  if (data.name !== undefined && (!data.name || data.name.length > 100)) throw serviceError('POP name is required and limited to 100 characters.');
  if (data.area_zone !== undefined && data.area_zone.length > 150) throw serviceError('Area/zone is limited to 150 characters.');
  if (data.pppoe_server !== undefined && data.pppoe_server && data.pppoe_server.length > 100) throw serviceError('PPPoE Server is limited to 100 characters.');
  if (data.pppoe_interface !== undefined && data.pppoe_interface && data.pppoe_interface.length > 100) throw serviceError('PPPoE Interface is limited to 100 characters.');
  if (data.hotspot_server !== undefined && data.hotspot_server.length > 100) throw serviceError('Hotspot Server is limited to 100 characters.');
  if (data.hotspot_interface !== undefined && data.hotspot_interface.length > 100) throw serviceError('Hotspot Interface is limited to 100 characters.');
  if (data.commission_type !== undefined && !['percentage', 'fixed'].includes(data.commission_type)) throw serviceError('Invalid commission_type.');
  if (data.commission_rate !== undefined && (!Number.isFinite(data.commission_rate) || data.commission_rate < 0 ||
      (data.commission_type === 'percentage' && data.commission_rate > 100))) throw serviceError('Invalid commission_rate.');
  return data;
}

function fail(res, error, operation, req) {
  const isSuperAdmin = String(req?.auth?.role || req?.session?.role || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === 'super_admin';
  console.error('[POP API] ' + operation + ' failed:', {
    code: error.code || '',
    table: error?.table || null,
    constraint: error?.constraint || null,
    message: error?.message || String(error)
  });
  return res.status(error?.statusCode || 503).json({
    success: false,
    code: error?.code || (error?.statusCode ? 'POP_VALIDATION_FAILED' : 'POP_OPERATION_FAILED'),
    message: error?.statusCode ? error.message : 'POP operation failed.',
    ...(isSuperAdmin && !error?.statusCode ? {
      pgCode: error?.code || null,
      table: error?.table || null,
      constraint: error?.constraint || null
    } : {})
  });
}



async function options(req, res) {
  try {
    const role = req.auth?.role;
    if (!['super_admin', 'tenant_admin', 'admin', 'reseller'].includes(role)) {
      return res.status(403).json({ success: false, message: 'You are not authorized to view POP options.' });
    }
    let result;
    if (role === 'reseller') {
      const resellerId = Number(req.auth?.resellerId);
      if (!Number.isSafeInteger(resellerId) || resellerId < 1) {
        return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
      }
      result = await db.query(
        `SELECT id,name,area_zone,vlan_id,pppoe_enabled,pppoe_ip_pool,
           to_jsonb(pops)->>'pppoe_server' AS pppoe_server,
           to_jsonb(pops)->>'pppoe_interface' AS pppoe_interface
         FROM public.pops
         WHERE reseller_id=$1 AND status='active'
           AND pppoe_enabled=TRUE
         ORDER BY name ASC,id ASC`,
        [resellerId]
      );
    } else {
      result = await db.query(
        `SELECT p.id,p.name,p.area_zone,p.vlan_id,p.pppoe_enabled,p.pppoe_ip_pool,p.reseller_id,
           COALESCE(NULLIF(to_jsonb(p)->>'pop_type',''),CASE WHEN p.reseller_id IS NOT NULL THEN 'reseller' ELSE 'own' END) AS pop_type,
           to_jsonb(p)->>'pppoe_server' AS pppoe_server,
           to_jsonb(p)->>'pppoe_interface' AS pppoe_interface
         FROM public.pops p
         LEFT JOIN public.resellers r ON r.id=p.reseller_id AND r.deleted_at IS NULL
         WHERE (p.reseller_id IS NULL OR r.id IS NOT NULL) AND p.status='active' AND p.pppoe_enabled=TRUE AND NOT (p.reseller_id IS NULL AND p.name='FAZ Main (Direct)')
         ORDER BY p.name ASC,p.id ASC`
      );
    }
    return res.json({ success: true, pops: result.rows });
  } catch (error) {
    console.error('[POP API] Active PPPoE options lookup failed:', error);
    return res.status(503).json({ success: false, code: 'POP_OPTIONS_UNAVAILABLE', message: 'Unable to load eligible PPPoE POP options. Please retry.' });
  }
}

async function list(req, res) {
  try {
    // The dual-service migration is forward-only and may not yet be present on
    // every deployed database. Resolve optional columns through the row JSON
    // representation so older POP table shapes remain readable without hiding
    // genuine database errors.
    const bindingAvailability = await db.query(
      "SELECT to_regclass('public.pop_hotspot_bindings') IS NOT NULL AS available"
    );
    const hasHotspotBindings = bindingAvailability.rows?.[0]?.available === true;
    const hotspotJoin = hasHotspotBindings
      ? `LEFT JOIN LATERAL (
           SELECT to_jsonb(hb) AS data
           FROM public.pop_hotspot_bindings hb
           WHERE to_jsonb(hb)->>'pop_id' = p.id::text
           LIMIT 1
         ) hb ON TRUE`
      : 'LEFT JOIN LATERAL (SELECT NULL::jsonb AS data) hb ON TRUE';
    const reseller = req.auth?.role === 'reseller';
    const sql = `SELECT
         p.id,
         p.reseller_id,
         COALESCE(NULLIF(to_jsonb(p)->>'pop_type',''),CASE WHEN p.reseller_id IS NOT NULL THEN 'reseller' ELSE 'own' END) AS pop_type,
         (to_jsonb(p)->>'olt_id')::bigint AS olt_id,
         (to_jsonb(p)->>'router_id')::bigint AS router_id,
         olt.name AS olt_name,
         rd.router_name AS router_name,
         p.name,
         p.area_zone,
         COALESCE(to_jsonb(p)->>'commission_type','percentage') AS commission_type,
         COALESCE((to_jsonb(p)->>'commission_rate')::numeric,0) AS commission_rate,
         COALESCE(to_jsonb(p)->>'status','inactive') AS status,
         (to_jsonb(p)->>'vlan_id')::integer AS vlan_id,
         to_jsonb(p)->>'mikrotik_ip_pool' AS mikrotik_ip_pool,
         COALESCE((to_jsonb(p)->>'pppoe_enabled')::boolean,TRUE) AS pppoe_enabled,
         COALESCE(to_jsonb(p)->>'pppoe_ip_pool',to_jsonb(p)->>'mikrotik_ip_pool') AS pppoe_ip_pool,
         to_jsonb(p)->>'pppoe_server' AS pppoe_server,
         to_jsonb(p)->>'pppoe_interface' AS pppoe_interface,
         p.created_at,
         p.updated_at,
         r.name AS reseller_name,
         r.username AS reseller_username,
         COUNT(DISTINCT c.id) FILTER (
           WHERE LOWER(COALESCE(c.status,'active')) NOT IN ('inactive','left','deleted','archived')
         )::int AS customer_count,
         COUNT(DISTINCT c.id) FILTER (
           WHERE LOWER(COALESCE(c.status,'active')) NOT IN ('inactive','left','deleted','archived')
             AND (LOWER(COALESCE(c.status,'')) = 'expired'
              OR LOWER(COALESCE(c.billing_status,'')) = 'expired'
              OR (c.expiration_date IS NOT NULL AND c.expiration_date < (NOW() AT TIME ZONE 'Asia/Dhaka')::date))
         )::int AS expired_count,
         COALESCE(online_stats.online_count,0)::int AS online_count,
         COALESCE(array_agg(DISTINCT LOWER(c.username)) FILTER (
           WHERE c.username IS NOT NULL
             AND LOWER(COALESCE(c.status,'active')) NOT IN ('inactive','left','deleted','archived')
         ), '{}') AS customer_usernames,
         COALESCE(zone_stats.zone_count,0)::int AS zone_count,
         COALESCE(NULLIF(hb.data->>'status','')='active',(hb.data->>'is_active')::boolean,FALSE) AS hotspot_enabled,
         hb.data->>'hotspot_server' AS hotspot_server,
         hb.data->>'hotspot_interface' AS hotspot_interface,
         (hb.data->>'vlan_id')::integer AS hotspot_vlan_id,
         hb.data->>'ip_pool' AS hotspot_ip_pool,
         COALESCE(NULLIF(hb.data->>'status',''),CASE WHEN (hb.data->>'is_active')::boolean IS TRUE THEN 'active' END) AS hotspot_binding_status,
         COALESCE(voucher_sales.issued_count,0)::int AS voucher_issued_count,
         COALESCE(voucher_status.active_count,0)::int AS voucher_active_count,
         GREATEST(0,COALESCE(voucher_sales.issued_count,0)-COALESCE(voucher_status.active_count,0))::int AS voucher_inactive_count,
         COALESCE(voucher_sales.gross_value,0)::numeric(14,2) AS voucher_gross_value,
         COALESCE(voucher_sales.owner_income,0)::numeric(14,2) AS voucher_owner_income,
         COALESCE(voucher_sales.reseller_commission,0)::numeric(14,2) AS voucher_reseller_commission,
         COALESCE(voucher_sales.owner_income_month,0)::numeric(14,2) AS voucher_owner_income_month,
         COALESCE(voucher_sales.owner_income_week,0)::numeric(14,2) AS voucher_owner_income_week
       FROM public.pops p
       LEFT JOIN public.resellers r ON r.id=p.reseller_id AND r.deleted_at IS NULL
       LEFT JOIN public.network_devices olt ON olt.id=(to_jsonb(p)->>'olt_id')::bigint
       LEFT JOIN public.router_devices rd ON rd.id=(to_jsonb(p)->>'router_id')::bigint
       LEFT JOIN public.customers c ON c.pop_id=p.id
       ${hotspotJoin}
       LEFT JOIN LATERAL (
         SELECT COUNT(*)::int AS zone_count
         FROM public.zones z
         WHERE z.pop_id=p.id AND z.is_active=TRUE
       ) zone_stats ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(DISTINCT s.username)::int AS online_count
         FROM public.customers oc
         INNER JOIN public.pppoe_live_sessions s ON LOWER(s.username)=LOWER(oc.username)
           AND s.received_at >= NOW() - INTERVAL '3 minutes'
         WHERE oc.pop_id=p.id
           AND LOWER(COALESCE(oc.status,'active')) NOT IN ('inactive','left','deleted','archived')
       ) online_stats ON TRUE
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(b.quantity),0) AS issued_count,
           COALESCE(SUM(b.retail_total),0) AS gross_value,
           COALESCE(SUM(b.wholesale_total),0) AS owner_income,
           COALESCE(SUM(b.margin_total),0) AS reseller_commission,
           COALESCE(SUM(b.wholesale_total) FILTER (WHERE b.created_at >= (date_trunc('month',NOW() AT TIME ZONE 'Asia/Dhaka') AT TIME ZONE 'Asia/Dhaka')),0) AS owner_income_month,
           COALESCE(SUM(b.wholesale_total) FILTER (WHERE b.created_at >= NOW()-INTERVAL '7 days'),0) AS owner_income_week
         FROM public.reseller_voucher_batches b
         WHERE b.pop_id=p.id AND b.status='issued'
       ) voucher_sales ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE v.status='active') AS active_count
         FROM public.reseller_voucher_batches b
         INNER JOIN public.reseller_voucher_issuance_items item ON item.batch_id=b.id
         INNER JOIN public.hotspot_vouchers v ON v.id=item.voucher_id
         WHERE b.pop_id=p.id AND b.status='issued'
       ) voucher_status ON TRUE
       WHERE ${reseller ? 'p.reseller_id=$1' : '(p.reseller_id IS NULL OR r.id IS NOT NULL)'}
         AND NOT (p.reseller_id IS NULL AND p.name = 'FAZ Main (Direct)')
       GROUP BY p.id,r.id,olt.id,rd.id,hb.data,zone_stats.zone_count,online_stats.online_count,voucher_sales.issued_count,voucher_sales.gross_value,
         voucher_sales.owner_income,voucher_sales.reseller_commission,
         voucher_sales.owner_income_month,voucher_sales.owner_income_week,voucher_status.active_count
       ORDER BY p.name ASC,p.id ASC`;
    const result = await db.query(sql, reseller ? [req.auth.resellerId] : []);
    const pops = result.rows.map(row => {
      const liveCount = countLiveOnline(row.customer_usernames);
      const { customer_usernames, ...rest } = row;
      const item = { ...rest, online_count: liveCount === null ? row.online_count : liveCount };
      return reseller ? sanitizePopForReseller(item) : item;
    });
    return res.json({ success: true, pops });
  } catch (error) {
    return fail(res, error, 'List');
  }
}

async function validateResellerOwner(resellerId) {
  if (resellerId == null) return;
  const owner = await db.query(
    "SELECT id FROM public.resellers WHERE id=$1 AND deleted_at IS NULL AND (status='active' OR (invite_token_hash IS NOT NULL AND invite_expires_at > NOW())) LIMIT 1",
    [resellerId]
  );
  if (!owner.rows.length) throw serviceError('Selected reseller does not exist or is inactive.');
}

function requireTenantId(req) {
  const tenantId = tenantContext.parseValidTenantId(req?.tenantId ?? req?.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
  if (!tenantId) throw serviceError('Valid tenant context is required.', 400, 'TENANT_CONTEXT_REQUIRED');
  return tenantId;
}

// MikroTik Device + OLT Device are required on every POP create/edit and
// must belong to this tenant (OLT must really be device_type='olt').
async function validatePopDevices(tenantId, routerId, oltId) {
  if (!routerId) throw serviceError('MikroTik Device is required.', 400, 'POP_ROUTER_REQUIRED');
  if (!oltId) throw serviceError('OLT Device is required.', 400, 'POP_OLT_REQUIRED');
  const router = await db.query(
    'SELECT id FROM public.router_devices WHERE id=$1 AND tenant_id=$2 LIMIT 1', [routerId, tenantId]);
  if (!router.rows.length) throw serviceError('Selected MikroTik Device was not found for this tenant.', 400, 'POP_ROUTER_INVALID');
  const olt = await db.query(
    "SELECT id FROM public.network_devices WHERE id=$1 AND tenant_id=$2 AND device_type='olt' LIMIT 1", [oltId, tenantId]);
  if (!olt.rows.length) throw serviceError('Selected OLT Device was not found for this tenant.', 400, 'POP_OLT_INVALID');
}

async function upsertHotspotBinding(client, popId, config) {
  if (!config.enabled) {
    await client.query(
      "UPDATE public.pop_hotspot_bindings SET status='inactive',updated_at=NOW() WHERE pop_id=$1 AND status IS DISTINCT FROM 'inactive'",
      [popId]
    );
    return;
  }

  const hotspotServer = String(config.server || '').trim() || 'all';
  const hotspotPool = String(config.pool || '').trim() || null;

  await client.query(`INSERT INTO public.pop_hotspot_bindings (
      pop_id, router_key, hotspot_server, hotspot_interface, vlan_id, ip_pool, status, updated_at
    ) VALUES (
      $1, COALESCE($2, 'core_mikrotik'), $3, $4, $5, $6, COALESCE($7, 'active'), NOW()
    )
    ON CONFLICT (pop_id) DO UPDATE SET
      router_key = EXCLUDED.router_key,
      hotspot_server = EXCLUDED.hotspot_server,
      hotspot_interface = EXCLUDED.hotspot_interface,
      vlan_id = EXCLUDED.vlan_id,
      ip_pool = EXCLUDED.ip_pool,
      status = EXCLUDED.status,
      updated_at = NOW()`,
    [popId, config.routerKey || null, hotspotServer, config.interface || null,
      config.vlanId ?? null, hotspotPool, config.status || null]
  );
}

async function readPop(client, id) {
  const hotspotJoin = `LEFT JOIN LATERAL (
    SELECT to_jsonb(hb) AS data
    FROM public.pop_hotspot_bindings hb
    WHERE hb.pop_id = p.id
    LIMIT 1
  ) hb ON TRUE`;
  const result = await client.query(`SELECT p.id,p.reseller_id,
    COALESCE(NULLIF(to_jsonb(p)->>'pop_type',''),CASE WHEN p.reseller_id IS NOT NULL THEN 'reseller' ELSE 'own' END) AS pop_type,
    (to_jsonb(p)->>'olt_id')::bigint AS olt_id,
    (to_jsonb(p)->>'router_id')::bigint AS router_id,
    p.name,p.area_zone,
    (to_jsonb(p)->>'vlan_id')::integer AS vlan_id,
    COALESCE((to_jsonb(p)->>'pppoe_enabled')::boolean,TRUE) AS pppoe_enabled,
    COALESCE(to_jsonb(p)->>'pppoe_ip_pool',to_jsonb(p)->>'mikrotik_ip_pool') AS pppoe_ip_pool,
    to_jsonb(p)->>'pppoe_server' AS pppoe_server,
    to_jsonb(p)->>'pppoe_interface' AS pppoe_interface,
    to_jsonb(p)->>'mikrotik_ip_pool' AS mikrotik_ip_pool,
    COALESCE(to_jsonb(p)->>'commission_type','percentage') AS commission_type,
    COALESCE((to_jsonb(p)->>'commission_rate')::numeric,0) AS commission_rate,
    COALESCE(to_jsonb(p)->>'status','inactive') AS status,p.created_at,p.updated_at,
    COALESCE(NULLIF(hb.data->>'status','')='active',(hb.data->>'is_active')::boolean,FALSE) AS hotspot_enabled,
    hb.data->>'hotspot_server' AS hotspot_server,hb.data->>'hotspot_interface' AS hotspot_interface,
    (hb.data->>'vlan_id')::integer AS hotspot_vlan_id,hb.data->>'ip_pool' AS hotspot_ip_pool,
    COALESCE(NULLIF(hb.data->>'status',''),CASE WHEN (hb.data->>'is_active')::boolean IS TRUE THEN 'active' END) AS hotspot_binding_status
    FROM public.pops p ${hotspotJoin} WHERE p.id=$1 LIMIT 1`,[id]);
  return result.rows[0] || null;
}

async function create(req, res) {
  try {
    const data = parse(req.body);
    const tenantId = requireTenantId(req);
    await validateResellerOwner(data.reseller_id);
    await validatePopDevices(tenantId, data.router_id, data.olt_id);
    // PPPoE IP Pool is optional: when it is None / Unassigned the POP inherits
    // the IP pool from each Package's own MikroTik Profile, so package upgrades
    // and Expired profiles keep working without a POP-level pool.
    const hotspotEnabled = data.hotspot_enabled === true;
    const pop = await db.withTransaction(async client => {
      const inserted = await client.query(
        `INSERT INTO public.pops
           (tenant_id,name,area_zone,pop_type,reseller_id,olt_id,router_id,vlan_id,pppoe_enabled,pppoe_ip_pool,pppoe_server,pppoe_interface,commission_type,commission_rate)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING id`,
        [tenantId,data.name,data.area_zone || '',data.pop_type || (data.reseller_id ? 'reseller' : 'own'),data.reseller_id,
          data.olt_id,data.router_id,data.vlan_id,data.pppoe_enabled ?? true,
          data.pppoe_ip_pool,data.pppoe_server ?? null,data.pppoe_interface ?? null,data.commission_type ?? 'percentage',data.commission_rate ?? 0]
      );
      const id = inserted.rows[0]?.id;
      if (!id) throw new Error('POP insert did not return its new identity.');
      await upsertHotspotBinding(client, id, {
        enabled: hotspotEnabled, server: data.hotspot_server,
        interface: data.hotspot_interface, vlanId: data.hotspot_vlan_id, pool: data.hotspot_ip_pool
      });
      if (hotspotEnabled) {
        await hotspotPackageSync.syncPopPackages(client, id);
      }
      return readPop(client, id);
    });
    return res.status(201).json({ success: true, pop, hotspot_persisted: true });
  } catch (error) {
    return fail(res, error, 'Create');
  }
}

async function update(req, res) {
  const id = validId(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: 'Invalid POP ID.' });
  try {
    const data = parse(req.body, true);
    const tenantId = requireTenantId(req);
    await validateResellerOwner(data.reseller_id);
    const result = await db.withTransaction(async client => {
      const currentResult = await client.query('SELECT * FROM public.pops WHERE id=$1 FOR UPDATE',[id]);
      const current = currentResult.rows[0];
      if (!current) return null;
      if (Object.prototype.hasOwnProperty.call(data, 'reseller_id') &&
          String(data.reseller_id ?? '') !== String(current.reseller_id ?? '')) {
        const activeCustomers = await client.query(
          `SELECT COUNT(*)::int AS cnt FROM public.customers
           WHERE pop_id=$1 AND tenant_id=$2
             AND LOWER(COALESCE(status,'active')) NOT IN ('inactive','left','deleted','archived')`,
          [id, tenantId]
        );
        if (Number(activeCustomers.rows?.[0]?.cnt || 0) > 0) {
          throw serviceError(
            'Cannot change POP reseller while active customers are assigned to this POP. Reassign or remove those customers first.',
            409
          );
        }
      }
      await validatePopDevices(tenantId,
        Object.prototype.hasOwnProperty.call(data, 'router_id') ? data.router_id : current.router_id,
        Object.prototype.hasOwnProperty.call(data, 'olt_id') ? data.olt_id : current.olt_id);

      // PPPoE IP Pool is optional: a pool-less POP inherits the IP pool from each
      // Package's own MikroTik Profile. Enabling PPPoE never requires a pool.

      const fields = ['name','area_zone','pop_type','reseller_id','olt_id','router_id','vlan_id','pppoe_enabled','pppoe_ip_pool','pppoe_server','pppoe_interface','commission_type','commission_rate'];
      const requestedUpdates = fields.filter(field => Object.prototype.hasOwnProperty.call(data, field));
      const updateColumns = [];
      const values = [];
      for (const field of requestedUpdates) {
        let column = field;
        if (['pppoe_enabled', 'pop_type', 'olt_id', 'router_id'].includes(field) && !Object.prototype.hasOwnProperty.call(current, field)) {
          console.warn('[POP] Skipping optional ' + field + ' update because the locked POP row has no such column; other submitted POP fields will still be saved.', { popId: id });
          continue;
        }
        if (field === 'pppoe_ip_pool' &&
            !Object.prototype.hasOwnProperty.call(current, 'pppoe_ip_pool') &&
            Object.prototype.hasOwnProperty.call(current, 'mikrotik_ip_pool')) {
          column = 'mikrotik_ip_pool';
        }
        updateColumns.push(column);
        values.push(data[field]);
      }

      if (updateColumns.length) {
        const dollar = String.fromCharCode(36);
        const assignments = updateColumns.map((column, index) => column + '=' + dollar + (index + 1));
        if (Object.prototype.hasOwnProperty.call(current, 'updated_at')) assignments.push('updated_at=NOW()');
        values.push(id);
        await client.query('UPDATE public.pops SET ' + assignments.join(',') + ' WHERE id=' + dollar + values.length, values);
      }

      const hotspotFields = ['hotspot_enabled','hotspot_server','hotspot_interface','hotspot_vlan_id','hotspot_ip_pool'];
      const hotspotConfigChanged = hotspotFields.some(field => Object.prototype.hasOwnProperty.call(data, field));
      let hotspotPersisted = true;
      if (hotspotConfigChanged) {
        // Keep the primary POP update independent while making Hotspot persistence
        // deterministic against the verified public.pop_hotspot_bindings contract.
        await client.query('SAVEPOINT pop_hotspot_optional');
        try {
          const bindingResult = await client.query(
            'SELECT to_jsonb(hb) AS data FROM public.pop_hotspot_bindings hb WHERE hb.pop_id=$1 FOR UPDATE',
            [id]
          );
          const binding = bindingResult.rows[0]?.data || {};
          const hasField = field => Object.prototype.hasOwnProperty.call(data, field);
          const explicitEnablementChange = hasField('hotspot_enabled');
          const bindingEnabled = binding.status != null && String(binding.status).trim() !== ''
            ? String(binding.status).trim().toLowerCase() === 'active'
            : binding.is_active === true;
          const config = {
            enabled: explicitEnablementChange ? data.hotspot_enabled : bindingEnabled,
            routerKey: binding.router_key || null,
            server: hasField('hotspot_server') ? (data.hotspot_server || null) : binding.hotspot_server,
            interface: hasField('hotspot_interface') ? (data.hotspot_interface || null) : binding.hotspot_interface,
            vlanId: hasField('hotspot_vlan_id') ? data.hotspot_vlan_id : binding.vlan_id,
            pool: hasField('hotspot_ip_pool') ? data.hotspot_ip_pool : binding.ip_pool
          };

          // A false/missing legacy state is not permission to deactivate. Only an
          // explicit Hotspot toggle to OFF may write status='inactive'.
          if (explicitEnablementChange && data.hotspot_enabled === false) {
            await upsertHotspotBinding(client, id, { enabled: false });
          } else if (config.enabled) {
            await upsertHotspotBinding(client, id, config);
            await hotspotPackageSync.syncPopPackages(client, id);
          }
          await client.query('RELEASE SAVEPOINT pop_hotspot_optional');
        } catch (bindingError) {
          await client.query('ROLLBACK TO SAVEPOINT pop_hotspot_optional');
          await client.query('RELEASE SAVEPOINT pop_hotspot_optional');
          hotspotPersisted = false;
          console.error('[POP] Hotspot binding persistence failed; primary POP update is retained.', {
            event: 'pop.hotspot_binding.persistence_failed',
            popId: id,
            databaseCode: bindingError.code || null,
            constraint: bindingError.constraint || null,
            message: bindingError.message
          });
        }
      }
      return { pop: await readPop(client, id), hotspotPersisted };
    });
    if (!result || !result.pop) return res.status(404).json({ success: false, message: 'POP not found.' });
    return res.json({ success: true, pop: result.pop, hotspot_persisted: result.hotspotPersisted });
  } catch (error) {
    return fail(res, error, 'Update');
  }
}

async function updateStatus(req, res) {
  const id = validId(req.params.id);
  const status = String(req.body?.status || '').toLowerCase();
  if (!id) return res.status(400).json({ success: false, message: 'Invalid POP ID.' });
  if (!['active', 'inactive'].includes(status)) return res.status(400).json({ success: false, message: 'Status must be active or inactive.' });
  try {
    const result = await db.query(
      'UPDATE pops SET status=$1,updated_at=NOW() WHERE id=$2 RETURNING id,name,status',
      [status,id]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'POP not found.' });
    return res.json({ success: true, pop: result.rows[0], message: 'POP status updated. Customer records were preserved.' });
  } catch (error) {
    return fail(res, error, 'Status update');
  }
}

async function routerResources(req, res) {
  try {
    const cacheService = require('../services/routerResourceCacheService');
    const tenantId = cacheService.parseTenantId(req);
    if (!tenantId) {
      return res.status(400).json({ success: false, code: 'TENANT_REQUIRED', message: 'Valid tenant context is required.' });
    }
    const routerId = req.query.routerId ? String(req.query.routerId).trim() : null;
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';

    // Always include panel DB ip_pools so dropdowns work even when MikroTik is offline or uncached.
    const dbPoolsResult = await db.query(
      'SELECT name, ranges, local_address, subnet FROM ip_pools WHERE tenant_id=$1 ORDER BY name ASC',
      [tenantId]
    ).catch(() => ({ rows: [] }));
    const dbPools = (dbPoolsResult.rows || [])
      .filter(p => p && String(p.name || '').trim() && !/^default(?:[-_].*)?$/i.test(String(p.name).trim()))
      .map(p => ({ name: String(p.name).trim(), ranges: String(p.ranges || '').trim() }));

    let cachedBundle = null;
    try {
      cachedBundle = await cacheService.getCachedResources({ tenantId, routerId, refresh });
    } catch (err) {
      if (err?.code === 'ROUTER_NOT_FOUND') {
        return res.json({
          success: true,
          router: null,
          cached: true,
          offline: true,
          cachedAt: null,
          warning: err.message,
          pppoeServers: [],
          hotspotServers: [],
          vlans: [],
          ipPools: dbPools
        });
      }
      throw err;
    }

    const r = cachedBundle.resources || {};
    // Merge panel DB pools + router cached pools (deduplicated by lowercase name)
    const poolMap = new Map();
    for (const p of dbPools) poolMap.set(p.name.toLowerCase(), p);
    for (const p of (Array.isArray(r.ipPools) ? r.ipPools : [])) {
      const name = String(p?.name || '').trim();
      if (!name || /^default(?:[-_].*)?$/i.test(name)) continue;
      if (!poolMap.has(name.toLowerCase())) poolMap.set(name.toLowerCase(), { name, ranges: String(p.ranges || '') });
    }

    const topologyService = require('../services/routerTopologyMapService');
    const topology = topologyService.buildTopologyMap(r, { panelPools: [...poolMap.values()] });
    return res.set('Cache-Control', 'no-store').json({
      success: true,
      router: cachedBundle.router,
      cached: Boolean(cachedBundle.cached),
      offline: Boolean(cachedBundle.offline),
      cachedAt: cachedBundle.cachedAt || null,
      warning: cachedBundle.warning || null,
      pppoeServers: (Array.isArray(r.pppoeServers) ? r.pppoeServers : []).filter(s => s && s.serviceName),
      hotspotServers: (Array.isArray(r.hotspotServers) ? r.hotspotServers : []).filter(h => h && h.name),
      vlans: (Array.isArray(r.vlans) ? r.vlans : []).filter(v => v && Number(v.vlanId) >= 1 && Number(v.vlanId) <= 4094),
      ipPools: [...poolMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
      topology
    });
  } catch (error) {
    return fail(res, error, 'Router resources');
  }
}

// Live PPPoE servers for the POP editor dropdown. Read-only and best-effort:
// a slow or offline router returns an empty list with available:false so the
// form stays usable (server/interface are nullable for a shared server).
async function pppoeServers(req, res) {
  try {
    const mikrotikService = require('../services/mikrotikService');
    const servers = await mikrotikService.getPppoeServers({ operationTimeoutMs: 8000, handshakeTimeoutMs: 8000 });
    const list = (Array.isArray(servers) ? servers : []).filter(s => s && s.serviceName && !s.disabled);
    return res.json({ success: true, available: true, servers: list });
  } catch (error) {
    console.warn('[POP API] PPPoE server lookup unavailable:', error.message);
    return res.json({ success: true, available: false, servers: [], message: 'MikroTik PPPoE server list is unavailable; enter the server manually or leave it empty for the shared server.' });
  }
}

// Safe Delete POP: unassign customers (never delete them), clean POP bindings
// and packages, refuse when immutable voucher batches reference the POP, then
// delete the POP and write an audit_logs entry - all inside one transaction.
async function remove(req, res) {
  const id = validId(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: 'Invalid POP ID.' });
  const adminId = String(req.session?.adminUser || req.auth?.username || 'admin').slice(0, 100);
  const ipAddress = String((req.headers?.['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || '').slice(0, 50) || null;
  try {
    const tenantId = requireTenantId(req);
    const deleted = await db.withTransaction(async client => {
      const found = await client.query('SELECT id,name,reseller_id,tenant_id FROM public.pops WHERE id=$1 AND tenant_id=$2 FOR UPDATE', [id, tenantId]);
      const pop = found.rows?.[0];
      if (!pop) return null;
      // The canonical direct POP is the fallback for owner-created customers;
      // it is deactivated, never deleted.
      if (pop.reseller_id == null && String(pop.name) === 'FAZ Main (Direct)') {
        throw serviceError('The internal direct POP cannot be deleted.', 409, 'POP_DELETE_PROTECTED');
      }
      // Preserve all voucher/batch/ledger history: block only if any linked
      // voucher is not deleted; otherwise detach historical batches (pop_id = NULL).
      const activeVouchers = await client.query(
        `SELECT COUNT(*)::int AS n
         FROM public.reseller_voucher_batches b
         INNER JOIN public.reseller_voucher_issuance_items i ON i.batch_id = b.id
         INNER JOIN public.hotspot_vouchers v ON v.id = i.voucher_id
         WHERE b.pop_id = $1 AND COALESCE(v.status, '') <> 'deleted'`,
        [id]
      );
      if (Number(activeVouchers.rows?.[0]?.n || 0) > 0) {
        throw serviceError(
          'This POP still has active or unused vouchers. Delete those vouchers first or deactivate the POP.',
          409,
          'POP_DELETE_BLOCKED_ACTIVE_VOUCHERS'
        );
      }
      await client.query(
        'UPDATE public.reseller_voucher_batches SET pop_id = NULL WHERE pop_id = $1',
        [id]
      );
      const zonesAvailable = await client.query("SELECT to_regclass('public.zones') IS NOT NULL AS available");
      if (zonesAvailable.rows?.[0]?.available === true) {
        await client.query('UPDATE public.zones SET pop_id = NULL WHERE pop_id = $1', [id]);
      }
      // 1. Preserve every customer by unassigning them from the POP.
      const unassigned = await client.query('UPDATE customers SET pop_id = NULL WHERE pop_id = $1 RETURNING id', [id]);
      // 2. Clean POP bindings/packages (config only, safe to remove).
      // Detach reseller_voucher_batches.binding_id / package_id first so
      // historical batch/voucher/ledger rows are 100% preserved.
      const bindingsAvailable = await client.query("SELECT to_regclass('public.pop_hotspot_bindings') IS NOT NULL AS available");
      if (bindingsAvailable.rows?.[0]?.available === true) {
        await client.query(
          'UPDATE public.reseller_voucher_batches SET binding_id = NULL WHERE binding_id IN (SELECT id FROM public.pop_hotspot_bindings WHERE pop_id = $1)',
          [id]
        );
        await client.query('DELETE FROM public.pop_hotspot_bindings WHERE pop_id=$1', [id]);
      }
      const packagesAvailable = await client.query("SELECT to_regclass('public.pop_hotspot_packages') IS NOT NULL AS available");
      if (packagesAvailable.rows?.[0]?.available === true) {
        await client.query(
          'UPDATE public.reseller_voucher_batches SET package_id = NULL WHERE package_id IN (SELECT id FROM public.pop_hotspot_packages WHERE pop_id = $1)',
          [id]
        );
        await client.query('DELETE FROM public.pop_hotspot_packages WHERE pop_id=$1', [id]);
      }
      // 2b. Dynamically detach any other referencing tables on public.pops (nullable FKs)
      // so production DBs with extra history/telemetry tables never fail with 23503.
      const fkRefs = await client.query(
        `SELECT c.conrelid::regclass::text AS table_name, a.attname AS column_name, a.attnotnull AS is_not_null
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
         WHERE c.contype = 'f' AND c.confrelid = 'public.pops'::regclass`
      );
      const handledTables = new Set([
        'customers', 'public.customers',
        'zones', 'public.zones',
        'reseller_voucher_batches', 'public.reseller_voucher_batches',
        'pop_hotspot_bindings', 'public.pop_hotspot_bindings',
        'pop_hotspot_packages', 'public.pop_hotspot_packages'
      ]);
      for (const ref of fkRefs.rows || []) {
        const tbl = String(ref.table_name || '').trim();
        const col = String(ref.column_name || '').trim();
        if (!tbl || !col || handledTables.has(tbl.toLowerCase()) || ref.is_not_null) continue;
        if (!/^(public\.)?[a-z_][a-z0-9_]*$/i.test(tbl) || !/^[a-z_][a-z0-9_]*$/i.test(col)) continue;
        const safeTbl = tbl.includes('.') ? tbl : 'public.' + tbl;
        await client.query(`UPDATE ${safeTbl} SET ${col} = NULL WHERE ${col} = $1`, [id]);
      }
      // 3. Delete the POP itself.
      await client.query('DELETE FROM public.pops WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
      // 4. Audit log (SAVEPOINT fallback for schemas without audit_logs.tenant_id).
      const auditDetails = JSON.stringify({ popId: id, name: pop.name, resellerId: pop.reseller_id, unassignedCustomers: unassigned.rows.length, tenantId });
      await client.query('SAVEPOINT pop_delete_audit');
      try {
        await client.query(
          'INSERT INTO audit_logs (tenant_id, customer_id, admin_id, action, details, ip_address) VALUES ($1,$2,$3,$4,$5,$6)',
          [tenantId, null, adminId, 'POP_DELETED', auditDetails, ipAddress]
        );
        await client.query('RELEASE SAVEPOINT pop_delete_audit');
      } catch (auditErr) {
        if (auditErr && auditErr.code === '42703') {
          await client.query('ROLLBACK TO SAVEPOINT pop_delete_audit');
          await client.query(
            'INSERT INTO audit_logs (customer_id, admin_id, action, details, ip_address) VALUES ($1,$2,$3,$4,$5)',
            [null, adminId, 'POP_DELETED', auditDetails, ipAddress]
          );
        } else {
          throw auditErr;
        }
      }
      return { pop, unassignedCustomers: unassigned.rows.length };
    });
    if (!deleted) return res.status(404).json({ success: false, message: 'POP not found.' });
    return res.json({ success: true, deleted: { id: deleted.pop.id, name: deleted.pop.name }, unassignedCustomers: deleted.unassignedCustomers, message: 'POP "' + deleted.pop.name + '" deleted. ' + deleted.unassignedCustomers + ' customer(s) were unassigned and preserved.' });
  } catch (error) {
    return fail(res, error, 'Delete', req);
  }
}

async function overview(req, res) {
  const id = validId(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: 'Invalid POP ID.' });
  const tenantId = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
  if (!tenantId) return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });
  const isReseller = req.auth?.role === 'reseller';
  const resellerId = isReseller ? validId(req.auth?.resellerId) : null;
  if (isReseller && !resellerId) return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
  try {
    const popParams = isReseller ? [id, tenantId, resellerId] : [id, tenantId];
    const popWhere = isReseller ? 'p.id=$1 AND p.tenant_id=$2 AND p.reseller_id=$3' : 'p.id=$1 AND p.tenant_id=$2';
    const popResult = await db.query(
      `SELECT p.id, p.reseller_id,
              COALESCE(NULLIF(to_jsonb(p)->>'pop_type',''), CASE WHEN p.reseller_id IS NOT NULL THEN 'reseller' ELSE 'own' END) AS pop_type,
              (to_jsonb(p)->>'olt_id')::bigint AS olt_id,
              (to_jsonb(p)->>'router_id')::bigint AS router_id,
              olt.name AS olt_name, host(olt.management_ip) AS olt_ip,
              rd.router_name AS router_name, rd.host AS router_host,
              p.name, p.area_zone, p.status,
              (to_jsonb(p)->>'vlan_id')::integer AS vlan_id,
              COALESCE((to_jsonb(p)->>'pppoe_enabled')::boolean, TRUE) AS pppoe_enabled,
              COALESCE(to_jsonb(p)->>'pppoe_ip_pool', to_jsonb(p)->>'mikrotik_ip_pool') AS pppoe_ip_pool,
              to_jsonb(p)->>'pppoe_server' AS pppoe_server,
              to_jsonb(p)->>'pppoe_interface' AS pppoe_interface,
              COALESCE(to_jsonb(p)->>'commission_type','percentage') AS commission_type,
              COALESCE((to_jsonb(p)->>'commission_rate')::numeric,0) AS commission_rate,
              r.name AS reseller_name, r.username AS reseller_username,
              COALESCE(NULLIF(hb.data->>'status','')='active',(hb.data->>'is_active')::boolean,FALSE) AS hotspot_enabled,
              hb.data->>'hotspot_server' AS hotspot_server,
              hb.data->>'hotspot_interface' AS hotspot_interface,
              (hb.data->>'vlan_id')::integer AS hotspot_vlan_id,
              hb.data->>'ip_pool' AS hotspot_ip_pool
       FROM public.pops p
       LEFT JOIN public.resellers r ON r.id=p.reseller_id AND r.deleted_at IS NULL
       LEFT JOIN public.network_devices olt ON olt.id=(to_jsonb(p)->>'olt_id')::bigint AND olt.tenant_id=p.tenant_id
       LEFT JOIN public.router_devices rd ON rd.id=(to_jsonb(p)->>'router_id')::bigint
       LEFT JOIN LATERAL (
         SELECT to_jsonb(hb) AS data FROM public.pop_hotspot_bindings hb WHERE hb.pop_id=p.id LIMIT 1
       ) hb ON TRUE
       WHERE ${popWhere}
       LIMIT 1`,
      popParams
    );
    const pop = popResult.rows?.[0];
    if (!pop) return res.status(404).json({ success: false, message: 'POP not found.' });

    const [zonesResult, customersResult] = await Promise.all([
      db.query(
        `SELECT z.id, z.pop_id, z.name, z.code, z.notes, z.is_active,
                COUNT(DISTINCT c.id)::int AS customer_count
         FROM public.zones z
         LEFT JOIN public.customers c ON c.zone_id=z.id AND c.tenant_id=z.tenant_id
         WHERE z.pop_id=$1 AND z.tenant_id=$2
         GROUP BY z.id
         ORDER BY z.is_active DESC, LOWER(z.name) ASC`,
        [id, tenantId]
      ),
      db.query(
        `SELECT c.id, c.full_name, c.username, c.phone, c.package_name, c.monthly_bill,
                c.status, c.billing_status, to_char(c.expiration_date,'YYYY-MM-DD') AS expiration_date,
                c.zone_id, z.name AS zone_name, c.area_zone,
                (s.username IS NOT NULL) AS is_online,
                s.address AS session_ip
         FROM public.customers c
         LEFT JOIN public.zones z ON z.id=c.zone_id AND z.tenant_id=c.tenant_id
         LEFT JOIN public.pppoe_live_sessions s ON LOWER(s.username)=LOWER(c.username) AND s.tenant_id=c.tenant_id
           AND s.received_at >= NOW() - INTERVAL '3 minutes'
         WHERE c.pop_id=$1 AND c.tenant_id=$2
           AND LOWER(COALESCE(c.status,'active')) NOT IN ('inactive','left','deleted','archived')
         ORDER BY c.id DESC`,
        [id, tenantId]
      )
    ]);

    const customers = customersResult.rows || [];
    const todayDhaka = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    let onlineCount = 0, expiredCount = 0, activeCount = 0;
    const liveSet = liveOnlineUsernameSet();
    for (const c of customers) {
      c.is_online = liveSet ? liveSet.has(String(c.username || '').trim().toLowerCase()) : Boolean(c.is_online);
      if (c.is_online) onlineCount++;
      const isExp = String(c.status || '').toLowerCase() === 'expired' ||
        String(c.billing_status || '').toLowerCase() === 'expired' ||
        (c.expiration_date && String(c.expiration_date) < todayDhaka);
      if (isExp) expiredCount++;
      else activeCount++;
    }
    return res.json({
      success: true,
      pop: isReseller ? sanitizePopForReseller(pop) : pop,
      zones: zonesResult.rows || [],
      customers,
      stats: {
        total_customers: customers.length,
        online_count: onlineCount,
        active_count: activeCount,
        expired_count: expiredCount,
        zone_count: (zonesResult.rows || []).filter(z => z.is_active !== false).length
      }
    });
  } catch (error) {
    return fail(res, error, 'Overview');
  }
}

module.exports = { options, list, overview, create, update, updateStatus, remove, pppoeServers, routerResources };
