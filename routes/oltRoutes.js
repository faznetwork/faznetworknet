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

// Aggregate status (must precede /:id routes).
router.get('/status', adminOnly, controller.oltStatus);
router.get('/outages', adminOrStaff, controller.listOutages);
router.post('/outages/:id/resolve', adminOnly, controller.resolveOutage);

// 1-click ONU -> customer bind.
router.post('/bind', adminOnly, controller.bindOnu);

// Clear a customer's ONU link (a wrong or manual link).
router.post('/unbind', adminOnly, controller.unbindOnu);

// Customer 360 live telemetry (DB cache; optional bounded refresh).
router.get('/customers/:id/telemetry', adminOrStaff, controller.customerTelemetry);

// Per-device operations.
router.post('/:id/test', adminOnly, controller.testOlt);
router.post('/:id/sync', adminOnly, controller.syncOlt);
router.get('/:id/auto-match', adminOnly, controller.autoMatch);
router.get('/:id/inventory', adminOnly, controller.oltInventory);
router.patch('/inventory/:id/splitter', adminOnly, controller.updateOnuSplitter);

module.exports = router;
