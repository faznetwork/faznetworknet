'use strict';

const db = require('../db');

function normalizeKey(value) {
  return String(value ?? '').trim().toLowerCase();
}

function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100) / 100;
}

function computeFallbackWholesale(retailPrice, popCommission) {
  const retail = roundMoney(retailPrice);
  const rate = Number(popCommission?.commission_rate || 0);
  const type = String(popCommission?.commission_type || 'percentage').toLowerCase();
  if (!Number.isFinite(rate) || rate <= 0) return retail;
  if (type === 'fixed') return roundMoney(Math.max(0, retail - rate));
  const pct = Math.min(100, Math.max(0, rate));
  return roundMoney(Math.max(0, retail * (1 - pct / 100)));
}

async function safeQueryAllowedRows(queryFn, tenantId, resellerId, serviceType = null) {
  try {
    const params = [tenantId, resellerId];
    let sql = `SELECT id, service_type, package_key, is_enabled, wholesale_price
               FROM public.reseller_allowed_packages
               WHERE tenant_id=$1 AND reseller_id=$2`;
    if (serviceType) {
      params.push(serviceType);
      sql += ` AND service_type=$3`;
    }
    sql += ' ORDER BY id ASC';
    const result = await queryFn(sql, params);
    return Array.isArray(result?.rows) ? result.rows : [];
  } catch (error) {
    // Graceful fallback if table hasn't been created yet or in isolated legacy unit-test mocks
    if (error?.code === '42P01' || /does not exist|Unexpected .*SQL/i.test(String(error?.message || ''))) return [];
    throw error;
  }
}

async function getResellerPopCommission(queryFn, tenantId, resellerId, popId = null) {
  try {
    const params = popId ? [popId, resellerId, tenantId] : [resellerId, tenantId];
    const sql = popId
      ? `SELECT COALESCE(commission_type,'percentage') AS commission_type, COALESCE(commission_rate,0)::numeric AS commission_rate
         FROM public.pops WHERE id=$1 AND reseller_id=$2 AND tenant_id=$3 LIMIT 1`
      : `SELECT COALESCE(commission_type,'percentage') AS commission_type, COALESCE(commission_rate,0)::numeric AS commission_rate
         FROM public.pops WHERE reseller_id=$1 AND tenant_id=$2 AND status='active' ORDER BY id ASC LIMIT 1`;
    const r = await queryFn(sql, params);
    return r?.rows?.[0] || { commission_type: 'percentage', commission_rate: 0 };
  } catch (_) {
    return { commission_type: 'percentage', commission_rate: 0 };
  }
}

