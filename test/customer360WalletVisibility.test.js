"use strict";
// Customer 360 wallet visibility (built 2026-12-06):
// The wallet system shipped in the 360 MODAL (admin.ejs) and the customer list
// badge, but the standalone 360 page (views/customer-profile.ejs) had no wallet
// markup at all, so admins opening /admin/customers/:id saw nothing. The 360
// profile payload already carried wallet; only the standalone page (and the
// modal header badge) needed the UI.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
const controller = fs.readFileSync(path.join(__dirname, "..", "controllers", "customerController.js"), "utf8");

test("standalone 360 page shows the wallet balance in the hero, above the fold", () => {
  assert.match(profile, /id="heroWalletBadge"/, "hero wallet badge exists");
  // The badge sits in the hero name row, right after the Verified badge.
  const verifiedAt = profile.indexOf('id="customerVerifiedBadge"');
  const walletAt = profile.indexOf('id="heroWalletBadge"');
  const statusAt = profile.indexOf('id="status"');
  assert.ok(verifiedAt >= 0 && walletAt > verifiedAt && walletAt < statusAt, "hero wallet badge is in the name row next to the Verified badge");
  assert.match(profile, /Wallet ৳/, "hero badge shows the balance in ৳");
  assert.match(profile, /\$\('heroWalletBadge'\)/, "renderWallet updates the hero badge");
  assert.match(profile, /textContent='Wallet ৳'\+balance\.toFixed\(2\)/, "hero badge is populated from the wallet balance");
});

test("standalone 360 page shows the wallet balance in the Billing Status & Expiry card", () => {
  assert.match(profile, /id="billingWalletBalance"/, "billing card wallet line exists");
  const cardAt = profile.indexOf("Billing Status & Expiry");
  const lineAt = profile.indexOf('id="billingWalletBalance"');
  const sessionAt = profile.indexOf("Real-time Session");
  assert.ok(cardAt >= 0 && lineAt > cardAt && lineAt < sessionAt, "wallet line is inside the Billing Status & Expiry card");
  // The three metric cards are unchanged (no fourth card was added).
  assert.match(profile, /Billing cycle: <strong id="cycle">/, "billing cycle line is intact");
});

test("standalone 360 page has a Wallet panel with Credit/Debit controls and the ledger", () => {
  const gridAt = profile.indexOf('<div class="customer-info-accordions">');
  const walletAt = profile.indexOf('id="walletLedgerBody"');
  const billingAt = profile.indexOf("Billing &amp; Payment History");
  assert.ok(gridAt >= 0 && walletAt > gridAt, "wallet panel is inside the info grid section");
  assert.ok(walletAt < billingAt, "wallet panel sits above the Billing & Payment History panel");
  assert.match(profile, /class="customer-info-panel customer-info-panel-wide"/, "wallet panel uses the panel style and spans the grid as a full-width row");
  assert.match(profile, /\.customer-info-panel-wide\{grid-column:1\/-1\}/, "wide panel spans all three grid columns so Billing stays in the top row");
  assert.match(profile, /id="walletPanelBalance"/, "panel head balance chip exists");
  assert.match(profile, /id="walletBalanceBig"/, "large panel balance exists");
  assert.match(profile, /id="walletAmount"/, "adjust amount input exists");
  assert.match(profile, /id="walletNote"/, "adjust reason input exists");
  assert.match(profile, /id="walletCreditBtn"/, "Credit button exists");
  assert.match(profile, /id="walletDebitBtn"/, "Debit button exists");
  assert.match(profile, /id="walletAdjustStatus"/, "adjust status area exists");
  assert.match(profile, /No wallet activity yet\./, "ledger empty state matches the modal");
  // Ledger columns: Date / Type / Amount / Reference / Balance / Note.
  assert.match(profile, /<th>Date<\/th><th>Type<\/th><th>Amount<\/th><th>Reference<\/th><th>Balance<\/th><th>Note<\/th>/, "ledger has the full column set");
  // Controls call the existing admin adjust endpoint with a mandatory reason.
  assert.match(profile, /\/wallet\/adjust/, "adjust posts to the existing wallet endpoint");
  assert.match(profile, /A reason is required for a manual wallet adjustment\./, "adjust requires a reason");
  assert.match(profile, /function renderWallet\(\)/, "renderWallet exists");
  assert.match(profile, /async function adjustWallet\(type\)/, "adjustWallet exists");
  assert.match(profile, /\}renderWallet\(\);\}/, "render() refreshes the wallet on every profile load");
  // Non-admins (resellers) see the balance and ledger but not the adjust form.
  assert.match(profile, /walletAdjustControls.*classList\.toggle\('d-none',!isCustomerAdmin\)/, "adjust form is admin-only");
});

test("360 modal header carries a wallet balance badge", () => {
  assert.match(admin, /id="cpWalletHeaderBadge"/, "modal header wallet badge exists");
  const verifiedAt = admin.indexOf('id="cpCustomerVerifiedBadge"');
  const walletAt = admin.indexOf('id="cpWalletHeaderBadge"');
  assert.ok(verifiedAt >= 0 && walletAt > verifiedAt, "modal wallet badge sits next to the Verified badge");
  assert.match(admin, /querySelector\('#cpWalletHeaderBadge'\)/, "renderCustomer360Wallet updates the modal header badge");
});

test("360 profile payload includes wallet balance and history", () => {
  assert.match(controller, /wallet=\{balance:Number\(customer\.wallet_balance\|\|0\),currency:"BDT",history:\[\]\}/, "resolveCustomer360 builds a wallet object with a balance-only fallback");
  assert.match(controller, /history:await walletService\.getHistory\(customer\.id,50\)/, "resolveCustomer360 loads the wallet ledger");
  assert.match(controller, /return res\.json\(\{success:true,\.\.\.payload\}\)/, "getCustomerProfileById returns the full payload including wallet");
});
