"use strict";
// Customer Self-Care dashboard as a compact 4-tab mobile-app-style PWA layout.
// The dashboard content is rendered by JS into #dashboard; the tests below
// read the EJS source (same pattern as customerDashboardTopupModal.test.js)
// and verify the tab structure, the section distribution, the Quick Actions,
// the PGW-return auto-switch and the i18n keys — without touching any
// existing modal, receipt or top-up contract.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const view = fs.readFileSync(path.join(root, "views", "customer-dashboard.ejs"), "utf8");
const en = JSON.parse(fs.readFileSync(path.join(root, "public", "locales", "en.json"), "utf8"));
const bn = JSON.parse(fs.readFileSync(path.join(root, "public", "locales", "bn.json"), "utf8"));

const TAB_KEYS = [
  "dashboard_tab_overview",
  "dashboard_tab_billing",
  "dashboard_tab_plan_support",
  "dashboard_tab_refer",
  "dashboard_wallet_topup",
  "dashboard_mac_reset",
  "dashboard_quick_actions",
];

test("dashboard is a 4-tab app layout with one visible panel at a time", () => {
  // The four tabs, in order, with their labels and i18n keys.
  assert.match(view, /const DASHBOARD_TABS=\[\["overview","Overview","wifi","dashboard_tab_overview"\],\["billing","Billing & Receipts","receipt","dashboard_tab_billing"\],\["plan","Plan & Support","package","dashboard_tab_plan_support"\],\["refer","Refer & Earn","spark","dashboard_tab_refer"\]\]/,
    "DASHBOARD_TABS must list Overview / Billing & Receipts / Plan & Support / Refer & Earn");
  assert.match(view, /function organizeDashboardTabs\(hotspot\)/, "organizeDashboardTabs exists");
  assert.match(view, /function switchDashboardTab\(name\)/, "switchDashboardTab exists");
  assert.match(view, /p\.id="tab-"\+name/, "each tab panel gets id tab-<name>");
  assert.match(view, /p\.classList\.toggle\("hidden",n!==name\)/, "only the active tab panel stays visible");
  assert.match(view, /tabBar\.id="dashboardTabBar"/, "desktop tab bar exists");
  assert.match(view, /tabBar\.className="hidden items-center gap-2 rounded-2xl border border-slate-200 bg-white p-1\.5 md:flex"/,
    "desktop tab bar is hidden on mobile and flex on desktop");
  assert.match(view, /bottomNav\.id="dashboardBottomNav"/, "mobile bottom nav exists");
  assert.match(view, /bottomNav\.className="fixed bottom-0 left-0 right-0 z-40 flex border-t border-slate-200 bg-white\/95 backdrop-blur md:hidden"/,
    "mobile bottom nav is sticky at the bottom and hidden on desktop");
  assert.match(view, /#dashboardBottomNav\{padding-bottom:env\(safe-area-inset-bottom,0px\)\}/,
    "bottom nav respects the iOS safe area");
  // The main content leaves room for the sticky bottom nav on mobile.
  assert.match(view, /<main class="mx-auto max-w-7xl px-4 pb-28 pt-7 sm:px-6 sm:pt-10 md:pb-12 lg:px-8">/,
    "main bottom padding clears the mobile bottom nav");
  // Re-renders (wallet renewal, top-up) keep the tab the user was on.
  assert.match(view, /switchDashboardTab\(selfCareActiveTab\)/, "active tab is restored after a re-render");
});