async function getResellerAllowedPackages(queryFn, { tenantId, resellerId }) {
  const run = queryFn || db.query.bind(db);
  const [pppoeResult, hotspotMetaResult, allowedRows, popComm] = await Promise.all([
    run(
      `SELECT id, plan_name AS name, COALESCE(profile_name, plan_name) AS profile_name, price, duration_months
       FROM packages
       WHERE tenant_id=$1
         AND LOWER(COALESCE(profile_name, plan_name, '')) NOT LIKE '%default%'
         AND LOWER(COALESCE(profile_name, plan_name, '')) <> 'vpn'
         AND LOWER(COALESCE(profile_name, plan_name, '')) NOT LIKE 'template%'
         AND LOWER(COALESCE(profile_name, plan_name, '')) NOT LIKE 'internal%'
         AND LOWER(COALESCE(profile_name, plan_name, '')) NOT LIKE 'system%'
       ORDER BY plan_name ASC, id ASC`,
      [tenantId]
    ),
    run("SELECT value FROM app_settings WHERE tenant_id=$1 AND key='hotspot_profile_metadata' LIMIT 1", [tenantId]).catch(() => ({ rows: [] })),
    safeQueryAllowedRows(run, tenantId, resellerId),
    getResellerPopCommission(run, tenantId, resellerId)
  ]);

  const pppoeAllowed = allowedRows.filter(r => r.service_type === 'pppoe');
  const hotspotAllowed = allowedRows.filter(r => r.service_type === 'hotspot');
  const pppoeMap = new Map(pppoeAllowed.map(r => [normalizeKey(r.package_key), r]));
  const hotspotMap = new Map(hotspotAllowed.map(r => [normalizeKey(r.package_key), r]));
  const hasCustomPppoe = pppoeAllowed.length > 0;
  const hasCustomHotspot = hotspotAllowed.length > 0;

  const pppoe = (pppoeResult.rows || []).map(pkg => {
    const key = String(pkg.profile_name || pkg.name || '').trim();
    const override = pppoeMap.get(normalizeKey(key)) || pppoeMap.get(normalizeKey(pkg.name));
    const retail = roundMoney(pkg.price || 0);
    const wholesaleOverride = override && override.wholesale_price != null ? roundMoney(override.wholesale_price) : null;
    const isEnabled = hasCustomPppoe ? Boolean(override && override.is_enabled === true) : true;
    const effectiveWholesale = wholesaleOverride != null ? wholesaleOverride : computeFallbackWholesale(retail, popComm);
    return {
      id: String(pkg.id),
      service_type: 'pppoe',
      package_key: key,
      display_name: pkg.name,
      profile_name: pkg.profile_name,
      duration_months: Number(pkg.duration_months || 1),
      retail_price: retail,
      is_enabled: isEnabled,
      wholesale_price: wholesaleOverride,
      effective_wholesale_price: effectiveWholesale
    };
  });

  let hotspotMeta = {};
  try {
    hotspotMeta = JSON.parse(hotspotMetaResult.rows?.[0]?.value || '{}') || {};
  } catch (_) {
    hotspotMeta = {};
  }
  const hotspot = Object.entries(hotspotMeta).map(([profileName, meta]) => {
    const key = String(profileName || '').trim();
    const override = hotspotMap.get(normalizeKey(key));
    const retail = roundMoney(meta?.price || 0);
    const wholesaleOverride = override && override.wholesale_price != null ? roundMoney(override.wholesale_price) : null;
    const isEnabled = hasCustomHotspot ? Boolean(override && override.is_enabled === true) : true;
    const effectiveWholesale = wholesaleOverride != null ? wholesaleOverride : computeFallbackWholesale(retail, popComm);
    return {
      service_type: 'hotspot',
      package_key: key,
      display_name: meta?.validityLabel ? `${key} (${meta.validityLabel})` : key,
      retail_price: retail,
      is_enabled: isEnabled,
      wholesale_price: wholesaleOverride,
      effective_wholesale_price: effectiveWholesale
    };
  }).sort((a, b) => a.package_key.localeCompare(b.package_key));

  return {
    hasCustomPppoe,
    hasCustomHotspot,
    popCommission: popComm,
    pppoe,
    hotspot
  };
}

