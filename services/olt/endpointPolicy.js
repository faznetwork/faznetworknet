'use strict';

const { isIP } = require('node:net');
const vpn = require('../routerEndpointPolicy');
const { webuiTarget } = require('./vsolWebui');

function target(overrides = {}) {
  const web = webuiTarget({ oidOverrides: overrides });
  if (['webuiUrl','webUiUrl','web_ui_url','webuiHost'].some(k => overrides?.[k]) && !web) {
    vpn.invalid('Invalid OLT Web UI destination.');
  }
  return web;
}

function identity(row) {
  return JSON.stringify([
    row.managementIp || null, row.managementPort || null, row.managementUsername || null,
    row.connectionMode || 'direct', row.protocol || 'snmp', row.snmpVersion || 'v2c',
    row.snmpPort || null, target(row.oidOverrides)
  ]);
}

async function checkHost(host, tenantId, db, legacy) {
  if (!host) return;
  if (!isIP(host) || /^::ffff:/i.test(host)) vpn.invalid('Use a canonical OLT management IP.');
  if (legacy && tenantId === 1 && host === '10.200.11.2') return;
  await vpn.binding(host, tenantId, db);
}

async function verify(row, db, previous, tenantWebuiUrl = '') {
  const tenantId = Number(row.tenantId);
  if (!Number.isSafeInteger(tenantId) || tenantId < 1 ||
      (previous && Number(previous.tenantId) !== tenantId)) vpn.invalid('Invalid OLT tenant.', 403);
  const legacy = previous?.managementIp === row.managementIp &&
    (previous?.managementPort ?? null) === (row.managementPort ?? null) &&
    (previous?.snmpPort ?? null) === (row.snmpPort ?? null) &&
    previous?.connectionMode === row.connectionMode && previous?.protocol === row.protocol;
  await checkHost(row.managementIp, tenantId, db, legacy);
  const web = target(row.oidOverrides) || webuiTarget({}, { tenantWebuiUrl });
  if (web) {
    const old = previous && target(previous.oidOverrides);
    if (isIP(web.host)) {
      await checkHost(web.host, tenantId, db, legacy && old?.host === web.host &&
        old.port === web.port && old.scheme === web.scheme);
    } else if (web.host.includes(':')) vpn.invalid('Use a canonical Web UI host.');
  }
}

function requireCredentials(row, previous, body) {
  if (identity(row) === identity(previous)) return;
  const supplied = key => typeof body[key] === 'string' && !!body[key].trim();
  if ((previous.hasManagementPassword && !supplied('managementPassword')) ||
      (previous.hasSnmpCommunity && !supplied('snmpCommunity')) ||
      (!supplied('managementPassword') && !supplied('snmpCommunity'))) {
    vpn.invalid('Re-enter credentials for the changed OLT connection.');
  }
}

// Serialize create/edit conflict checks for each tenant, including concurrent
// requests on other app processes. The mutation must use this same client.
async function save(db, row, previous, write) {
  return db.withTransaction(async client => {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['olt-inventory:' + row.tenantId]);
    const duplicate = await client.query(
      `SELECT id FROM network_devices WHERE tenant_id=$1 AND device_type='olt'
       AND ($2::bigint IS NULL OR id<>$2) AND (lower(trim(name))=lower($3)
       OR ($4::inet IS NOT NULL AND management_ip=$4::inet
           AND COALESCE(snmp_port,management_port,161)=$5)) LIMIT 1`,
      [row.tenantId, previous?.id ?? null, row.name, row.managementIp || null,
       row.snmpPort || row.managementPort || 161]);
    if (duplicate.rows.length) vpn.invalid('OLT name or endpoint already registered.', 409);
    await verify(row, client, previous);
    return write(client);
  });
}

module.exports = { verify, requireCredentials, save };
