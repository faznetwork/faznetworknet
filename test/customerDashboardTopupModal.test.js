"use strict";
// SSLCommerz-style Wallet Top-Up Checkout Modal (Customer Self-Care dashboard).
// Frontend only: logo cards + static modal markup + modal JS in
// views/customer-dashboard.ejs, and byte-identical logo copies in public/img/mfs/.
// Pattern follows test/customer360WalletVisibility.test.js: read the EJS as text,
// render it with ejs.renderFile + mock locals, and parse every inline <script>
// with node:vm. The wallet cards are built by the JS helper
// walletTopupMethodsHtml(c), so the card assertions evaluate that helper.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ejs = require("ejs");

const root = path.join(__dirname, "..");
const viewPath = path.join(root, "views", "customer-dashboard.ejs");
const view = fs.readFileSync(viewPath, "utf8");

const STATIC_MODAL_IDS = [
  "walletTopupModal", "walletTopupModalCard", "walletTopupModalClose",
  "walletTopupModalBrand", "walletTopupSecureBadge",
  "walletTopupMethodHeader", "walletTopupMethodLogo", "walletTopupMethodName",
  "walletTopupAmountLabel", "walletTopupSteps",
  "walletTopupStep1", "walletTopupStep2", "walletTopupStep3",
  "walletTopupStep1Panel", "walletTopupModalAmount",
  "walletTopupKindSendMoney", "walletTopupKindCashIn", "walletTopupWhatsapp",
  "walletTopupToOtpBtn", "walletTopupStep2Panel", "walletTopupOtpCode",
  "walletTopupOtpResendBtn", "walletTopupOtpVerifyBtn", "walletTopupOtpStatus",
  "walletTopupOtpBackBtn", "walletTopupStep3Panel", "walletTopupReceiverNumber",
  "walletTopupCopyNumberBtn", "walletTopupPayAmount", "walletTopupReference",
  "walletTopupTrx", "walletTopupConfirmBtn", "walletTopupResult",
  "walletTopupStep3BackBtn",
];

function renderDashboard() {
  return ejs.renderFile(viewPath, {
    brandSettings: {
      company_name: "FAZ NETWORK",
      footer_copyright: "© {year} {company_name}. All Rights Reserved.",
      logo_url: "https://example.com/faz-logo.png",
      favicon_url: "",
      support_phone: "01339932887",
      whatsapp_number: "",
    },
  });
}

// Extract the walletTopupMethodsHtml arrow function source (brace-balanced,
// quote-aware) so it can be evaluated and called with mock customers.
function extractMethodsHelper(source) {
  const start = source.indexOf("const walletTopupMethodsHtml=");
  assert.ok(start >= 0, "walletTopupMethodsHtml helper exists");
  const brace = source.indexOf("{", start);
  let depth = 0;
  let quote = null;
  for (let i = brace; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "{") depth++;
    if (ch === "}") { depth--; if (depth === 0) return source.slice(start, i + 1); }
  }
  throw new Error("walletTopupMethodsHtml body not closed");
}

function methodsHtml(customer) {
  const fnSource = extractMethodsHelper(view);
  const sandbox = {};
  vm.createContext(sandbox);
  const fn = vm.runInContext(fnSource + "\nwalletTopupMethodsHtml;", sandbox);
  return fn(customer);
}

test("modal markup exists in the rendered page with every contract id", async () => {
  const html = await renderDashboard();
  for (const id of STATIC_MODAL_IDS) {
    assert.ok(html.includes('id="' + id + '"'), "modal id present: " + id);
  }
  assert.match(html, /id="walletTopupModal"[^>]*class="[^"]*hidden/, "modal is hidden by default");
  assert.match(html, /id="walletTopupModalCard"[^>]*max-w-md/, "modal card is max-w-md (mobile-first)");
  assert.match(html, /id="walletTopupModalCard"[^>]*max-h-\[90vh\]/, "modal card scrolls within 90vh");
  assert.match(html, /id="walletTopupModalBrand"[^>]*src="https:\/\/example\.com\/faz-logo\.png"/, "brand logo uses brand.logo_url");
  assert.match(html, /id="walletTopupSecureBadge"[^>]*>[\s\S]*?Secure Payment/, "Secure Payment badge exists");
  assert.match(html, /1\. Details/, "step 1 label");
  assert.match(html, /2\. WhatsApp OTP/, "step 2 label");
  assert.match(html, /3\. Pay &amp; Verify TrxID|3\. Pay & Verify TrxID/, "step 3 label");
  assert.match(html, /Send Money \(Personal App\)/, "Send Money kind label");
  assert.match(html, /Cash In \(Agent\/Shop\)/, "Cash In kind label");
  assert.match(html, /name="walletTopupKind"/, "kind radios share one name");
  assert.match(html, /id="walletTopupWhatsapp"[^>]*readonly/, "WhatsApp number is readonly, not freely editable");
  assert.match(html, /id="walletTopupModalAmount"[^>]*min="100"/, "modal amount has min 100");
  assert.match(html, /id="walletTopupOtpCode"[^>]*maxlength="6"/, "OTP input is 6 digits");
  assert.match(html, /Code expires in 10 minutes/, "OTP expiry note is shown");
});

