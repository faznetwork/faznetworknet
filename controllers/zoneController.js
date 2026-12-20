'use strict';

const db = require('../db');
const tenantContext = require('../services/tenantContext');
const { countLiveOnline } = require('../services/liveOnlineUsernames');

function requireTenantId(req) {
  const tid = tenantContext.parseValidTenantId(
    req?.tenantId ?? req?.tenant?.id ?? tenantContext.getTenantContext()?.tenantId
  );
  if (!tid) {
    throw Object.assign(new Error('Valid tenant context is required.'), { statusCode: 400, code: 'TENANT_CONTEXT_REQUIRED' });
  }
  return tid;
}

function validId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function cleanText(value, max) {
  const s = String(value ?? '').trim();
  return s ? s.slice(0, max) : null;
}

function parseSubZoneNames(body = {}) {
  const raw = body.sub_zones ?? body.subZones;
  const list = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const name = cleanText(typeof item === 'object' && item ? item.name : item, 150);
      if (name) list.push(name);
    }
  } else if (typeof raw === 'string' && raw.trim()) {
    for (const part of raw.split(',')) {
      const name = cleanText(part, 150);
      if (name) list.push(name);
    }
  }
  const single = cleanText(body.sub_zone ?? body.subZone, 150);
  if (single && !list.some(x => x.toLowerCase() === single.toLowerCase())) {
    list.push(single);
  }
  const unique = [];
  const seen = new Set();
  for (const name of list) {
    const k = name.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      unique.push(name);
    }
  }
  return unique;
}

async function loadSubZonesByZoneIds(client, tenantId, zoneIds) {
  const map = new Map();
  const ids = (Array.isArray(zoneIds) ? zoneIds : []).map(validId).filter(Boolean);
  if (!ids.length) return map;
  const res = await client.query(
    `SELECT sz.id, sz.zone_id, sz.name, sz.is_active,
            COUNT(c.id) FILTER (WHERE LOWER(COALESCE(c.status, 'active')) NOT IN ('left', 'deleted', 'archived'))::int AS customer_count
       FROM public.sub_zones sz
       LEFT JOIN public.customers c ON c.sub_zone_id = sz.id AND c.tenant_id = sz.tenant_id
      WHERE sz.tenant_id = $1 AND sz.zone_id = ANY($2::int[])
      GROUP BY sz.id
      ORDER BY LOWER(sz.name) ASC, sz.id ASC`,
    [tenantId, ids]
  );
  for (const row of res.rows || []) {
    const key = Number(row.zone_id);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push({
      id: Number(row.id),
      zone_id: key,
      name: row.name,
      is_active: row.is_active !== false,
      customer_count: Number(row.customer_count || 0)
    });
  }
  return map;
}

async function upsertSubZonesForZone(client, tenantId, zoneId, names) {
  for (const name of names) {
    await client.query(
      `INSERT INTO public.sub_zones (tenant_id, zone_id, name)
       VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, zone_id, LOWER(name)) DO NOTHING`,
      [tenantId, zoneId, name]
    );
  }
}

