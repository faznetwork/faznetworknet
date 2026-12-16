"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createConnectionRequest } = require("../services/connectionRequests");

test("createConnectionRequest stores resolved tenant + location pin", async () => {
  let captured;
  const db = { query: async (sql, params) => { captured = { sql, params }; return { rows: [{ id: 1 }] }; } };
  const pkgs = [{ id: 5, plan_name: "Home 45", rate_limit: "45M", price: 700 }];
  await createConnectionRequest(db, { name: "A", phone: "01712345678", address: "House 1",
    area: "Maligaon", package: 5, division: "Rangpur", district: "Panchagarh",
    upazila: "Atwari", union_name: "Balrampur", latitude: 26.1, longitude: 88.4 }, pkgs, 7);
  assert.match(captured.sql, /tenant_id/);
  assert.equal(captured.params[0], 7);
  assert.ok(captured.params.includes("Panchagarh"));
  assert.ok(captured.params.includes(26.1));
});
test("coverage/packages SQL tenant-scoped, Google Maps menu removed, Leaflet pin present", () => {
  assert.match(fs.readFileSync("controllers/connectionRequestController.js", "utf8"), /packages WHERE tenant_id=\$1/);
  assert.match(fs.readFileSync("controllers/publicPagesController.js", "utf8"), /tenant_id=\$1/);
  for (const f of ["views/admin.ejs", "views/partials/admin-shell-open.ejs"])
    assert.ok(!fs.readFileSync(f, "utf8").includes("/admin/network/maps"), f);
  const view = fs.readFileSync("views/new-connection.ejs", "utf8");
  assert.match(view, /leaflet/); assert.match(view, /Choose Package/);
  assert.match(view, /Use My Location/); assert.match(view, /Open in Google Maps/);
  assert.match(fs.readFileSync("db/schema.sql", "utf8"), /connection_requests ADD COLUMN IF NOT EXISTS latitude/);
});
