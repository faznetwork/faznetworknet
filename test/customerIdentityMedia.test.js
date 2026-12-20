"use strict";
// Customer identity media: permanent PostgreSQL (bytea) storage.
// - uploadIdentityPhotos stores bytes in customer_identity_media and returns
//   stable /api/customers/<id>/media/<slot> URLs (never /uploads/...).
// - GET /api/customers/:id/media/:slot streams the stored bytes back.
// - Editing a customer without re-uploading never touches media rows or URLs.
// - Deleting a customer removes media rows via ON DELETE CASCADE and
//   unlinks any legacy /uploads/... disk file best-effort.
// - A stale disk URL renders the initials/empty fallback, never a broken image.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const tmpDir = path.join(__dirname, "tmp-customer-identity-media");
process.env.CUSTOMER_PHOTO_UPLOAD_DIR = tmpDir;

const controller = require("../controllers/customerController");
const db = require("../db");

const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const tinyJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

function cleanTmp() { fs.rmSync(tmpDir, { recursive: true, force: true }); fs.mkdirSync(tmpDir, { recursive: true }); }
function mockRes() {
  return {
    statusCode: 200, payload: null, headers: {}, body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    send(body) { this.body = body; return this; }
  };
}
function pngFile() { return { buffer: tinyPng, mimetype: "image/png", originalname: "photo.png", size: tinyPng.length }; }
function jpgFile() { return { buffer: tinyJpg, mimetype: "image/jpeg", originalname: "photo.jpg", size: tinyJpg.length }; }

// In-memory stand-in for customer_identity_media + customers row.
function installMediaMock(row) {
  const original = db.query;
  const originalWithTransaction = db.withTransaction;
  const seen = [];
  const media = new Map();
  // Track the row like real Postgres: UPDATE ... RETURNING returns the
  // whole row, so untouched URL columns keep their stored values.
  const state = row ? { ...row } : null;
  const answer = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.startsWith("SELECT * FROM customers")) return { rows: state ? [{ ...state }] : [] };
    if (sql.startsWith("INSERT INTO customer_identity_media")) {
      media.set(params[1], { mime: params[2], data: params[3], size_bytes: params[4] });
      return { rows: [] };
    }
    if (sql.startsWith("DELETE FROM customer_identity_media")) {
      media.delete(params[1]);
      return { rows: [] };
    }
    if (sql.startsWith("SELECT mime, data, size_bytes FROM customer_identity_media")) {
      const stored = media.get(params[1]);
      return { rows: stored ? [{ mime: stored.mime, data: stored.data, size_bytes: stored.size_bytes }] : [] };
    }
    if (sql.startsWith("UPDATE customers SET")) {
      const cols = [...sql.matchAll(/(\w+)=\$\d+/g)].map((m) => m[1]);
      if (state) cols.forEach((col, i) => { state[col] = params[i]; });
      return { rows: [{ photo_url: state?.photo_url ?? null, nid_front_url: state?.nid_front_url ?? null, nid_back_url: state?.nid_back_url ?? null }] };
    }
    throw new Error("Unexpected identity media query: " + sql);
  };
  db.query = answer;
  db.withTransaction = async (callback) => callback({ query: answer });
  return { original, originalWithTransaction, seen, media };
}
function restoreMediaMock(installed) {
  db.query = installed.original;
  db.withTransaction = installed.originalWithTransaction;
}

test("upload stores bytes in PostgreSQL and returns stable API URLs, nothing on disk", async () => {
  cleanTmp();
  const row = { id: 42, username: "cust42", photo_url: null, nid_front_url: null, nid_back_url: null };
  const installed = installMediaMock(row);
  try {
    const res = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { photo: [pngFile()], nid_back: [pngFile()] }, body: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.photo_url, "/api/customers/42/media/photo");
    assert.equal(res.payload.nid_back_url, "/api/customers/42/media/nid_back");
    assert.equal(res.payload.nid_front_url, null);
    assert.equal(fs.readdirSync(tmpDir).length, 0, "no file may be written to disk");
    assert.equal(installed.media.size, 2);
    assert.ok(installed.media.get("photo").data.equals(tinyPng));
    assert.equal(installed.media.get("photo").mime, "image/png");
    assert.equal(installed.media.get("photo").size_bytes, tinyPng.length);
    assert.ok(installed.media.get("nid_back").data.equals(tinyPng));
  } finally { restoreMediaMock(installed); cleanTmp(); }
});