function parseCustomerIds(body) {
  const hasKey = Object.prototype.hasOwnProperty.call(body, 'customer_ids') || Object.prototype.hasOwnProperty.call(body, 'customerIds');
  if (!hasKey) return { provided: false, ids: [] };
  const raw = body.customer_ids !== undefined ? body.customer_ids : body.customerIds;
  if (!Array.isArray(raw)) {
    throw Object.assign(new Error('customer_ids must be an array of positive integer customer IDs.'), { statusCode: 400, code: 'INVALID_CUSTOMER_IDS' });
  }
  const unique = [];
  const seen = new Set();
  for (const item of raw) {
    const id = validId(item);
    if (!id) {
      throw Object.assign(new Error('customer_ids must contain valid positive integer customer IDs.'), { statusCode: 400, code: 'INVALID_CUSTOMER_IDS' });
    }
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  return { provided: true, ids: unique };
}

async function validateCustomersInTenant(client, customerIds, tenantId) {
  if (!customerIds.length) return;
  const check = await client.query(
    'SELECT id FROM public.customers WHERE id = ANY($1::bigint[]) AND tenant_id = $2',
    [customerIds, tenantId]
  );
  const foundSet = new Set((check.rows || []).map(r => Number(r.id)));
  if (foundSet.size !== customerIds.length) {
    throw Object.assign(new Error('One or more selected customers were not found for this tenant.'), { statusCode: 400, code: 'INVALID_CUSTOMER_IDS' });
  }
}

function fail(res, error, operation) {
  if (error?.code === '23505') {
    return res.status(409).json({
      success: false,
      code: 'ZONE_DUPLICATE',
      message: 'A zone with this name already exists.'
    });
  }
  if (!error?.statusCode) {
    console.error('[Zone API] ' + operation + ':', error);
  }
  return res.status(error?.statusCode || 500).json({
    success: false,
    code: error?.code || 'ZONE_OPERATION_FAILED',
    message: error?.statusCode ? error.message : 'Zone operation failed.'
  });
}

async function assertPopInTenant(popId, tenantId) {
  if (popId == null) return null;
  const result = await db.query(
    'SELECT id, name FROM public.pops WHERE id=$1 AND tenant_id=$2 LIMIT 1',
    [popId, tenantId]
  );
  if (!result.rows?.length) {
    throw Object.assign(new Error('Selected POP was not found for this tenant.'), { statusCode: 400, code: 'INVALID_POP_ID' });
  }
  return result.rows[0];
}

async function list(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const popIdParam = req.query?.pop_id ?? req.query?.popId;
    const directOnly = String(popIdParam || '').trim().toLowerCase() === 'direct';
    const popId = popIdParam != null && String(popIdParam).trim() !== '' && !directOnly ? validId(popIdParam) : null;
    if (popIdParam != null && String(popIdParam).trim() !== '' && !directOnly && !popId) {
      return res.status(400).json({ success: false, message: 'Invalid pop_id filter.' });
    }
    const activeOnly = ['1', 'true', 'yes'].includes(String(req.query?.active_only || req.query?.activeOnly || '').toLowerCase());
    const params = [tenantId];
    const where = ['z.tenant_id=$1'];

    if (req.auth?.role === 'reseller') {
      const resellerId = validId(req.auth?.resellerId);
      if (!resellerId) {
        return res.status(403).json({ success: false, message: 'Verified reseller identity is required.' });
      }
      params.push(resellerId);
      where.push(`z.pop_id IN (SELECT id FROM public.pops WHERE reseller_id=$${params.length} AND tenant_id=$1)`);
    }
    if (directOnly) {
      where.push("(z.pop_id IS NULL OR z.pop_id IN (SELECT id FROM public.pops WHERE reseller_id IS NULL AND name='FAZ Main (Direct)' AND tenant_id=z.tenant_id))");
    } else if (popId) {
      params.push(popId);
      where.push(`z.pop_id=$${params.length}`);
    }
    if (activeOnly) {
      where.push('z.is_active=TRUE');
    }

    const result = await db.query(
      `SELECT
         z.id, z.tenant_id, CASE WHEN p.reseller_id IS NULL AND p.name='FAZ Main (Direct)' THEN NULL ELSE z.pop_id END AS pop_id, z.name, z.code, z.notes, z.is_active,
         to_jsonb(z)->>'sub_zone' AS sub_zone, to_jsonb(z)->>'fiber_box' AS fiber_box,
         z.created_at, z.updated_at,
         CASE WHEN z.pop_id IS NULL OR (p.reseller_id IS NULL AND p.name='FAZ Main (Direct)') THEN 'Direct' ELSE p.name END AS pop_name,
         COALESCE(NULLIF(to_jsonb(p)->>'pop_type',''), CASE WHEN p.reseller_id IS NOT NULL THEN 'reseller' ELSE 'own' END) AS pop_type,
         COUNT(DISTINCT c.id) FILTER (WHERE LOWER(COALESCE(c.status,'active')) NOT IN ('inactive','left','deleted','archived'))::int AS customer_count,
        COUNT(DISTINCT c.id)::int AS total_customer_count,
         COUNT(DISTINCT c.id) FILTER (WHERE LOWER(COALESCE(c.status,'active')) NOT IN ('inactive','left','deleted','archived')
           AND (LOWER(COALESCE(c.status,''))='expired' OR LOWER(COALESCE(c.billing_status,''))='expired'
             OR (c.expiration_date IS NOT NULL AND c.expiration_date < (NOW() AT TIME ZONE 'Asia/Dhaka')::date)))::int AS expired_count,
         COALESCE(online_stats.online_count,0)::int AS online_count,
         COALESCE(array_agg(DISTINCT LOWER(c.username)) FILTER (
           WHERE c.username IS NOT NULL
             AND LOWER(COALESCE(c.status,'active')) NOT IN ('inactive','left','deleted','archived')
         ), '{}') AS customer_usernames,
         COALESCE(SUM(c.monthly_bill) FILTER (WHERE LOWER(COALESCE(c.status,'active')) NOT IN ('inactive','left','deleted','archived')
           AND LOWER(COALESCE(c.billing_status,'unpaid')) <> 'paid'),0)::numeric(14,2) AS total_due
       FROM public.zones z
       LEFT JOIN public.pops p ON p.id=z.pop_id AND p.tenant_id=z.tenant_id
       LEFT JOIN public.customers c ON c.zone_id=z.id AND c.tenant_id=z.tenant_id
       LEFT JOIN LATERAL (
         SELECT COUNT(DISTINCT s.username)::int AS online_count
         FROM public.customers oc
         INNER JOIN public.pppoe_live_sessions s ON LOWER(s.username)=LOWER(oc.username)
           AND s.tenant_id=oc.tenant_id AND s.received_at >= NOW() - INTERVAL '3 minutes'
         WHERE oc.zone_id=z.id AND oc.tenant_id=z.tenant_id
           AND LOWER(COALESCE(oc.status,'active')) NOT IN ('inactive','left','deleted','archived')
       ) online_stats ON TRUE
       WHERE ${where.join(' AND ')}
       GROUP BY z.id, p.id, online_stats.online_count
       ORDER BY z.is_active DESC, LOWER(z.name) ASC, z.id ASC`,
      params
    );
    const rawZones = (result.rows || []).map(row => {
      const liveCount = countLiveOnline(row.customer_usernames);
      const { customer_usernames, ...rest } = row;
      return { ...rest, online_count: liveCount === null ? row.online_count : liveCount };
    });
    const subZoneMap = await loadSubZonesByZoneIds(db, tenantId, rawZones.map(z => z.id)).catch(() => new Map());
    const zones = rawZones.map(z => ({ ...z, sub_zones: subZoneMap.get(Number(z.id)) || [] }));
    return res.json({ success: true, zones });
  } catch (error) {
    return fail(res, error, 'List');
  }
}

