"use strict";
// Customer 360 Phase 2 workspace layout and warm-stone system.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") /* faz-tokens.css excluded: --faz-slate-50 palette definition is not a page background */ + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
const hotspotUsersCss = fs.readFileSync(path.join(__dirname, "..", "public", "css", "hotspot-users-clean.css"), "utf8");
const hotspotProfilesCss = fs.readFileSync(path.join(__dirname, "..", "public", "css", "hotspot-server-profiles.css"), "utf8");

const OLD_BLUE_GRAY = ["#f8fafc", "#f1f5f9", "#e2e8f0", "#cbd5e1", "#fbfcfe", "#e3e8ef", "#edf2f7", "#d5dde6", "#dfe7ef", "#d6dee7"];

const css = fs.readFileSync(path.join(__dirname, "..", "public", "css", "customer-360.css"), "utf8");
const tabs=['overview','personal','network','billing','wallet','support','activity'];
test("seven accessible tabs, unique panels and responsive 4/2 KPI strip",()=>{
  assert.match(profile,/role="tablist" aria-label="Customer operations"/);
  assert.equal((profile.match(/role="tab" aria-selected=/g)||[]).length,7);
  assert.equal((profile.match(/role="tabpanel"/g)||[]).length,7);
  for(const [i,tab] of tabs.entries()){
    assert.match(profile,new RegExp('id="c360-tab-'+tab+'" role="tab" aria-selected="'+(i===0)+'" aria-controls="c360-panel-'+tab+'" tabindex="'+(i===0?0:-1)+'"'));
    assert.match(profile,new RegExp('id="c360-panel-'+tab+'" role="tabpanel" aria-labelledby="c360-tab-'+tab+'" class="c360-panel" tabindex="0"'+(i?' hidden':'')));
  }
  assert.match(css,/\.c360-kpis\s*\{display:grid;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/);
  assert.match(css,/@media\(max-width:991\.98px\)[\s\S]*?\.c360-kpis\s*\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(css,/\.c360-panel\[hidden\]\s*\{display:none!important/);
  assert.doesNotMatch(css,/scroll-snap|topology-chain|max-height:480px/);
  assert.match(profile,/event.key==='ArrowRight'/);
  assert.match(profile,/event.key==='Home'/);
  assert.match(profile,/\/css\/customer-360.css\?v=/);
});
test("payment history has desktop table, expandable mobile rows, pagination and receipts",()=>{
  assert.match(profile,/c360-payment-desktop table-responsive/);
  assert.match(profile,/c360-payment-mobile/);
  assert.match(profile,/<details><summary>/);
  assert.match(profile,/const entries=rows.map\(\(x,i\)=>\(\{x,i\}\)\).slice/);
  assert.match(profile,/id="billingPrev"/);assert.match(profile,/id="billingNext"/);
  assert.match(profile,/id="firstPayment"/);assert.match(profile,/data-receipt-kind="payment"/);
  assert.match(profile,/date\(x\.date\)/);
  assert.match(profile,/Number\(x\.amount\|\|0\)\.toFixed\(2\)/);
  assert.match(profile,/esc\(x\.method/);assert.match(profile,/esc\(x\.trxId/);assert.match(profile,/esc\(x\.status/);
  assert.match(css,/\.c360-payment-list \.c360-payment-desktop \{display:none/);
  assert.match(css,/\.c360-payment-list \.c360-payment-mobile \{display:block/);
});

test("warm stone palette: page #ebeeea, white cards, #e5e7eb borders", () => {
  assert.match(css, /--c360-surface:#ebeeea/, "360 page background is warm stone");
  assert.match(admin, /background-color: #ebeeea/, "admin page background is warm stone");
  assert.match(css, /--c360-border:#e5e7eb/, "360 borders are warm gray");
  assert.match(admin, /#e5e7eb/, "admin borders are warm gray");
  assert.match(admin, /#f5f5f4/, "admin secondary surfaces are warm stone");
  assert.match(css, /--c360-card:#ffffff/, "billing panel is a crisp white card");
  // 360 hero uses the unified light theme card (#ffffff / #0f172a / #e2e8f0);
  // emerald tints elsewhere are untouched.
  assert.match(profile, /\.hero\{background:#ffffff;color:#0f172a;border:1px solid #e5e7eb/, "360 hero is a crisp light card");
  assert.match(admin, /#ecfdf5/, "emerald tints stay in the admin panel");
});

test("no blue-gray page background remains in the admin views", () => {
  for (const hex of OLD_BLUE_GRAY) {
    assert.equal(profile.toLowerCase().split(hex).length - 1, 0, "customer-profile.ejs must not contain " + hex);
    assert.equal(admin.toLowerCase().split(hex).length - 1, 0, "admin.ejs must not contain " + hex);
    assert.equal(hotspotUsersCss.toLowerCase().split(hex).length - 1, 0, "hotspot-users-clean.css must not contain " + hex);
    assert.equal(hotspotProfilesCss.toLowerCase().split(hex).length - 1, 0, "hotspot-server-profiles.css must not contain " + hex);
  }
});

test("legacy modal links to the verified full workspace and retains its wallet badge",()=>{
  assert.match(admin,/id="editCustomerModal"/);
  assert.match(admin,/id="cpFullCustomer360Link"[^>]*>Open Full Customer 360/);
  assert.match(admin,/fullProfileLink.href='\/admin\/customers\/'\+encodeURIComponent\(customer.id\)/);
  assert.match(admin,/id="cpWalletHeaderBadge"/);
});
