"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const referralService = require("../services/referralService");
const manifestService = require("../services/manifestService");

test("PWA assets (manifest.json, sw.js, 4 PNG icons) and customer-dashboard wiring exist and are valid", () => {
  const pubDir = path.join(__dirname, "..", "public");
  // The manifest is generated from the saved Brand Identity (no static file:
  // a static public/manifest.json would shadow the dynamic route and keep the
  // old company name after a brand save).
  assert.ok(!fs.existsSync(path.join(pubDir, "manifest.json")), "no static manifest.json may shadow the dynamic /manifest.json route");
  const manifest = manifestService.buildManifest({});
  assert.equal(manifest.name, "FAZ NETWORK Self-Care");
  assert.equal(manifest.start_url, "/customer/dashboard");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.icons.length, 4);

  for (const icon of manifest.icons) {
    const filePath = path.join(pubDir, icon.src.replace(/^\//, ""));
    const buf = fs.readFileSync(filePath);
    assert.equal(buf.subarray(0, 4).toString("hex"), "89504e47", `${icon.src} must be a valid PNG`);
  }

  const sw = fs.readFileSync(path.join(pubDir, "sw.js"), "utf8");
  assert.match(sw, /url\.pathname\.startsWith\("\/api\/"\)/, "Service worker must never cache /api/* responses");
  assert.match(sw, /url\.pathname\.startsWith\("\/payment"\)/, "Service worker must never cache /payment");
  // P2-22: /manifest.json is per-tenant brand data, so it must be
  // network-first (never precached, never served cache-first) or a rebrand
  // never reaches an installed PWA.
  const precache = sw.slice(sw.indexOf("STATIC_ASSETS"), sw.indexOf("];", sw.indexOf("STATIC_ASSETS")));
  assert.ok(!precache.includes("manifest.json"), "service worker must not precache the dynamic manifest");
  assert.match(sw, /url\.pathname === "\/manifest\.json"/, "service worker must handle /manifest.json separately");
  assert.ok(sw.indexOf('url.pathname === "/manifest.json"') < sw.indexOf("Cache-first for static assets"), "manifest branch must run before the cache-first branch");

  const dash = fs.readFileSync(path.join(__dirname, "..", "views", "customer-dashboard.ejs"), "utf8");
  assert.match(dash, /rel="manifest" href="\/manifest\.json"/);
  assert.match(dash, /navigator\.serviceWorker\.register\("\/sw\.js"\)/);
  assert.match(dash, /beforeinstallprompt/);
  assert.match(dash, /\/api\/customer\/referrals/);

  const serverSrc = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(serverSrc, /app\.get\("\/manifest\.json"/);
  assert.match(serverSrc, /application\/manifest\+json/);
  assert.match(serverSrc, /manifestService/);
  assert.match(serverSrc, /Cache-Control","no-store/);
});

test("Referral bonus enforces minimum ৳200 floor and normalizes codes", () => {
  assert.equal(referralService.resolveBonusAmount({ referral_bonus_amount: "100" }), 200);
  assert.equal(referralService.resolveBonusAmount({ referral_bonus_amount: "0" }), 200);
  assert.equal(referralService.resolveBonusAmount({ referral_bonus_amount: "350" }), 350);
  assert.equal(referralService.normalizeReferralCode(" faz-7k9m2 "), "FAZ7K9M2");
  assert.equal(referralService.normalizeReferralCode("ab"), null);
});

test("Referral attach blocks self-referral and generates unique referral codes", async () => {
  let savedCode = null;
  const query = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes("SELECT referral_code FROM customers WHERE id=$1")) {
      return { rows: [{ referral_code: savedCode }] };
    }
    if (s.includes("UPDATE customers SET referral_code=$2")) {
      savedCode = params[1];
      return { rows: [{ referral_code: savedCode }] };
    }
    if (s.includes("SELECT id, referral_code FROM customers WHERE UPPER(referral_code)=$1")) {
      return { rows: [{ id: 10, referral_code: "FAZ12345" }] };
    }
    return { rows: [] };
  };

  const generated = await referralService.ensureCustomerReferralCode(10, { query });
  assert.match(generated, /^FAZ[A-Z0-9]{6}$/);

  const selfAttempt = await referralService.attachReferralOnCustomerCreate({
    referredCustomerId: 10,
    referralCode: "FAZ12345",
    query
  });
  assert.equal(selfAttempt.attached, false);
  assert.equal(selfAttempt.reason, "self_referral_blocked");
});