async function assignableCustomers(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const zoneIdRaw = req.query?.zone_id ?? req.query?.zoneId;
    const zoneId = zoneIdRaw != null && String(zoneIdRaw).trim() !== '' ? validId(zoneIdRaw) : null;
    if (zoneIdRaw != null && String(zoneIdRaw).trim() !== '' && !zoneId) {
      return res.status(400).json({ success: false, message: 'Invalid zone_id filter.' });
    }
    const result = await db.query(
      `SELECT c.id, c.full_name AS name, c.username, c.phone, c.zone_id, z.name AS zone_name, c.pop_id
       FROM public.customers c
       LEFT JOIN public.zones z ON z.id = c.zone_id AND z.tenant_id = c.tenant_id
       WHERE c.tenant_id = $1
         AND LOWER(COALESCE(c.status, 'active')) NOT IN ('inactive', 'left', 'deleted', 'archived')
       ORDER BY CASE WHEN $2::bigint IS NOT NULL AND c.zone_id = $2::bigint THEN 0 ELSE 1 END,
                LOWER(COALESCE(c.full_name, c.username, '')) ASC,
                c.id ASC`,
      [tenantId, zoneId]
    );
    return res.json({ success: true, customers: result.rows || [] });
  } catch (error) {
    return fail(res, error, 'AssignableCustomers');
  }
}

