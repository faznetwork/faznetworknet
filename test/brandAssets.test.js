"use strict";
// Brand assets in PostgreSQL (bytea), like customer_identity_media:
// - POST /api/settings/brand-assets/:asset stores bytes in brand_assets and
//   sets the app_settings key to the stable /api/brand-media/<slot> URL
//   (never /uploads/...); the legacy disk file is unlinked best-effort.
// - Portal logo/banner uploads store bytes in brand_assets (memoryStorage,
//   buffer validated) and set the portal column to /api/brand-media/<slot>;
//   deletes clear the column AND the brand_assets row.
// - GET /api/brand-media/:slot is PUBLIC (login page + public portal have no
//   session) and streams the stored bytes with the stored Content-Type,
//   no-cache (a replaced logo keeps the same URL).
// - Login, reseller-login and reports headers render the uploaded logo +
//   dynamic company name, with a text fallback when no logo exists.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const brandAssetController = require("../controllers/brandAssetController");
const brandMedia = require("../controllers/brandMediaController");
const portalController = require("../controllers/hotspotPortalSettingsController");
const db = require("../db");

const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const tinyJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const notAnImage = Buffer.from("this is not an image file");

function mockRes() {
  return {
    statusCode: 200, payload: null, headers: {}, body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    send(body) { this.body = body; return this; },
    end() { return this; }
  };
}
function pngFile() { return { buffer: tinyPng, mimetype: "image/png", originalname: "logo.png", size: tinyPng.length }; }

// In-memory stand-in for brand_assets + app_settings.
function installBrandMock() {
  const original = db.query;
  const seen = [];
  const brand = new Map();
  const settings = new Map();
  const answer = async (sql, params = []) => {
    seen.push({ sql, params });
    if (sql.startsWith("INSERT INTO brand_assets")) {
      // P2-21: brand writes always bind tenant_id explicitly (params[0]).
      brand.set(params[0] + ":" + params[1], { mime: params[2], data: params[3], size_bytes: params[4] });
      return { rows: [] };
    }
    if (sql.startsWith("DELETE FROM brand_assets")) {
      brand.delete(params[0] + ":" + params[1]);
      return { rows: [] };
    }
    if (sql.startsWith("SELECT mime, data, size_bytes FROM brand_assets")) {
      const stored = brand.get(params[0] + ":" + params[1]);
      return { rows: stored ? [{ mime: stored.mime, data: stored.data, size_bytes: stored.size_bytes }] : [] };
    }
    if (sql.startsWith("SELECT value FROM app_settings")) {
      return { rows: settings.has(params[0]) ? [{ value: settings.get(params[0]) }] : [] };
    }
    if (sql.startsWith("INSERT INTO app_settings")) {
      settings.set(params[0], params[1]);
      return { rows: [] };
    }
    throw new Error("Unexpected brand query: " + sql);
  };
  db.query = answer;
  return { original, seen, brand, settings, answer, restore() { db.query = original; } };
}

test("brand upload stores bytes in PostgreSQL and sets the settings key to the stable /api URL", async () => {
  const installed = installBrandMock();
  try {
    const res = mockRes();
    await brandAssetController.save({ params: { asset: "logo" }, file: pngFile() }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.url, "/api/brand-media/logo");
    assert.equal(res.payload.key, "logo_url");
    assert.equal(installed.settings.get("logo_url"), "/api/brand-media/logo");
    const stored = installed.brand.get("1:logo");
    assert.ok(stored, "bytes must be stored in brand_assets");
    assert.ok(stored.data.equals(tinyPng), "stored bytes must equal the uploaded bytes");
    assert.equal(stored.mime, "image/png");
    assert.equal(stored.size_bytes, tinyPng.length);
    assert.ok([...installed.settings.values()].every((v) => !String(v).startsWith("/uploads/branding/")), "no /uploads disk URL is stored");
  } finally { installed.restore(); }
});

test("brand upload maps avatar and favicon to their slots and keys", async () => {
  const installed = installBrandMock();
  try {
    const avatarRes = mockRes();
    await brandAssetController.save({ params: { asset: "avatar" }, file: { buffer: tinyJpg, mimetype: "image/jpeg", originalname: "avatar.jpg", size: tinyJpg.length } }, avatarRes);
    assert.equal(avatarRes.statusCode, 201);
    assert.equal(avatarRes.payload.url, "/api/brand-media/admin_avatar");
    assert.equal(avatarRes.payload.key, "admin_avatar_url");
    assert.equal(installed.brand.get("1:admin_avatar").mime, "image/jpeg");
    const faviconRes = mockRes();
    await brandAssetController.save({ params: { asset: "favicon" }, file: pngFile() }, faviconRes);
    assert.equal(faviconRes.statusCode, 201);
    assert.equal(faviconRes.payload.url, "/api/brand-media/favicon");
    assert.equal(faviconRes.payload.key, "favicon_url");
    assert.equal(installed.brand.size, 2);
  } finally { installed.restore(); }
});

