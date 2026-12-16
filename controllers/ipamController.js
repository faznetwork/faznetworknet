"use strict";
const ipam = require("../services/ipamService");
const tenantContext = require("../services/tenantContext");

function tenantId(req) {
  const id = Number(req?.tenantId || req?.tenant?.id || req?.session?.tenantId || tenantContext.getCurrentTenantId());
  if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error("tenant_id is required."), { statusCode: 400 });
  return id;
}
function fail(res, e) { return res.status(e.statusCode || 500).json({ success: false, message: e.message || "IPAM operation failed.", overlaps: e.overlaps || undefined }); }

async function listSubnets(req, res) {
  try { return res.json({ success: true, subnets: await ipam.listSubnets(tenantId(req), { vrf: req.query.vrf }) }); }
  catch (e) { return fail(res, e); }
}
async function createSubnet(req, res) {
  try { return res.status(201).json({ success: true, subnet: await ipam.createSubnet(tenantId(req), req.body || {}) }); }
  catch (e) { return fail(res, e); }
}
async function updateSubnet(req, res) {
  try {
    const subnet = await ipam.updateSubnet(tenantId(req), Number(req.params.id), req.body || {});
    if (!subnet) return res.status(404).json({ success: false, message: "Subnet not found." });
    return res.json({ success: true, subnet });
  } catch (e) { return fail(res, e); }
}
async function deleteSubnet(req, res) {
  try {
    const ok = await ipam.deleteSubnet(tenantId(req), Number(req.params.id));
    if (!ok) return res.status(404).json({ success: false, message: "Subnet not found." });
    return res.json({ success: true });
  } catch (e) { return fail(res, e); }
}
async function freeFinder(req, res) {
  try {
    const parent = String(req.query.parent || req.body?.parent || "");
    const prefix = Number(req.query.prefix || req.body?.prefix || 26);
    const vrf = req.query.vrf ?? req.body?.vrf;
    if (!ipam.parseCidr(parent)) return res.status(400).json({ success: false, message: "Enter a valid parent CIDR, e.g. 10.10.0.0/22." });
    const existing = await ipam.listSubnets(tenantId(req), { vrf });
    const used = existing.map((s) => s.cidr);
    return res.json({
      success: true, parent: ipam.parseCidr(parent).cidr, prefix,
      freeSubnets: ipam.findFreeSubnets(parent, used, prefix, 20),
      freeRanges: ipam.findFreeRanges(parent, used, [], 50)
    });
  } catch (e) { return fail(res, e); }
}
async function vlanRegistry(req, res) {
  try { return res.json({ success: true, vlans: await ipam.vlanRegistry(tenantId(req)) }); }
  catch (e) { return fail(res, e); }
}
async function listAddresses(req, res) {
  try { return res.json({ success: true, addresses: await ipam.listAddressHistory(tenantId(req), { limit: req.query.limit }) }); }
  catch (e) { return fail(res, e); }
}
async function recordAddress(req, res) {
  try { return res.status(201).json({ success: true, address: await ipam.recordAddress(tenantId(req), req.body || {}) }); }
  catch (e) { return fail(res, e); }
}
module.exports = { listSubnets, createSubnet, updateSubnet, deleteSubnet, freeFinder, vlanRegistry, listAddresses, recordAddress };