async function create(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const body = req.body || {};
    const name = cleanText(body.name, 100);
    if (!name) {
      return res.status(400).json({ success: false, code: 'ZONE_NAME_REQUIRED', message: 'Zone name is required.' });
    }
    const popIdRaw = body.pop_id ?? body.popId;
    const popId = popIdRaw == null || String(popIdRaw).trim() === '' ? null : validId(popIdRaw);
    if (popIdRaw != null && String(popIdRaw).trim() !== '' && !popId) {
      return res.status(400).json({ success: false, code: 'INVALID_POP_ID', message: 'Invalid parent POP.' });
    }
    await assertPopInTenant(popId, tenantId);
    const customerSelection = parseCustomerIds(body);
    const code = cleanText(body.code, 32);
    const subZoneNames = parseSubZoneNames(body);
    const subZone = cleanText(body.sub_zone ?? body.subZone, 150) || subZoneNames[0] || null;
    const fiberBox = cleanText(body.fiber_box ?? body.fiberBox, 150);
    const notes = cleanText(body.notes, 500);
    const isActive = body.is_active === undefined ? true : Boolean(body.is_active);

    const runCreate = async (client) => {
      const inserted = await client.query(
        `INSERT INTO public.zones (tenant_id, pop_id, name, code, notes, is_active, sub_zone, fiber_box)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, tenant_id, pop_id, name, code, notes, is_active, sub_zone, fiber_box, created_at, updated_at`,
        [tenantId, popId, name, code, notes, isActive, subZone, fiberBox]
      );
      const zone = inserted.rows?.[0];
      if (zone && subZoneNames.length) {
        await upsertSubZonesForZone(client, tenantId, zone.id, subZoneNames);
      }
      if (zone && zone.pop_id) {
        const pop = await client.query('SELECT name FROM public.pops WHERE id=$1 AND tenant_id=$2 LIMIT 1', [zone.pop_id, tenantId]);
        zone.pop_name = pop.rows?.[0]?.name || null;
      }
      if (zone && customerSelection.provided && customerSelection.ids.length) {
        await validateCustomersInTenant(client, customerSelection.ids, tenantId);
        await client.query(
          `UPDATE public.customers
           SET zone_id = $1, area_zone = $2, updated_at = NOW()
           WHERE tenant_id = $3 AND id = ANY($4::bigint[])`,
          [zone.id, zone.name, tenantId, customerSelection.ids]
        );
      }
      const subZoneMap = zone ? await loadSubZonesByZoneIds(client, tenantId, [zone.id]).catch(() => new Map()) : new Map();
      return { ...zone, sub_zones: (zone && subZoneMap.get(Number(zone.id))) || [], customer_count: customerSelection.provided ? customerSelection.ids.length : 0 };
    };

    const zone = customerSelection.provided
      ? await db.withTransaction(runCreate)
      : await runCreate(db);
    return res.status(201).json({ success: true, zone });
  } catch (error) {
    return fail(res, error, 'Create');
  }
}