test("sections are distributed into the four tab panels", () => {
  // Non-hotspot order in load(): hero, plan+connection grid, details, wallet,
  // tickets, package change, usage, MFS renew, payment history, wallet history.
  // Display order follows the tab spec: Overview = connection, details, usage
  // (Quick Actions prepended on top); Billing = bill payment, wallet cash-in
  // + auto-renew, histories; Plan = package change, MAC reset, tickets.
  const mapping = [
    'move(rest[0],panels.overview);',
    'move(rest[1],panels.overview);',
    'move(rest[5],panels.overview);',
    'move(rest[6],panels.billing);',
    'move(rest[2],panels.billing);',
    'move(rest[7],panels.billing);',
    'move(rest[8],panels.billing);',
    'move(rest[4],panels.plan);',
    'move(rest[3],panels.plan);',
  ];
  for (const line of mapping) {
    assert.ok(view.includes(line), "tab distribution must keep: " + line);
  }
  // Hotspot customers get quota + session in Overview and recharge in Billing.
  assert.ok(view.includes('move(rest[0],panels.overview);'), "hotspot quota goes to Overview");
  assert.ok(view.includes('move(rest[2],panels.billing);'), "hotspot recharge goes to Billing");
  // OTP-verified MAC reset moves out of the connection card into Plan & Support.
  assert.match(view, /const macBox=\$\("macResetBox"\);/, "MAC reset box is located for the move");
  assert.match(view, /panels\.plan\.appendChild\(macSection\);/, "MAC reset card lands in Plan & Support");
  assert.match(view, /data-key="dashboard_mac_reset">MAC Reset<\/h3>/, "MAC reset card keeps its heading");
  // Tabs with no content stay hidden instead of showing an empty panel.
  assert.match(view, /function syncDashboardTabVisibility\(\)/, "empty tabs are hidden");
  assert.match(view, /btn\.classList\.toggle\("hidden",!hasContent\)/, "tab buttons hide when their panel is empty");
});

test("Overview has Quick Actions: Pay Bill, Download PDF Invoice, Wallet Cash-In", () => {
  assert.match(view, /panels\.overview\.prepend\(quick\);/, "Quick Actions sit at the top of Overview");
  assert.match(view, /data-key="dashboard_quick_actions">Quick Actions<\/p>/, "Quick Actions heading exists");
  assert.match(view, /<a href="\/payment" class="quick-action">/, "Pay Bill quick action links to /payment");
  assert.match(view, /<a href="\/api\/customer\/invoice\/pdf" target="_blank" rel="noopener" class="quick-action">/,
    "Download PDF Invoice quick action links to the invoice PDF");
  assert.match(view, /<button type="button" data-dashboard-tab="billing" class="quick-action">/,
    "Wallet Cash-In quick action switches to the Billing tab");
  assert.match(view, /<span data-key="dashboard_wallet_topup">Wallet Cash-In<\/span>/,
    "Wallet Cash-In label is the one intentional Cash-In occurrence (the top-up flow itself still says Top up)");
  // The top-up modal and wallet section keep their "Top up" wording.
  assert.match(view, /Top up your wallet/, "wallet section still says Top up your wallet");
});

test("compact summary header shows name, status, package, expiry and wallet balance", () => {
  // The hero already carried name, status badge and package; expiry and the
  // wallet balance join it so the header is the whole account summary.
  assert.match(view, /c\.expiryDate\?\("Expires "\+date\(c\.expiryDate\)\)/, "hero plan line shows the expiry date");
  assert.match(view, /WALLET BALANCE/, "hero shows the wallet balance");
  assert.match(view, /money\(wallet\?Number\(wallet\.balance\|\|0\):Number\(c\.walletBalance\|\|0\)\)/,
    "hero wallet balance comes from the live wallet, never a placeholder");
  assert.match(view, /<button type="button" data-dashboard-tab="billing" class="mb-1 rounded-lg border border-blue-200 bg-blue-50 px-2\.5 py-1\.5 text-\[10px\] font-extrabold uppercase tracking-wider text-blue-700">Top up<\/button>/,
    "hero Top up shortcut switches to the Billing tab");
  // Header controls are untouched: language toggle, Install App, Sign out.
  assert.ok(view.includes('id="langSelect"'), "language toggle stays in the header");
  assert.ok(view.includes('id="pwaInstallBtn"'), "Install App button stays in the header");
  assert.ok(view.includes('id="logoutBtn"'), "Sign out stays in the header");
  assert.ok(view.includes('id="pgwReturnBanner"'), "PGW return banner stays above the dashboard");
});

