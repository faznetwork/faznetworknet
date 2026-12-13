"use strict";
const db = require("../db");
const invoiceService = require("../services/invoiceService");
const tenantIdOf = (req) => Number(req.tenantId || req.tenant?.id || 1);

async function getTaxSettings(req, res) {
  try {
    const appSettings = require("../services/appSettings");
    const [rates, settings] = await Promise.all([
      db.query("SELECT * FROM tax_rates WHERE tenant_id=$1 ORDER BY is_default DESC, effective_from DESC, id DESC", [tenantIdOf(req)]).catch(() => ({ rows: [] })),
      appSettings.getAllSettings().catch(() => ({}))
    ]);
    res.json({ success: true, rates: rates.rows, vatRegistrationNumber: settings.vat_registration_number || "" });
  } catch (e) { console.error("[Tax:get]", e); res.status(500).json({ success: false, message: "Unable to load tax settings." }); }
}

// Body: { name, ratePercent, isInclusive, effectiveFrom, vatRegistrationNumber }
// ratePercent 0 clears the default rate (back to no VAT).
async function saveTaxSettings(req, res) {
  try {
    const tid = tenantIdOf(req);
    const ratePercent = Number(req.body?.ratePercent);
    if (!Number.isFinite(ratePercent) || ratePercent < 0 || ratePercent > 50) {
      return res.status(400).json({ success: false, message: "VAT rate must be between 0 and 50 percent." });
    }
    const effectiveFrom = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.effectiveFrom || ""))
      ? req.body.effectiveFrom : new Date().toISOString().slice(0, 10);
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
    if (req.body?.vatRegistrationNumber !== undefined) {
      const appSettings = require("../services/appSettings");
      await appSettings.upsertSetting("vat_registration_number", String(req.body.vatRegistrationNumber || "").slice(0, 60), tid).catch(() => {});
    }
    return getTaxSettings(req, res);
  } catch (e) { console.error("[Tax:save]", e); res.status(500).json({ success: false, message: "Unable to save tax settings." }); }
}

async function vatReturnReport(req, res) {
  try {
    const report = await invoiceService.vatReturn(tenantIdOf(req), req.query?.month);
    if (String(req.query?.format || "") === "csv") {
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="vat-return-${report.month}.csv"`);
      return res.send(invoiceService.vatReturnCsv(report));
    }
    res.json({ success: true, report });
  } catch (e) { console.error("[Tax:vatReturn]", e); res.status(500).json({ success: false, message: "Unable to build VAT return." }); }
}

module.exports = { getTaxSettings, saveTaxSettings, vatReturnReport };