test("brand upload rejects a non-image buffer, an unknown asset and a missing file", async () => {
  const installed = installBrandMock();
  try {
    const bad = mockRes();
    await brandAssetController.save({ params: { asset: "logo" }, file: { buffer: notAnImage, mimetype: "image/png", originalname: "logo.png", size: notAnImage.length } }, bad);
    assert.equal(bad.statusCode, 415);
    assert.equal(bad.payload.success, false);
    assert.equal(installed.brand.size, 0, "invalid content must not be stored");
    const unknown = mockRes();
    await brandAssetController.save({ params: { asset: "watermark" }, file: pngFile() }, unknown);
    assert.equal(unknown.statusCode, 404);
    const missing = mockRes();
    await brandAssetController.save({ params: { asset: "logo" }, file: null }, missing);
    assert.equal(missing.statusCode, 400);
  } finally { installed.restore(); }
});

test("brand upload keeps the 2 MB limit and maps oversize to 413", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "controllers", "brandAssetController.js"), "utf8");
  assert.match(source, /limits:\{fileSize:2\*1024\*1024,files:1\}/);
  let nextCalled = false;
  const res = mockRes();
  brandAssetController.uploadError(Object.assign(new Error("File too large"), { code: "LIMIT_FILE_SIZE" }), {}, res, () => { nextCalled = true; });
  assert.equal(res.statusCode, 413);
  assert.equal(nextCalled, false);
  const res2 = mockRes();
  brandAssetController.uploadError(Object.assign(new Error("bad type"), { status: 415 }), {}, res2, () => {});
  assert.equal(res2.statusCode, 415);
});

test("brand-media endpoint serves the exact stored bytes with the stored mime, ETag and public cache", async () => {
  const installed = installBrandMock();
  try {
    await brandMedia.saveBrandAsset("logo", "image/png", tinyPng);
    const res = mockRes();
    await brandMedia.getBrandMedia({ params: { slot: "logo" } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "image/png");
    assert.equal(res.headers["content-length"], String(tinyPng.length));
    assert.match(res.headers["cache-control"], /public, max-age=300/);
    assert.ok(res.headers.etag, "ETag header must be set");
    const res304 = mockRes();
    await brandMedia.getBrandMedia({ params: { slot: "logo" }, headers: { "if-none-match": res.headers.etag } }, res304);
    assert.equal(res304.statusCode, 304);
    assert.ok(Buffer.isBuffer(res.body) && res.body.equals(tinyPng), "served bytes must equal the uploaded bytes");
  } finally { installed.restore(); }
});

test("brand-media endpoint 404s for unknown slots and for slots with no stored image", async () => {
  const installed = installBrandMock();
  try {
    const badSlot = mockRes();
    await brandMedia.getBrandMedia({ params: { slot: "watermark" } }, badSlot);
    assert.equal(badSlot.statusCode, 404);
    assert.equal(badSlot.payload.success, false);
    const missing = mockRes();
    await brandMedia.getBrandMedia({ params: { slot: "favicon" } }, missing);
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.payload.success, false);
  } finally { installed.restore(); }
});

test("saveBrandAsset rejects unknown slots and empty buffers", async () => {
  const installed = installBrandMock();
  try {
    await assert.rejects(() => brandMedia.saveBrandAsset("watermark", "image/png", tinyPng), /Unknown brand image slot/);
    await assert.rejects(() => brandMedia.saveBrandAsset("logo", "image/png", Buffer.alloc(0)), /bytes are required/);
    assert.equal(installed.brand.size, 0);
  } finally { installed.restore(); }
});

test("brand-media route is public in server.js; the upload mount stays super_admin-only", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /app\.get\("\/api\/brand-media\/:slot",require\("\.\/controllers\/brandMediaController"\)\.getBrandMedia\);/);
  const routeLine = server.split("\n").find((l) => l.includes("/api/brand-media/:slot"));
  assert.ok(routeLine && !routeLine.includes("requireRole"), "brand-media must not sit behind requireRole");
  assert.match(server, /app\.use\("\/api\/settings\/brand-assets",requireRole\(\["super_admin"\]\)/);
});