async function update(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const id = validId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid zone ID.' });
    const body = req.body || {};
    const existing = await db.query('SELECT * FROM public.zones WHERE id=$1 AND tenant_id=$2 LIMIT 1', [id, tenantId]);
    if (!existing.rows?.length) return res.status(404).json({ success: false, message: 'Zone not found.' });
    const current = existing.rows[0];

    const name = Object.prototype.hasOwnProperty.call(body, 'name') ? cleanText(body.name, 100) : current.name;
    if (!name) return res.status(400).json({ success: false, code: 'ZONE_NAME_REQUIRED', message: 'Zone name is required.' });

    let popId = current.pop_id;
    if (Object.prototype.hasOwnProperty.call(body, 'pop_id') || Object.prototype.hasOwnProperty.call(body, 'popId')) {
      const raw = body.pop_id !== undefined ? body.pop_id : body.popId;
      popId = raw == null || String(raw).trim() === '' ? null : validId(raw);
      if (raw != null && String(raw).trim() !== '' && !popId) {
        return res.status(400).json({ success: false, code: 'INVALID_POP_ID', message: 'Invalid parent POP.' });
      }
      await assertPopInTenant(popId, tenantId);
    }

    const customerSelection = parseCustomerIds(body);
    const code = Object.prototype.hasOwnProperty.call(body, 'code') ? cleanText(body.code, 32) : current.code;
    const subZone = (Object.prototype.hasOwnProperty.call(body, 'sub_zone') || Object.prototype.hasOwnProperty.call(body, 'subZone'))
      ? cleanText(body.sub_zone ?? body.subZone, 150) : (current.sub_zone ?? null);
    const fiberBox = (Object.prototype.hasOwnProperty.call(body, 'fiber_box') || Object.prototype.hasOwnProperty.call(body, 'fiberBox'))
      ? cleanText(body.fiber_box ?? body.fiberBox, 150) : (current.fiber_box ?? null);
    const notes = Object.prototype.hasOwnProperty.call(body, 'notes') ? cleanText(body.notes, 500) : current.notes;
    const isActive = Object.prototype.hasOwnProperty.call(body, 'is_active') ? Boolean(body.is_active) : current.is_active;

    const runUpdate = async (client) => {
      const updated = await client.query(
        `UPDATE public.zones
         SET name=$1, pop_id=$2, code=$3, notes=$4, is_active=$5, sub_zone=$6, fiber_box=$7, updated_at=NOW()
         WHERE id=$8 AND tenant_id=$9
         RETURNING id, tenant_id, pop_id, name, code, notes, is_active, sub_zone, fiber_box, created_at, updated_at`,
        [name, popId, code, notes, isActive, subZone, fiberBox, id, tenantId]
      );
      const zone = updated.rows?.[0];
      if (zone && customerSelection.provided) {
        await validateCustomersInTenant(client, customerSelection.ids, tenantId);
        if (customerSelection.ids.length) {
          await client.query(
            `UPDATE public.customers
             SET zone_id = NULL, area_zone = NULL, updated_at = NOW()
             WHERE tenant_id = $1 AND zone_id = $2 AND NOT (id = ANY($3::bigint[]))`,
            [tenantId, id, customerSelection.ids]
          );
          await client.query(
            `UPDATE public.customers
             SET zone_id = $1, area_zone = $2, updated_at = NOW()
             WHERE tenant_id = $3 AND id = ANY($4::bigint[])`,
            [id, zone.name, tenantId, customerSelection.ids]
          );
        } else {
          await client.query(
            `UPDATE public.customers
             SET zone_id = NULL, area_zone = NULL, updated_at = NOW()
             WHERE tenant_id = $1 AND zone_id = $2`,
            [tenantId, id]
          );
        }
      }
      const subZoneNames = parseSubZoneNames(body);
      if (subZoneNames.length) {
        await upsertSubZonesForZone(client, tenantId, zone.id, subZoneNames);
      }
      const subZoneMap = await loadSubZonesByZoneIds(client, tenantId, [zone.id]).catch(() => new Map());
      zone.sub_zones = subZoneMap.get(Number(zone.id)) || [];
      return zone;
    };

    const zone = customerSelection.provided
      ? await db.withTransaction(runUpdate)
      : await runUpdate(db);
    return res.json({ success: true, zone });
  } catch (error) {
    return fail(res, error, 'Update');
  }
}

async function updateStatus(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const id = validId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid zone ID.' });
    const raw = req.body?.is_active ?? req.body?.isActive ?? req.body?.active;
    if (raw === undefined) {
      return res.status(400).json({ success: false, message: 'is_active boolean is required.' });
    }
    const isActive = raw === true || raw === 1 || ['true', '1', 'active'].includes(String(raw).toLowerCase());
    const result = await db.query(
      `UPDATE public.zones SET is_active=$1, updated_at=NOW()
       WHERE id=$2 AND tenant_id=$3
       RETURNING id, tenant_id, pop_id, name, code, notes, is_active, created_at, updated_at`,
      [isActive, id, tenantId]
    );
    if (!result.rows?.length) return res.status(404).json({ success: false, message: 'Zone not found.' });
    return res.json({ success: true, zone: result.rows[0] });
  } catch (error) {
    return fail(res, error, 'Status');
  }
}

