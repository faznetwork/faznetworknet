"use strict";
const historyService = require("../services/routerConfigHistoryService");
const backupStatusService = require("../services/backupStatusService");
const tenantContext = require("../services/tenantContext");

const tid = (req) => {
  const id = Number(req?.tenantId || req?.tenant?.id || req?.session?.tenantId || tenantContext.getCurrentTenantId());
  if (!Number.isSafeInteger(id) || id < 1) throw Object.assign(new Error("tenant_id is required."), { statusCode: 400 });
  return id;
};
const posId = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

exports.listConfigHistory = async (req, res) => {
  const id = posId(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: "Invalid router id." });
  try {
    const history = await historyService.listHistory(id, { tenantId: tid(req) });
    return res.set("Cache-Control", "no-store").json({ success: true, history });
  } catch (e) { return res.status(500).json({ success: false, message: e.message || "Unable to load config history." }); }
};

exports.getConfigDiff = async (req, res) => {
  const id = posId(req.params.historyId);
  if (!id) return res.status(400).json({ success: false, message: "Invalid history id." });
  try {
    const entry = await historyService.getHistoryDiff(id, { tenantId: tid(req) });
    if (!entry) return res.status(404).json({ success: false, message: "Config history entry not found." });
    return res.set("Cache-Control", "no-store").json({ success: true, entry });
  } catch (e) { return res.status(500).json({ success: false, message: e.message || "Unable to load config diff." }); }
};

// No safe RouterOS config-apply path exists in this codebase (backups are
// export-only .rsc snapshots; importing one can lock out management access).
// Honest 501 instead of a fake restore.
exports.restoreConfig = async (req, res) => {
  return res.status(501).json({
    success: false,
    code: "RESTORE_NOT_AVAILABLE",
    message: "One-click restore is not available. Download the .rsc backup and import it manually in WinBox/terminal after taking a fresh snapshot."
  });
};

exports.backupStatus = async (req, res) => {
  try {
    const status = await backupStatusService.getBackupStatus({ tenantId: tid(req) });
    return res.set("Cache-Control", "no-store").json({ success: true, status });
  } catch (e) { return res.status(500).json({ success: false, message: e.message || "Unable to load backup status." }); }
};

exports.tenantExport = async (req, res) => {
  try {
    const data = await backupStatusService.buildTenantExport({ tenantId: tid(req) });
    const stamp = new Date().toISOString().slice(0, 10);
    res.set("Cache-Control", "no-store");
    res.set("Content-Type", "application/json");
    res.set("Content-Disposition", `attachment; filename="tenant-${tid(req)}-export-${stamp}.json"`);
    return res.send(JSON.stringify(data, null, 2));
  } catch (e) { return res.status(500).json({ success: false, message: e.message || "Tenant export failed." }); }
};
