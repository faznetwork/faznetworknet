"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const service = require("../services/connectionRequests");
const controller = require("../controllers/connectionRequestController");
const db = require("../db");
const appSettingsService = require("../services/appSettings");
const whatsappService = require("../services/whatsappService");
const smsService = require("../services/smsService");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

const PACKAGES = [
  { id: 1, plan_name: "Home 500", profile_name: "Home 500", rate_limit: "45 Mbps", price: 500, duration_months: 1 },
  { id: 2, plan_name: "Home 700", profile_name: "Home 700", rate_limit: "80 Mbps", price: 700, duration_months: 1 },
];

const VALID = {
  name: "Test Customer",
  phone: "01712345678",
  address: "House 1, Road 2, Test Area",
  area: "Test Area",
  package: "1",
};

test("validation rejects a missing name", () => {
  const checked = service.validateConnectionRequest({ ...VALID, name: "  " }, PACKAGES);
  assert.equal(checked.ok, false);
  assert.ok(checked.errors.some((e) => e.field === "name"));
});

test("validation rejects a missing phone and an invalid phone", () => {
  const missing = service.validateConnectionRequest({ ...VALID, phone: "" }, PACKAGES);
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((e) => e.field === "phone"));
  for (const bad of ["123", "017123", "01212345678", "8801212345678", "abc"]) {
    const checked = service.validateConnectionRequest({ ...VALID, phone: bad }, PACKAGES);
    assert.equal(checked.ok, false, "phone " + bad + " should be rejected");
    assert.ok(checked.errors.some((e) => e.field === "phone"));
  }
});

test("validation rejects a missing address and a missing area", () => {
  const noAddress = service.validateConnectionRequest({ ...VALID, address: "" }, PACKAGES);
  assert.equal(noAddress.ok, false);
  assert.ok(noAddress.errors.some((e) => e.field === "address"));
  const noArea = service.validateConnectionRequest({ ...VALID, area: " " }, PACKAGES);
  assert.equal(noArea.ok, false);
  assert.ok(noArea.errors.some((e) => e.field === "area"));
});

test("validation rejects an unknown package id and an unknown package name", () => {
  const badId = service.validateConnectionRequest({ ...VALID, package: "999" }, PACKAGES);
  assert.equal(badId.ok, false);
  assert.ok(badId.errors.some((e) => e.field === "package"));
  const badName = service.validateConnectionRequest({ ...VALID, package: "No Such Plan" }, PACKAGES);
  assert.equal(badName.ok, false);
  assert.ok(badName.errors.some((e) => e.field === "package"));
  const noPackage = service.validateConnectionRequest({ ...VALID, package: "" }, PACKAGES);
  assert.equal(noPackage.ok, false);
});

test("validation accepts a package by name and normalises the phone to 880-form", () => {
  const checked = service.validateConnectionRequest({ ...VALID, phone: "+8801712345678", package: "home 700" }, PACKAGES);
  assert.equal(checked.ok, true);
  assert.equal(checked.value.phone, "8801712345678");
  assert.equal(checked.value.package_id, 2);
  assert.equal(checked.value.package_name, "Home 700");
  assert.equal(checked.value.package_speed, "80 Mbps");
  assert.equal(checked.value.package_price, 700);
});

test("submit saves a lead with status pending", async () => {
  const seen = [];
  const fakeDb = {
    async query(sql, params = []) {
      seen.push({ sql: String(sql), params });
      if (String(sql).startsWith("INSERT INTO connection_requests")) {
        return { rows: [{ id: 42, name: params[1], phone: params[2], address: params[3], area: params[4], package_id: params[5], package_name: params[6], package_speed: params[7], package_price: params[8], status: "pending" }] };
      }
      throw new Error("unexpected query: " + sql);
    },
  };
  const saved = await service.createConnectionRequest(fakeDb, VALID, PACKAGES);
  assert.equal(saved.status, "pending");
  assert.equal(saved.phone, "8801712345678");
  assert.equal(saved.package_name, "Home 500");
  assert.equal(seen.length, 1);
  assert.ok(seen[0].sql.includes("INSERT INTO connection_requests"));
  assert.ok(seen[0].params.includes("pending"));
});

test("status transitions only allow the four statuses", async () => {
  const fakeDb = {
    async query(sql, params = []) {
      return { rows: [{ id: 7, status: params[0] }] };
    },
  };
  for (const status of ["pending", "contacted", "installed", "cancelled"]) {
    const updated = await service.updateConnectionRequest(fakeDb, 7, { status });
    assert.equal(updated.status, status);
  }
  for (const bad of ["done", "OPEN", "", "resolved", "in_progress"]) {
    await assert.rejects(() => service.updateConnectionRequest(fakeDb, 7, { status: bad }), /Status must be/);
  }
  await assert.rejects(() => service.updateConnectionRequest(fakeDb, 7, {}), /Nothing to update/);
});

test("list rejects an unknown status filter and accepts all and each status", async () => {
  const fakeDb = {
    async query(sql) {
      return { rows: [] };
    },
  };
  await assert.rejects(() => service.listConnectionRequests(fakeDb, "done"), /Unknown status filter/);
  for (const filter of ["all", "pending", "contacted", "installed", "cancelled"]) {
    const rows = await service.listConnectionRequests(fakeDb, filter);
    assert.deepEqual(rows, []);
  }
});

