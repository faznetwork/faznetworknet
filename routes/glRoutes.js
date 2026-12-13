"use strict";
const express = require("express");
const router = express.Router();
const gl = require("../controllers/glController");
const { requireRole } = require("../middleware/rbac");

const adminOnly = requireRole(["super_admin", "tenant_admin", "admin"]);
router.use(require("../services/tenantEntitlementService").requireFeature("accounting"));

router.get("/dashboard", adminOnly, gl.dashboard);
router.get("/journal", adminOnly, gl.journal);
router.post("/journal", adminOnly, gl.manualEntry);
router.post("/journal/:id/reverse", adminOnly, gl.reverse);
router.get("/chart", adminOnly, gl.chart);
router.post("/chart", adminOnly, gl.createAccount);
router.get("/reports/:kind", adminOnly, gl.reports);
router.get("/periods", adminOnly, gl.closedPeriods);
router.post("/periods/close", adminOnly, gl.closePeriod);
router.post("/backfill", adminOnly, gl.backfill);

module.exports = router;
