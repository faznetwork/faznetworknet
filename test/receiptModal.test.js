"use strict";
// Printable Payment & Wallet Receipt (Feature 3): one receipt modal + print
// stylesheet, reused by Self-Care (views/customer-dashboard.ejs) and
// Customer 360 (views/customer-profile.ejs). The modal is filled from the row
// data already on the page (no extra API call); the Print button calls
// window.print() and the @media print stylesheet shows only the receipt.
//
// Pattern follows test/customerDashboardTopupModal.test.js: render the EJS
// with ejs.renderFile + mock brandSettings locals, parse every inline
// <script> with node:vm, and extract the pure receiptTypeLabel helper (and
// the DOM-only openReceipt/closeReceipt functions, run against fake elements)
// the same brace-balanced way that test extracts walletTopupMethodsHtml.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ejs = require("ejs");

const root = path.join(__dirname, "..");
const dashboardPath = path.join(root, "views", "customer-dashboard.ejs");
const profilePath = path.join(root, "views", "customer-profile.ejs");
const dashboard = fs.readFileSync(dashboardPath, "utf8");
const profile = fs.readFileSync(profilePath, "utf8");

const BRAND = {
  company_name: "FAZ NETWORK",
  footer_copyright: "© {year} {company_name}. All Rights Reserved.",
  logo_url: "https://example.com/faz-logo.png",
  favicon_url: "",
  support_phone: "01339932887",
  whatsapp_number: "",
  office_address: "Maligaon, Sarkar Para, Atwari, Panchagarh",
  support_hours: "09:00 AM – 06:00 PM",
};

const RECEIPT_IDS = [
  "receiptModal", "receiptModalCard", "receiptBrandLogo",
  "receiptCloseBtn", "receiptCustomerName", "receiptCustomerId",
  "receiptType", "receiptTrxId", "receiptAmount", "receiptDate",
  "receiptBalanceRow", "receiptBalance", "receiptFooter",
  "receiptPrintBtn",
];

const RECEIPT_LABELS = [
  "Customer Name", "Customer ID", "Transaction Type",
  "TrxID / Reference", "Amount", "Date", "Balance After",
  "Payment receipt", "Print / Save PDF",
];

// Extract one function body (brace-balanced, quote-aware) starting at the
// given marker, so it can be evaluated standalone in a vm sandbox.
function extractFunction(source, marker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, "receipt helper exists: " + marker);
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
  throw new Error("receipt helper body not closed: " + marker);
}

function fakeElement() {
  const classes = new Set();
  return {
    textContent: "",
    classList: {
      add(...names) { for (const n of names) classes.add(n); },
      remove(...names) { for (const n of names) classes.delete(n); },
      toggle(name, force) {
        if (force === undefined) { if (classes.has(name)) classes.delete(name); else classes.add(name); }
        else if (force) classes.add(name); else classes.delete(name);
      },
      contains(name) { return classes.has(name); },
    },
    _classes: classes,
  };
}

// Runs openReceipt/closeReceipt from one template against fake DOM elements
// and returns the element registry so the populated fields can be asserted.
function receiptSandbox(source) {
  const els = {};
  const sandbox = {
    document: { body: { style: {} } },
    $: (id) => (els[id] || (els[id] = fakeElement())),
  };
  vm.createContext(sandbox);
  vm.runInContext(extractFunction(source, "function openReceipt(data)"), sandbox);
  vm.runInContext(extractFunction(source, "function closeReceipt()"), sandbox);
  return { els, openReceipt: sandbox.openReceipt, closeReceipt: sandbox.closeReceipt };
}

function receiptTypeLabel(source) {
  const sandbox = {};
  vm.createContext(sandbox);
  const fn = vm.runInContext(
    extractFunction(source, "const receiptTypeLabel=") + "\nreceiptTypeLabel;",
    sandbox
  );
  return fn;
}

