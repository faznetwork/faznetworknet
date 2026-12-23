"use strict";
// OLT multi-vendor adapters: VSOL EPON SNMP parsing, vendor profiles,
// the facade's needs_verification refusal, and the bounded SNMP/CLI
// transports. No live DB, no live network, no live OLT — the only network
// traffic is a UDP walk at 127.0.0.1 on an unused port, which must time
// out cleanly instead of hanging.
//
// NOTE on seams: services/olt/vsol.js destructures walkSnmp at require
// time, so the SNMP transport cannot be stubbed out from under pollVsol;
// pollVsol is therefore exercised against an unreachable host (it must
// reject fast) and through buildReadings + the OID constants directly.

const test = require("node:test");
const assert = require("node:assert/strict");

const vsol = require("../services/olt/vsol");
const { walkSnmp, createSnmpSession } = require("../services/olt/transports/snmp");
const { sshCommand, probeTcp } = require("../services/olt/transports/cli");
const net = require("node:net");
const {
  VSOL_EPON_OIDS,
  getVendorProfile,
  listVendorProfiles,
  missingOidSlots,
  normalizeVendor,
  normalizeTechnology
} = require("../services/olt/vendors");
const { pollDevice, testDevice } = require("../services/olt");

const UNUSED_PORT = 11619;

test("normalizeMac: Buffer 6-byte, colon/dash/compact forms; invalid -> null", () => {
  assert.equal(vsol.normalizeMac(Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff])), "aa:bb:cc:dd:ee:ff");
  assert.equal(vsol.normalizeMac(Buffer.from("aa:bb:cc:dd:ee:ff", "utf8")), "aa:bb:cc:dd:ee:ff");
  assert.equal(vsol.normalizeMac("AA:BB:CC:DD:EE:FF"), "aa:bb:cc:dd:ee:ff");
  assert.equal(vsol.normalizeMac("AA-BB-CC-DD-EE-FF"), "aa:bb:cc:dd:ee:ff");
  assert.equal(vsol.normalizeMac("aabbccddeeff"), "aa:bb:cc:dd:ee:ff");
  assert.equal(vsol.normalizeMac("AABBCCDDEEFF"), "aa:bb:cc:dd:ee:ff");
  assert.equal(vsol.normalizeMac("  aa:bb:cc:dd:ee:ff  "), "aa:bb:cc:dd:ee:ff");
  assert.equal(vsol.normalizeMac("not-a-mac"), null);
  assert.equal(vsol.normalizeMac("AA:BB:CC:DD:EE"), null);
  assert.equal(vsol.normalizeMac("GG:BB:CC:DD:EE:FF"), null);
  assert.equal(vsol.normalizeMac(""), null);
  assert.equal(vsol.normalizeMac(null), null);
  assert.equal(vsol.normalizeMac(undefined), null);
  assert.equal(vsol.normalizeMac(Buffer.from([0xaa, 0xbb, 0xcc])), null);
});

test("decodePower: Buffer int / numeric / string, /100, out-of-range -> null", () => {
  const minus2050 = Buffer.alloc(4);
  minus2050.writeInt32BE(-2050, 0);
  assert.equal(vsol.decodePower(minus2050), -20.5);
  assert.equal(vsol.decodePower(-2050), -20.5);
  assert.equal(vsol.decodePower("-2050"), -20.5);
  assert.equal(vsol.decodePower(150), 1.5);
  assert.equal(vsol.decodePower("150"), 1.5);
  assert.equal(vsol.decodePower(0), 0);
  assert.equal(vsol.decodePower(-5000), -50);
  assert.equal(vsol.decodePower(2000), 20);
  // Out of the -50..20 dBm window.
  assert.equal(vsol.decodePower(5000), null);
  assert.equal(vsol.decodePower(-6000), null);
  assert.equal(vsol.decodePower("99999"), null);
  // Unparseable input.
  assert.equal(vsol.decodePower(null), null);
  assert.equal(vsol.decodePower(undefined), null);
  assert.equal(vsol.decodePower("abc"), null);
  assert.equal(vsol.decodePower(""), null);
  assert.equal(vsol.decodePower(Buffer.from("abc", "utf8")), null);
  assert.equal(vsol.decodePower(Buffer.alloc(0)), null);
  assert.equal(vsol.decodePower(Number.NaN), null);
});

