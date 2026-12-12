"use strict";
// Customer identity photos are stored PERMANENTLY in PostgreSQL
// (customer_identity_media, bytea) — never on the panel filesystem.
// Render's filesystem is ephemeral: files written under
// public/uploads/customers/ vanished on every redeploy/restart while the
// DB kept the dead /uploads/... URL. The customers row now keeps only the
// stable serving URL /api/customers/<id>/media/<slot>, served by
// GET /api/customers/:id/media/:slot.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const tmpDir = path.join(__dirname, "tmp-customer-identity-photos");
process.env.CUSTOMER_PHOTO_UPLOAD_DIR = tmpDir;

const controller = require("../controllers/customerController");
const db = require("../db");

const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const notAnImage = Buffer.from("this is not an image");

function cleanTmp() { fs.rmSync(tmpDir, { recursive: true, force: true }); fs.mkdirSync(tmpDir, { recursive: true }); }
function mockRes() {
  return {
    statusCode: 200, payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}
function installDbMock(row) {
  const original = db.query;
  const originalWithTransaction = db.withTransaction;
  const seen = [];
  // Track the row like real Postgres: UPDATE ... RETURNING returns the
  // whole row, so untouched URL columns keep their stored values.
  const state = row ? { ...row } : null;
  const answer = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.startsWith("SELECT * FROM customers")) return { rows: state ? [{ ...state }] : [] };
    if (sql.startsWith("INSERT INTO customer_identity_media")) return { rows: [] };
    if (sql.startsWith("DELETE FROM customer_identity_media")) return { rows: [] };
    if (sql.startsWith("UPDATE customers SET")) {
      const cols = [...sql.matchAll(/(\w+)=\$\d+/g)].map((m) => m[1]);
      if (state) cols.forEach((col, i) => { state[col] = params[i]; });
      return { rows: [{ photo_url: state?.photo_url ?? null, nid_front_url: state?.nid_front_url ?? null, nid_back_url: state?.nid_back_url ?? null }] };
    }
    throw new Error("Unexpected identity photo query: " + sql);
  };
  db.query = answer;
  db.withTransaction = async (callback) => callback({ query: answer });
  return { original, originalWithTransaction, seen };
}
function restoreDbMock(installed) {
  db.query = installed.original;
  db.withTransaction = installed.originalWithTransaction;
}
function pngFile() { return { buffer: tinyPng, mimetype: "image/png", originalname: "photo.png", size: tinyPng.length }; }

test("identity photo upload stores bytes in PostgreSQL and returns stable API URLs (never /uploads/...)", async () => {
  cleanTmp();
  const row = { id: 42, username: "cust42", photo_url: null, nid_front_url: null, nid_back_url: null };
  const installed = installDbMock(row);
  try {
    const res = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { photo: [pngFile()], nid_front: [pngFile()] }, body: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.photo_url, "/api/customers/42/media/photo");
    assert.equal(res.payload.nid_front_url, "/api/customers/42/media/nid_front");
    assert.equal(res.payload.nid_back_url, null);
    assert.equal(fs.readdirSync(tmpDir).length, 0, "no file may be written to disk");
    const upserts = installed.seen.filter((entry) => entry.sql.startsWith("INSERT INTO customer_identity_media"));
    assert.equal(upserts.length, 2, "one media upsert per uploaded slot");
    assert.deepEqual(upserts[0].params.slice(0, 3), [42, "photo", "image/png"]);
    assert.ok(Buffer.isBuffer(upserts[0].params[3]) && upserts[0].params[3].equals(tinyPng), "photo bytes stored");
    assert.equal(upserts[0].params[4], tinyPng.length);
    assert.deepEqual(upserts[1].params.slice(0, 3), [42, "nid_front", "image/png"]);
    const update = installed.seen.find((entry) => entry.sql.startsWith("UPDATE customers SET"));
    assert.ok(update.sql.includes("photo_url=$1"));
    assert.equal(update.params[0], res.payload.photo_url);
  } finally { restoreDbMock(installed); cleanTmp(); }
});

