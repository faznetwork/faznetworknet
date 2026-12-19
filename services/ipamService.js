"use strict";
// Area #4 IPAM registry: pure CIDR math (testable) + tenant-scoped DB ops.
// Overlap is enforced in SQL with PostgreSQL inet && (partial/nested), and
// mirrored in JS so the free-finder and unit tests share one definition.
const db = require("../db");

function ipv4ToNumber(value) {
  const parts = String(value || "").trim().split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) return null;
  return parts.reduce((n, p) => n * 256 + Number(p), 0);
}
function ipv4Text(n) {
  if (!Number.isInteger(n) || n < 0 || n > 4294967295) return "";
  return [24, 16, 8, 0].map((s) => (n >>> s) & 255).join(".");
}
// Parse "a.b.c.d/prefix" -> {network, broadcast, prefix, size, cidr} or null.
// Host bits are masked off (10.0.0.5/24 -> 10.0.0.0/24).
function parseCidr(value) {
  const m = String(value || "").trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!m) return null;
  const ip = ipv4ToNumber(m[1]);
  const prefix = Number(m[2]);
  if (ip === null || prefix < 0 || prefix > 32) return null;
  const size = Math.pow(2, 32 - prefix);
  const network = Math.floor(ip / size) * size;
  return { network, broadcast: network + size - 1, prefix, size, cidr: ipv4Text(network) + "/" + prefix };
}
function cidrsOverlap(a, b) {
  const x = typeof a === "string" ? parseCidr(a) : a;
  const y = typeof b === "string" ? parseCidr(b) : b;
  if (!x || !y) return false;
  return x.network <= y.broadcast && y.network <= x.broadcast;
}
// Find free child subnets of `prefix` inside `parentCidr` avoiding `usedCidrs`.
// Returns up to `limit` CIDR strings, aligned to the child size.
function findFreeSubnets(parentCidr, usedCidrs = [], prefix = 26, limit = 20) {
  const parent = parseCidr(parentCidr);
  const want = Number(prefix);
  if (!parent || !Number.isInteger(want) || want < parent.prefix || want > 32) return [];
  const used = (usedCidrs || []).map(parseCidr).filter(Boolean);
  const size = Math.pow(2, 32 - want);
  const out = [];
  for (let start = parent.network; start + size - 1 <= parent.broadcast && out.length < limit; start += size) {
    const cand = { network: start, broadcast: start + size - 1, prefix: want, size, cidr: ipv4Text(start) + "/" + want };
    if (!used.some((u) => cidrsOverlap(cand, u))) out.push(cand.cidr);
  }
  return out;
}
// Free contiguous IP ranges inside parent avoiding used subnets + used IPs.
function findFreeRanges(parentCidr, usedCidrs = [], usedIps = [], limit = 50) {
  const parent = parseCidr(parentCidr);
  if (!parent) return [];
  const blocked = [];
  for (const c of usedCidrs || []) { const p = parseCidr(c); if (p) blocked.push([Math.max(p.network, parent.network), Math.min(p.broadcast, parent.broadcast)]); }
  for (const ip of usedIps || []) { const n = ipv4ToNumber(ip); if (n !== null && n >= parent.network && n <= parent.broadcast) blocked.push([n, n]); }
  blocked.sort((a, b) => a[0] - b[0]);
  const out = [];
  let cursor = parent.network;
  for (const [s, e] of blocked) {
    if (s > cursor && out.length < limit) out.push({ start: ipv4Text(cursor), end: ipv4Text(Math.min(s - 1, parent.broadcast)), count: Math.min(s - 1, parent.broadcast) - cursor + 1 });
    cursor = Math.max(cursor, e + 1);
    if (cursor > parent.broadcast) break;
  }
  if (cursor <= parent.broadcast && out.length < limit) out.push({ start: ipv4Text(cursor), end: ipv4Text(parent.broadcast), count: parent.broadcast - cursor + 1 });
  return out.filter((r) => r.count > 0);
}

const SUBNET_COLS = "id, tenant_id, cidr::text AS cidr, vlan_id, vrf, gateway::text AS gateway, purpose, pop_id, notes, created_at, updated_at";

