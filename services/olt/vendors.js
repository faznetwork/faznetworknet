'use strict';

/**
 * OLT vendor profiles.
 *
 * Only VSOL EPON is verified: its OIDs come from the live VSOL SNMP poller
 * (scripts/olt-collector.js). Every other vendor/technology is explicitly
 * unverified — its OID slots are NAMED but null, and no enterprise OID is
 * guessed or invented. An unverified profile must surface
 * needs_verification with the exact missing slots instead of fake data.
 */

const VSOL_EPON_OIDS = Object.freeze({
  onuMacTable: '1.3.6.1.4.1.37950.1.1.5.12.1.1.2',
  onuSerialTable: null,
  onuStatusTable: null,
  onuRxPowerTable: '1.3.6.1.4.1.37950.1.1.5.12.2.1.8',
  onuTxPowerTable: '1.3.6.1.4.1.37950.1.1.5.12.2.1.7',
  learnedMacTable: '1.3.6.1.4.1.37950.1.1.5.10.3.8.1.1',
  learnedMacTypeTable: '1.3.6.1.4.1.37950.1.1.5.10.3.8.1.3',
  learnedMacPortTable: '1.3.6.1.4.1.37950.1.1.5.10.3.8.1.4'
});

const OID_SLOT_NAMES = Object.freeze([
  'onuMacTable',
  'onuSerialTable',
  'onuStatusTable',
  'onuRxPowerTable',
  'onuTxPowerTable',
  'learnedMacTable',
  'learnedMacTypeTable',
  'learnedMacPortTable'
]);

function unverifiedSlots() {
  const slots = {};
  for (const name of OID_SLOT_NAMES) slots[name] = null;
  return slots;
}

function unverifiedProfile(vendor, technology) {
  return {
    vendor,
    technology,
    verified: false,
    status: 'needs_verification',
    transports: ['snmp', 'telnet', 'ssh'],
    oidSlots: unverifiedSlots(),
    cliCommands: {
      listOnus: null,
      onuOpticalInfo: null,
      learnedMacs: null
    },
    notes: vendor + ' ' + technology.toUpperCase() + ' OIDs have not been verified against live hardware. ' +
      'Configure the OID slots per device via oid_overrides (network_devices.oid_overrides) ' +
      'after verifying them against the vendor MIB / a live device; polling is refused until then.'
  };
}

const VENDOR_PROFILES = Object.freeze({
  vsol: {
    epon: {
      vendor: 'vsol',
      technology: 'epon',
      verified: true,
      status: 'verified',
      transports: ['snmp'],
      // Connection protocols the panel can speak to this device. SNMP is
      // verified (see notes); the Web UI protocols are NOT verified — the
      // login URL, form field names and OPM Diag page paths of the
      // installed firmware have never been confirmed against a live OLT,
      // so the Web UI adapter parses the login form generically and
      // reports needs_verification instead of claiming a verified path.
      protocols: ['snmp', 'web-https', 'web-http'],
      protocolVerification: Object.freeze({
        snmp: 'verified',
        'web-https': 'needs_verification',
        'web-http': 'needs_verification'
      }),
      webuiVerified: false,
      oidSlots: { ...VSOL_EPON_OIDS },
      cliCommands: {},
      notes: 'VSOL EPON (e.g. V1600D4) via SNMPv2c. OIDs verified from the live collector ' +
        '(scripts/olt-collector.js). No ONU serial or status OID is published by this ' +
        'device, so those slots are unconfigured and status defaults to unknown; ' +
        'oid_overrides may supply them per device. The Web UI (HTTPS/HTTP) protocol ' +
        'is supported but UNVERIFIED: it speaks HTTP(S) to a forwarded Web UI port ' +
        '(e.g. public port 1101) with a generic login-form parser, and its page ' +
        'structure must be confirmed against the live firmware before it is trusted.'
    },
    gpon: unverifiedProfile('vsol', 'gpon')
  },
  bdcom: {
    epon: unverifiedProfile('bdcom', 'epon'),
    gpon: unverifiedProfile('bdcom', 'gpon')
  },
  'c-data': {
    epon: unverifiedProfile('c-data', 'epon'),
    gpon: unverifiedProfile('c-data', 'gpon')
  },
  huawei: {
    epon: unverifiedProfile('huawei', 'epon'),
    gpon: unverifiedProfile('huawei', 'gpon')
  },
  zte: {
    epon: unverifiedProfile('zte', 'epon'),
    gpon: unverifiedProfile('zte', 'gpon')
  }
});

function normalizeVendor(vendor) {
  // Strip spaces, underscores AND hyphens before matching: the device
  // record stores the vendor as entered ("V-SOL"), but the registry key
  // is "vsol" (no hyphen). The old version only replaced spaces and
  // underscores with "-", so "V-SOL" normalized to "v-sol", the profile
  // lookup missed, and a real VSOL EPON device was reported as
  // "not verified" with every OID slot missing.
  const value = String(vendor || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (value === 'cdata') return 'c-data';
  return value;
}

function normalizeTechnology(technology) {
  return String(technology || '').trim().toLowerCase();
}

function getVendorProfile(vendor, technology) {
  const entry = VENDOR_PROFILES[normalizeVendor(vendor)];
  if (!entry) return null;
  return entry[normalizeTechnology(technology)] || null;
}

function listVendorProfiles() {
  const profiles = [];
  for (const byTechnology of Object.values(VENDOR_PROFILES)) {
    for (const profile of Object.values(byTechnology)) profiles.push(profile);
  }
  return profiles;
}

/** Slot names whose OID is still null on the given profile. */
function missingOidSlots(profile) {
  if (!profile || !profile.oidSlots) return [...OID_SLOT_NAMES];
  return OID_SLOT_NAMES.filter((name) => !profile.oidSlots[name]);
}

/** Connection protocols the panel may use for a device. */
const DEVICE_PROTOCOLS = Object.freeze(['snmp', 'telnet', 'ssh', 'web-https', 'web-http']);

/** Normalise a stored protocol value; unknown/blank values fall back to 'snmp'. */
function normalizeProtocol(protocol) {
  const value = String(protocol || '').trim().toLowerCase();
  return DEVICE_PROTOCOLS.includes(value) ? value : 'snmp';
}

function isWebuiProtocol(protocol) {
  return normalizeProtocol(protocol) === 'web-https' || normalizeProtocol(protocol) === 'web-http';
}

/**
 * Verification status of one protocol on a profile: 'verified' or
 * 'needs_verification'. The VSOL EPON profile is verified for SNMP only;
 * its Web UI protocols are explicitly needs_verification. A profile with
 * no protocolVerification map reports every protocol as needs_verification
 * except when the profile itself is verified and the protocol is 'snmp'.
 */
function protocolVerificationStatus(profile, protocol) {
  const normalized = normalizeProtocol(protocol);
  if (profile?.protocolVerification && profile.protocolVerification[normalized]) {
    return profile.protocolVerification[normalized];
  }
  if (profile?.verified && normalized === 'snmp') return 'verified';
  return 'needs_verification';
}

module.exports = {
  VSOL_EPON_OIDS,
  OID_SLOT_NAMES,
  VENDOR_PROFILES,
  DEVICE_PROTOCOLS,
  getVendorProfile,
  listVendorProfiles,
  missingOidSlots,
  normalizeVendor,
  normalizeTechnology,
  normalizeProtocol,
  isWebuiProtocol,
  protocolVerificationStatus
};