test("identity photo upload rejects non-image content with 415 and stores nothing", async () => {
  cleanTmp();
  const row = { id: 42, username: "cust42", photo_url: null, nid_front_url: null, nid_back_url: null };
  const installed = installDbMock(row);
  try {
    const res = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { photo: [{ buffer: notAnImage, mimetype: "image/png", originalname: "photo.png", size: notAnImage.length }] }, body: {} }, res);
    assert.equal(res.statusCode, 415);
    assert.equal(res.payload.success, false);
    assert.equal(fs.readdirSync(tmpDir).length, 0, "no file may be written for invalid image content");
    assert.ok(!installed.seen.some((entry) => entry.sql.startsWith("INSERT INTO customer_identity_media")), "no media row may be stored on invalid image");
    assert.ok(!installed.seen.some((entry) => entry.sql.startsWith("UPDATE customers SET")), "row must not be updated on invalid image");
  } finally { restoreDbMock(installed); cleanTmp(); }
});

test("identity photo upload requires at least one photo or removal", async () => {
  cleanTmp();
  const row = { id: 42, username: "cust42", photo_url: null, nid_front_url: null, nid_back_url: null };
  const installed = installDbMock(row);
  try {
    const res = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: {}, body: {} }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.payload.success, false);
    assert.ok(!installed.seen.some((entry) => entry.sql.startsWith("UPDATE customers SET")));
  } finally { restoreDbMock(installed); cleanTmp(); }
});

test("identity photo upload returns 404 for an unknown customer", async () => {
  cleanTmp();
  const installed = installDbMock(null);
  try {
    const res = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "999" }, files: { photo: [pngFile()] }, body: {} }, res);
    assert.equal(res.statusCode, 404);
    assert.equal(res.payload.success, false);
  } finally { restoreDbMock(installed); cleanTmp(); }
});

test("identity photo upload replaces a legacy disk file and deletes it, URL stays the stable API URL", async () => {
  cleanTmp();
  const oldName = "42-photo-111.png";
  fs.writeFileSync(path.join(tmpDir, oldName), tinyPng);
  const row = { id: 42, username: "cust42", photo_url: "/uploads/customers/" + oldName, nid_front_url: null, nid_back_url: null };
  const installed = installDbMock(row);
  try {
    const res = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: { photo: [pngFile()] }, body: {} }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.photo_url, "/api/customers/42/media/photo", "re-upload keeps the same stable URL");
    assert.ok(!fs.existsSync(path.join(tmpDir, oldName)), "replaced legacy photo file must be deleted");
    assert.equal(fs.readdirSync(tmpDir).length, 0, "no new file may be written to disk");
  } finally { restoreDbMock(installed); cleanTmp(); }
});

test("identity photo removal clears the URL, deletes the media row and the legacy file", async () => {
  cleanTmp();
  const oldName = "42-nid_front-111.png";
  fs.writeFileSync(path.join(tmpDir, oldName), tinyPng);
  const row = { id: 42, username: "cust42", photo_url: null, nid_front_url: "/uploads/customers/" + oldName, nid_back_url: null };
  const installed = installDbMock(row);
  try {
    const res = mockRes();
    await controller.uploadIdentityPhotos({ params: { id: "42" }, files: {}, body: { remove_nid_front: "1" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.nid_front_url, null);
    assert.ok(!fs.existsSync(path.join(tmpDir, oldName)), "removed legacy NID front file must be deleted");
    const mediaDelete = installed.seen.find((entry) => entry.sql.startsWith("DELETE FROM customer_identity_media"));
    assert.ok(mediaDelete, "media row delete must run on removal");
    assert.deepEqual(mediaDelete.params, [42, "nid_front"]);
    const update = installed.seen.find((entry) => entry.sql.startsWith("UPDATE customers SET"));
    assert.ok(update.sql.includes("nid_front_url=$1"));
    assert.equal(update.params[0], null);
  } finally { restoreDbMock(installed); cleanTmp(); }
});

test("identity photo upload errors map to 413 on oversize and 415 on a rejected file", () => {
  const tooBig = mockRes();
  controller.identityPhotoUploadError(Object.assign(new Error("File too large."), { code: "LIMIT_FILE_SIZE" }), {}, tooBig, () => { throw new Error("next must not be called on error"); });
  assert.equal(tooBig.statusCode, 413);
  assert.equal(tooBig.payload.error, "Image must be 2 MB or smaller.");
  const rejected = mockRes();
  controller.identityPhotoUploadError(Object.assign(new Error("Upload a JPG, PNG, or WEBP image (maximum 2 MB)."), { status: 415 }), {}, rejected, () => { throw new Error("next must not be called on error"); });
  assert.equal(rejected.statusCode, 415);
  assert.equal(rejected.payload.success, false);
});

test("identity photo upload middleware caps files at 2 MB and three files", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "controllers", "customerController.js"), "utf8");
  assert.match(source, /IDENTITY_PHOTO_MAX_BYTES = 2 \* 1024 \* 1024/);
  assert.match(source, /limits: \{ fileSize: IDENTITY_PHOTO_MAX_BYTES, files: 3 \}/);
  assert.match(source, /\.fields\(\[\s*\{ name: "photo", maxCount: 1 \},\s*\{ name: "nid_front", maxCount: 1 \},\s*\{ name: "nid_back", maxCount: 1 \}\s*\]\)/);
  assert.equal(typeof controller.uploadIdentityPhotos, "function");
  assert.equal(typeof controller.identityPhotoUpload, "function");
  assert.equal(typeof controller.identityPhotoUploadError, "function");
  assert.equal(typeof controller.getCustomerMedia, "function");
});