async function remove(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const id = validId(req.params.id);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid zone ID.' });

    const existing = await db.query('SELECT id, name, is_active FROM public.zones WHERE id=$1 AND tenant_id=$2 LIMIT 1', [id, tenantId]);
    if (!existing.rows?.length) return res.status(404).json({ success: false, message: 'Zone not found.' });
    const zone = existing.rows[0];

    const countResult = await db.query(
      "SELECT COUNT(*)::int AS n FROM public.customers WHERE zone_id=$1 AND tenant_id=$2 AND LOWER(COALESCE(status, 'active')) NOT IN ('left', 'deleted', 'archived')",
      [id, tenantId]
    );
    const customerCount = Number(countResult.rows?.[0]?.n || 0);
    const archiveRequested = ['1', 'true', 'yes'].includes(String(req.query?.archive ?? req.body?.archive ?? '').toLowerCase());
    const unlinkRequested = ['1', 'true', 'yes'].includes(String(req.query?.unlink ?? req.body?.unlink ?? '').toLowerCase());

    if (customerCount > 0 && !unlinkRequested) {
      if (archiveRequested) {
        const archived = await db.query(
          'UPDATE public.zones SET is_active=FALSE, updated_at=NOW() WHERE id=$1 AND tenant_id=$2 RETURNING id, name, is_active',
          [id, tenantId]
        );
        return res.json({
          success: true,
          archived: true,
          customerCount,
          zone: archived.rows?.[0],
          message: `Zone "${zone.name}" archived (${customerCount} assigned customer(s) preserved).`
        });
      }
      return res.status(409).json({
        success: false,
        code: 'ZONE_IN_USE',
        customerCount,
        message: `Zone "${zone.name}" has ${customerCount} active customer(s). Archive it or unlink customers before deleting.`
      });
    }

    await db.withTransaction(async (client) => {
      await client.query('UPDATE public.customers SET zone_id=NULL, updated_at=NOW() WHERE zone_id=$1 AND tenant_id=$2', [id, tenantId]);
      await client.query('UPDATE public.network_devices SET zone_id=NULL, updated_at=NOW() WHERE zone_id=$1 AND tenant_id=$2', [id, tenantId]);
      await client.query('DELETE FROM public.zones WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
    });
    return res.json({
      success: true,
      unlinked: customerCount > 0,
      customerCount,
      deleted: { id: zone.id, name: zone.name },
      message: customerCount > 0
        ? `Zone "${zone.name}" deleted (${customerCount} customer(s) unlinked).`
        : `Zone "${zone.name}" deleted.`
    });
  } catch (error) {
    return fail(res, error, 'Delete');
  }
}

// Bulk assignment is additive and deliberately does not change POP ownership,
// move customers from another zone/sub-zone, or provision network devices.
async function subZoneAssignmentTarget(client, tenantId, zoneId, subZoneId, lock = false) {
  const result = await client.query(
    `SELECT z.id AS zone_id, z.name AS zone_name, sz.id AS sub_zone_id, sz.name AS sub_zone_name,
            CASE WHEN p.reseller_id IS NULL AND p.name='FAZ Main (Direct)' THEN NULL ELSE z.pop_id END AS pop_id
       FROM public.zones z
       JOIN public.sub_zones sz ON sz.zone_id=z.id AND sz.tenant_id=z.tenant_id
       LEFT JOIN public.pops p ON p.id=z.pop_id AND p.tenant_id=z.tenant_id
      WHERE z.tenant_id=$1 AND z.id=$2 AND sz.id=$3
        AND z.is_active=TRUE AND sz.is_active=TRUE${lock ? ' FOR UPDATE OF z, sz' : ''}`,
    [tenantId, zoneId, subZoneId]
  );
  if (!result.rows?.length) {
    throw Object.assign(new Error('Active zone or sub-zone not found.'), { statusCode: 404, code: 'SUB_ZONE_NOT_FOUND' });
  }
  return result.rows[0];
}

