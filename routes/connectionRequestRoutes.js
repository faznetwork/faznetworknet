'use strict';
const express = require('express');
const router = express.Router();
const { requireRole } = require('../middleware/rbac');
const controller = require('../controllers/connectionRequestController');

router.get('/', requireRole(['super_admin', 'admin', 'staff']), controller.listConnectionRequests);
router.get('/:id', requireRole(['super_admin', 'admin', 'staff']), controller.getConnectionRequest);
router.patch('/:id', requireRole(['super_admin', 'admin']), controller.updateConnectionRequest);

module.exports = router;