test("indexInfo: pon/onu pair and flat index forms", () => {
  assert.deepEqual(vsol.indexInfo("1.3"), { pon: 1, onu: 3, ponPort: "EPON0/1", onuId: "EPON0/1:3" });
  assert.deepEqual(vsol.indexInfo("2.10"), { pon: 2, onu: 10, ponPort: "EPON0/2", onuId: "EPON0/2:10" });
  assert.deepEqual(vsol.indexInfo("4.64"), { pon: 4, onu: 64, ponPort: "EPON0/4", onuId: "EPON0/4:64" });
  // Longer dotted prefixes resolve from the last two components.
  assert.deepEqual(vsol.indexInfo("1.2.3.4"), { pon: 3, onu: 4, ponPort: "EPON0/3", onuId: "EPON0/3:4" });
  // Flat index: 1..256 maps onto 4 PON ports x 64 ONUs.
  assert.deepEqual(vsol.indexInfo("1"), { pon: 1, onu: 1, ponPort: "EPON0/1", onuId: "EPON0/1:1" });
  assert.deepEqual(vsol.indexInfo("65"), { pon: 2, onu: 1, ponPort: "EPON0/2", onuId: "EPON0/2:1" });
  assert.deepEqual(vsol.indexInfo("256"), { pon: 4, onu: 64, ponPort: "EPON0/4", onuId: "EPON0/4:64" });
  assert.equal(vsol.indexInfo("0"), null);
  assert.equal(vsol.indexInfo("257"), null);
  assert.equal(vsol.indexInfo(""), null);
  assert.equal(vsol.indexInfo(null), null);
  assert.equal(vsol.indexInfo("abc"), null);
  assert.equal(vsol.indexInfo("1.300"), null); // last element out of both ranges
});

test("parseVsolOnuPort: 'EPON0/1:3' and variants", () => {
  assert.deepEqual(vsol.parseVsolOnuPort("EPON0/1:3"), { ponPort: "EPON0/1", onuId: "EPON0/1:3" });
  assert.deepEqual(vsol.parseVsolOnuPort("EPON0/4:64"), { ponPort: "EPON0/4", onuId: "EPON0/4:64" });
  assert.deepEqual(vsol.parseVsolOnuPort("PON 1:3"), { ponPort: "EPON0/1", onuId: "EPON0/1:3" });
  assert.deepEqual(vsol.parseVsolOnuPort("PON1/2"), { ponPort: "EPON0/1", onuId: "EPON0/1:2" });
  assert.deepEqual(vsol.parseVsolOnuPort("1.3"), { ponPort: "EPON0/1", onuId: "EPON0/1:3" });
  assert.deepEqual(vsol.parseVsolOnuPort(Buffer.from("EPON0/2:5", "utf8")), { ponPort: "EPON0/2", onuId: "EPON0/2:5" });
  assert.equal(vsol.parseVsolOnuPort("EPON0/5:1"), null);
  assert.equal(vsol.parseVsolOnuPort("EPON0/1:65"), null);
  assert.equal(vsol.parseVsolOnuPort(""), null);
  assert.equal(vsol.parseVsolOnuPort(null), null);
  assert.equal(vsol.parseVsolOnuPort("nonsense"), null);
});