async function listSubnets(tenantId, { query = db.query.bind(db), vrf } = {}) {
  const params = [tenantId];
  let sql = `SELECT ${SUBNET_COLS} FROM ipam_subnets WHERE tenant_id = $1 AND deleted_at IS NULL`;
  if (vrf !== undefined) { params.push(String(vrf || "")); sql += ` AND COALESCE(vrf,'') = $2`; }
  sql += " ORDER BY cidr";
  const res = await query(sql, params);
  return res.rows || [];
}
// Overlap check via inet &&, same tenant + same VRF (NULL vrf = default VRF).
async function findOverlaps(tenantId, cidr, vrf, excludeId, { query = db.query.bind(db) } = {}) {
  const params = [tenantId, cidr, String(vrf || "")];
  let sql = `SELECT ${SUBNET_COLS} FROM ipam_subnets
    WHERE tenant_id = $1 AND deleted_at IS NULL AND cidr && $2::inet AND COALESCE(vrf,'') = $3`;
  if (excludeId) { params.push(excludeId); sql += ` AND id <> $4`; }
  const res = await query(sql, params);
  return res.rows || [];
}
function validateSubnetInput(body = {}) {
  const parsed = parseCidr(body.cidr);
  if (!parsed) throw Object.assign(new Error("Enter a valid IPv4 CIDR, e.g. 10.10.0.0/24."), { statusCode: 400 });
  const vlanId = body.vlanId ?? body.vlan_id;
  if (vlanId !== undefined && vlanId !== null && vlanId !== "" && (!Number.isInteger(Number(vlanId)) || Number(vlanId) < 1 || Number(vlanId) > 4094)) {
    throw Object.assign(new Error("VLAN ID must be between 1 and 4094."), { statusCode: 400 });
  }
  const gateway = String(body.gateway || "").trim();
  if (gateway && ipv4ToNumber(gateway) === null) throw Object.assign(new Error("Gateway must be a valid IPv4 address."), { statusCode: 400 });
  return {
    cidr: parsed.cidr,
    vlan_id: vlanId === undefined || vlanId === null || vlanId === "" ? null : Number(vlanId),
    vrf: String(body.vrf || "").trim().slice(0, 60) || null,
    gateway: gateway || null,
    purpose: String(body.purpose || "").trim().slice(0, 120) || null,
    pop_id: Number.isSafeInteger(Number(body.popId ?? body.pop_id)) && Number(body.popId ?? body.pop_id) > 0 ? Number(body.popId ?? body.pop_id) : null,
    notes: String(body.notes || "").trim().slice(0, 500) || null
  };
}
async function createSubnet(tenantId, body, opts = {}) {
  const query = opts.query || db.query.bind(db);
  const v = validateSubnetInput(body);
  const overlaps = await findOverlaps(tenantId, v.cidr, v.vrf, null, { query });
  if (overlaps.length) throw Object.assign(new Error(`Subnet ${v.cidr} overlaps existing ${overlaps[0].cidr} in the same VRF.`), { statusCode: 409, overlaps });
  const res = await query(
    `INSERT INTO ipam_subnets (tenant_id, cidr, vlan_id, vrf, gateway, purpose, pop_id, notes)
     VALUES ($1,$2::inet,$3,$4,$5::inet,$6,$7,$8) RETURNING ${SUBNET_COLS}`,
    [tenantId, v.cidr, v.vlan_id, v.vrf, v.gateway, v.purpose, v.pop_id, v.notes]
  );
  return res.rows[0];
}
async function updateSubnet(tenantId, id, body, opts = {}) {
  const query = opts.query || db.query.bind(db);
  const v = validateSubnetInput(body);
  const overlaps = await findOverlaps(tenantId, v.cidr, v.vrf, id, { query });
  if (overlaps.length) throw Object.assign(new Error(`Subnet ${v.cidr} overlaps existing ${overlaps[0].cidr} in the same VRF.`), { statusCode: 409, overlaps });
  const res = await query(
    `UPDATE ipam_subnets SET cidr=$3::inet, vlan_id=$4, vrf=$5, gateway=$6::inet, purpose=$7, pop_id=$8, notes=$9, updated_at=NOW()
      WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING ${SUBNET_COLS}`,
    [tenantId, id, v.cidr, v.vlan_id, v.vrf, v.gateway, v.purpose, v.pop_id, v.notes]
  );
  return res.rows[0] || null;
}
async function deleteSubnet(tenantId, id, { query = db.query.bind(db) } = {}) {
  const res = await query("UPDATE ipam_subnets SET deleted_at=NOW(), updated_at=NOW() WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL RETURNING id", [tenantId, id]);
  return Boolean(res.rows?.length);
}
async function recordAddress(tenantId, body, { query = db.query.bind(db) } = {}) {
  const ip = String(body.ipAddress || body.ip_address || "").trim();
  if (ipv4ToNumber(ip) === null) throw Object.assign(new Error("Enter a valid IPv4 address."), { statusCode: 400 });
  const status = ["assigned", "reserved", "released"].includes(body.status) ? body.status : "assigned";
  const res = await query(
    `INSERT INTO ipam_address_history (tenant_id, subnet_id, ip_address, customer_id, status, assigned_at, released_at)
     VALUES ($1,$2,$3::inet,$4,$5::varchar, CASE WHEN $5::varchar='released' THEN NULL ELSE NOW() END, CASE WHEN $5::varchar='released' THEN NOW() ELSE NULL END)
     RETURNING id, tenant_id, subnet_id, ip_address::text AS ip_address, customer_id, status, assigned_at, released_at, created_at`,
    [tenantId, Number(body.subnetId ?? body.subnet_id) || null, ip,
     Number.isSafeInteger(Number(body.customerId ?? body.customer_id)) && Number(body.customerId ?? body.customer_id) > 0 ? Number(body.customerId ?? body.customer_id) : null, status]
  );
  return res.rows[0];
}
async function listAddressHistory(tenantId, { query = db.query.bind(db), limit = 200 } = {}) {
  const res = await query(
    `SELECT id, subnet_id, ip_address::text AS ip_address, customer_id, status, assigned_at, released_at, created_at
       FROM ipam_address_history WHERE tenant_id=$1 ORDER BY created_at DESC, id DESC LIMIT $2`,
    [tenantId, Math.min(500, Math.max(1, Number(limit) || 200))]
  );
  return res.rows || [];
}
// Unified VLAN registry: POP VLANs + IPAM subnets + discovery observations.
async function vlanRegistry(tenantId, { query = db.query.bind(db) } = {}) {
  const [pops, subnets, observed] = await Promise.all([
    query(`SELECT id, name, (to_jsonb(pops)->>'vlan_id')::int AS vlan_id FROM pops
            WHERE tenant_id=$1 AND (to_jsonb(pops)->>'vlan_id') IS NOT NULL`, [tenantId]).catch(() => ({ rows: [] })),
    query(`SELECT id, cidr::text AS cidr, vlan_id, vrf, purpose FROM ipam_subnets
            WHERE tenant_id=$1 AND deleted_at IS NULL AND vlan_id IS NOT NULL`, [tenantId]),
    query(`SELECT DISTINCT (observed_value->>'vlanId')::int AS vlan_id, observed_value->>'interface' AS interface,
                  observed_value->>'bridge' AS bridge, MAX(observed_at) AS last_seen
             FROM network_observations
            WHERE tenant_id=$1 AND observed_value->>'vlanId' ~ '^[0-9]+$'
            GROUP BY 1,2,3 ORDER BY 1`, [tenantId]).catch(() => ({ rows: [] }))
  ]);
  const byVlan = new Map();
  const slot = (id) => { if (!byVlan.has(id)) byVlan.set(id, { vlanId: id, pops: [], subnets: [], observed: [] }); return byVlan.get(id); };
  for (const p of pops.rows || []) if (p.vlan_id) slot(Number(p.vlan_id)).pops.push({ id: p.id, name: p.name });
  for (const s of subnets.rows || []) slot(Number(s.vlan_id)).subnets.push(s);
  for (const o of observed.rows || []) if (o.vlan_id) slot(Number(o.vlan_id)).observed.push(o);
  return [...byVlan.values()].sort((a, b) => a.vlanId - b.vlanId);
}

module.exports = {
  ipv4ToNumber, ipv4Text, parseCidr, cidrsOverlap, findFreeSubnets, findFreeRanges,
  listSubnets, findOverlaps, validateSubnetInput, createSubnet, updateSubnet, deleteSubnet,
  recordAddress, listAddressHistory, vlanRegistry
};