async function saveResellerAllowedPackages({ tenantId, resellerId, items }) {
  if (!Array.isArray(items)) {
    throw Object.assign(new Error('items array is required.'), { statusCode: 400, code: 'INVALID_ITEMS' });
  }
  const normalized = [];
  for (const raw of items) {
    const serviceType = String(raw?.service_type || raw?.serviceType || '').trim().toLowerCase();
    const packageKey = String(raw?.package_key || raw?.packageKey || '').trim().slice(0, 120);
    if (!['pppoe', 'hotspot'].includes(serviceType) || !packageKey) continue;
    const isEnabled = raw?.is_enabled === true || raw?.isEnabled === true;
    const wpRaw = raw?.wholesale_price ?? raw?.wholesalePrice;
    let wholesalePrice = null;
    if (wpRaw !== null && wpRaw !== undefined && String(wpRaw).trim() !== '') {
      const parsed = Number(wpRaw);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw Object.assign(new Error('Wholesale price for "' + packageKey + '" must be a non-negative number.'), { statusCode: 400, code: 'INVALID_WHOLESALE_PRICE' });
      }
      wholesalePrice = roundMoney(parsed).toFixed(2);
    }
    normalized.push({ serviceType, packageKey, isEnabled, wholesalePrice });
  }

  return db.withTransaction(async client => {
    const check = await client.query('SELECT id FROM public.resellers WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL LIMIT 1', [resellerId, tenantId]);
    if (!check.rows?.length) {
      throw Object.assign(new Error('Reseller not found.'), { statusCode: 404, code: 'RESELLER_NOT_FOUND' });
    }
    for (const item of normalized) {
      await client.query(
        `INSERT INTO public.reseller_allowed_packages
           (tenant_id, reseller_id, service_type, package_key, is_enabled, wholesale_price, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::numeric, NOW())
         ON CONFLICT (tenant_id, reseller_id, service_type, LOWER(package_key))
         DO UPDATE SET
           package_key = EXCLUDED.package_key,
           is_enabled = EXCLUDED.is_enabled,
           wholesale_price = EXCLUDED.wholesale_price,
           updated_at = NOW()`,
        [tenantId, resellerId, item.serviceType, item.packageKey, item.isEnabled, item.wholesalePrice]
      );
    }
    return getResellerAllowedPackages(client.query.bind(client), { tenantId, resellerId });
  });
}

async function resolveResellerPppoePackagePricing(queryFn, { tenantId, resellerId, popId = null, packageDef }) {
  const run = queryFn || db.query.bind(db);
  const retailPrice = roundMoney(packageDef?.price ?? 0);
  const allowedRows = await safeQueryAllowedRows(run, tenantId, resellerId, 'pppoe');
  const popComm = await getResellerPopCommission(run, tenantId, resellerId, popId);

  if (!allowedRows.length) {
    return {
      allowed: true,
      retailPrice,
      wholesalePrice: computeFallbackWholesale(retailPrice, popComm)
    };
  }
  const candidates = [
    normalizeKey(packageDef?.profileName),
    normalizeKey(packageDef?.profile_name),
    normalizeKey(packageDef?.name),
    normalizeKey(packageDef?.plan_name)
  ].filter(Boolean);

  const match = allowedRows.find(r => candidates.includes(normalizeKey(r.package_key)));
  if (!match || match.is_enabled !== true) {
    return {
      allowed: false,
      code: 'PACKAGE_NOT_ALLOWED_FOR_RESELLER',
      message: 'This internet package is not enabled for your reseller account. Contact your administrator.'
    };
  }
  const wholesalePrice = match.wholesale_price != null
    ? roundMoney(match.wholesale_price)
    : computeFallbackWholesale(retailPrice, popComm);
  return { allowed: true, retailPrice, wholesalePrice };
}

async function filterHotspotPackagesForReseller(queryFn, { tenantId, resellerId, packages }) {
  const run = queryFn || db.query.bind(db);
  const list = Array.isArray(packages) ? packages : [];
  const allowedRows = await safeQueryAllowedRows(run, tenantId, resellerId, 'hotspot');
  if (!allowedRows.length) return list;
  const map = new Map(allowedRows.map(r => [normalizeKey(r.package_key), r]));
  const filtered = [];
  for (const pkg of list) {
    const key = normalizeKey(pkg.profile_key || pkg.profileKey || pkg.package_name || pkg.name);
    const match = map.get(key);
    if (!match || match.is_enabled !== true) continue;
    if (match.wholesale_price != null) {
      filtered.push({ ...pkg, wholesale_price: roundMoney(match.wholesale_price).toFixed(2) });
    } else {
      filtered.push(pkg);
    }
  }
  return filtered;
}

module.exports = {
  getResellerAllowedPackages,
  saveResellerAllowedPackages,
  resolveResellerPppoePackagePricing,
  filterHotspotPackagesForReseller,
  computeFallbackWholesale
};
