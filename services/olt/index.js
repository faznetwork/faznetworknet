'use strict';

/**
 * OLT adapter registry / facade.
 *
 * Dispatches by device vendor + technology. Only VSOL EPON is verified and
 * polls live data; every other vendor/technology returns needs_verification
 * with the exact missing OID slots — never fake readings.
 */
const { getVendorProfile, listVendorProfiles, missingOidSlots, normalizeVendor, normalizeTechnology, normalizeProtocol, isWebuiProtocol, protocolVerificationStatus } = require('./vendors');
const vsol = require('./vsol');
const vsolWebui = require('./vsolWebui');
const { matchOnusToCustomers } = require('./autoMatch');
const { rxHealthBand, getTelemetryFreshness } = require('./telemetryHealth');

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

function deviceProtocol(device) {
  return normalizeProtocol(device?.protocol);
}

async function pollDevice(device, opts = {}) {
  const vendor = deviceVendor(device);
  const technology = deviceTechnology(device);
  if (vendor === 'vsol' && technology === 'epon') {
    // Protocol dimension: Web UI (HTTPS/HTTP) speaks HTTP(S) to a forwarded
    // Web UI TCP port (e.g. 1101); SNMP/others keep the existing SNMP path.
    // The Web UI protocol is NOT verified — the result carries the
    // needs_verification marker from the registry, never a verified claim.
    if (isWebuiProtocol(deviceProtocol(device))) {
      const profile = getVendorProfile(vendor, technology);
      const result = await vsolWebui.pollWebui(device, opts);
      return {
        supported: true,
        status: 'ok',
        vendor,
        technology,
        protocol: deviceProtocol(device),
        verified: false,
        protocolVerification: protocolVerificationStatus(profile, deviceProtocol(device)),
        ...result
      };
    }
    const result = await vsol.pollVsol(device, opts);
    return { supported: true, status: 'ok', vendor, technology, ...result };
  }
  return needsVerification(device);
}

async function testDevice(device, opts = {}) {
  const vendor = deviceVendor(device);
  const technology = deviceTechnology(device);
  if (vendor === 'vsol' && technology === 'epon') {
    if (isWebuiProtocol(deviceProtocol(device))) {
      const profile = getVendorProfile(vendor, technology);
      const result = await vsolWebui.testWebui(device, opts);
      return {
        ...result,
        verified: false,
        protocolVerification: protocolVerificationStatus(profile, deviceProtocol(device))
      };
    }
    return vsol.testVsol(device, opts);
  }
  const verification = needsVerification(device);
  return {
    supported: false,
    reachable: false,
    protocol: null,
    authOk: null,
    vendor,
    technology,
    ponPortsDetected: 0,
    onuCount: 0,
    error: verification.message,
    checkedAt: new Date().toISOString()
  };
}

module.exports = {
  getVendorProfile,
  listVendorProfiles,
  missingOidSlots,
  pollDevice,
  testDevice,
  matchOnusToCustomers,
  rxHealthBand,
  getTelemetryFreshness
};
