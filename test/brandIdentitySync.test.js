"use strict";

// Brand Identity sync: the saved logo / company name / contact details must
// flow into PDF Invoices & Receipts, the PWA manifest, and every surface
// immediately after a save (no PM2 restart, no stale cache).
//
// PDF logo matrix (never throws — a bad logo falls back to text branding):
//   - dynamic PNG logo (data: URI and a local file under public/)
//   - base64 JPEG logo (data: URI)
//   - missing / SVG / WebP / unreachable-remote logo (text fallback)
// Cache matrix (db.query stubbed, no real database needed):
//   - getBrandSettings caches for 30s; invalidate() drops the cache at once,
//     so a Brand Identity save is visible on the very next read and in
//     /manifest.json.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const express = require("express");

const invoicePdfService = require("../services/invoicePdfService");
const appSettings = require("../services/appSettings");
const manifestService = require("../services/manifestService");
const db = require("../db");

// A real 1x1 red PNG (valid IHDR) and a real 1x1 white JPEG.
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const JPG_B64 = "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==";

const CUSTOMER = {
  id: 1, username: "10003", full_name: "Dulal Uddin", phone: "01700000001",
  email: "dulal@example.com", installation_address: "Atwari, Panchagarh",
  address: "Atwari, Panchagarh", package_name: "10Mbps", profile: "10Mbps",
  monthly_bill: 500, package_price: 500, expiration_date: "2027-01-15",
  billing_status: "paid", status: "active"
};
const TX = { trx_id: "ABC123", channel: "bkash", amount: 500, created_at: "2026-12-10" };

function isPdf(buf) {
  return Buffer.isBuffer(buf) && buf.length > 500 && buf.subarray(0, 5).toString() === "%PDF-";
}
function hasEmbeddedImage(buf) {
  return buf.includes(Buffer.from("/Subtype /Image"));
}

test("PDF invoice renders the dynamic PNG logo (data URI) in the header", async () => {
  const brand = { company_name: "FAZ NETWORK", office_address: "Maligaon, Panchagarh", support_phone: "01339932887", logo_url: "data:image/png;base64," + PNG_B64 };
  const pdf = await invoicePdfService.generateInvoicePdfBuffer({ customer: CUSTOMER, brand, settings: {} });
  assert.ok(isPdf(pdf), "invoice must be a valid PDF");
  assert.ok(hasEmbeddedImage(pdf), "the PNG logo must be embedded in the invoice header");
});

test("PDF receipt renders the dynamic base64 JPEG logo", async () => {
  const brand = { company_name: "FAZ NETWORK", logo_url: "data:image/jpeg;base64," + JPG_B64 };
  const pdf = await invoicePdfService.buildTransactionReceiptPdf({ customer: CUSTOMER, transaction: TX, brand, settings: {} });
  assert.ok(isPdf(pdf), "receipt must be a valid PDF");
  assert.ok(hasEmbeddedImage(pdf), "the JPEG logo must be embedded in the receipt header");
});

test("PDF invoice renders a local PNG logo file from public/", async () => {
  const relPath = "uploads/__test-brand-logo.png";
  const absPath = path.join(__dirname, "..", "public", relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, Buffer.from(PNG_B64, "base64"));
  try {
    const brand = { company_name: "FAZ NETWORK", logo_url: "/" + relPath };
    const pdf = await invoicePdfService.generateInvoicePdfBuffer({ customer: CUSTOMER, brand, settings: {} });
    assert.ok(isPdf(pdf), "invoice must be a valid PDF");
    assert.ok(hasEmbeddedImage(pdf), "the local PNG logo must be embedded in the header");
  } finally {
    try { fs.unlinkSync(absPath); } catch (_) {}
  }
});

test("PDF generation never fails on a missing, SVG, WebP or unreachable logo (text fallback)", async () => {
  const badLogos = [
    "",
    "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
    "data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA==",
    "data:image/png;base64,NOT-BASE64!!!",
    "https://127.0.0.1:9/logo.png",
    "/api/brand-media/logo",
    "/../../etc/passwd",
    "not-a-logo-at-all"
  ];
  for (const logoUrl of badLogos) {
    const brand = { company_name: "FAZ NETWORK", office_address: "Maligaon, Panchagarh", support_phone: "01339932887", logo_url: logoUrl };
    const invoice = await invoicePdfService.generateInvoicePdfBuffer({ customer: CUSTOMER, brand, settings: {} });
    assert.ok(isPdf(invoice), `invoice with logo ${JSON.stringify(logoUrl)} must still generate`);
    assert.ok(!hasEmbeddedImage(invoice), `invoice with logo ${JSON.stringify(logoUrl)} must fall back to text (no image)`);
    const receipt = await invoicePdfService.buildTransactionReceiptPdf({ customer: CUSTOMER, transaction: TX, brand, settings: {} });
    assert.ok(isPdf(receipt), `receipt with logo ${JSON.stringify(logoUrl)} must still generate`);
  }
});

