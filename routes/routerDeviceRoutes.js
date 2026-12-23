'use strict';

const express = require('express');
const controller = require('../controllers/routerDeviceController');
const { requireRole, requireRouterCapability } = require('../middleware/rbac');
const router = express.Router();

const superAdminOnly = requireRole(['super_admin']);

router.get('/devices', controller.listDevices);
router.get('/devices/:id/telemetry', controller.getDeviceTelemetry);
router.post('/devices/:id/telemetry/refresh', controller.getDeviceTelemetry);
router.post('/devices/:id/sync-resources', controller.syncDeviceResources);
router.get('/devices/:id/discovery', controller.discoverSavedDevice);
router.post('/devices/:id/backup', superAdminOnly, requireRouterCapability('backup.create'), controller.backupSavedDevice);
router.get('/devices/:id/backups', superAdminOnly, requireRouterCapability('backup.read'), controller.listSavedDeviceBackups);
router.get('/devices/:id/backups/:backupId/download', superAdminOnly, requireRouterCapability('backup.download'), controller.downloadDeviceBackup);
router.get('/backups/:backupId/download', superAdminOnly, requireRouterCapability('backup.download'), controller.downloadDeviceBackup);
router.post('/devices/:id/sync-from-panel/preview', superAdminOnly, requireRouterCapability('panel.sync'), controller.previewSyncFromPanel);
router.post('/devices/:id/sync-from-panel/apply', superAdminOnly, requireRouterCapability('panel.sync'), controller.applySyncFromPanel);
const backupController = require('../controllers/backupController');
const routerRemoteController = require('../controllers/routerRemoteController');
router.get('/devices/:id/config-history', superAdminOnly, requireRouterCapability('history.read'), backupController.listConfigHistory);
router.get('/config-history/:historyId/diff', superAdminOnly, requireRouterCapability('history.read'), backupController.getConfigDiff);
router.post('/devices/:id/config-restore', superAdminOnly, requireRouterCapability('config.restore'), backupController.restoreConfig);
router.post('/test-connection', controller.testConnection);
router.post('/add-device', controller.addDevice);
router.put('/devices/:id', controller.updateDevice);
router.put('/devices/:id/remote-access-settings', routerRemoteController.updateRouterPublicSettings);
router.post('/devices/:id/test-connection', controller.testSavedDevice);
router.post('/devices/:id/activate', controller.activateDevice);
router.delete('/devices/:id', controller.deleteDevice);
router.post('/devices/:id/deactivate', controller.deactivateDevice);

module.exports = router;