test("brand_assets migration creates the slot-checked bytea table with one row per slot", () => {
  const sql = fs.readFileSync(path.resolve(__dirname, "../migrations/20261204_brand_assets.sql"), "utf8");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.brand_assets/);
  assert.match(sql, /slot VARCHAR\(32\) NOT NULL CHECK \(slot IN \('logo', 'favicon', 'admin_avatar', 'portal_logo', 'portal_banner', 'portal_banner_mobile'\)\)/);
  assert.match(sql, /mime TEXT NOT NULL/);
  assert.match(sql, /data BYTEA NOT NULL/);
  assert.match(sql, /size_bytes INT NOT NULL CHECK \(size_bytes > 0 AND size_bytes <= 2097152\)/);
  assert.match(sql, /UNIQUE\(slot\)/);
  assert.match(sql, /BEGIN;/);
  assert.match(sql, /COMMIT;/);
});

// --- Portal logo/banner uploads (memoryStorage, buffer validation) ---
function portalRow() {
  return {
    display_mode: "banner", banner_url: null, mobile_banner_url: null, portal_logo_url: null,
    default_user_profile: "", custom_html: null, notice_text: "", brand_title: "FAZ NETWORK",
    brand_subtitle: "", helpline_number: "01339932887", redirect_url: null,
    enable_online_payment: true, enable_voucher_pin: true, enable_qr_scan: true
  };
}
function installPortalMock() {
  const installed = installBrandMock();
  const brandAnswer = installed.answer;
  const state = { row: portalRow() };
  const seen = installed.seen;
  // Route brand/app_settings queries to the brand mock, portal queries below.
  db.query = async (sql, params = []) => {
    if (sql.startsWith("INSERT INTO brand_assets") || sql.startsWith("DELETE FROM brand_assets") ||
        sql.startsWith("SELECT mime, data, size_bytes FROM brand_assets") ||
        sql.startsWith("SELECT value FROM app_settings") || sql.startsWith("INSERT INTO app_settings")) {
      return brandAnswer(sql, params);
    }
    seen.push({ sql, params });
    if (sql.startsWith("INSERT INTO hotspot_portal_settings")) return { rows: [] };
    if (sql.startsWith("SELECT * FROM hotspot_portal_settings")) return { rows: [{ ...state.row }] };
    if (sql.startsWith("UPDATE hotspot_portal_settings SET portal_logo_url=NULL")) { state.row.portal_logo_url = null; return { rows: [] }; }
    if (sql.startsWith("UPDATE hotspot_portal_settings SET portal_logo_url")) { state.row.portal_logo_url = params[0]; return { rows: [] }; }
    if (sql.startsWith("UPDATE hotspot_portal_settings SET banner_url=NULL")) { state.row.banner_url = null; return { rows: [] }; }
    if (sql.startsWith("UPDATE hotspot_portal_settings SET banner_url")) { state.row.banner_url = params[0]; return { rows: [] }; }
    if (sql.startsWith("UPDATE hotspot_portal_settings SET mobile_banner_url=NULL")) { state.row.mobile_banner_url = null; return { rows: [] }; }
    if (sql.startsWith("UPDATE hotspot_portal_settings SET mobile_banner_url")) { state.row.mobile_banner_url = params[0]; return { rows: [] }; }
    if (sql.startsWith("UPDATE hotspot_portal_settings SET display_mode")) return { rows: [{ ...state.row }] };
    if (sql.includes("key='hotspot_public_portal_config'")) return { rows: [] };
    throw new Error("Unexpected portal query: " + sql);
  };
  return { ...installed, state, seen, restore() { installed.restore(); } };
}

test("portal logo upload stores bytes in PG and sets the column to the /api URL", async () => {
  const installed = installPortalMock();
  try {
    const res = mockRes();
    await portalController.uploadLogo({ file: pngFile() }, res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.payload.success, true);
    assert.equal(res.payload.portal_logo_url, "/api/brand-media/portal_logo");
    assert.equal(installed.state.row.portal_logo_url, "/api/brand-media/portal_logo");
    assert.ok(installed.brand.get("1:portal_logo").data.equals(tinyPng));
  } finally { installed.restore(); }
});

test("portal banner and mobile banner uploads store bytes and keep their response keys", async () => {
  const installed = installPortalMock();
  try {
    const bannerRes = mockRes();
    await portalController.uploadBanner({ file: pngFile() }, bannerRes);
    assert.equal(bannerRes.statusCode, 201);
    assert.equal(bannerRes.payload.banner_url, "/api/brand-media/portal_banner");
    assert.equal(installed.state.row.banner_url, "/api/brand-media/portal_banner");
    const mobileRes = mockRes();
    await portalController.uploadMobileBanner({ file: pngFile() }, mobileRes);
    assert.equal(mobileRes.statusCode, 201);
    assert.equal(mobileRes.payload.mobile_banner_url, "/api/brand-media/portal_banner_mobile");
    assert.equal(installed.state.row.mobile_banner_url, "/api/brand-media/portal_banner_mobile");
    assert.equal(installed.brand.size, 2);
  } finally { installed.restore(); }
});