test("logo cards: both configured methods render with official logos on dark tiles", () => {
  const html = methodsHtml({ paymentAccounts: { bkash: "01711111111", nagad: "01822222222" } });
  assert.match(html, /id="walletTopupBkashBtn"[^>]*data-method="bkash"/, "bKash card button exists");
  assert.match(html, /id="walletTopupNagadBtn"[^>]*data-method="nagad"/, "Nagad card button exists");
  assert.match(html, /src="\/img\/mfs\/bkash-logo\.png"/, "bKash card uses the /img/mfs/ logo");
  assert.match(html, /src="\/img\/mfs\/nagad-logo\.png"/, "Nagad card uses the /img/mfs/ logo");
  assert.match(html, /class="mfs-dark-tile"/, "logos sit on a dark tile (black-background images)");
  assert.match(html, /bKash/, "bKash name shown");
  assert.match(html, /Nagad/, "Nagad name shown");
  // The wallet section wires the amount input + cards container.
  assert.match(view, /id="walletTopupAmount"[^>]*min="100"/, "wallet section amount input kept (min 100)");
  assert.match(view, /id="walletTopupMethods"/, "logo cards container exists");
  assert.match(view, /walletTopupMethodsHtml\(c\)/, "cards are built from the live paymentAccounts");
});

test("a method with no configured number produces no enabled card (fail closed)", () => {
  const html = methodsHtml({ paymentAccounts: { bkash: "", nagad: "01822222222" } });
  assert.doesNotMatch(html, /walletTopupBkashBtn/, "no bKash card when no bKash number");
  assert.match(html, /id="walletTopupNagadBtn"/, "Nagad card still renders");
  const none = methodsHtml({ paymentAccounts: {} });
  assert.doesNotMatch(none, /walletTopupBkashBtn|walletTopupNagadBtn/, "no cards when nothing is configured");
  assert.match(none, /contact FAZ NETWORK support/, "support fallback shown when nothing is configured");
});

test("old plain top-up form is gone; only the modal path remains", () => {
  assert.doesNotMatch(view, /id="walletTopupForm"/, "old walletTopupForm removed");
  assert.doesNotMatch(view, /id="walletTopupBtn"/, "old Top Up Wallet submit button removed");
  assert.equal((view.match(/id="walletTopupTrx"/g) || []).length, 1, "walletTopupTrx exists only once (inside the modal step 3)");
  assert.equal((view.match(/id="walletTopupResult"/g) || []).length, 1, "walletTopupResult exists only once (inside the modal step 3)");
  assert.doesNotMatch(view, /submitPayment\("\/api\/customer\/wallet\/topup"/, "old top-up submitPayment call removed");
  assert.match(view, /\/api\/customer\/wallet\/otp\/send/, "OTP send endpoint is called");
  assert.match(view, /\/api\/customer\/wallet\/otp\/verify/, "OTP verify endpoint is called");
  assert.match(view, /verificationToken/, "verification token is kept in JS state and sent with the top-up");
  assert.match(view, /No reference needed for Cash In/, "Cash In reference text is exact");
  assert.match(view, /Copied/, "copy button shows Copied feedback");
  assert.match(view, /retryAfterSeconds/, "429 resend cooldown uses retryAfterSeconds");
  assert.match(view, /attemptsRemaining/, "OTP attempts remaining is shown");
  assert.match(view, /d\.pending/, "pending (Cash In) response is handled without claiming credit");
  assert.match(view, /setTimeout\(load,1000\)/, "wallet refreshes via load() after a successful top-up");
});

test("Renew from wallet section and wallet balance/history are untouched", () => {
  assert.match(view, /Renew from wallet/, "Renew from wallet heading intact");
  assert.match(view, /id="walletRenewBtn"/, "walletRenewBtn intact");
  assert.match(view, /id="walletRenewResult"/, "walletRenewResult intact");
  assert.match(view, /submitPayment\("\/api\/customer\/renew"/, "renew still uses the shared submitPayment helper");
  assert.match(view, /Wallet Balance/, "wallet balance section intact");
  assert.match(view, /Wallet History/, "wallet history section intact");
  assert.match(view, /async function submitPayment\(url,payload,resultId,buttonId,label\)/, "shared submitPayment helper unchanged");
});

test("every inline script in the dashboard parses", () => {
  const blocks = [...view.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)];
  assert.ok(blocks.length >= 2, "inline script blocks found");
  for (const [, code] of blocks) {
    assert.doesNotThrow(() => new vm.Script(code), "inline script parses");
  }
});

test("MFS logo copies in public/img/mfs/ are byte-identical to the originals", () => {
  for (const name of ["bkash-logo.png", "nagad-logo.png"]) {
    const orig = path.join(root, "public", "assets", "images", name);
    const copy = path.join(root, "public", "img", "mfs", name);
    assert.ok(fs.existsSync(copy), "logo copy exists: " + name);
    const o = fs.statSync(orig);
    const c = fs.statSync(copy);
    assert.equal(c.size, o.size, "logo copy size matches original: " + name);
    assert.ok(fs.readFileSync(orig).equals(fs.readFileSync(copy)), "logo copy bytes match original: " + name);
  }
});
