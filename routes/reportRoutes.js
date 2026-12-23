const express=require("express");
const router=express.Router();
const reports=require("../controllers/reportController");
const digest=require("../controllers/reportSubscriptionController");
const {requireRole}=require("../middleware/rbac");

const adminOnly=requireRole(["super_admin","tenant_admin","admin"]);
const staffReadable=requireRole(["super_admin","tenant_admin","admin","staff"]);
const usageReadable=requireRole(["super_admin","tenant_admin","admin","staff"]);

router.get("/usage-analytics",usageReadable,reports.usageAnalytics);

router.get("/digest-subscription",adminOnly,digest.getSubscription);
router.put("/digest-subscription",adminOnly,digest.updateSubscription);
router.get("/digest-preview",adminOnly,digest.getPreview);
router.get("/growth-churn",adminOnly,reports.growthChurn);
router.get("/vat-return",adminOnly,require("../controllers/taxController").vatReturnReport);
router.post("/vat-return/recalculate",adminOnly,require("../controllers/taxController").recalculateVat);
router.get("/collection",adminOnly,reports.collection);
router.get("/due",adminOnly,reports.due);
router.get("/hotspot-revenue",adminOnly,reports.hotspot);
router.get("/expenses",adminOnly,reports.expenses);
router.post("/expenses",adminOnly,reports.addExpense);
router.put("/expenses/:id",adminOnly,reports.updateExpense);
router.delete("/expenses/:id",adminOnly,reports.deleteExpense);

router.get("/ipdr",staffReadable,reports.ipdr);
router.get("/ipdr/export",staffReadable,reports.ipdrExport);
router.get("/btrc-summary",staffReadable,reports.btrcSummary);
router.get("/btrc-summary/export",staffReadable,reports.btrcSummaryExport);

router.get("/cash-handovers",staffReadable,reports.listCashHandovers);
// POST /cash-handovers is registered directly in server.js (staff may create,
// bypassing requireStaffReadOnly); the router copy was unreachable duplicate.
router.post("/cash-handovers/:id/verify",adminOnly,reports.verifyCashHandover);

module.exports=router;