test("buildReadings: mac+rx+tx rows joined by OID suffix into readings", () => {
  const now = new Date("2026-12-07T05:00:00.000Z");
  const readings = vsol.buildReadings({
    macRows: [
      { oid: VSOL_EPON_OIDS.onuMacTable + ".1.3", value: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]) },
      { oid: VSOL_EPON_OIDS.onuMacTable + ".2.1", value: "AA-BB-CC-DD-EE-01" },
      { oid: VSOL_EPON_OIDS.onuMacTable + ".3.1", value: "not-a-mac" }
    ],
    rxRows: [
      { oid: VSOL_EPON_OIDS.onuRxPowerTable + ".1.3", value: -2050 },
      { oid: VSOL_EPON_OIDS.onuRxPowerTable + ".2.1", value: -2600 }
    ],
    txRows: [
      { oid: VSOL_EPON_OIDS.onuTxPowerTable + ".1.3", value: 150 }
    ],
    learnedMacRows: [
      { mac: "aa:bb:cc:dd:ee:99", type: "dynamic", port: "EPON0/1:3" },
      { mac: "aa:bb:cc:dd:ee:98", type: "dynamic", port: "EPON0/2:1" }
    ],
    now
  });

  assert.equal(readings.length, 2, "invalid-MAC row must be skipped: " + JSON.stringify(readings));
  const first = readings.find((r) => r.onuId === "EPON0/1:3");
  assert.ok(first, "EPON0/1:3 reading present");
  assert.equal(first.onuMac, "aa:bb:cc:dd:ee:ff");
  assert.equal(first.ponPort, "EPON0/1");
  assert.equal(first.status, "unknown"); // no status OID on VSOL EPON
  assert.equal(first.rxPowerDbm, -20.5);
  assert.equal(first.txPowerDbm, 1.5);
  assert.equal(first.observedAt, "2026-12-07T05:00:00.000Z");
  assert.deepEqual(first.raw.clientMacs, ["aa:bb:cc:dd:ee:99"]);
  assert.equal(first.raw.snmpIndex, "1.3");

  const second = readings.find((r) => r.onuId === "EPON0/2:1");
  assert.ok(second, "EPON0/2:1 reading present");
  assert.equal(second.onuMac, "aa:bb:cc:dd:ee:01");
  assert.equal(second.rxPowerDbm, -26);
  assert.equal(second.txPowerDbm, null); // no TX row for this ONU
  assert.deepEqual(second.raw.clientMacs, ["aa:bb:cc:dd:ee:98"]);
});

test("buildReadings: status rows map online/offline/los when a status OID is given", () => {
  const readings = vsol.buildReadings({
    macRows: [
      { oid: VSOL_EPON_OIDS.onuMacTable + ".1.1", value: "aabbccddeeff" },
      { oid: VSOL_EPON_OIDS.onuMacTable + ".1.2", value: "aabbccddee01" },
      { oid: VSOL_EPON_OIDS.onuMacTable + ".1.3", value: "aabbccddee02" }
    ],
    rxRows: [],
    txRows: [],
    statusRows: [
      { oid: "1.3.6.1.4.1.37950.1.1.5.12.9.1.1.1", value: "online" },
      { oid: "1.3.6.1.4.1.37950.1.1.5.12.9.1.1.2", value: "2" },
      { oid: "1.3.6.1.4.1.37950.1.1.5.12.9.1.1.3", value: "los" }
    ],
    statusOid: "1.3.6.1.4.1.37950.1.1.5.12.9.1"
  });
  const byId = new Map(readings.map((r) => [r.onuId, r]));
  assert.equal(byId.get("EPON0/1:1").status, "online");
  assert.equal(byId.get("EPON0/1:2").status, "offline");
  assert.equal(byId.get("EPON0/1:3").status, "los");
});

test("buildLearnedMacRows: mac/type/port joined, dynamic only, MAC from index fallback", () => {
  const rows = vsol.buildLearnedMacRows({
    macRows: [
      { oid: VSOL_EPON_OIDS.learnedMacTable + ".6.170.187.204.221.238.255", value: Buffer.from([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]) },
      { oid: VSOL_EPON_OIDS.learnedMacTable + ".6.10.20.30.40.50.60", value: null },
      { oid: VSOL_EPON_OIDS.learnedMacTable + ".6.1.2.3.4.5.6", value: Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]) },
      { oid: VSOL_EPON_OIDS.learnedMacTable + ".6.9.9.9.9.9.9", value: Buffer.from([0x09, 0x09, 0x09, 0x09, 0x09, 0x09]) }
    ],
    typeRows: [
      { oid: VSOL_EPON_OIDS.learnedMacTypeTable + ".6.170.187.204.221.238.255", value: "1" },
      { oid: VSOL_EPON_OIDS.learnedMacTypeTable + ".6.10.20.30.40.50.60", value: "dynamic" },
      { oid: VSOL_EPON_OIDS.learnedMacTypeTable + ".6.1.2.3.4.5.6", value: "2" },
      { oid: VSOL_EPON_OIDS.learnedMacTypeTable + ".6.9.9.9.9.9.9", value: "1" }
    ],
    portRows: [
      { oid: VSOL_EPON_OIDS.learnedMacPortTable + ".6.170.187.204.221.238.255", value: "EPON0/1:3" },
      { oid: VSOL_EPON_OIDS.learnedMacPortTable + ".6.10.20.30.40.50.60", value: "EPON0/2:1" },
      { oid: VSOL_EPON_OIDS.learnedMacPortTable + ".6.1.2.3.4.5.6", value: "EPON0/1:1" }
      // No port row for 6.9.9.9.9.9.9 -> filtered out.
    ]
  });
  assert.equal(rows.length, 2, "static row and port-less row must be dropped: " + JSON.stringify(rows));
  assert.deepEqual(rows[0], { mac: "aa:bb:cc:dd:ee:ff", type: "1", port: "EPON0/1:3" });
  // MAC recovered from the OID suffix when the value itself is empty.
  assert.deepEqual(rows[1], { mac: "0a:14:1e:28:32:3c", type: "dynamic", port: "EPON0/2:1" });
});