async function eligibleSubZoneCustomers(client, tenantId, target, ids = null) {
  // NULL and the legacy internal Direct POP represent the same ownership.
  // No other POP or reseller assignment may be changed by this action.
  const result = await client.query(
    `SELECT c.id, c.full_name AS name, c.username, c.phone, c.zone_id
       FROM public.customers c
      WHERE c.tenant_id=$1
        AND (c.zone_id=$2 OR c.zone_id IS NULL)
        AND (c.sub_zone_id IS NULL${ids ? ' OR c.sub_zone_id=$4' : ''})
        AND (c.pop_id IS NOT DISTINCT FROM $3::integer
          OR ($3::integer IS NULL AND c.pop_id IN
            (SELECT p.id FROM public.pops p WHERE p.tenant_id=$1 AND p.reseller_id IS NULL AND p.name='FAZ Main (Direct)')))
        AND LOWER(COALESCE(c.status,'active')) NOT IN ('inactive','left','deleted','archived')
        ${ids ? 'AND c.id=ANY($5::bigint[]) ORDER BY c.id FOR UPDATE OF c' : "ORDER BY LOWER(COALESCE(c.full_name,c.username,'')), c.id"}`,
    ids ? [tenantId, target.zone_id, target.pop_id, target.sub_zone_id, ids] : [tenantId, target.zone_id, target.pop_id]
  );
  return result.rows || [];
}

function assignmentIds(body) {
  const raw = body?.customer_ids;
  if (!Array.isArray(raw) || !raw.length || raw.length > 500 ||
      raw.some(id => !['string', 'number'].includes(typeof id) || !/^\d+$/.test(String(id)) || !validId(id))) {
    throw Object.assign(new Error('Select between 1 and 500 valid customer IDs.'), { statusCode: 400, code: 'INVALID_CUSTOMER_IDS' });
  }
  return [...new Set(raw.map(Number))];
}

async function subZoneAssignableCustomers(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const zoneId = validId(req.params.id), subZoneId = validId(req.params.subZoneId);
    if (!zoneId || !subZoneId) return res.status(400).json({ success: false, message: 'Invalid zone or sub-zone ID.' });
    const target = await subZoneAssignmentTarget(db, tenantId, zoneId, subZoneId);
    return res.json({ success: true, customers: await eligibleSubZoneCustomers(db, tenantId, target) });
  } catch (error) {
    return fail(res, error, 'SubZoneAssignableCustomers');
  }
}

async function assignSubZoneCustomers(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const zoneId = validId(req.params.id), subZoneId = validId(req.params.subZoneId);
    if (!zoneId || !subZoneId) return res.status(400).json({ success: false, message: 'Invalid zone or sub-zone ID.' });
    const ids = assignmentIds(req.body);
    const assigned = await db.withTransaction(async client => {
      const target = await subZoneAssignmentTarget(client, tenantId, zoneId, subZoneId, true);
      const eligible = await eligibleSubZoneCustomers(client, tenantId, target, ids);
      if (new Set(eligible.map(c => Number(c.id))).size !== ids.length) {
        throw Object.assign(new Error('Some customers are no longer eligible. Refresh the list and try again. No customers were changed.'), { statusCode: 409, code: 'SUB_ZONE_CUSTOMERS_INELIGIBLE' });
      }
      const result = await client.query(
        `UPDATE public.customers
            SET zone_id=$1, area_zone=$2, sub_zone_id=$3, sub_zone=$4, updated_at=NOW()
          WHERE tenant_id=$5 AND id=ANY($6::bigint[])
          RETURNING id`,
        [target.zone_id, target.zone_name, target.sub_zone_id, target.sub_zone_name, tenantId, ids]
      );
      if (result.rows.length !== ids.length) {
        throw Object.assign(new Error('Assignment changed while saving. Please retry.'), { statusCode: 409, code: 'SUB_ZONE_ASSIGNMENT_CONFLICT' });
      }
      return result.rows.length;
    });
    return res.json({ success: true, assigned_count: assigned });
  } catch (error) {
    return fail(res, error, 'AssignSubZoneCustomers');
  }
}

async function createSubZone(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const zoneId = validId(req.params.id);
    if (!zoneId) return res.status(400).json({ success: false, message: 'Invalid zone ID.' });
    const name = cleanText(req.body?.name, 150);
    if (!name) return res.status(400).json({ success: false, code: 'SUB_ZONE_NAME_REQUIRED', message: 'Sub-zone name is required.' });
    const zCheck = await db.query('SELECT id FROM public.zones WHERE id=$1 AND tenant_id=$2 LIMIT 1', [zoneId, tenantId]);
    if (!zCheck.rows?.length) return res.status(404).json({ success: false, message: 'Zone not found.' });
    const inserted = await db.query(
      `INSERT INTO public.sub_zones (tenant_id, zone_id, name)
       VALUES ($1, $2, $3)
       RETURNING id, zone_id, name, is_active, created_at`,
      [tenantId, zoneId, name]
    );
    return res.status(201).json({ success: true, sub_zone: { ...inserted.rows[0], customer_count: 0 } });
  } catch (error) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, code: 'SUB_ZONE_DUPLICATE', message: 'A sub-zone with this name already exists in this zone.' });
    }
    return fail(res, error, 'CreateSubZone');
  }
}

