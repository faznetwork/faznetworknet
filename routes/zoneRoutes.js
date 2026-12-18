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

module.exports = router;