test("every vendor profile exists for epon and gpon; only VSOL EPON is verified", () => {
  const vendors = ["vsol", "bdcom", "c-data", "huawei", "zte"];
  for (const vendor of vendors) {
    for (const technology of ["epon", "gpon"]) {
      const profile = getVendorProfile(vendor, technology);
      assert.ok(profile, vendor + " " + technology + " profile must exist");
      assert.equal(profile.vendor, vendor);
      assert.equal(profile.technology, technology);
    }
  }
  assert.equal(listVendorProfiles().length, 10);
  // Vendor/technology spellings are normalized.
  assert.equal(getVendorProfile("VSOL", "EPON").verified, true);
  assert.equal(getVendorProfile("cdata", "epon").vendor, "c-data");
  assert.equal(getVendorProfile("C-Data", "GPON").technology, "gpon");
  assert.equal(getVendorProfile("unknown-vendor", "epon"), null);
  assert.equal(getVendorProfile("vsol", "xgpon"), null);
});

test("VSOL EPON profile is verified with the exact live OIDs", () => {
  const profile = getVendorProfile("vsol", "epon");
  assert.equal(profile.verified, true);
  assert.equal(profile.status, "verified");
  assert.deepEqual(profile.oidSlots, VSOL_EPON_OIDS);
  assert.equal(profile.oidSlots.onuMacTable, "1.3.6.1.4.1.37950.1.1.5.12.1.1.2");
  assert.equal(profile.oidSlots.onuRxPowerTable, "1.3.6.1.4.1.37950.1.1.5.12.2.1.8");
  assert.equal(profile.oidSlots.onuTxPowerTable, "1.3.6.1.4.1.37950.1.1.5.12.2.1.7");
  assert.equal(profile.oidSlots.learnedMacTable, "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.1");
  assert.equal(profile.oidSlots.learnedMacTypeTable, "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.3");
  assert.equal(profile.oidSlots.learnedMacPortTable, "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.4");
  // No serial / status OID is published by this device.
  assert.equal(profile.oidSlots.onuSerialTable, null);
  assert.equal(profile.oidSlots.onuStatusTable, null);
  assert.deepEqual(missingOidSlots(profile), ["onuSerialTable", "onuStatusTable"]);
});

test("every other profile is unverified and lists all unconfigured OID slots", () => {
  const allSlots = [
    "onuMacTable", "onuSerialTable", "onuStatusTable", "onuRxPowerTable",
    "onuTxPowerTable", "learnedMacTable", "learnedMacTypeTable", "learnedMacPortTable"
  ];
  for (const profile of listVendorProfiles()) {
    if (profile.vendor === "vsol" && profile.technology === "epon") continue;
    assert.equal(profile.verified, false, profile.vendor + " " + profile.technology + " must be unverified");
    assert.equal(profile.status, "needs_verification");
    assert.deepEqual(missingOidSlots(profile), allSlots);
    for (const slot of allSlots) assert.equal(profile.oidSlots[slot], null);
  }
  assert.deepEqual(missingOidSlots(null), allSlots);
});

