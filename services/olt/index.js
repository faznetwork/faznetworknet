'use strict';

/**
 * OLT adapter registry / facade.
 *
 * Dispatches by device vendor + technology. Only VSOL EPON is verified and
 * polls live data; every other vendor/technology returns needs_verification
 * with the exact missing OID slots — never fake readings.
 */
const { getVendorProfile, listVendorProfiles, missingOidSlots, normalizeVendor, normalizeTechnology } = require('./vendors');
const vsol = require('./vsol');
const { matchOnusToCustomers } = require('./autoMatch');
const { classifyOpticalSignal, rxHealthBand, getTelemetryFreshness } = require('./telemetryHealth');

function deviceVendor(device) {
  return normalizeVendor(device?.vendor);
}

function deviceTechnology(device) {
  const technology = normalizeTechnology(device?.technology);
  // VSOL hardware in the field is EPON unless the record says otherwise.
  if (!technology && deviceVendor(device) === 'vsol') return 'epon';
  return technology || 'epon';
}

function needsVerification(device) {
  const profile = getVendorProfile(deviceVendor(device), deviceTechnology(device));
  const slots = missingOidSlots(profile);
  return {
    supported: false,
    status: 'needs_verification',
    vendor: deviceVendor(device) || null,
    technology: deviceTechnology(device),
    missingOidSlots: slots,
    message: 'OLT vendor ' + (device?.vendor || 'unknown') + ' (' + deviceTechnology(device).toUpperCase() + ') is not verified. ' +
      'Missing OID slots: ' + (slots.length ? slots.join(', ') : 'none configured') + '. ' +
      'Verify the OIDs against the vendor MIB / a live device and configure them via oid_overrides; no data is invented.'
  };
}

async function pollDevice(device, opts = {}) {
  const vendor = deviceVendor(device);
  const technology = deviceTechnology(device);
  if (vendor === 'vsol' && technology === 'epon') {
    // VSOL EPON always polls via SNMP — there is no protocol dimension.
    const result = await vsol.pollVsol(device, opts);
    return { supported: true, status: 'ok', vendor, technology, ...result };
  }
  return needsVerification(device);
}

async function testDevice(device, opts = {}) {
  const vendor = deviceVendor(device);
  const technology = deviceTechnology(device);
  if (vendor === 'vsol' && technology === 'epon') {
    const result = await vsol.testVsol(device, opts);
    // The SNMP poller reports protocol: 'snmp' in its own shape; the
    // facade exposes no protocol dimension, so it is stripped here.
    const { protocol, ...rest } = result;
    void protocol;
    return rest;
  }
  const verification = needsVerification(device);
  return {
    supported: false,
    reachable: false,
    authOk: null,
    vendor,
    technology,
    ponPortsDetected: 0,
    onuCount: 0,
    error: verification.message,
    checkedAt: new Date().toISOString()
  };
}

function hasSshCredentials(device) {
  const ip = String(device?.management_ip || device?.managementIp || '').trim();
  const user = String(device?.management_username || device?.managementUsername || '').trim();
  const hasPass = Boolean(
    device?.hasManagementPassword ||
    device?.encryptedManagementPassword ||
    device?.management_password ||
    device?.managementPassword
  );
  return Boolean(ip && user && hasPass);
}

function hasSnmpCredentials(device) {
  const ip = String(device?.management_ip || device?.managementIp || '').trim();
  const hasComm = Boolean(
    device?.hasSnmpCommunity ||
    device?.snmpCommunityEncrypted ||
    device?.snmp_community ||
    device?.snmpCommunity
  );
  return Boolean(ip && hasComm);
}

function capabilities(device) {
  const verified = deviceVendor(device) === 'vsol' && deviceTechnology(device) === 'epon';
  const ssh = verified && hasSshCredentials(device);
  const snmp = verified && hasSnmpCredentials(device);
  return {
    instant_reboot: ssh,
    scheduled_reboot: verified,
    enable_onu: false,
    disable_onu: false,
    reset_onu: ssh,
    deregister_onu: ssh,
    live_uplink_traffic: snmp
  };
}

module.exports = {
  capabilities,
  getVendorProfile,
  listVendorProfiles,
  missingOidSlots,
  pollDevice,
  testDevice,
  matchOnusToCustomers,
  classifyOpticalSignal,
  rxHealthBand,
  getTelemetryFreshness
};