test("resolveBrandLogoBuffer rejects SVG/WebP/corrupt bytes and traversal, accepts PNG/JPEG", async () => {
  const png = await invoicePdfService.resolveBrandLogoBuffer("data:image/png;base64," + PNG_B64);
  assert.ok(Buffer.isBuffer(png) && png.length > 0, "PNG data URI resolves to a buffer");
  const jpg = await invoicePdfService.resolveBrandLogoBuffer("data:image/jpeg;base64," + JPG_B64);
  assert.ok(Buffer.isBuffer(jpg) && jpg.length > 0, "JPEG data URI resolves to a buffer");
  assert.equal(await invoicePdfService.resolveBrandLogoBuffer("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="), null, "SVG is not renderable by pdfkit");
  assert.equal(await invoicePdfService.resolveBrandLogoBuffer("data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA=="), null, "WebP is not renderable by pdfkit");
  assert.equal(await invoicePdfService.resolveBrandLogoBuffer(""), null, "empty logo resolves to null");
  assert.equal(await invoicePdfService.resolveBrandLogoBuffer("/../../etc/passwd"), null, "path traversal is rejected");
  assert.equal(await invoicePdfService.resolveBrandLogoBuffer("data:image/png;base64,AAAA"), null, "truncated PNG (no IHDR) is rejected");
});

// --- Cache invalidation: stub db.query so no real database is needed. ---
function stubSettings(rows) {
  const original = db.query;
  db.query = async (sql) => {
    if (String(sql).includes("FROM app_settings")) return { rows: rows.map(([key, value]) => ({ key, value })) };
    if (String(sql).includes("FROM hotspot_portal_settings")) return { rows: [] };
    if (String(sql).includes("FROM brand_assets")) return { rows: [] };
    return { rows: [] };
  };
  return () => { db.query = original; };
}

test("saving Brand Identity is visible immediately: invalidate() drops the stale 30s cache", async () => {
  const restoreA = stubSettings([["company_name", "Brand A Ltd"], ["logo_url", ""], ["support_phone", "01111111111"]]);
  try {
    appSettings.invalidate();
    const first = await appSettings.getBrandSettings();
    assert.equal(first.company_name, "Brand A Ltd", "first read returns the saved brand");
    // The settings row changes (as a save would write it) but the cache is
    // still warm: the next read must still show the old brand...
    restoreA();
    const restoreB = stubSettings([["company_name", "Brand B Ltd"], ["logo_url", "/api/brand-media/logo"], ["support_phone", "02222222222"]]);
    try {
      const cached = await appSettings.getBrandSettings();
      assert.equal(cached.company_name, "Brand A Ltd", "within the TTL the cached brand is still served");
      // ...until the save path invalidates it (settingsController calls
      // invalidate() right after upserting). The very next read is fresh.
      appSettings.invalidate();
      const fresh = await appSettings.getBrandSettings();
      assert.equal(fresh.company_name, "Brand B Ltd", "after invalidate() the new brand is visible at once");
      assert.equal(fresh.logo_url, "/api/brand-media/logo", "the new logo URL is visible at once");
      assert.equal(fresh.support_phone, "02222222222", "the new support phone is visible at once");
      // And the PWA manifest built from the fresh settings carries it too.
      const manifest = manifestService.buildManifest(fresh);
      assert.equal(manifest.name, "Brand B Ltd Self-Care", "manifest name follows the saved brand");
    } finally { restoreB(); }
  } finally { appSettings.invalidate(); }
});

test("the settings save path invalidates the brand cache (no PM2 restart needed)", () => {
  const src = fs.readFileSync(path.join(__dirname, "..", "controllers", "settingsController.js"), "utf8");
  assert.match(src, /appSettingsService\.invalidate\(\)/, "updateSettings must call invalidate() after upserting");
  const brandSrc = fs.readFileSync(path.join(__dirname, "..", "controllers", "brandMediaController.js"), "utf8");
  assert.match(brandSrc, /appSettings\.invalidate\(\)/, "brand asset save/delete must invalidate so the logo mime refreshes");
});

