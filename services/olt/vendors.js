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
      oidSlots: { ...VSOL_EPON_OIDS },
      cliCommands: {},
      notes: 'VSOL EPON (e.g. V1600D4) via SNMPv2c. OIDs verified from the live collector ' +
        '(scripts/olt-collector.js). No ONU serial or status OID is published by this ' +
        'device, so those slots are unconfigured and status defaults to unknown; ' +
        'oid_overrides may supply them per device.'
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

module.exports = {
  VSOL_EPON_OIDS,
  OID_SLOT_NAMES,
  VENDOR_PROFILES,
  getVendorProfile,
  listVendorProfiles,
  missingOidSlots,
  normalizeVendor,
  normalizeTechnology
};
