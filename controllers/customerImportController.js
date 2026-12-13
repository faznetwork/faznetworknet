"use strict";

const db = require("../db");
const importService = require("../services/customerImportService");
const { checkTenantQuota } = require("../services/tenantQuotaService");

const ADMIN_ROLES = ["super_admin", "tenant_admin", "admin"];

function guard(req, res) {
  if (!ADMIN_ROLES.includes(req.auth?.role)) {
    res.status(403).json({ success: false, message: "You are not authorized to import customers." });
    return false;
  }
  return true;
}

function publicRow(r) {
  return {
    row: r.row, fullName: r.fullName, phone: r.phone || r.phoneRaw,
    username: r.username, package: r.packageDef ? r.packageDef.name : r.packageName,
    pop: r.popResolvedName || r.popName, connectionDate: r.connectionDate,
    expirationDate: r.expirationDate, email: r.email,
    valid: r.valid, errors: r.errors
  };
}

async function dryRun(req, res) {
  if (!guard(req, res)) return;
  try {
    const result = await importService.validateRows(req.body?.rows, {
      query: db.query.bind(db), tenantId: req.tenantId, quotaChecker: checkTenantQuota
    });
    return res.json({
      success: true, total: result.total, validCount: result.validCount,
      errorCount: result.errorCount, allowance: result.allowance,
      rows: result.rows.map(publicRow)
    });
  } catch (error) {
    return res.status(error.statusCode || 503).json({ success: false, message: error.message || "Import validation failed." });
  }
}

async function commit(req, res) {
  if (!guard(req, res)) return;
  try {
    const result = await importService.commitRows(req.body?.rows, {
      query: db.query.bind(db), tenantId: req.tenantId, quotaChecker: checkTenantQuota
    });
    return res.json({
      success: true, total: result.total, validCount: result.validCount,
      errorCount: result.errorCount, inserted: result.inserted,
      skippedConflicts: result.skippedConflicts, routerSync: result.routerSync,
      rows: result.rows.map(publicRow)
    });
  } catch (error) {
    return res.status(error.statusCode || 503).json({ success: false, message: error.message || "Import failed." });
  }
}

function template(req, res) {
  if (!guard(req, res)) return;
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="customer-import-template.csv"');
  return res.send(importService.templateCsv());
}

module.exports = { dryRun, commit, template };
