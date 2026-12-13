"use strict";

const express = require("express");
const rateLimiter = require("../middleware/postgresRateLimiter");
const { requireRole } = require("../middleware/rbac");
const controller = require("../controllers/saasTenantController");
const billingController = require("../controllers/saasBillingController");
const { requireStepUp } = require("../middleware/stepUp");

const router = express.Router();

// Public SaaS pricing, slug check, trial/signup request & invite acceptance
router.get("/public-plans", controller.listPublicPlans);
router.get("/check-slug", rateLimiter.publicPayment, controller.checkSlug);
router.post("/signup-request", rateLimiter.publicPayment, controller.submitSignupRequest);
router.post("/invite/accept", rateLimiter.adminLogin, controller.acceptInviteApi);

// Authenticated tenant workspace quota & onboarding checklist
router.get("/workspace-status", requireRole(["super_admin", "admin", "staff"]), controller.workspaceStatus);

// Tenant-facing Billing & Plan (own workspace only; root sees overview)
router.get("/billing/me", requireRole(["super_admin", "tenant_admin", "admin"]), billingController.billingMe);
router.post("/billing/invoice", requireRole(["super_admin", "tenant_admin", "admin"]), billingController.createInvoice);
router.post("/billing/checkout", requireRole(["super_admin", "tenant_admin", "admin"]), rateLimiter.publicPayment, billingController.checkout);
router.post("/billing/claim-mfs", requireRole(["super_admin", "tenant_admin", "admin"]), rateLimiter.publicPayment, billingController.claimMfs);
router.get("/billing/invoices/:id/pdf", requireRole(["super_admin", "tenant_admin", "admin"]), billingController.invoicePdf);
router.get("/billing/overview", requireRole(["super_admin"]), controller.requireRootTenant, billingController.overview);

// Root platform super_admin-only SaaS plans CRUD
router.use("/plans", requireRole(["super_admin"]), controller.requireRootTenant);
router.get("/plans", controller.listPlans);
router.post("/plans", controller.createPlan);
router.put("/plans/:id", controller.updatePlan);
router.delete("/plans/:id", controller.deletePlan);

// Root platform super_admin-only ISP signup requests
router.use("/signup-requests", requireRole(["super_admin"]), controller.requireRootTenant);
router.get("/signup-requests", controller.listSignupRequests);
router.post("/signup-requests/:id/approve", controller.approveSignupRequest);
router.post("/signup-requests/:id/reject", controller.rejectSignupRequest);

// Root platform super_admin-only SaaS tenant management
router.use("/tenants", requireRole(["super_admin"]), controller.requireRootTenant);
router.get("/tenants", controller.listTenants);
router.post("/tenants", controller.createTenant);
router.put("/tenants/:id", controller.updateTenant);
router.post("/tenants/:id/resend-invite", controller.resendInvite);
router.post("/tenants/:id/renew", controller.renewTenant);
router.patch("/tenants/:id/status", controller.updateStatus);
router.delete("/tenants/:id", requireStepUp, controller.deleteTenant);
router.get("/tenants/:id/payments", controller.listPayments);

module.exports = router;