test("pollDevice/testDevice refuse unverified vendors with needs_verification and no fake data", async () => {
  for (const device of [
    { vendor: "huawei", technology: "gpon", management_ip: "192.0.2.10" },
    { vendor: "bdcom", technology: "epon", management_ip: "192.0.2.11" },
    { vendor: "zte", technology: "gpon", management_ip: "192.0.2.12" },
    { vendor: "c-data", technology: "epon", management_ip: "192.0.2.13" },
    { vendor: "vsol", technology: "gpon", management_ip: "192.0.2.14" }
  ]) {
    const poll = await pollDevice(device);
    assert.equal(poll.supported, false);
    assert.equal(poll.status, "needs_verification");
    assert.equal(poll.vendor, device.vendor);
    assert.equal(poll.technology, device.technology);
    assert.ok(Array.isArray(poll.missingOidSlots) && poll.missingOidSlots.length > 0, "must name the missing slots");
    assert.ok(poll.missingOidSlots.includes("onuMacTable"));
    assert.ok(!("readings" in poll), "must not invent readings: " + JSON.stringify(poll));
    assert.ok(!("onuCount" in poll) || poll.onuCount === 0);

    const probe = await testDevice(device);
    assert.equal(probe.supported, false);
    assert.equal(probe.reachable, false);
    assert.equal(probe.onuCount, 0);
    assert.equal(probe.ponPortsDetected, 0);
    assert.match(probe.error, /not verified|Missing OID/i);
  }
});

test("SNMP transport settles quickly with an error on an unreachable host (no hang)", async () => {
  // In the field this surfaces as the walk timeout; in sandboxes where UDP
  // sends are blocked it surfaces as a send error (EPERM). Either way the
  // walk must reject fast instead of hanging.
  const started = Date.now();
  await assert.rejects(
    () => walkSnmp({ host: "127.0.0.1", port: UNUSED_PORT, community: "public", oid: "1.3.6.1.2.1.1.1.0", timeoutMs: 500 }),
    /timed out|timeout|EPERM|EHOSTUNREACH|ENETUNREACH/i
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5000, "walk must settle quickly, took " + elapsed + "ms");
});

test("SNMP transport validates its inputs instead of hanging", async () => {
  assert.throws(() => createSnmpSession({ host: "", oid: "1.2.3" }), /SNMP host is required/);
  await assert.rejects(() => walkSnmp({ host: "127.0.0.1", port: UNUSED_PORT, timeoutMs: 500 }), /SNMP OID is required/);
  assert.throws(
    () => createSnmpSession({ host: "127.0.0.1", version: "v3", v3: {} }),
    /SNMPv3 requires a username/
  );
});

test("sshCommand validates inputs and settles fast on an unreachable host", async () => {
  assert.deepEqual(
    await sshCommand({ host: "", username: "admin", password: "secret", command: "show onu" }),
    { supported: false, error: "SSH host is required." }
  );
  const result = await sshCommand({
    host: "127.0.0.1",
    port: UNUSED_PORT,
    username: "admin",
    password: "secret",
    command: "show onu",
    timeoutMs: 500
  });
  assert.equal(result.supported, true);
  assert.ok(result.error, "unreachable SSH target must report an error");
});

test("pollVsol rejects fast on an unreachable host and validates its inputs", async () => {
  const started = Date.now();
  await assert.rejects(
    () => vsol.pollVsol({ management_ip: "127.0.0.1", snmp_port: UNUSED_PORT, vendor: "vsol", technology: "epon" }, { timeoutMs: 500 }),
    /timed out|timeout|EPERM|EHOSTUNREACH|ENETUNREACH/i
  );
  assert.ok(Date.now() - started < 5000, "pollVsol must not hang on a dead OLT");

  await assert.rejects(
    () => vsol.pollVsol({ vendor: "vsol", technology: "epon" }, { timeoutMs: 500 }),
    /no management IP/
  );
  await assert.rejects(
    () => vsol.pollVsol(
      { management_ip: "192.0.2.10", vendor: "vsol", technology: "epon", oid_overrides: { onuMacTable: null } },
      { timeoutMs: 500 }
    ),
    /missing required ONU OID slots/
  );
});

test("testVsol reports an unreachable VSOL device as supported but not reachable", async () => {
  const result = await vsol.testVsol(
    { management_ip: "127.0.0.1", snmp_port: UNUSED_PORT, vendor: "vsol", technology: "epon" },
    { timeoutMs: 500 }
  );
  assert.equal(result.supported, true);
  assert.equal(result.reachable, false);
  assert.equal(result.protocol, "snmp");
  assert.equal(result.vendor, "vsol");
  assert.equal(result.technology, "epon");
  assert.equal(result.ponPortsDetected, 0);
  assert.equal(result.onuCount, 0);
  assert.ok(typeof result.error === "string" && result.error.length > 0, "must carry a diagnostic");
  assert.ok(result.checkedAt, "must carry checkedAt");
});

