'use strict';

const express = require('express');
const router = express.Router();
const resellerController = require('../controllers/resellerController');
const resellerAuthController = require('../controllers/resellerAuthController');
const { requireRole } = require('../middleware/rbac');
const rateLimiter = require('../middleware/postgresRateLimiter');

// Public reseller authentication & self-service recovery endpoints. These must remain above the admin guard.
router.post('/accept-invite', rateLimiter.resellerAcceptInvite, resellerAuthController.acceptInvite);
router.post('/login', rateLimiter.resellerLogin, resellerAuthController.login);
router.post('/logout', resellerAuthController.logout);
router.post('/forgot-password', rateLimiter.resellerLogin, resellerAuthController.forgotPassword);
router.post('/reset-password', rateLimiter.resellerAcceptInvite, resellerAuthController.resetPassword);

// Administrative invitation & direct-create lifecycle.
router.post('/invite', requireRole(['super_admin', 'tenant_admin', 'admin']), rateLimiter.resellerAdminInvite, resellerAuthController.invite);
router.post('/direct-create', requireRole(['super_admin', 'tenant_admin', 'admin']), rateLimiter.resellerAdminInvite, resellerAuthController.directCreate);
router.post('/:id/resend-invite', requireRole(['super_admin', 'tenant_admin', 'admin']), rateLimiter.resellerAdminResend, resellerAuthController.resendInvite);
router.post('/:id/cancel-invite', requireRole(['super_admin', 'tenant_admin', 'admin']), resellerAuthController.cancelInvite);

// Existing reseller administration remains administrator-only.
router.use(requireRole(['super_admin', 'tenant_admin', 'admin']));
router.get('/', resellerController.list);
router.put('/:id', resellerController.update);
router.patch('/:id/status', resellerController.updateStatus);
router.get('/:id/allowed-packages', resellerController.getAllowedPackages);
router.put('/:id/allowed-packages', resellerController.saveAllowedPackages);
router.post('/:id/reset-password', requireRole(['super_admin', 'tenant_admin']), resellerController.adminResetPassword);
router.delete('/:id', requireRole(['super_admin', 'tenant_admin']), resellerController.deleteReseller);

module.exports = router;