async function updateSubZone(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const zoneId = validId(req.params.id);
    const subZoneId = validId(req.params.subZoneId);
    if (!zoneId || !subZoneId) return res.status(400).json({ success: false, message: 'Invalid zone or sub-zone ID.' });
    const existing = await db.query(
      'SELECT id, zone_id, name, is_active FROM public.sub_zones WHERE id=$1 AND zone_id=$2 AND tenant_id=$3 LIMIT 1',
      [subZoneId, zoneId, tenantId]
    );
    if (!existing.rows?.length) return res.status(404).json({ success: false, message: 'Sub-zone not found.' });
    const current = existing.rows[0];
    const nextName = Object.prototype.hasOwnProperty.call(req.body || {}, 'name') ? cleanText(req.body.name, 150) : current.name;
    if (!nextName) return res.status(400).json({ success: false, code: 'SUB_ZONE_NAME_REQUIRED', message: 'Sub-zone name is required.' });
    const nextActive = Object.prototype.hasOwnProperty.call(req.body || {}, 'is_active')
      ? Boolean(req.body.is_active)
      : current.is_active;

    const updated = await db.withTransaction(async (client) => {
      const upd = await client.query(
        `UPDATE public.sub_zones SET name=$1, is_active=$2
          WHERE id=$3 AND zone_id=$4 AND tenant_id=$5
          RETURNING id, zone_id, name, is_active, created_at`,
        [nextName, nextActive, subZoneId, zoneId, tenantId]
      );
      if (nextName !== current.name) {
        await client.query(
          'UPDATE public.customers SET sub_zone=$1, updated_at=NOW() WHERE tenant_id=$2 AND sub_zone_id=$3',
          [nextName, tenantId, subZoneId]
        );
      }
      return upd.rows[0];
    });
    return res.json({ success: true, sub_zone: updated });
  } catch (error) {
    if (error?.code === '23505') {
      return res.status(409).json({ success: false, code: 'SUB_ZONE_DUPLICATE', message: 'A sub-zone with this name already exists in this zone.' });
    }
    return fail(res, error, 'UpdateSubZone');
  }
}

async function removeSubZone(req, res) {
  try {
    const tenantId = requireTenantId(req);
    const zoneId = validId(req.params.id);
    const subZoneId = validId(req.params.subZoneId);
    if (!zoneId || !subZoneId) return res.status(400).json({ success: false, message: 'Invalid zone or sub-zone ID.' });
    const existing = await db.query(
      'SELECT id, name FROM public.sub_zones WHERE id=$1 AND zone_id=$2 AND tenant_id=$3 LIMIT 1',
      [subZoneId, zoneId, tenantId]
    );
    if (!existing.rows?.length) return res.status(404).json({ success: false, message: 'Sub-zone not found.' });
    await db.withTransaction(async (client) => {
      await client.query('UPDATE public.customers SET sub_zone_id=NULL, updated_at=NOW() WHERE sub_zone_id=$1 AND tenant_id=$2', [subZoneId, tenantId]);
      await client.query('DELETE FROM public.sub_zones WHERE id=$1 AND zone_id=$2 AND tenant_id=$3', [subZoneId, zoneId, tenantId]);
    });
    return res.json({ success: true, deleted: existing.rows[0] });
  } catch (error) {
    return fail(res, error, 'DeleteSubZone');
  }
}

module.exports = {
  list,
  assignableCustomers,
  create,
  update,
  updateStatus,
  remove,
  subZoneAssignableCustomers,
  assignSubZoneCustomers,
  createSubZone,
  updateSubZone,
  removeSubZone,
  loadSubZonesByZoneIds
};
