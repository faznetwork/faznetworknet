'use strict';

// Compact, read-only Customer 360 preview. No router/OLT calls, outage
// evaluation, ledger reads or cross-tenant incident/ticket enumeration.
const { normalizeMac } = require('../lib/network/macMatcher');
const { positiveId } = require('../utils/customerIdentity');
const { getEffectiveFupConfig } = require('./fupService');

async function loadOverview(query, customer, packages, {tenantId, staffId, staffOnly}) {
  const cid = positiveId(customer.id);
  if (!cid || !positiveId(tenantId) || Number(customer.tenant_id) !== tenantId) {
    throw Object.assign(new Error('Valid customer tenant context required.'), {statusCode:403});
  }
  const device = positiveId(customer.onu_rx_power_source_device_id);
  const mac = normalizeMac(customer.onu_mac);
  const serial = String(customer.onu_serial || '').trim();
  const inventory = async () => {
    if (!device || (!mac && !serial)) return {optical:{mappingVerified:false}, incidents:[]};
    const {rows} = await query(
      `SELECT onu_mac::text AS mac, onu_serial AS serial, pon_port, splitter_label, rx_power_dbm,
              optical_observed_at, observed_at
         FROM olt_onu_inventory WHERE tenant_id=$1 AND olt_device_id=$2
           AND (($3::macaddr IS NOT NULL AND onu_mac=$3::macaddr) OR ($4::text<>'' AND LOWER(onu_serial)=LOWER($4))) LIMIT 2`,
      [tenantId, device, mac || null, serial]
    );
    const row = rows.length === 1 ? rows[0] : null;
    if (!row || (mac && row.mac && normalizeMac(row.mac) !== mac) ||
        (serial && row.serial && String(row.serial).toLowerCase() !== serial.toLowerCase())) {
      return {optical:{mappingVerified:false}, incidents:[]};
    }
    const observedAt = row.optical_observed_at || row.observed_at || null;
    const {rows:incidents} = await query(
      `SELECT e.id,e.status,e.scope_type,e.scope_key,e.created_at AS detected_at,e.resolved_at,d.name AS olt_name
         FROM olt_outage_events e JOIN network_devices d ON d.id=e.olt_device_id AND d.tenant_id=e.tenant_id
        WHERE e.tenant_id=$1 AND e.olt_device_id=$2
          AND ((e.scope_type='pon' AND e.scope_key=TRIM($3::text))
            OR (e.scope_type='splitter' AND e.scope_key=TRIM($4::text)))
          AND (e.status='active' OR (e.status='resolved' AND e.resolved_at>=NOW()-INTERVAL '7 days'))
        ORDER BY CASE WHEN e.status='active' THEN 0 ELSE 1 END,e.created_at DESC LIMIT 5`,
      [tenantId,device,row.pon_port || null,row.splitter_label || null]
    );
    return {optical:{mappingVerified:true,ponPort:row.pon_port,rxPowerDbm:row.rx_power_dbm,observedAt},incidents};
  };
  // Staff visibility matches the existing support desk assignment rule.
  const complaints = staffOnly && !positiveId(staffId) ? Promise.resolve({rows:[{count:0}]}) :
    query(`SELECT COUNT(*)::int AS count FROM support_tickets WHERE tenant_id=$1 AND customer_id=$2
      AND category='customer' AND status IN ('open','in_progress') AND ($3::bigint IS NULL OR assigned_to_user_id=$3)`,[tenantId,cid,staffOnly?staffId:null]);
  const [links,tickets,audit] = await Promise.all([
    inventory(),complaints,
    query('SELECT action,admin_id,created_at FROM audit_logs WHERE tenant_id=$1 AND customer_id=$2 ORDER BY created_at DESC LIMIT 3',[tenantId,cid])
  ]);
  const pkg = packages.find(p=>String(p.profilename||p.profile_name||'').toLowerCase()===String(customer.profile||'').toLowerCase()) ||
    packages.find(p=>String(p.name||p.plan_name||'').toLowerCase()===String(customer.package_name||'').toLowerCase());
  const cfg = getEffectiveFupConfig(customer,pkg);
  return {...links,openComplaints:Number(tickets.rows[0]?.count || 0),recentActivity:audit.rows,
    fup:{enabled:cfg.enabled,exempt:cfg.exempt,throttled:customer.fup_throttled===true,
      capBytes:cfg.capBytes||null,usedBytes:String(customer.fup_cycle_bytes||0),cycleStart:customer.fup_cycle_start||null}};
}
module.exports = {loadOverview};