test("serving endpoint returns the exact stored bytes with the stored mime", async () => {
  cleanTmp();
  const row = { id: 42, username: "cust42", photo_url: null, nid_front_url: null, nid_back_url: null };
  const installed = installMediaMock(row);
  try {
    const uploadRes = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { photo: [pngFile()] }, body: {} }, uploadRes);
    assert.equal(uploadRes.statusCode, 200);
    const res = mockRes();
    await controller.getCustomerMedia({ params: { id: "42", slot: "photo" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "image/png");
    assert.equal(res.headers["content-length"], String(tinyPng.length));
    assert.ok(Buffer.isBuffer(res.body) && res.body.equals(tinyPng), "served bytes must equal the uploaded bytes");
  } finally { restoreMediaMock(installed); cleanTmp(); }
});

test("serving endpoint returns 404 when no media exists, for unknown slots and unknown customers", async () => {
  cleanTmp();
  const row = { id: 42, username: "cust42", photo_url: null, nid_front_url: null, nid_back_url: null };
  const installed = installMediaMock(row);
  try {
    const uploadRes = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { photo: [pngFile()] }, body: {} }, uploadRes);
    assert.equal(uploadRes.statusCode, 200);
    const missing = mockRes();
    await controller.getCustomerMedia({ params: { id: "42", slot: "nid_front" } }, missing);
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.payload.success, false);
    const badSlot = mockRes();
    await controller.getCustomerMedia({ params: { id: "42", slot: "selfie" } }, badSlot);
    assert.equal(badSlot.statusCode, 404);
    const noCustomer = mockRes();
    const noRow = installMediaMock(null);
    try {
      await controller.getCustomerMedia({ params: { id: "999", slot: "photo" } }, noCustomer);
    } finally { restoreMediaMock(noRow); }
    assert.equal(noCustomer.statusCode, 404);
  } finally { restoreMediaMock(installed); cleanTmp(); }
});

test("re-uploading a slot replaces the bytes but keeps the same stable URL", async () => {
  cleanTmp();
  const row = { id: 42, username: "cust42", photo_url: null, nid_front_url: null, nid_back_url: null };
  const installed = installMediaMock(row);
  try {
    const first = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { photo: [pngFile()] }, body: {} }, first);
    assert.equal(first.payload.photo_url, "/api/customers/42/media/photo");
    const second = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { photo: [jpgFile()] }, body: {} }, second);
    assert.equal(second.statusCode, 200);
    assert.equal(second.payload.photo_url, "/api/customers/42/media/photo", "URL must not change on replace");
    assert.equal(installed.media.get("photo").mime, "image/jpeg");
    assert.ok(installed.media.get("photo").data.equals(tinyJpg), "stored bytes must be the new upload");
    const served = mockRes();
    await controller.getCustomerMedia({ params: { id: "42", slot: "photo" } }, served);
    assert.equal(served.headers["content-type"], "image/jpeg");
    assert.ok(served.body.equals(tinyJpg));
  } finally { restoreMediaMock(installed); cleanTmp(); }
});

test("uploading one slot leaves the other slots untouched", async () => {
  cleanTmp();
  const row = { id: 42, username: "cust42", photo_url: null, nid_front_url: null, nid_back_url: null };
  const installed = installMediaMock(row);
  try {
    const first = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { photo: [pngFile()], nid_front: [pngFile()] }, body: {} }, first);
    assert.equal(first.statusCode, 200);
    const second = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { nid_back: [pngFile()] }, body: {} }, second);
    assert.equal(second.statusCode, 200);
    assert.equal(second.payload.photo_url, "/api/customers/42/media/photo", "untouched slot keeps its URL");
    assert.equal(second.payload.nid_front_url, "/api/customers/42/media/nid_front");
    assert.equal(installed.media.size, 3, "all three slots stored");
    assert.ok(installed.media.get("photo").data.equals(tinyPng));
    assert.ok(installed.media.get("nid_front").data.equals(tinyPng));
  } finally { restoreMediaMock(installed); cleanTmp(); }
});

test("updateCustomer never touches identity media rows or URL columns (edit-without-reupload is safe)", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "controllers", "customerController.js"), "utf8");
  const start = source.indexOf("async function updateCustomer");
  const end = source.indexOf("async function resolveCustomer360", start);
  assert.ok(start >= 0 && end > start, "updateCustomer and resolveCustomer360 must exist");
  const body = source.slice(start, end);
  assert.ok(!body.includes("customer_identity_media"), "updateCustomer must not query the media table");
  assert.ok(!body.includes("photo_url"), "updateCustomer must not overwrite photo_url");
  assert.ok(!body.includes("nid_front_url"), "updateCustomer must not overwrite nid_front_url");
  assert.ok(!body.includes("nid_back_url"), "updateCustomer must not overwrite nid_back_url");
});

