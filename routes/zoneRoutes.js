'use strict';

const express = require('express');
const router = express.Router();
const controller = require('../controllers/zoneController');
const { requireRole } = require('../middleware/rbac');

router.use(requireRole(['super_admin', 'tenant_admin', 'admin', 'staff', 'reseller']));
router.get('/', controller.list);
router.get('/assignable-customers', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.assignableCustomers);
router.post('/', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.create);
router.put('/:id', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.update);
router.patch('/:id/status', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.updateStatus);
router.delete('/:id', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.remove);
router.get('/:id/sub-zones/:subZoneId/assignable-customers', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.subZoneAssignableCustomers);
router.post('/:id/sub-zones/:subZoneId/customers', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.assignSubZoneCustomers);
router.post('/:id/sub-zones', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.createSubZone);
router.put('/:id/sub-zones/:subZoneId', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.updateSubZone);
router.delete('/:id/sub-zones/:subZoneId', requireRole(['super_admin', 'tenant_admin', 'admin']), controller.removeSubZone);

module.exports = router;
