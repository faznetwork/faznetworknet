'use strict';
// New Connection Request leads: validation + storage for the public
// /new-connection form. Package choice is always validated against the
// real packages rows passed in by the caller - never invented here.
const { normalizePhone, isValidBdWhatsAppPhone } = require('./notificationDispatcher');

const STATUSES = ['pending', 'contacted', 'installed', 'cancelled'];

function clean(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

function findPackage(packages, raw) {
  const list = Array.isArray(packages) ? packages : [];
  const wanted = String(raw ?? '').trim();
  if (!wanted) return null;
  if (/^\d+$/.test(wanted)) {
    const byId = list.find((pkg) => String(pkg.id) === wanted);
    if (byId) return byId;
  }
  const lowered = wanted.toLowerCase();
  return list.find((pkg) => String(pkg.plan_name || pkg.profile_name || '').trim().toLowerCase() === lowered) || null;
}

function validateConnectionRequest(input, packages) {
  const errors = [];
  const name = clean(input && input.name, 150);
  const address = clean(input && input.address, 1000);
  const area = clean(input && input.area, 150);
  const phone = normalizePhone(input && input.phone);
  if (!name) errors.push({ field: 'name', message: 'Name is required.' });
  if (!input || !String(input.phone ?? '').trim()) {
    errors.push({ field: 'phone', message: 'Phone number is required.' });
  } else if (!isValidBdWhatsAppPhone(phone)) {
    errors.push({ field: 'phone', message: 'Enter a valid Bangladesh mobile number (e.g. 01712345678).' });
  }
  if (!address) errors.push({ field: 'address', message: 'Address is required.' });
  if (!area) errors.push({ field: 'area', message: 'Area / Zone is required.' });
  const division = clean(input && input.division, 100) || null;
  const district = clean(input && input.district, 100) || null;
  const upazila = clean(input && input.upazila, 100) || null;
  const unionName = clean(input && (input.union_name || input.union), 100) || null;
  const latRaw = input && input.latitude; const lngRaw = input && input.longitude;
  const latitude = latRaw === '' || latRaw == null ? null : Number(latRaw);
  const longitude = lngRaw === '' || lngRaw == null ? null : Number(lngRaw);
  if (latitude != null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90))
    errors.push({ field: 'latitude', message: 'Invalid map pin latitude.' });
  if (longitude != null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180))
    errors.push({ field: 'longitude', message: 'Invalid map pin longitude.' });
  const zoneRaw = input && (input.zone_id ?? input.zoneId);
  const zoneId = zoneRaw == null || String(zoneRaw).trim() === '' ? null : (Number.isSafeInteger(Number(zoneRaw)) && Number(zoneRaw) > 0 ? Number(zoneRaw) : null);
  const pkg = findPackage(packages, input && input.package);
  if (!pkg) errors.push({ field: 'package', message: 'Choose a package from the list.' });
  if (errors.length) return { ok: false, errors, value: null };
  return {
    ok: true,
    errors: [],
    value: {
      name,
      phone,
      address,
      area,
      zone_id: zoneId,
      package_id: pkg.id,
      package_name: String(pkg.plan_name || pkg.profile_name || '').trim(),
      package_speed: pkg.rate_limit == null ? null : String(pkg.rate_limit).trim(),
      package_price: pkg.price == null ? null : Number(pkg.price),
      division, district, upazila, union_name: unionName, latitude, longitude,
    },
  };
}

function validationError(errors) {
  const error = new Error((errors && errors[0] && errors[0].message) || 'Connection request validation failed.');
  error.statusCode = 400;
  error.validationErrors = errors;
  return error;
}

async function createConnectionRequest(database, input, packages, tenantId) {
  const checked = validateConnectionRequest(input, packages);
  if (!checked.ok) throw validationError(checked.errors);
  const v = checked.value;
  const { normalizeReferralCode } = require('./referralService');
  const referralCodeUsed = normalizeReferralCode(input && (input.referral_code || input.referralCode || input.ref));
  const result = await database.query(
    'INSERT INTO connection_requests(tenant_id,name,phone,address,area,package_id,package_name,package_speed,package_price,status,referral_code_used,division,district,upazila,union_name,latitude,longitude,zone_id) ' +
    'VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *',
    [Number(tenantId), v.name, v.phone, v.address, v.area, v.package_id, v.package_name, v.package_speed, v.package_price, 'pending', referralCodeUsed, v.division, v.district, v.upazila, v.union_name, v.latitude, v.longitude, v.zone_id]
  );
  return result.rows[0];
}

async function listConnectionRequests(database, status, tenantId, zoneId = null) {
  const filter = String(status || 'all').toLowerCase();
  if (filter !== 'all' && !STATUSES.includes(filter)) {
    throw validationError([{ field: 'status', message: 'Unknown status filter.' }]);
  }
  const parsedZone = zoneId != null && String(zoneId).trim() !== '' && Number.isSafeInteger(Number(zoneId)) && Number(zoneId) > 0 ? Number(zoneId) : null;
  const params = [];
  const where = [];
  if (Number.isSafeInteger(Number(tenantId)) && Number(tenantId) > 0) {
    params.push(Number(tenantId));
    where.push('tenant_id=$' + params.length);
  }
  if (filter !== 'all') {
    params.push(filter);
    where.push('status=$' + params.length);
  }
  if (parsedZone) {
    params.push(parsedZone);
    where.push('zone_id=$' + params.length);
  }
  const result = await database.query(
    'SELECT * FROM connection_requests' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY created_at DESC LIMIT 500',
    params
  );
  return result.rows;
}

async function getConnectionRequest(database, id) {
  const result = await database.query(
    'SELECT * FROM connection_requests WHERE id=$1 LIMIT 1',
    [Number(id)]
  );
  return result.rows[0] || null;
}

async function updateConnectionRequest(database, id, patch) {
  const updates = {};
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'status')) {
    const status = String(patch.status || '').toLowerCase();
    if (!STATUSES.includes(status)) {
      throw validationError([{ field: 'status', message: 'Status must be pending, contacted, installed or cancelled.' }]);
    }
    updates.status = status;
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'notes')) {
    updates.notes = clean(patch.notes, 2000);
  }
  if (!Object.keys(updates).length) {
    throw validationError([{ field: 'patch', message: 'Nothing to update.' }]);
  }
  const sets = [];
  const values = [];
  if (updates.status !== undefined) { values.push(updates.status); sets.push('status=$' + values.length); }
  if (updates.notes !== undefined) { values.push(updates.notes); sets.push('notes=$' + values.length); }
  values.push(Number(id));
  const result = await database.query(
    'UPDATE connection_requests SET ' + sets.join(', ') + ', updated_at=NOW() WHERE id=$' + values.length + ' RETURNING *',
    values
  );
  return result.rows[0] || null;
}

module.exports = {
  STATUSES,
  clean,
  findPackage,
  validateConnectionRequest,
  createConnectionRequest,
  listConnectionRequests,
  getConnectionRequest,
  updateConnectionRequest,
};
