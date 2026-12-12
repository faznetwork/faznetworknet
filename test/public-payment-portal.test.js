const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const read = p => fs.readFileSync(path.join(root, p), "utf8");

test("public homepage links to the unified online payment portal", () => {
  const view = (read("views/index.ejs") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-header.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../views/partials/public-footer.ejs"), "utf8"));
  assert.match(view, /href="\/payment" class="online-payment-cta"/);
  assert.equal((view.match(/href="\/payment(?:\.html)?"/g) || []).length, 1, "homepage should have exactly one payment navigation link");
  assert.doesNotMatch(view, /online-payment-nav/);
  const server = read("server.js");
  assert.match(server, /app\.get\("\/payment",\(req,res\)=>res\.sendFile\(path\.join\(__dirname,"public","payment\.html"\)\)\)/);
});

test("payment portal defaults to English broadband bill payment with a বাংলা toggle and a five-minute payment session", () => {
  const page = read("public/payment.html");
  assert.match(page, /<html lang="en">/);
  assert.match(page, /<title>Online Payment/);
  assert.match(page, /Broadband Bill Payment/);
  assert.doesNotMatch(page, /PPPoE Broadband Bill Payment/);
  assert.doesNotMatch(page, /PPPoE Subscriber Username/);
  assert.doesNotMatch(page, /PPPoE broadband bill/);
  assert.match(page, /\/api\/settings\/public/);
  assert.match(page, /whatsapp-support-link/);
  assert.match(page, /Check Bill/);
  assert.match(page, /Verify TrxID & Renew/);
  assert.match(page, /\/api\/public\/payment\/settings/);
  assert.match(page, /startTimer\(\)/);
  assert.match(page, /300000/);
  assert.match(page, /\/api\/public\/payment\/check-bill/);
  assert.match(page, /\/api\/public\/payment\/session/);
  assert.match(page, /\/api\/public\/payment\/confirm/);
  assert.doesNotMatch(page, /hotspot|hotspot-mac|hotspot-phone|hotspot-packages|\/api\/verify-trx|submitMikrotik/i);
  assert.ok(page.includes('<script src="/js/i18n.js"></script>'), "payment page loads the centralized i18n helper");
  assert.ok(page.includes('id="langSelect"'), "payment page offers a language toggle");
  assert.ok(page.includes('<option value="bn">বাংলা</option>'), "toggle offers বাংলা (Phase 4A)");
  // Default copy stays English; the only Bengali text in the static page is the toggle option.
  assert.doesNotMatch(page.replace('<option value="bn">বাংলা</option>', ""), /[\u0980-\u09F2\u09F4-\u09FF]/, "default payment copy is English apart from the বাংলা toggle option");
});

test("public broadband renewal validates bill, MFS channel and unused transaction before guarded renewal", () => {
  const controller = read("controllers/publicPaymentController.js");
  const server = read("server.js");
  assert.match(server, /app\.post\("\/api\/pppoe\/check-subscriber",publicPaymentController\.checkSubscriber\)/);
  assert.match(server, /app\.post\("\/api\/pppoe\/verify-renewal",publicPaymentController\.verifyRenewal\)/);
  assert.match(controller, /Math\.round\(submittedAmount \* 100\) !== Math\.round\(expected \* 100\)/);
  assert.match(controller, /row\.channel \|\| ""\)\.toLowerCase\(\) !== method/);
  assert.match(controller, /if \(sms\.claimed_at\) return fail\(res, 409/);
  assert.match(controller, /payments\.manualMatch\(req, res\)/);
  assert.doesNotMatch(controller, /password\s*:\s*customer\.password/i);
});
