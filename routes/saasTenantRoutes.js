"use strict";

const express = require("express");
const rateLimiter = require("../middleware/postgresRateLimiter");
const { requireRole } = require("../middleware/rbac");
const controller = require("../controllers/saasTenantController");

const router = express.Router();

// Public tenant invitation acceptance endpoint
router.post("/invite/accept", rateLimiter.adminLogin, controller.acceptInviteApi);

// Authenticated tenant workspace quota & onboarding checklist
router.get("/workspace-status", requireRole(["super_admin", "admin", "staff"]), controller.workspaceStatus);

// Root platform super_admin-only SaaS tenant management
router.use("/tenants", requireRole(["super_admin"]), controller.requireRootTenant);
router.get("/tenants", controller.listTenants);
router.post("/tenants", controller.createTenant);
router.post("/tenants/:id/resend-invite", controller.resendInvite);
router.post("/tenants/:id/renew", controller.renewTenant);
router.patch("/tenants/:id/status", controller.updateStatus);
router.get("/tenants/:id/payments", controller.listPayments);

module.exports = router;