test("normalizeVendor maps the stored 'V-SOL' spelling to the 'vsol' registry key", () => {
  // Regression: the device record stores the vendor as entered ("V-SOL"),
  // but the registry key is "vsol". The old normalizer only replaced
  // spaces/underscores with "-", so "V-SOL" became "v-sol", the profile
  // lookup missed, and a real VSOL EPON device was reported as
  // "not verified" with every OID slot missing.
  assert.equal(normalizeVendor("V-SOL"), "vsol");
  assert.equal(normalizeVendor("V_SOL"), "vsol");
  assert.equal(normalizeVendor("V SOL"), "vsol");
  assert.equal(normalizeVendor("vsol"), "vsol");
  assert.equal(normalizeVendor("VSOL"), "vsol");
  assert.equal(normalizeVendor("C-Data"), "c-data");
  assert.equal(normalizeVendor("CData"), "c-data");
  assert.equal(normalizeVendor("c_data"), "c-data");
  assert.equal(normalizeVendor("BDCOM"), "bdcom");
  assert.equal(normalizeVendor("Huawei"), "huawei");
  assert.equal(normalizeVendor("ZTE"), "zte");
  assert.equal(normalizeVendor(""), "");
  assert.equal(normalizeVendor(null), "");
});

test("getVendorProfile('V-SOL', 'epon') returns the verified VSOL profile", () => {
  const profile = getVendorProfile("V-SOL", "epon");
  assert.ok(profile, "profile must resolve for the stored vendor spelling");
  assert.equal(profile.verified, true);
  assert.equal(profile.status, "verified");
  assert.equal(profile.oidSlots.onuMacTable, "1.3.6.1.4.1.37950.1.1.5.12.1.1.2");
  assert.equal(profile.oidSlots.onuRxPowerTable, "1.3.6.1.4.1.37950.1.1.5.12.2.1.8");
  assert.equal(profile.oidSlots.onuTxPowerTable, "1.3.6.1.4.1.37950.1.1.5.12.2.1.7");
  // The VSOL publishes no serial/status OID, so those two slots stay null
  // by design — but the profile itself is verified, not needs_verification.
  assert.deepEqual(missingOidSlots(profile), ["onuSerialTable", "onuStatusTable"]);
});

test("testDevice dispatches a 'V-SOL' device with no stored technology to the VSOL adapter", async () => {
  // The live device record has vendor "V-SOL" and technology NULL (the
  // technology chip shows "—"). The facade must still dispatch to VSOL
  // EPON (the VSOL default) instead of returning needs_verification.
  const started = Date.now();
  const result = await testDevice(
    { vendor: "V-SOL", technology: null, management_ip: "127.0.0.1", snmp_port: UNUSED_PORT },
    { timeoutMs: 500 }
  );
  assert.ok(Date.now() - started < 5000, "must not hang on a dead OLT");
  assert.equal(result.supported, true, "must dispatch to the VSOL adapter, not needs_verification");
  assert.equal(result.vendor, "vsol");
  assert.equal(result.technology, "epon");
  assert.equal(result.protocol, undefined, "the facade exposes no protocol dimension");
  assert.equal(result.protocolVerification, undefined, "the facade exposes no protocol verification");
  assert.equal(result.reachable, false);
  assert.ok(typeof result.error === "string" && result.error.length > 0, "must carry a diagnostic");
  assert.ok(!/not verified/i.test(result.error), "must not report the vendor as unverified");
});

test("deviceSnmp falls back to the management port when no SNMP port is set", () => {
  // A port-forwarded OLT is reached on the one port the admin configured
  // (e.g. management_port 1102); an unset SNMP port must use it, not 161.
  assert.equal(vsol.deviceSnmp({ management_port: 1102 }).port, 1102);
  assert.equal(vsol.deviceSnmp({ managementIp: "10.0.0.2", managementPort: 1102 }).port, 1102);
  // An explicitly set SNMP port always wins over the management port.
  assert.equal(vsol.deviceSnmp({ snmp_port: 161, management_port: 1102 }).port, 161);
  assert.equal(vsol.deviceSnmp({ snmpPort: 1102, managementPort: 1102 }).port, 1102);
  // Nothing set at all: the SNMP default.
  assert.equal(vsol.deviceSnmp({}).port, 161);
  assert.equal(vsol.deviceSnmp({ management_ip: "10.0.0.2" }).port, 161);
});

