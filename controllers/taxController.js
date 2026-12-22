"use strict";
const db = require("../db");
const invoiceService = require("../services/invoiceService");
const tenantContext = require("../services/tenantContext");

const tenantIdOf = (req) => {
  const raw = req?.tenantId !== undefined ? req.tenantId : (req?.tenant?.id !== undefined ? req.tenant.id : tenantContext.getCurrentTenantId());
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) {
    const err = new Error("tenant_id is required.");
    err.status = 400;
    throw err;
  }
  return id;
};

async function getTaxSettings(req, res) {
  try {
    const tid = tenantIdOf(req);
    const appSettings = require("../services/appSettings");
    const [rates, settings] = await Promise.all([
      db.query("SELECT id, tenant_id, name, rate_bp, is_inclusive, is_default, to_char(effective_from, 'YYYY-MM-DD') AS effective_from, created_at FROM tax_rates WHERE tenant_id=$1 ORDER BY is_default DESC, effective_from DESC, id DESC", [tid]).catch(() => ({ rows: [] })),
      appSettings.getAllSettings(tid).catch(() => ({}))
    ]);
    res.json({
      success: true,
      rates: rates.rows,
      vatRegistrationNumber: settings.vat_registration_number || "",
      includeHotspotVat: String(settings.include_hotspot_vat || "").toLowerCase() === "true"
    });
  } catch (e) {
    console.error("[Tax:get]", e);
    res.status(e?.status || 500).json({ success: false, message: e?.status ? e.message : "Unable to load tax settings." });
  }
}

// Body: { name, ratePercent, isInclusive, effectiveFrom, vatRegistrationNumber, includeHotspotVat }
// ratePercent 0 clears the default rate (back to no VAT).
async function saveTaxSettings(req, res) {
  try {
    const tid = tenantIdOf(req);
    const ratePercent = Number(req.body?.ratePercent);
    if (!Number.isFinite(ratePercent) || ratePercent < 0 || ratePercent > 50) {
      return res.status(400).json({ success: false, message: "VAT rate must be between 0 and 50 percent." });
    }
    const effectiveFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.effectiveFrom || ""))
      ? req.body.effectiveFrom : invoiceService.dhakaToday();
    await db.withTransaction(async (client) => {
      await client.query("UPDATE tax_rates SET is_default=FALSE WHERE tenant_id=$1", [tid]);
      if (ratePercent > 0) {
        await client.query(
          `INSERT INTO tax_rates (tenant_id, name, rate_bp, is_inclusive, effective_from, is_default)
           VALUES ($1,$2,$3,$4,$5,TRUE)`,
          [tid, String(req.body?.name || "VAT").slice(0, 80), Math.round(ratePercent * 100),
           req.body?.isInclusive !== false && req.body?.isInclusive !== "false", effectiveFrom]);
      }
    });
    const appSettings = require("../services/appSettings");
    if (req.body?.vatRegistrationNumber !== undefined) {
      await appSettings.upsertSetting("vat_registration_number", String(req.body.vatRegistrationNumber || "").slice(0, 60), tid).catch(() => {});
    }
    if (req.body?.includeHotspotVat !== undefined) {
      const enabled = req.body.includeHotspotVat === true || String(req.body.includeHotspotVat).toLowerCase() === "true";
      await appSettings.upsertSetting("include_hotspot_vat", enabled ? "true" : "false", tid).catch(() => {});
    }
    try { require("./glController").clearCache(); } catch (_) {}
    return getTaxSettings(req, res);
  } catch (e) {
    console.error("[Tax:save]", e);
    res.status(e?.status || 500).json({ success: false, message: e?.status ? e.message : "Unable to save tax settings." });
  }
}

async function vatReturnReport(req, res) {
  try {
    const tid = tenantIdOf(req);
    const includeHotspotVat = await invoiceService.isHotspotVatEnabled(tid);
    const report = await invoiceService.vatReturn(tid, req.query?.month, db.query.bind(db), { includeHotspotVat });
    if (String(req.query?.format || "") === "csv") {
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="vat-return-${report.month}.csv"`);
      return res.send("\ufeff"+invoiceService.vatReturnCsv(report));
    }
    res.json({ success: true, report });
  } catch (e) {
    console.error("[Tax:vatReturn]", e);
    res.status(e?.status || 500).json({ success: false, message: e?.status ? e.message : "Unable to build VAT return." });
  }
}

async function recalculateVat(req, res) {
  try {
    const tid = tenantIdOf(req);
    const includeHotspotVat = await invoiceService.isHotspotVatEnabled(tid);
    const result = await invoiceService.recalculateVatFromEffective(tid, { includeHotspotVat });
    try { require("./glController").clearCache(); } catch (_) {}
    res.json({ success: true, ...result });
  } catch (e) { console.error("[Tax:recalculate]", e); res.status(e?.status || 500).json({ success: false, message: e?.status ? e.message : "Unable to recalculate VAT." }); }
}
module.exports = { getTaxSettings, saveTaxSettings, vatReturnReport, recalculateVat, tenantIdOf };