test("PGW return banner auto-switches to the Billing tab", () => {
  assert.match(view, /let pgwReturnPending=false;/, "PGW return is tracked across the async load");
  assert.match(view, /pgwReturnPending=true;\s*\n\s*switchDashboardTab\("billing"\);/,
    "PGW return flags the switch and tries it immediately");
  assert.match(view, /if\(pgwReturnPending\)\{pgwReturnPending=false;switchDashboardTab\("billing"\);\}/,
    "load() switches to Billing once the tabs exist after a PGW return");
  assert.match(view, /pgw_status/, "PGW return still reads ?pgw_status=");
  assert.match(view, /Your online payment has been verified and credited automatically/,
    "PGW completed banner text is unchanged");
});

test("Refer & Earn lives in its own tab and reloads with the dashboard", () => {
  assert.match(view, /const referPanel=document\.getElementById\("tab-refer"\);/,
    "referral card targets the Refer tab panel");
  assert.match(view, /\(referPanel\|\|dash\)\.appendChild\(host\);/,
    "referral card appends into the Refer tab (dashboard root as fallback)");
  assert.doesNotMatch(view, /setTimeout\(loadReferralCard,1200\)/,
    "the fixed 1200ms referral timer is gone; the card loads at the end of load()");
  assert.match(view, /loadReferralCard\(\);/, "load() reloads the referral card after each render");
  assert.match(view, /if\(selfCareActiveTab==="refer"\)switchDashboardTab\("refer"\);/,
    "the Refer tab is restored once its card is back after a re-render");
  assert.ok(view.includes('id="referralBonusCard"') || view.includes('host.id="referralBonusCard"'),
    "referral card keeps its id");
});

test("tab labels and new dashboard strings are translated in both locales", () => {
  for (const key of TAB_KEYS) {
    assert.equal(typeof en[key], "string", "en." + key + " must exist");
    assert.equal(typeof bn[key], "string", "bn." + key + " must exist");
    assert.ok(en[key].trim().length > 0, "en." + key + " must not be empty");
    assert.ok(bn[key].trim().length > 0, "bn." + key + " must not be empty");
    assert.match(bn[key], /[\u0980-\u09FF]/, "bn." + key + " must be Bengali script");
  }
  assert.equal(en.dashboard_tab_overview, "Overview");
  assert.equal(en.dashboard_tab_billing, "Billing & Receipts");
  assert.equal(en.dashboard_tab_plan_support, "Plan & Support");
  assert.equal(en.dashboard_tab_refer, "Refer & Earn");
  assert.equal(en.dashboard_wallet_topup, "Wallet Cash-In");
});

test("all dashboard contracts survive the reorganization", () => {
  for (const id of ["dashboard", "loading", "errorBox", "pgwReturnBanner", "walletTopupModal",
    "receiptModal", "langSelect", "pwaInstallBtn", "logoutBtn", "customerLabel"]) {
    assert.ok(view.includes('id="' + id + '"'), "dashboard must keep id: " + id);
  }
  // Every section ID the JS wires is still built by load().
  for (const id of ["copyIpBtn", "macResetBox", "macResetRequestBtn", "macResetOtpPanel",
    "macResetVerifiedPanel", "macResetPendingPanel", "macResetHistoryList",
    "walletTopupAmount", "walletTopupTerms", "walletTopupMethods", "walletRenewBtn",
    "walletAutoRenewToggle", "ticketDescription", "ticketSubmitBtn", "ticketHistoryList",
    "packageOptions", "packageChangeForm", "packageChangeSubmitBtn", "packageChangeHistoryList",
    "usageBody", "renewForm", "renewTrx", "renewBtn", "renewResult"]) {
    assert.ok(view.includes(id), "dashboard must keep wired id: " + id);
  }
  // One delegated listener switches tabs (attached once, outside load()).
  assert.match(view, /\$\("dashboard"\)\?\.addEventListener\("click",function\(e\)\{const tabBtn=e\.target&&e\.target\.closest\?e\.target\.closest\("\[data-dashboard-tab\]"\)/,
    "a single delegated listener switches tabs");
});
