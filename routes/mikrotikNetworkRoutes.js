'use strict';

const express = require('express');
const controller = require('../controllers/mikrotikNetworkController');
const { requireRole } = require('../middleware/rbac');

const router = express.Router();

// Strictly admin-only (super_admin, tenant_admin, admin); never staff or reseller.
router.use(requireRole(['super_admin', 'tenant_admin', 'admin']));

router.get('/devices/:routerId/resources', controller.getResources);

// PPPoE Servers
router.post('/devices/:routerId/pppoe-servers', controller.createPppoeServer);
router.put('/devices/:routerId/pppoe-servers/:itemId', controller.updatePppoeServer);
router.patch('/devices/:routerId/pppoe-servers/:itemId/toggle', controller.togglePppoeServer);
router.delete('/devices/:routerId/pppoe-servers/:itemId', controller.deletePppoeServer);

// Hotspot Servers
router.post('/devices/:routerId/hotspot-servers', controller.createHotspotServer);
router.put('/devices/:routerId/hotspot-servers/:itemId', controller.updateHotspotServer);
router.patch('/devices/:routerId/hotspot-servers/:itemId/toggle', controller.toggleHotspotServer);
router.delete('/devices/:routerId/hotspot-servers/:itemId', controller.deleteHotspotServer);

// VLANs
router.post('/devices/:routerId/vlans', controller.createVlan);
router.put('/devices/:routerId/vlans/:itemId', controller.updateVlan);
router.patch('/devices/:routerId/vlans/:itemId/toggle', controller.toggleVlan);
router.delete('/devices/:routerId/vlans/:itemId', controller.deleteVlan);

// Bridges & Bridge Ports
router.post('/devices/:routerId/bridges', controller.createBridge);
router.put('/devices/:routerId/bridges/:itemId', controller.updateBridge);
router.delete('/devices/:routerId/bridges/:itemId', controller.deleteBridge);
router.post('/devices/:routerId/bridge-ports', controller.addBridgePort);
router.put('/devices/:routerId/bridge-ports/:itemId', controller.updateBridgePort);
router.delete('/devices/:routerId/bridge-ports/:itemId', controller.removeBridgePort);

// Firewall (filter, nat, mangle)
router.post('/devices/:routerId/firewall/:table', controller.addFirewallRule);
router.put('/devices/:routerId/firewall/:table/:itemId', controller.updateFirewallRule);
router.patch('/devices/:routerId/firewall/:table/:itemId/toggle', controller.toggleFirewallRule);
router.delete('/devices/:routerId/firewall/:table/:itemId', controller.deleteFirewallRule);

module.exports = router;
