const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const service = require("../services/mikrotikService");
const src = fs.readFileSync(path.join(__dirname, "..", "services", "mikrotikService.js"), "utf8");
const adminApp = fs.readFileSync(path.join(__dirname, "..", "public", "js", "admin-app.js"), "utf8");

test("Monitor Usage RX/TX: interface counters map to session bytesIn/bytesOut", async () => {
  const runtime = service.MikroTikService ? new service.MikroTikService() : null;
  assert.ok(runtime && typeof runtime._interfaceBytesByUsername === "function", "helper exists");
  const connection = {
    write: async (cmd) => {
      assert.equal(cmd, "/interface/print");
      return [
        { name: "<pppoe-muslim1234>", "rx-byte": "123456789", "tx-byte": "987654321" },
        { name: "ether1", "rx-byte": "1", "tx-byte": "2" },
      ];
    },
  };
  const map = await runtime._interfaceBytesByUsername(connection);
  assert.deepEqual(map.get("muslim1234"), { bytesIn: "123456789", bytesOut: "987654321" });
});

test("active session mapping falls back to interface counters (ppp/active has no bytes)", () => {
  assert.match(src, /bytesIn: this\._str\(item\["bytes-in"\]\) \|\| counters\.bytesIn/);
  assert.match(src, /bytesOut: this\._str\(item\["bytes-out"\]\) \|\| counters\.bytesOut/);
  // Frontend Monitor Usage reads exactly these fields.
  assert.match(adminApp, /formatBytes\(session\.bytesIn\)/);
  assert.match(adminApp, /formatBytes\(session\.bytesOut\)/);
});