test("migration SQL is idempotent and constrains status", () => {
  const migration = read("migrations/20261204_connection_requests.sql");
  assert.ok(migration.includes("CREATE TABLE IF NOT EXISTS connection_requests"));
  assert.ok(migration.includes("CHECK (status IN ('pending','contacted','installed','cancelled'))"));
  assert.ok(migration.includes("DEFAULT 'pending'"));
  assert.ok(migration.includes("CREATE INDEX IF NOT EXISTS idx_connection_requests_status_created"));
  assert.ok(migration.includes("package_name"));
  assert.ok(migration.includes("package_speed"));
  assert.ok(migration.includes("package_price"));
  const schema = read("db/schema.sql");
  assert.ok(schema.includes("CREATE TABLE IF NOT EXISTS connection_requests"));
});

test("public submit saves the lead even when admin notification fails", async () => {
  const originalQuery = db.query;
  const originalGetAllSettings = appSettingsService.getAllSettings;
  const originalSendMessage = whatsappService.sendMessage;
  const originalSendSms = smsService.sendSms;
  const calls = [];
  db.query = async (sql, params = []) => {
    const text = String(sql);
    calls.push(text);
    if (text.startsWith("SELECT id,plan_name")) return { rows: PACKAGES };
    if (text.startsWith("INSERT INTO connection_requests")) {
      return { rows: [{ id: 99, name: params[0], phone: params[1], address: params[2], area: params[3], package_id: params[4], package_name: params[5], package_speed: params[6], package_price: params[7], status: "pending", created_at: new Date().toISOString() }] };
    }
    throw new Error("unexpected query: " + text);
  };
  // PC-like conditions: WhatsApp socket not connected, SMS gateway disabled.
  appSettingsService.getAllSettings = async () => ({ whatsapp_number: "8801339932887", support_phone: "01339932887" });
  whatsappService.sendMessage = async () => { throw new Error("WhatsApp is not linked. Open Notification Hub and connect the WhatsApp device first."); };
  smsService.sendSms = async () => ({ success: true, skipped: true, reason: "sms_gateway_disabled" });
  const res = {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
  try {
    await controller.submitConnectionRequest({ body: { ...VALID } }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.id, 99);
    assert.equal(res.payload.status, "pending");
    assert.equal(res.payload.notification.success, false);
    assert.ok(calls.some((sql) => sql.includes("INSERT INTO connection_requests")));
  } finally {
    db.query = originalQuery;
    appSettingsService.getAllSettings = originalGetAllSettings;
    whatsappService.sendMessage = originalSendMessage;
    smsService.sendSms = originalSendSms;
  }
});

test("public submit rejects invalid input with 400 and does not insert", async () => {
  const originalQuery = db.query;
  let inserts = 0;
  db.query = async (sql) => {
    if (String(sql).startsWith("SELECT id,plan_name")) return { rows: PACKAGES };
    if (String(sql).startsWith("INSERT INTO connection_requests")) inserts += 1;
    return { rows: [] };
  };
  const res = {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
  try {
    await controller.submitConnectionRequest({ body: { ...VALID, phone: "123" } }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.success, false);
    assert.equal(inserts, 0);
  } finally {
    db.query = originalQuery;
  }
});

test("landing page Get Connected buttons link to the new-connection form", () => {
  const indexView = (read("views/index.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
  assert.ok(indexView.includes('href="/new-connection?package='));
  assert.ok(!indexView.includes('<button type="button" class="cta-primary" data-open-support>Get Connected'));
  const formView = (read("views/new-connection.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
  for (const field of ["reqName", "reqPhone", "reqAddress", "reqArea", "reqPackage"]) {
    assert.ok(formView.includes('id="' + field + '"'), "form is missing " + field);
  }
  assert.ok(formView.includes("/api/public/connection-requests"));
  for (const jargon of ["PPPoE", "RouterOS", "MikroTik", "Dual-WAN", "Starlink"]) {
    assert.ok(!formView.includes(jargon), "form exposes internal jargon: " + jargon);
  }
});

test("routes and admin view are wired for connection requests", () => {
  const server = read("server.js");
  assert.ok(server.includes('app.get("/new-connection"'));
  assert.ok(server.includes('app.use("/api/admin/connection-requests"'));
  const publicRoutes = read("routes/publicRoutes.js");
  assert.ok(publicRoutes.includes('router.post("/connection-requests"'));
  const adminRoutes = read("routes/connectionRequestRoutes.js");
  assert.ok(adminRoutes.includes("router.get('/',"));
  assert.ok(adminRoutes.includes("router.patch('/:id'"));
  const adminView = (read("views/admin.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.ok(adminView.includes('href="/admin/connection-requests"'));
  assert.ok(adminView.includes('id="view-connection-requests"'));
  assert.ok(adminView.includes("'/admin/connection-requests': { view: 'connection-requests' }"));
  assert.ok(adminView.includes("case 'connection-requests': return callIfAvailable('loadConnectionRequests');"));
  assert.ok(adminView.includes("window.jsonFetch('/api/admin/connection-requests?status='"));
  assert.ok(adminView.includes("window.loadConnectionRequests = async function"));
});

test("new-connection view renders with real locals and preselects the package", () => {
  const ejs = require("ejs");
  const view = read("views/new-connection.ejs");
  const html = ejs.render(view, {
    brandSettings: { company_name: "FAZ NETWORK", logo_url: "", office_address: "Maligaon, Sarkar Para, Atwari, Panchagarh", support_phone: "01339932887", footer_copyright: "© {year} {company_name}. All Rights Reserved." },
    packages: PACKAGES,
    selectedPackage: "2",
    helpline: "01339932887",
    error: null,
    success: null,
  }, { filename: path.join(__dirname, "..", "views", "new-connection.ejs") });
  assert.ok(html.includes('id="newConnectionForm"'));
  assert.ok(html.includes('value="2" selected'));
  assert.ok(html.includes("Home 700"));
  assert.ok(!html.includes("PPPoE"));
});
