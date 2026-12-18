'use strict';

const express = require('express');
const router = express.Router();
const controller = require('../controllers/resellerPortalController');
const resellerAuthController = require('../controllers/resellerAuthController');
const customerController = require('../controllers/customerController');
const hotspotController = require('../controllers/resellerHotspotController');
const { requireRole } = require('../middleware/rbac');
const { loadTenantScope, requireCustomerOwnership } = require('../middleware/tenantScope');

// All reseller routes are authenticated and tenant-scoped before controller execution.
// Customer creation is limited to POPs owned by the authenticated reseller.
// Voucher batches have no edit, delete, cancel, void, disable, or mutation routes.
// requireRole verifies the active reseller record before tenant scope is loaded.
router.use(requireRole(['reseller']));
router.use(loadTenantScope);

router.post('/change-password', resellerAuthController.changePassword);
router.get('/overview', controller.overview);
router.get('/zones', controller.listZones);
router.get('/wallet', controller.walletLedger);
router.get('/topup-requests', controller.listTopupRequests);
router.post('/topup-requests', controller.createTopupRequest);
router.get('/customers', controller.listCustomers);
router.get('/packages', controller.packages);
router.get('/next-username', customerController.getNextUsername);
router.get('/olt-devices', controller.oltDevices);
router.post('/customers', controller.createCustomer);
router.post('/customers/verify/send', customerController.sendVerificationCode);
router.post('/customers/verify/check', customerController.checkVerificationCode);
router.get('/customers/check-phone', customerController.checkPhone);
router.post('/customers/:id/renew', controller.renewCustomer);
router.patch('/customers/:id/contact', requireCustomerOwnership, controller.updateCustomerContact);
router.post('/customers/:id/kick', requireCustomerOwnership, controller.kickCustomerSession);
router.patch('/customers/:id/password', requireCustomerOwnership, controller.updateCustomerPassword);
router.delete('/customers/:id', controller.forbidCustomerDelete);
router.get('/customers/:id/live-session', controller.liveSession);
router.get('/customers/:id/payments', controller.paymentHistory);
router.get('/customers/:id/invoice/pdf', requireCustomerOwnership, controller.downloadInvoicePdf);
router.get('/customers/:id/payments/:txId/receipt/pdf', requireCustomerOwnership, controller.downloadReceiptPdf);
router.get('/customers/:id', controller.getCustomer);

router.get('/hotspot/catalog', hotspotController.catalog);
router.post('/hotspot/voucher-batches', hotspotController.issueBatch);
router.get('/hotspot/voucher-batches', hotspotController.listBatches);
router.get('/hotspot/vouchers/lifecycle', hotspotController.lifecycle);
router.get('/hotspot/voucher-batches/:batchKey', hotspotController.getBatch);

// No reseller batch edit, delete, cancel, void, disable, or mutation routes are registered.
module.exports = router;
