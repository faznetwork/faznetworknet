'use strict';
const { isIPv4 } = require('node:net');
const dns = require('node:dns/promises');
const tenantContext = require('./tenantContext');

function invalid(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode, errorCode: statusCode === 403 ? 'VPN_ENDPOINT_FORBIDDEN' : 'VALIDATION_ERROR' });
}
function tenant(req) {
  const id = tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
  if (!id) invalid('Tenant context required',403);
  return id;
}
function timeout(value = 30000) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 500 || n > 30000) invalid('Timeout must be between 500 and 30000 ms.');
  return n;
}
function transport(value, port) {
  if (value === undefined || value === null) return Number(port) === 8729;
  if (typeof value !== 'boolean') invalid('API SSL must be a boolean.');
  return value;
}
function sameEndpoint(row, input) {
  return row.host.toLowerCase() === input.host.toLowerCase() && Number(row.api_port) === Number(input.api_port)
    && row.username === input.username && transport(row.use_ssl,row.api_port) === input.use_ssl;
}
const managed = host => /^10\.(190|200)\./.test(host);
const deny = () => invalid('VPN endpoint is not assigned to this tenant.',403);

// Pin DNS to a single non-managed IPv4 destination for the connection.
// A managed endpoint must be entered as its canonical, tenant-checked IP.
async function dialHost(host, lookup = dns.lookup) {
  if (isIPv4(host)) return host;
  const {address} = await lookup(host,{family:4});
  if (!isIPv4(address) || managed(address)) deny();
  return address;
}

async function binding(host, tenantId, db, lock = false) {
  if (!managed(host)) return null;
  const tid = tenantContext.parseValidTenantId(tenantId);
  if (!tid || !isIPv4(host)) deny();
  if (host === '10.190.0.11') {
    if (tid !== 1) deny();
    return null;
  }
  const result = await db.query(
    "SELECT id FROM vpn_clients WHERE tenant_id=$1 AND provider='linux_hybrid' " +
    "AND (static_ip=$2 OR host(virtual_olt_ip)=$2) AND NOT delete_pending " +
    "AND status IN ('provisioned','online','offline') AND (NOT auto_suspend OR expires_at>NOW())" +
    (lock ? ' FOR SHARE' : ''), [tid,host]);
  if (result.rows.length !== 1) deny();
  return String(result.rows[0].id);
}
async function verifySaved(row, tenantId, db) {
  if (!row?.host || !managed(row.host)) return;
  const assigned = await binding(row.host,tenantId,db);
  if (assigned !== (row.vpn_client_id == null ? null : String(row.vpn_client_id))) deny();
}
module.exports = { verifySaved, tenant, timeout, transport, sameEndpoint, binding, dialHost, managed, invalid };