test("Referral bonus credits referrer wallet atomically once and blocks duplicate credits", async () => {
  let referrerBalance = 150;
  let refStatus = "pending";
  let walletLedger = [];
  const notifications = [];

  const withTransaction = async (fn) => {
    const tx = {
      query: async (sql, params = []) => {
        const s = String(sql);
        if (s.includes("FROM customer_referrals WHERE referred_customer_id=$1")) {
          return { rows: [{ id: 5, referrer_customer_id: 10, referred_customer_id: 22, status: refStatus, bonus_amount: 200 }] };
        }
        if (s.includes("FROM customers WHERE id=$1 FOR UPDATE")) {
          return { rows: [{ id: 10, full_name: "Karim", username: "10010", phone: "01711000010", wallet_balance: referrerBalance }] };
        }
        if (s.includes("FROM customer_wallet_transactions WHERE customer_id=$1 AND idempotency_key=$2")) {
          const hit = walletLedger.find((w) => w.customer_id === params[0] && w.idempotency_key === params[1]);
          return { rows: hit ? [hit] : [] };
        }
        if (s.includes("UPDATE customers SET wallet_balance=$2")) {
          referrerBalance = params[1];
          return { rows: [] };
        }
        if (s.includes("INSERT INTO customer_wallet_transactions")) {
          const entry = { id: walletLedger.length + 1, customer_id: params[0], type: "referral_bonus", amount: params[1], balance_after: params[2], idempotency_key: params[4] };
          walletLedger.push(entry);
          return { rows: [{ id: entry.id }] };
        }
        if (s.includes("UPDATE customer_referrals")) {
          refStatus = "credited";
          return { rows: [] };
        }
        return { rows: [] };
      }
    };
    return fn(tx);
  };

  // Below min payment -> skipped
  const skipped = await referralService.creditReferralBonusIfEligible({
    referredCustomerId: 22,
    paymentAmount: 200,
    withTransaction,
    settings: { referral_enabled: "true", referral_bonus_amount: "250", referral_min_first_payment: "500" }
  });
  assert.equal(skipped.credited, false);
  assert.equal(skipped.reason, "below_min_payment");
  assert.equal(referrerBalance, 150);

  // Qualifying first payment -> credits ৳250 atomically
  const first = await referralService.creditReferralBonusIfEligible({
    referredCustomerId: 22,
    paymentAmount: 600,
    withTransaction,
    settings: { referral_enabled: "true", referral_bonus_amount: "250", referral_min_first_payment: "500" },
    notify: async (n) => { notifications.push(n); }
  });
  assert.equal(first.credited, true);
  assert.equal(first.bonusAmount, 250);
  assert.equal(referrerBalance, 400);
  assert.equal(walletLedger.length, 1);
  assert.equal(walletLedger[0].type, "referral_bonus");
  assert.equal(notifications.length, 1);

  // Second payment by same referred customer -> duplicate blocked
  const duplicate = await referralService.creditReferralBonusIfEligible({
    referredCustomerId: 22,
    paymentAmount: 600,
    withTransaction,
    settings: { referral_enabled: "true", referral_bonus_amount: "250", referral_min_first_payment: "500" }
  });
  assert.equal(duplicate.credited, false);
  assert.equal(referrerBalance, 400);
  assert.equal(walletLedger.length, 1);
});

test("P2-31: manifest theme/background follow the tenant Brand Identity colour, white when unset or invalid", () => {
  const themed = manifestService.buildManifest({ company_name: "Riding ISP", theme_color: "#1d4ed8" });
  assert.equal(themed.theme_color, "#1d4ed8");
  assert.equal(themed.background_color, "#1d4ed8");
  const unset = manifestService.buildManifest({ company_name: "Riding ISP" });
  assert.equal(unset.theme_color, "#ffffff");
  assert.equal(unset.background_color, "#ffffff");
  const invalid = manifestService.buildManifest({ company_name: "Riding ISP", theme_color: "red" });
  assert.equal(invalid.theme_color, "#ffffff");
  const injection = manifestService.buildManifest({ company_name: "Riding ISP", theme_color: "#ffffff; background:url(x)" });
  assert.equal(injection.theme_color, "#ffffff");
});