test("identity photo route is registered behind the customer ownership check", () => {
  const routes = fs.readFileSync(path.join(__dirname, "..", "routes", "customerRoutes.js"), "utf8");
  assert.match(routes, /router\.post\(['"]\/:id\/identity-photos['"],\s*requireCustomerOwnership,\s*controller\.identityPhotoUpload,\s*controller\.identityPhotoUploadError,\s*controller\.uploadIdentityPhotos\)/);
  assert.match(routes, /router\.get\(['"]\/:id\/media\/:slot['"],\s*requireCustomerOwnership,\s*controller\.getCustomerMedia\)/);
});

test("identity photo columns and media table exist in the migration and the schema", () => {
  const migration = fs.readFileSync(path.join(__dirname, "..", "migrations", "20261203_customer_identity_photos.sql"), "utf8");
  assert.match(migration, /photo_url TEXT/);
  assert.match(migration, /nid_front_url TEXT/);
  assert.match(migration, /nid_back_url TEXT/);
  assert.match(migration, /IF NOT EXISTS/);
  const mediaMigration = fs.readFileSync(path.join(__dirname, "..", "migrations", "20261203_customer_identity_media.sql"), "utf8");
  assert.match(mediaMigration, /CREATE TABLE IF NOT EXISTS public\.customer_identity_media/);
  assert.match(mediaMigration, /REFERENCES public\.customers\(id\) ON DELETE CASCADE/);
  assert.match(mediaMigration, /UNIQUE\(customer_id, slot\)/);
  assert.match(mediaMigration, /data BYTEA NOT NULL/);
  assert.match(mediaMigration, /size_bytes INT NOT NULL CHECK \(size_bytes > 0 AND size_bytes <= 2097152\)/);
  const schema = fs.readFileSync(path.join(__dirname, "..", "db", "schema.sql"), "utf8");
  assert.match(schema, /photo_url TEXT/);
  assert.match(schema, /nid_front_url TEXT/);
  assert.match(schema, /nid_back_url TEXT/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS public\.customer_identity_media/);
});

test("add customer form has the identity card, three slots and the shared camera modal", () => {
  const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(admin, /Identity Verification/);
  assert.match(admin, /id="identityPhotoInput"/);
  assert.match(admin, /id="identityNidFrontInput"/);
  assert.match(admin, /id="identityNidBackInput"/);
  assert.match(admin, /data-identity-camera="photo"/);
  assert.match(admin, /data-identity-camera="nid_front"/);
  assert.match(admin, /data-identity-camera="nid_back"/);
  assert.match(admin, /id="identityCameraModal"/);
  assert.match(admin, /getUserMedia/);
  assert.match(admin, /facingMode: 'environment'/);
  assert.match(admin, /\/identity-photos/);
  assert.equal((admin.match(/id="nidNumber"/g) || []).length, 1, "the NID number input must not be duplicated");
  assert.match(admin, /id="cpCustomerPhoto"/);
  assert.match(admin, /id="cpCustomerPhotoInitials"/);
  assert.match(admin, /id="cpNidFrontImg"/);
  assert.match(admin, /id="cpNidBackImg"/);
  assert.match(admin, /id="cpNidNumber"/);
  assert.match(admin, /setIdentityPhotos\(customer\)/);
  assert.match(admin, /uploadIdentityPhotos\(photoCustomerKey\)/);
});

test("customer profile page shows the photo hero and the NID thumbnails", () => {
  const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
  assert.match(profile, /id="heroPhoto"/);
  assert.match(profile, /id="heroInitials"/);
  assert.match(profile, /id="nidFrontImg"/);
  assert.match(profile, /id="nidBackImg"/);
  assert.match(profile, /initialsOf/);
});
