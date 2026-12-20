'use strict';

// Numeric path keys prefer the database ID. Explicit username inputs use
// username-only queries (including numeric PPPoE usernames).
function positiveId(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value);
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

function requestTenantId(req) {
  const { getTenantStore } = require('../services/tenantContext');
  const store = getTenantStore();
  const supplied = [req?.tenantId, req?.tenant?.id, req?.session?.tenantId, req?.session?.auth?.tenantId, store?.tenantId]
    .filter(value => value != null).map(positiveId);
  if (store?.unscoped || !supplied[0] || supplied.some(id => id !== supplied[0])) {
    throw Object.assign(new Error('Tenant context is required and must be valid.'), { statusCode: 400, status: 400 });
  }
  return supplied[0];
}
module.exports = { positiveId, requestTenantId };
