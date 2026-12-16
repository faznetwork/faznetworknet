'use strict';

const express = require('express');
const controller = require('../controllers/automationCallController');
const router = express.Router();
const { requireRole } = require('../middleware/rbac');
router.use(requireRole(['super_admin', 'tenant_admin']));

router.get('/status', controller.getStatus);
router.post('/test-sms', controller.sendTestSms);
router.post('/test-call', controller.initiateTestCall);

module.exports = router;
