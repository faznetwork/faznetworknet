'use strict';

/**
 * OLT management routes.
 *
 * Auth is PER-ROUTE inside this router (not global): the local collector
 * ingest endpoint authenticates with a Bearer OLT_COLLECTOR_TOKEN, while
 * every other endpoint uses the admin session roles. The router is mounted
 * bare at /api/olt in server.js.
 */
const express = require('express');
const { requireRole } = require('../middleware/rbac');
const controller = require('../controllers/oltController');

const router = express.Router();

const adminOnly = requireRole(['super_admin', 'admin']);
const adminOrStaff = requireRole(['super_admin', 'admin', 'staff']);

// Local collector push (Bearer token, no admin session).
router.post('/sync-telemetry', controller.syncTelemetry);

// Aggregate status & overview/search (must precede /:id routes).
router.get('/overview', adminOrStaff, controller.oltOverview);
router.get('/search', adminOrStaff, controller.oltSearch);
router.get('/status', adminOnly, controller.oltStatus);
router.get('/outages', adminOrStaff, controller.listOutages);
router.post('/outages/:id/resolve', adminOnly, controller.resolveOutage);

// 1-click ONU -> customer bind.
router.post('/bind', adminOnly, controller.bindOnu);

// Clear a customer's ONU link (a wrong or manual link).
router.post('/unbind', adminOnly, controller.unbindOnu);

// GET is observational. Explicit refresh may persist measurements.
router.get('/customers/:id/telemetry', adminOrStaff, controller.customerTelemetry);

router.post('/customers/:id/telemetry/refresh', adminOnly, controller.customerTelemetry);

// Per-device operations.
router.post('/:id/test', adminOnly, controller.testOlt);
router.post('/:id/sync', adminOnly, controller.syncOlt);
router.get('/:id/auto-match', adminOnly, controller.autoMatch);
router.get('/:id/inventory', adminOnly, controller.oltInventory);
router.patch('/inventory/:id/splitter', adminOnly, controller.updateOnuSplitter);

// OLT Management Hub (V-SOL Web UI): reads + write actions, admin only.
router.get('/:id/system-info', adminOnly, controller.oltSystemInfo);
router.get('/:id/alarms', adminOnly, controller.oltAlarms);
router.get('/:id/pon-ports', adminOnly, controller.oltPonPorts);
router.get('/:id/uplink-traffic', adminOnly, controller.oltUplinkTraffic);
router.get('/:id/onu-detail', adminOnly, controller.oltOnuDetail);
router.get('/:id/onu/signal-history', adminOrStaff, controller.oltSignalHistory);
router.get('/:id/unconfigured-onus', adminOnly, controller.oltUnconfiguredOnus);
router.post('/:id/onu/provision', adminOnly, controller.oltProvisionOnu);
router.post('/:id/onu/reboot', adminOnly, controller.oltRebootOnu);
router.post('/:id/onu/enabled', adminOnly, controller.oltSetOnuEnabled);
router.post('/:id/onu/reset', adminOnly, controller.oltResetOnu);
router.post('/:id/onu/deregister', adminOnly, controller.oltDeregisterOnu);
router.post('/:id/onu/description', adminOnly, controller.oltSetOnuDescription);
router.post('/:id/onu/setup-pppoe', adminOnly, controller.oltSetupOnuPppoe);
router.get('/:id/vlans', adminOnly, controller.oltVlans);
router.post('/:id/vlans', adminOnly, controller.oltCreateVlan);
router.get('/:id/onu-vlan', adminOnly, controller.oltOnuVlan);
router.post('/:id/onu/vlan', adminOnly, controller.oltSetOnuVlan);
router.post('/:id/save-config', adminOnly, controller.oltSaveConfig);
router.post('/:id/reboot', adminOnly, controller.oltRebootOlt);

module.exports = router;
