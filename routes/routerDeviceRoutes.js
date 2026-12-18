'use strict';

const express = require('express');
const controller = require('../controllers/routerDeviceController');
const { requireRole } = require('../middleware/rbac');
const router = express.Router();

const superAdminOnly = requireRole(['super_admin']);

router.get('/devices', controller.listDevices);
router.get('/devices/:id/telemetry', controller.getDeviceTelemetry);
router.post('/devices/:id/sync-resources', controller.syncDeviceResources);
router.get('/devices/:id/discovery', controller.discoverSavedDevice);
router.post('/devices/:id/backup', superAdminOnly, controller.backupSavedDevice);
router.get('/devices/:id/backups', superAdminOnly, controller.listSavedDeviceBackups);
router.get('/devices/:id/backups/:backupId/download', superAdminOnly, controller.downloadDeviceBackup);
router.get('/backups/:backupId/download', superAdminOnly, controller.downloadDeviceBackup);
router.post('/devices/:id/sync-from-panel/preview', superAdminOnly, controller.previewSyncFromPanel);
router.post('/devices/:id/sync-from-panel/apply', superAdminOnly, controller.applySyncFromPanel);
const backupController = require('../controllers/backupController');
const routerRemoteController = require('../controllers/routerRemoteController');
router.get('/devices/:id/config-history', superAdminOnly, backupController.listConfigHistory);
router.get('/config-history/:historyId/diff', superAdminOnly, backupController.getConfigDiff);
router.post('/devices/:id/config-restore', superAdminOnly, backupController.restoreConfig);
router.post('/test-connection', controller.testConnection);
router.post('/add-device', controller.addDevice);
router.put('/devices/:id', controller.updateDevice);
router.put('/devices/:id/remote-access-settings', routerRemoteController.updateRouterPublicSettings);
router.post('/devices/:id/test-connection', controller.testSavedDevice);
router.post('/devices/:id/activate', controller.activateDevice);
router.delete('/devices/:id', controller.deleteDevice);
router.post('/devices/:id/deactivate', controller.deactivateDevice);

module.exports = router;