test("probeTcp reports a listening TCP port as open and a closed port as closed", async () => {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const openPort = server.address().port;
  try {
    assert.equal(await probeTcp({ host: "127.0.0.1", port: openPort, timeoutMs: 1000 }), true);
    assert.equal(await probeTcp({ host: "127.0.0.1", port: UNUSED_PORT, timeoutMs: 1000 }), false);
    assert.equal(await probeTcp({ host: "", port: openPort }), false);
    assert.equal(await probeTcp({ host: "127.0.0.1", port: 0 }), false);
  } finally {
    server.close();
  }
});

test("testVsol on a TCP-only port says the port is a TCP (web UI / Telnet) forward, not SNMP", async () => {
  // Regression: the OLT's public port 1101 is a TCP forward (web UI), not
  // a UDP/SNMP forward, so the SNMP walk times out with a bare message.
  // The test must now say plainly that the port accepts TCP and is not
  // an SNMP forward, instead of leaving the admin to re-test it.
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const tcpPort = server.address().port;
  try {
    const started = Date.now();
    const result = await vsol.testVsol(
      { management_ip: "127.0.0.1", snmp_port: tcpPort, vendor: "vsol", technology: "epon" },
      { timeoutMs: 500 }
    );
    assert.ok(Date.now() - started < 10000, "must not hang on a TCP-only port");
    assert.equal(result.supported, true);
    assert.equal(result.reachable, false);
    assert.match(result.error, /accepts TCP connections/);
    assert.match(result.error, /web UI \/ Telnet forward/);
    assert.match(result.error, /not UDP\/SNMP/);
    assert.match(result.error, /local collector push/);
  } finally {
    server.close();
  }
});

test("testVsol on a closed port says the port did not accept a TCP connection either", async () => {
  const result = await vsol.testVsol(
    { management_ip: "127.0.0.1", snmp_port: UNUSED_PORT, vendor: "vsol", technology: "epon" },
    { timeoutMs: 500 }
  );
  assert.equal(result.supported, true);
  assert.equal(result.reachable, false);
  assert.match(result.error, /did not accept a TCP connection either/);
  assert.ok(!/accepts TCP connections/.test(result.error), "a closed port must not be reported as a TCP forward");
});

test("OLT form is simple: only Name, Vendor, IP, Port, Username, Password, Serial, Location — no Protocol, connection mode, SNMP or OID fields", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const adminEjs = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  // The eight simple fields the form keeps.
  for (const id of ["oltName", "oltVendor", "oltManagementIp", "oltManagementPort", "oltManagementUsername", "oltManagementPassword", "oltSerialNumber", "oltLocation"]) {
    assert.ok(adminEjs.includes('id="' + id + '"'), "the OLT form must keep the " + id + " field");
  }
  // Everything removed: Protocol select, connection mode, SNMP fields,
  // OID overrides, Technology/Model/Notes, and the 1101 warning text.
  for (const gone of ["oltProtocol", "oltConnectionMode", "oltConnectionHint", "oltSnmpVersion", "oltSnmpPort", "oltSnmpCommunity", "oltOidOverrides", "oltTechnology", "oltModel", "oltNotes", "updateOltProtocolFields", "oltProtocolLabel"]) {
    assert.ok(!adminEjs.includes(gone), "the OLT form must not contain " + gone);
  }
  assert.ok(!adminEjs.includes('value="web-https"'), "the OLT form must not offer a Web UI protocol");
  assert.ok(!adminEjs.includes('value="web-http"'), "the OLT form must not offer a Web UI protocol");
  assert.ok(!adminEjs.includes("choose the Web UI (HTTPS/HTTP) protocol"), "the 1101 warning text must be gone from the OLT form");
  // The card keeps vendor + technology badges only — no mode/protocol badges.
  assert.ok(!adminEjs.includes("Via MikroTik"), "the OLT card must not show a connection-mode badge");
  assert.ok(!adminEjs.includes("oltProtocolLabel"), "the OLT card must not render a protocol badge");
});
