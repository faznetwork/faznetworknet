"use strict";
const express = require("express");
const { requireRole } = require("../middleware/rbac");
const entitlements = require("../services/tenantEntitlementService");

const router = express.Router();

// Current tenant's plan entitlements (for UI lock badges / upgrade prompts).
router.get("/", requireRole(["super_admin", "tenant_admin", "admin", "staff"]), async (req, res) => {
  const ent = await entitlements.getEntitlements();
  res.json({ success: true, ...ent });
});

module.exports = router;