test("dashboard receipt modal renders with every required field and the exact footer", async () => {
  const html = await ejs.renderFile(dashboardPath, { brandSettings: BRAND });
  for (const id of RECEIPT_IDS) {
    assert.ok(html.includes('id="' + id + '"'), "receipt field present: " + id);
  }
  for (const label of RECEIPT_LABELS) {
    assert.ok(html.includes(label), "receipt label present: " + label);
  }
  assert.match(html, /id="receiptModal"[^>]*class="[^"]*hidden/, "receipt modal is hidden by default");
  assert.match(html, /id="receiptBrandLogo"[^>]*src="https:\/\/example\.com\/faz-logo\.png"/, "receipt header uses brand.logo_url");
  assert.ok(
    html.includes("Maligaon, Sarkar Para, Atwari, Panchagarh | Support: 09:00 AM – 06:00 PM"),
    "receipt footer has the exact office address and support hours"
  );
  assert.match(html, /id="receiptPrintBtn"[^>]*>Print \/ Save PDF</, "Print / Save PDF button exists");
});

test("dashboard receipt footer shows the tenant address/hours when set and no root strings when unset", async () => {
  const html = await ejs.renderFile(dashboardPath, {
    brandSettings: {
      company_name: "FAZ NETWORK",
      footer_copyright: "© {year} {company_name}. All Rights Reserved.",
      logo_url: "",
      favicon_url: "",
      support_phone: "01339932887",
      whatsapp_number: "",
      office_address: "Custom Office, Test Town",
      support_hours: "08:00 AM – 10:00 PM (Daily)",
    },
  });
  assert.ok(
    html.includes("Custom Office, Test Town | Support: 08:00 AM – 10:00 PM (Daily)"),
    "receipt footer uses the tenant office address and support hours"
  );
  const blank = await ejs.renderFile(dashboardPath, {
    brandSettings: {
      company_name: "Riding ISP",
      footer_copyright: "© {year} {company_name}. All Rights Reserved.",
      logo_url: "",
      favicon_url: "",
      support_phone: "",
      whatsapp_number: "",
      office_address: "",
      support_hours: "",
    },
  });
  assert.ok(!blank.includes("Maligaon"), "an unset office address must not fall back to the root address");
  assert.ok(!blank.includes("09:00 AM"), "unset support hours must not fall back to the root schedule");
  assert.doesNotMatch(blank, /id="receiptBrandLogo"/, "no logo img when brand.logo_url is empty");
  assert.match(blank, />Riding ISP</, "brand name text is shown instead of the logo");
});

