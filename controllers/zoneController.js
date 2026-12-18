'use strict';

const db = require('../db');
const tenantContext = require('../services/tenantContext');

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
    const popId = popIdParam != null && String(popIdParam).trim() !== '' ? validId(popIdParam) : null;
    if (popIdParam != null && String(popIdParam).trim() !== '' && !popId) {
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
    if (popId) {
      params.push(popId);
      where.push(`z.pop_id=$${params.length}`);
    }
    if (activeOnly) {
      where.push('z.is_active=TRUE');
    }

    const result = await db.query(
      `SELECT
         z.id, z.tenant_id, z.pop_id, z.name, z.code, z.notes, z.is_active,
         z.created_at, z.updated_at,
         p.name AS pop_name,
         COALESCE(NULLIF(to_jsonb(p)->>'pop_type',''), CASE WHEN p.reseller_id IS NOT NULL THEN 'reseller' ELSE 'own' END) AS pop_type,
         COUNT(DISTINCT c.id)::int AS customer_count
       FROM public.zones z
       LEFT JOIN public.pops p ON p.id=z.pop_id AND p.tenant_id=z.tenant_id
       LEFT JOIN public.customers c ON c.zone_id=z.id AND c.tenant_id=z.tenant_id
       WHERE ${where.join(' AND ')}
       GROUP BY z.id, p.id
       ORDER BY z.is_active DESC, LOWER(z.name) ASC, z.id ASC`,
      params
    );
    return res.json({ success: true, zones: result.rows || [] });
  } catch (error) {
    return fail(res, error, 'List');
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
    const code = cleanText(body.code, 32);
    const notes = cleanText(body.notes, 500);
    const isActive = body.is_active === undefined ? true : Boolean(body.is_active);

    const inserted = await db.query(
      `INSERT INTO public.zones (tenant_id, pop_id, name, code, notes, is_active)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, tenant_id, pop_id, name, code, notes, is_active, created_at, updated_at`,
      [tenantId, popId, name, code, notes, isActive]
    );
    const zone = inserted.rows?.[0];
    if (zone && zone.pop_id) {
      const pop = await db.query('SELECT name FROM public.pops WHERE id=$1 AND tenant_id=$2 LIMIT 1', [zone.pop_id, tenantId]);
      zone.pop_name = pop.rows?.[0]?.name || null;
    }
    return res.status(201).json({ success: true, zone: { ...zone, customer_count: 0 } });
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

    const code = Object.prototype.hasOwnProperty.call(body, 'code') ? cleanText(body.code, 32) : current.code;
    const notes = Object.prototype.hasOwnProperty.call(body, 'notes') ? cleanText(body.notes, 500) : current.notes;
    const isActive = Object.prototype.hasOwnProperty.call(body, 'is_active') ? Boolean(body.is_active) : current.is_active;

    const updated = await db.query(
      `UPDATE public.zones
       SET name=$1, pop_id=$2, code=$3, notes=$4, is_active=$5, updated_at=NOW()
       WHERE id=$6 AND tenant_id=$7
       RETURNING id, tenant_id, pop_id, name, code, notes, is_active, created_at, updated_at`,
      [name, popId, code, notes, isActive, id, tenantId]
    );
    return res.json({ success: true, zone: updated.rows?.[0] });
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
      'SELECT COUNT(*)::int AS n FROM public.customers WHERE zone_id=$1 AND tenant_id=$2',
      [id, tenantId]
    );
    const customerCount = Number(countResult.rows?.[0]?.n || 0);
    const archiveRequested = ['1', 'true', 'yes'].includes(String(req.query?.archive ?? req.body?.archive ?? '').toLowerCase());

    if (customerCount > 0) {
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
        message: `Zone "${zone.name}" has ${customerCount} assigned customer(s) and cannot be hard-deleted. Archive it instead.`
      });
    }

    await db.query('DELETE FROM public.zones WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
    return res.json({
      success: true,
      deleted: { id: zone.id, name: zone.name },
      message: `Zone "${zone.name}" deleted.`
    });
  } catch (error) {
    return fail(res, error, 'Delete');
  }
}

module.exports = { list, create, update, updateStatus, remove };
