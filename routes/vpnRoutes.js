'use strict';

const express = require('express');
const { requireRole } = require('../middleware/rbac');
const controller = require('../controllers/vpnController');

const router = express.Router();
const superAdminOnly = requireRole(['super_admin']);

router.use(superAdminOnly);

router.get('/chr-config', controller.getChrConfig);
router.put('/chr-config', controller.saveChrConfig);
router.post('/chr-config/test', controller.testChr);
router.post('/chr-config/bootstrap', controller.bootstrapChr);
router.post('/provision-pending', controller.provisionAllPending);

router.get('/clients', controller.listClients);
router.post('/clients', controller.createClient);
router.get('/clients/:id/script', controller.getClientScript);
router.post('/clients/:id/renew', controller.renewClient);
router.post('/clients/:id/suspend', controller.suspendClient);
router.post('/clients/:id/resume', controller.resumeClient);
router.delete('/clients/:id', controller.deleteClient);

router.get('/port-forwards', controller.listPortForwards);
router.post('/port-forwards', controller.createPortForward);
router.patch('/port-forwards/:id', controller.togglePortForward);
router.delete('/port-forwards/:id', controller.deletePortForward);

module.exports = router;