test("dashboard print button calls window.print() and the print stylesheet shows only the receipt", () => {
  assert.match(
    dashboard,
    /\$\("receiptPrintBtn"\)\?\.addEventListener\("click",function\(\)\{window\.print\(\);\}\);/,
    "Print button is wired to window.print()"
  );
  assert.match(dashboard, /@media print\{/, "print stylesheet exists");
  assert.match(dashboard, /#receiptModal\.receipt-open,#receiptModal\.receipt-open \*\{visibility:visible\}/, "only the open receipt is visible in print");
  assert.match(dashboard, /#receiptModal\.receipt-open\{[^}]*display:flex!important/, "open receipt is laid out in print");
  assert.match(dashboard, /#receiptPrintBtn,#receiptCloseBtn\{display:none!important\}/, "print and close buttons are hidden in print");
  // The receipt-open class gates the print rules, so printing the page
  // without opening a receipt does not force-show an empty modal.
  assert.match(dashboard, /modal\.classList\.add\("receipt-open"\)/, "openReceipt marks the modal receipt-open");
  assert.match(dashboard, /modal\.classList\.remove\("receipt-open"\)/, "closeReceipt clears receipt-open");
});

test("dashboard payment and wallet rows each have a Receipt button wired to the row data", () => {
  // Both tables gained a Receipt column; the empty states span it.
  assert.equal((dashboard.match(/>Receipt<\/th>/g) || []).length, 2, "Receipt header on both history tables");
  assert.equal((dashboard.match(/data-receipt-kind="payment"/g) || []).length, 1, "payment rows carry a receipt button");
  assert.equal((dashboard.match(/data-receipt-kind="wallet"/g) || []).length, 1, "wallet rows carry a receipt button");
  assert.match(dashboard, /payments\.map\(\(p,i\)=>/, "payment rows are built with their index");
  assert.match(dashboard, /walletHistory\.map\(\(h,i\)=>/, "wallet rows are built with their index");
  assert.match(dashboard, /data-receipt-index="'\+\i\+'"/, "row buttons pass the row index");
  // Existing columns are untouched; only the Receipt column was added.
  assert.match(dashboard, /<th class="px-5 py-3\.5 sm:px-6">Date<\/th><th class="px-4 py-3\.5">Transaction ID<\/th><th class="px-4 py-3\.5">Method<\/th><th class="px-4 py-3\.5">Amount<\/th>/, "payment columns kept");
  assert.match(dashboard, /<th class="px-5 py-3\.5 sm:px-6">Date<\/th><th class="px-4 py-3\.5">Type<\/th><th class="px-4 py-3\.5">Amount<\/th><th class="px-4 py-3\.5">Reference<\/th>/, "wallet columns kept");
  assert.match(dashboard, /selfCarePayments=payments;/, "payment rows are kept for the receipt handler");
  assert.match(dashboard, /selfCareWalletHistory=walletHistory;/, "wallet rows are kept for the receipt handler");
  // One delegated handler on the dashboard container opens the receipt from
  // the row already rendered (no extra API call).
  assert.match(dashboard, /\$\("dashboard"\)\?\.addEventListener\("click",function\(e\)\{const btn=e\.target&&e\.target\.closest\?e\.target\.closest\("\[data-receipt-kind\]"\)/, "delegated receipt click handler on the dashboard");
  assert.match(dashboard, /if\(btn\.dataset\.receiptKind==="payment"\)openPaymentReceipt\(btn\.dataset\.receiptIndex\)/, "payment rows open a payment receipt");
  assert.match(dashboard, /else if\(btn\.dataset\.receiptKind==="wallet"\)openWalletReceipt\(btn\.dataset\.receiptIndex\)/, "wallet rows open a wallet receipt");
  // The Renew from wallet section and the auto-renew toggle are untouched.
  assert.match(dashboard, /Renew from wallet/, "Renew from wallet heading intact");
  assert.match(dashboard, /id="walletRenewBtn"/, "walletRenewBtn intact");
  assert.match(dashboard, /id="walletAutoRenewToggle"/, "auto-renew toggle intact");
});

test("dashboard receipt type labels map ledger types to plain receipt types", () => {
  const label = receiptTypeLabel(dashboard);
  assert.equal(label("topup", false), "Wallet top-up");
  assert.equal(label("renewal_debit", false), "Wallet renewal");
  assert.equal(label("admin_credit", false), "Admin adjustment");
  assert.equal(label("admin_debit", false), "Admin adjustment");
  assert.equal(label("manual_credit", false), "manual credit");
  assert.equal(label(undefined, false), "—");
  assert.equal(label("topup", true), "Payment");
  assert.equal(label("anything", true), "Payment");
});

test("dashboard openReceipt fills the modal from a payment row and hides the balance row", () => {
  const { els, openReceipt, closeReceipt } = receiptSandbox(dashboard);
  openReceipt({
    customerName: "Receipt User", customerId: "receipt-user", type: "Payment",
    trxId: "TRX123", amount: "৳500", date: "06 Dec 2026", balance: null,
  });
  assert.equal(els.receiptCustomerName.textContent, "Receipt User");
  assert.equal(els.receiptCustomerId.textContent, "receipt-user");
  assert.equal(els.receiptType.textContent, "Payment");
  assert.equal(els.receiptTrxId.textContent, "TRX123");
  assert.equal(els.receiptAmount.textContent, "৳500");
  assert.equal(els.receiptDate.textContent, "06 Dec 2026");
  assert.equal(els.receiptBalanceRow.classList.contains("hidden"), true, "no balance row on a payment receipt");
  assert.equal(els.receiptModal.classList.contains("receipt-open"), true, "modal is marked open");
  assert.equal(els.receiptModal.classList.contains("hidden"), false, "modal is shown");
  closeReceipt();
  assert.equal(els.receiptModal.classList.contains("hidden"), true, "modal is hidden again");
  assert.equal(els.receiptModal.classList.contains("receipt-open"), false, "receipt-open is cleared");
});

test("dashboard openReceipt shows the running balance for wallet rows and — for missing fields", () => {
  const { els, openReceipt } = receiptSandbox(dashboard);
  openReceipt({
    customerName: "Receipt User", customerId: "receipt-user", type: "Wallet renewal",
    trxId: null, amount: "- ৳500", date: "06 Dec 2026", balance: "৳1,500",
  });
  assert.equal(els.receiptType.textContent, "Wallet renewal");
  assert.equal(els.receiptTrxId.textContent, "—", "missing TrxID shows —, never a fake value");
  assert.equal(els.receiptAmount.textContent, "- ৳500");
  assert.equal(els.receiptBalanceRow.classList.contains("hidden"), false, "balance row shows on a wallet receipt");
  assert.equal(els.receiptBalance.textContent, "৳1,500");
  openReceipt({});
  assert.equal(els.receiptCustomerName.textContent, "—", "missing customer name shows —");
  assert.equal(els.receiptAmount.textContent, "—", "missing amount shows —");
  assert.equal(els.receiptBalanceRow.classList.contains("hidden"), true, "missing balance hides the balance row");
});

test("customer 360 page has the receipt modal with every required field and the exact footer", async () => {
  const html = await ejs.renderFile(profilePath, {
    brandSettings: BRAND,
    customerId: "42",
    currentRole: "admin",
  });
  for (const id of RECEIPT_IDS) {
    assert.ok(html.includes('id="' + id + '"'), "360 receipt field present: " + id);
  }
  for (const label of RECEIPT_LABELS) {
    assert.ok(html.includes(label), "360 receipt label present: " + label);
  }
  assert.match(html, /id="receiptModal"[^>]*class="[^"]*d-none/, "360 receipt modal is hidden by default");
  assert.match(html, /id="receiptBrandLogo"[^>]*src="https:\/\/example\.com\/faz-logo\.png"/, "360 receipt header uses brand.logo_url");
  assert.ok(
    html.includes("Maligaon, Sarkar Para, Atwari, Panchagarh | Support: 09:00 AM – 06:00 PM"),
    "360 receipt footer has the exact office address and support hours"
  );
  assert.match(html, /id="receiptPrintBtn"[^>]*>(?:<span[^>]*>)?Print \/ Save PDF</, "360 Print / Save PDF button exists (label wrapped in a data-key span for translation)");
});

test("customer 360 receipt buttons sit on the wallet ledger rows and the payment compact rows", () => {
  assert.match(profile, /<th>Receipt<\/th>/, "wallet ledger has a Receipt column");
  assert.match(profile, /w\.history\.map\(\(h,i\)=>/, "ledger rows are built with their index");
  assert.match(profile, /data-receipt-kind="wallet" data-receipt-index="'\+\i\+'"/, "ledger rows carry a wallet receipt button");
  assert.match(profile, /rows\.map\(\(x,i\)=>/, "payment compact rows are built with their index");
  assert.match(profile, /data-receipt-kind="payment" data-receipt-index="'\+\i\+'"/, "payment rows carry a receipt button");
  assert.match(profile, /<th>Date<\/th><th>Type<\/th><th>Amount<\/th><th>Reference<\/th><th>Balance<\/th><th>Note<\/th><th>Receipt<\/th>/, "ledger keeps its columns and adds Receipt last");
  // The buttons read from the state already loaded by render()/renderWallet()
  // (no extra API call); one delegated document handler opens the receipt.
  assert.match(profile, /document\.addEventListener\('click',e=>\{const btn=e\.target&&e\.target\.closest\?e\.target\.closest\('\[data-receipt-kind\]'\)/, "delegated receipt click handler on the 360 page");
  assert.match(profile, /if\(btn\.dataset\.receiptKind==='payment'\)openPaymentReceipt\(btn\.dataset\.receiptIndex\)/, "360 payment rows open a payment receipt");
  assert.match(profile, /else if\(btn\.dataset\.receiptKind==='wallet'\)openWalletReceipt\(btn\.dataset\.receiptIndex\)/, "360 wallet rows open a wallet receipt");
  assert.match(profile, /const rows=state\.payments\|\|\[\],x=rows\[Number\(index\)\]/, "360 payment receipt reads state.payments");
  assert.match(profile, /const h=\(w\.history\|\|\[\]\)\[Number\(index\)\]/, "360 wallet receipt reads state.wallet.history");
});

test("customer 360 print button calls window.print() and the print stylesheet shows only the receipt", () => {
  assert.match(
    profile,
    /\$\('receiptPrintBtn'\)\?\.addEventListener\('click',\(\)=>window\.print\(\)\);/,
    "360 Print button is wired to window.print()"
  );
  assert.match(profile, /@media print\{/, "360 print stylesheet exists");
  assert.match(profile, /#receiptModal\.receipt-open,#receiptModal\.receipt-open \*\{visibility:visible\}/, "360 print shows only the open receipt");
  assert.match(profile, /#receiptPrintBtn,#receiptCloseBtn\{display:none!important\}/, "360 print and close buttons are hidden in print");
});

test("customer 360 receipt type labels match the dashboard mapping", () => {
  const label = receiptTypeLabel(profile);
  assert.equal(label("topup", false), "Wallet top-up");
  assert.equal(label("renewal_debit", false), "Wallet renewal");
  assert.equal(label("admin_credit", false), "Admin adjustment");
  assert.equal(label("admin_debit", false), "Admin adjustment");
  assert.equal(label("manual_debit", false), "manual debit");
  assert.equal(label(undefined, false), "—");
  assert.equal(label("topup", true), "Payment");
});

test("customer 360 openReceipt fills the modal and toggles the balance row with d-none", () => {
  const { els, openReceipt, closeReceipt } = receiptSandbox(profile);
  openReceipt({
    customerName: "360 User", customerId: "user-360", type: "Wallet top-up",
    trxId: "TRX999", amount: "+ ৳1,000", date: "06 Dec 2026", balance: "৳2,000",
  });
  assert.equal(els.receiptCustomerName.textContent, "360 User");
  assert.equal(els.receiptCustomerId.textContent, "user-360");
  assert.equal(els.receiptType.textContent, "Wallet top-up");
  assert.equal(els.receiptTrxId.textContent, "TRX999");
  assert.equal(els.receiptAmount.textContent, "+ ৳1,000");
  assert.equal(els.receiptBalance.textContent, "৳2,000");
  assert.equal(els.receiptBalanceRow.classList.contains("d-none"), false, "balance row shows on a wallet receipt");
  assert.equal(els.receiptModal.classList.contains("receipt-open"), true, "modal is marked open");
  closeReceipt();
  assert.equal(els.receiptModal.classList.contains("d-none"), true, "modal is hidden again");
  assert.equal(els.receiptModal.classList.contains("receipt-open"), false, "receipt-open is cleared");
  openReceipt({ customerName: "360 User", customerId: "user-360", type: "Payment", trxId: null, amount: "৳500", date: "06 Dec 2026", balance: null });
  assert.equal(els.receiptTrxId.textContent, "—", "missing TrxID shows —, never a fake value");
  assert.equal(els.receiptBalanceRow.classList.contains("d-none"), true, "no balance row on a payment receipt");
});

test("every inline script in both receipt pages parses", () => {
  for (const [name, view] of [["dashboard", dashboard], ["customer 360", profile]]) {
    const blocks = [...view.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)];
    assert.ok(blocks.length >= 2, name + ": inline script blocks found");
    for (const [, code] of blocks) {
      assert.doesNotThrow(() => new vm.Script(code), name + ": inline script parses");
    }
  }
});