// --- removeCustomer: media rows go with the customer (CASCADE), legacy disk files unlinked ---
function loadModule(file, mocks) {
  const resolved = path.resolve(__dirname, "../" + file);
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) return mocks[request];
    return original.call(this, request, parent, isMain);
  };
  try { delete require.cache[resolved]; return require(resolved); }
  finally { Module._load = original; }
}
function responseRecorder() {
  return { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test("removeCustomer removes the customer with media rows cascading and unlinks legacy disk files", async () => {
  cleanTmp();
  const legacyName = "7-photo-111.png";
  fs.writeFileSync(path.join(tmpDir, legacyName), tinyPng);
  const urlRow = { photo_url: "/uploads/customers/" + legacyName, nid_front_url: null, nid_back_url: null };
  const txCalls = [];
  let txRan = false;
  const fakeMikrotik = {
    removeCustomer: async () => ({ username: "user1", removed: false, alreadyAbsent: true, verifiedAbsent: true, terminatedSessions: 0 })
  };
  const fresh = loadModule("controllers/customerController.js", { "../services/mikrotikService": fakeMikrotik });
  const originalQuery = db.query;
  const originalWithTransaction = db.withTransaction;
  try {
    db.query = async (sql) => {
      if (sql.includes("FROM customers WHERE LOWER(username)")) return { rows: [{ id: 7, username: "user1" }] };
      return { rows: [] };
    };
    db.withTransaction = async (callback) => {
      txRan = true;
      await callback({
        query: async (sql, params = []) => {
          txCalls.push({ sql, params });
          if (sql.startsWith("SELECT photo_url")) return { rows: [urlRow] };
          return { rows: [] };
        }
      });
      return null;
    };
    const res = responseRecorder();
    await fresh.removeCustomer({ tenantId: 1, body: { username: "user1" }, params: {}, tenantScope: { global: true } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(txRan, true);
    const mediaSelect = txCalls.findIndex((c) => c.sql.startsWith("SELECT photo_url"));
    const customersDelete = txCalls.findIndex((c) => c.sql.includes("DELETE FROM customers WHERE"));
    const tombstone = txCalls.findIndex((c) => c.sql.includes("INSERT INTO customer_deletion_tombstones"));
    assert.ok(mediaSelect >= 0, "legacy media URLs must be read before the row is gone");
    assert.ok(customersDelete > mediaSelect, "URLs read before the customer delete");
    assert.ok(tombstone > customersDelete, "tombstone written after the customer delete");
    assert.ok(!txCalls.some((c) => c.sql.includes("DELETE FROM customer_identity_media")), "no explicit media delete: ON DELETE CASCADE handles it");
    assert.ok(!fs.existsSync(path.join(tmpDir, legacyName)), "legacy disk file must be unlinked on delete");
  } finally {
    db.query = originalQuery;
    db.withTransaction = originalWithTransaction;
    cleanTmp();
  }
});

test("media migration cascades on customer delete and the route is registered", () => {
  const sql = fs.readFileSync(path.resolve(__dirname, "../migrations/20261203_customer_identity_media.sql"), "utf8");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.customer_identity_media/);
  assert.match(sql, /REFERENCES public\.customers\(id\) ON DELETE CASCADE/);
  const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "customerRoutes.js"), "utf8");
  assert.match(routes, /router\.get\(['"]\/:id\/media\/:slot['"],\s*requireCustomerOwnership,\s*controller\.getCustomerMedia\)/);
});

test("a stale disk URL falls back to initials/empty state instead of a broken image", () => {
  const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(admin, /cpPhotoImg\.onerror=\(\)=>\{cpPhotoImg\.removeAttribute\('src'\)/);
  assert.match(admin, /img\.onerror=\(\)=>\{img\.removeAttribute\('src'\);link\.classList\.add\('d-none'\);empty\.classList\.remove\('d-none'\);\}/);
  const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
  assert.match(profile, /heroPhoto\.onerror=\(\)=>\{heroPhoto\.removeAttribute\('src'\)/);
  assert.match(profile, /img\.onerror=\(\)=>\{img\.removeAttribute\('src'\);link\.classList\.add\('d-none'\);empty\.classList\.remove\('d-none'\);\}/);
});