test("the /manifest.json route serves the saved brand with a PNG logo icon and no-store", async () => {
  const app = express();
  // Mirror the real route in server.js: brandSettings from the middleware,
  // manifest built by manifestService, served no-store.
  app.use((req, res, next) => { res.locals.brandSettings = { company_name: "Brand C Ltd", logo_url: "/api/brand-media/logo", logo_is_png: true, logo_mime: "image/png" }; next(); });
  app.get("/manifest.json", (req, res) => {
    res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.json(manifestService.buildManifest(res.locals.brandSettings || {}));
  });
  const server = app.listen(0);
  try {
    const port = server.address().port;
    const { body, headers } = await new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/manifest.json" }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
        res.on("error", reject);
      }).on("error", reject);
    });
    assert.equal(headers["cache-control"], "no-store", "manifest must not be cached by the browser");
    assert.match(headers["content-type"], /application\/manifest\+json/, "manifest content type");
    const manifest = JSON.parse(body);
    assert.equal(manifest.name, "Brand C Ltd Self-Care", "manifest name is the saved company name");
    assert.equal(manifest.icons[0].src, "/api/brand-media/logo", "the uploaded PNG logo is the first PWA icon");
    assert.equal(manifest.icons[0].type, "image/png", "the logo icon is declared as PNG");
    assert.equal(manifest.icons.length, 5, "logo + 4 stock icons");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("manifest falls back to the stock icons when the logo is not a PNG", () => {
  const manifest = manifestService.buildManifest({ company_name: "Brand D Ltd", logo_url: "/api/brand-media/logo", logo_is_png: false, logo_mime: "image/jpeg" });
  assert.equal(manifest.name, "Brand D Ltd Self-Care");
  assert.equal(manifest.icons.length, 4, "a JPEG logo is not a PWA icon");
  assert.ok(manifest.icons.every((icon) => icon.src.startsWith("/icons/")), "only the stock icons remain");
});

test("brand surfaces read dynamically from brandSettings (no hardcoded brand in templates)", () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, "..", "views", f), "utf8");
  // Hotspot portal: ticker, hero, slide, footer and JS messages.
  const portal = read("portal.ejs");
  assert.match(portal, /<%= brandName %>/, "portal renders the saved brand name");
  assert.ok(!/FAZ NETWORK Wi-Fi/.test(portal), "portal JS messages must not hardcode the brand");
  // Admin: JS-rendered section eyebrows use the body dataset brand.
  const admin = (read("admin.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.ok(!/FAZ NETWORK ·/.test(admin), "admin JS eyebrows must not hardcode the brand");
  assert.match(admin, /document\.body\.dataset\.voucherBrand/, "admin eyebrows read the saved brand from the page");
  // Reseller: top-up guidance modal.
  const reseller = read("reseller-dashboard.ejs");
  assert.match(reseller, /Contact your <%= brandName %> administrator/, "reseller modal uses the saved brand");
  // Self-Care: apple-touch-icon uses the uploaded PNG logo when saved.
  const dash = read("customer-dashboard.ejs");
  assert.match(dash, /brand\.logo_is_png && brand\.logo_url/, "self-care apple-touch-icon uses the saved PNG logo");
  // Public pages: meta/title/body copy use the saved brand name.
  for (const page of ["index.ejs", "about.ejs", "compliance.ejs", "packages.ejs", "privacy.ejs", "terms.ejs"]) {
    const html = read(page);
    assert.match(html, /<%= brandName %>/, `${page} must render the saved brand name`);
    assert.ok(!/content="FAZ NETWORK/.test(html), `${page} meta must not hardcode the brand`);
  }
  // PDF service: header reads the logo from brand/logo_url.
  const pdfSrc = fs.readFileSync(path.join(__dirname, "..", "services", "invoicePdfService.js"), "utf8");
  assert.match(pdfSrc, /resolveBrandLogoBuffer/, "PDF service resolves the saved logo");
  assert.match(pdfSrc, /logoBuffer/, "PDF header renders the resolved logo");
  // Email: From name follows the saved company name when no explicit name is set.
  const emailSrc = fs.readFileSync(path.join(__dirname, "..", "services", "emailService.js"), "utf8");
  assert.match(emailSrc, /email_from_name \|\| settings\.company_name/, "Resend From name falls back to the company name");
  assert.match(emailSrc, /email_from_name \|\| config\.company_name/, "SMTP From name falls back to the company name");
});