test("portal deletes clear the column AND the brand_assets row", async () => {
  const installed = installPortalMock();
  try {
    await portalController.uploadLogo({ file: pngFile() }, mockRes());
    await portalController.uploadBanner({ file: pngFile() }, mockRes());
    assert.equal(installed.brand.size, 2);
    const logoRes = mockRes();
    await portalController.deleteLogo({}, logoRes);
    assert.equal(logoRes.payload.portal_logo_url, null);
    assert.equal(installed.state.row.portal_logo_url, null);
    assert.ok(!installed.brand.has("1:portal_logo"), "portal_logo bytes must be deleted");
    const bannerRes = mockRes();
    await portalController.deleteBanner({}, bannerRes);
    assert.equal(bannerRes.payload.banner_url, null);
    assert.equal(installed.brand.size, 0);
  } finally { installed.restore(); }
});

test("portal saveSettings accepts /api/brand-media URLs for logo and banner", async () => {
  const installed = installPortalMock();
  try {
    const res = mockRes();
    await portalController.saveSettings({ body: {
      display_mode: "banner", brand_title: "FAZ NETWORK", brand_subtitle: "",
      helpline_number: "01339932887", redirect_url: "", custom_html: "", notice_text: "",
      enable_online_payment: true, enable_voucher_pin: true, enable_qr_scan: true,
      portal_logo_url: "/api/brand-media/portal_logo", banner_url: "/api/brand-media/portal_banner"
    } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    const update = installed.seen.find((q) => q.sql.startsWith("UPDATE hotspot_portal_settings SET display_mode"));
    assert.ok(update, "settings UPDATE must run");
    assert.equal(update.params[11], "/api/brand-media/portal_logo");
    assert.equal(update.params[12], "/api/brand-media/portal_banner");
  } finally { installed.restore(); }
});

test("portal image validation reads the memory buffer, never the disk", async () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "controllers", "hotspotPortalSettingsController.js"), "utf8");
  assert.match(source, /storage:multer\.memoryStorage\(\)/);
  assert.doesNotMatch(source, /diskStorage/);
  assert.doesNotMatch(source, /req\.file\.path/);
  assert.doesNotMatch(source, /req\.file\.filename/);
  assert.match(source, /const b=req\.file\.buffer;if\(!Buffer\.isBuffer\(b\)\)/);
  let nextCalled = false;
  await portalController.verifyImageContent({ file: pngFile() }, mockRes(), () => { nextCalled = true; });
  assert.equal(nextCalled, true, "valid PNG buffer passes");
  const bad = mockRes();
  let badNext = false;
  await portalController.verifyImageContent({ file: { buffer: notAnImage, mimetype: "image/png", originalname: "x.png" } }, bad, () => { badNext = true; });
  assert.equal(bad.statusCode, 415);
  assert.equal(badNext, false);
});

// --- Dynamic brand headers ---
test("login page renders the uploaded logo and dynamic company name with a text fallback", () => {
  const login = fs.readFileSync(path.join(__dirname, "..", "views", "login.ejs"), "utf8");
  assert.match(login, /brand\.logo_url/);
  assert.match(login, /<img src="<%= brand\.logo_url %>"/);
  assert.match(login, /<%= brandName %>/);
  assert.match(login, /String\(brand\.company_name \|\| brandFallbackName\)/, 'login fallback is tenant-aware, root name only on root');
  assert.doesNotMatch(login, /<div class="text-3xl font-black">FAZ <span/);
  assert.doesNotMatch(login, /Back to FAZ NETWORK website/);
});

test("reseller login renders the uploaded logo and dynamic company name", () => {
  const login = fs.readFileSync(path.join(__dirname, "..", "views", "reseller-login.ejs"), "utf8");
  assert.match(login, /<img src="<%= brand\.logo_url %>"/);
  assert.match(login, /<h1 class="brand-name-text"><%= brandName %><\/h1>/, "reseller brand name h1 carries the hide-when-logo class");
  assert.doesNotMatch(login, /<h1>FAZ NETWORK<\/h1>/);
});

test("reports renders inside admin shell (sidebar logo + dynamic brand)", () => {
  const reports = fs.readFileSync(path.join(__dirname, "..", "views", "reports.ejs"), "utf8");
  assert.match(reports, /include\('partials\/admin-shell-open'/);
  assert.match(reports, /<%= brandName %>/);
  const shell = fs.readFileSync(path.join(__dirname, "..", "views", "partials", "admin-shell-open.ejs"), "utf8");
  assert.match(shell, /brandSettings\.logo_url|shellBrand\.logo_url/);
});
