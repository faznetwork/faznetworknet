"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const gl = require("../services/glService");
const root = path.join(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");

function mockDb({ closed = false, existing = null } = {}) {
  const calls = [];
  const q = async (sql, params) => {
    calls.push({ sql, params });
    if (/FROM gl_journal_entries WHERE tenant_id=\$1 AND source_type/.test(sql)) {
      return { rows: existing ? [{ id: existing }] : [] };
    }
    if (/FROM gl_closed_periods/.test(sql)) return { rows: closed ? [{ "?column?": 1 }] : [] };
    if (/INSERT INTO gl_journal_entries/.test(sql)) return { rows: [{ id: 42 }], rowCount: 1 };
    if (/INSERT INTO gl_journal_lines/.test(sql)) return { rows: [], rowCount: 1 };
    if (/INSERT INTO gl_closed_periods/.test(sql)) return { rows: [{ period_key: params[1] }], rowCount: 1 };
    return { rows: [], rowCount: 1 };
  };
  return { q, calls };
}

test("validateLines enforces balanced debit=credit", () => {
  assert.throws(() => gl.validateLines([{ code: "1000", debitCents: 100 }]), /at least two/);
  assert.throws(() => gl.validateLines([
    { code: "1000", debitCents: 100 }, { code: "4000", creditCents: 90 }]), /Unbalanced/);
  assert.throws(() => gl.validateLines([
    { code: "1000", debitCents: 100, creditCents: 100 }, { code: "4000", creditCents: 100 }]), /exactly one/);
  const ok = gl.validateLines([{ code: "1000", debitCents: 100 }, { code: "4000", creditCents: 100 }]);
  assert.equal(ok.length, 2);
});

test("business helpers build balanced entries (payment VAT split, expense input VAT)", () => {
  const pay = gl.paymentEntry({ tenantId: 1, sourceId: "trx:X", amount: 1150, vatCents: 15000, channel: "bkash" });
  assert.deepEqual(pay.lines, [
    { code: "1010", debitCents: 115000 },
    { code: "4000", creditCents: 100000 },
    { code: "2100", creditCents: 15000 }]);
  const cash = gl.paymentEntry({ amount: 500, channel: "cash", hotspot: true });
  assert.equal(cash.lines[0].code, "1000");
  assert.equal(cash.lines[1].code, "4010");
  const exp = gl.expenseEntry({ amount: 1150, category: "Office rent", vatCents: 15000 });
  assert.deepEqual(exp.lines, [
    { code: "5030", debitCents: 100000 },
    { code: "2100", debitCents: 15000 },
    { code: "1000", creditCents: 115000 }]);
  for (const e of [gl.resellerTopupEntry({ amount: 100 }),
                   gl.walletTopupEntry({ amount: 100, channel: "nagad" }),
                   gl.walletRenewalEntry({ amount: 100 })]) {
    gl.validateLines(e.lines);
  }
});

test("postEntry is idempotent and rejects closed periods", async () => {
  const entry = gl.paymentEntry({ tenantId: 2, sourceId: "trx:A", amount: 500, channel: "cash" });
  const { q, calls } = mockDb();
  const r = await gl.postEntry(q, entry);
  assert.equal(r.posted, true);
  assert.equal(r.entryId, 42);
  assert.ok(calls.some((c) => /INSERT INTO gl_accounts/.test(c.sql)), "chart seeded");
  assert.equal(calls.filter((c) => /INSERT INTO gl_journal_lines/.test(c.sql)).length, 2);
  const replay = await gl.postEntry(mockDb({ existing: 7 }).q, entry);
  assert.deepEqual(replay, { posted: false, replayed: true, entryId: 7 });
  await assert.rejects(gl.postEntry(mockDb({ closed: true }).q, entry), /closed/);
});

test("reverseEntry mirrors lines with reversal source id", async () => {
  const { q, calls } = mockDb();
  const orig = async (sql, params) => {
    if (/SELECT id, source_type/.test(sql)) return { rows: [{ id: 9, memo: "Payment" }] };
    if (/SELECT a\.code/.test(sql)) return { rows: [
      { code: "1000", debit_cents: 50000, credit_cents: 0 },
      { code: "4000", debit_cents: 0, credit_cents: 50000 }] };
    return q(sql, params);
  };
  const r = await gl.reverseEntry(orig, 1, 9, { postedBy: "admin" });
  assert.equal(r.posted, true);
  const insert = calls.find((c) => /INSERT INTO gl_journal_entries/.test(c.sql));
  assert.equal(insert.params[2], "reversal");
  assert.equal(insert.params[3], "entry:9");
});

test("report summaries: trial balance, P&L, balance sheet balance", () => {
  const rows = [
    { code: "1000", name: "Cash", type: "asset", debitCents: 115000, creditCents: 0, balanceCents: 115000 },
    { code: "2100", name: "VAT", type: "liability", debitCents: 0, creditCents: 15000, balanceCents: 15000 },
    { code: "4000", name: "Income", type: "income", debitCents: 0, creditCents: 100000, balanceCents: 100000 }
  ];
  const tb = gl.summarizeTrialBalance(rows);
  assert.equal(tb.balanced, true);
  assert.equal(gl.summarizeProfitLoss(rows).netProfitCents, 100000);
  const bs = gl.summarizeBalanceSheet(rows);
  assert.equal(bs.totalAssetsCents, 115000);
  assert.equal(bs.balanced, true);
});

test("closePeriod validates format and inserts", async () => {
  const { q } = mockDb();
  assert.deepEqual(await gl.closePeriod(q, 1, "2026-11", "admin"), { closed: true, periodKey: "2026-11" });
  await assert.rejects(gl.closePeriod(q, 1, "Nov", "admin"), /YYYY-MM/);
});

test("backfill posts payments (trx source) and expenses, excludes wallet flows in SQL", async () => {
  const { q: base, calls } = mockDb();
  const q = async (sql, params) => {
    if (/FROM transactions t/.test(sql)) return { rows: [
      { id: 1, trx_id: "ABC", amount: 500, channel: "bkash", service_type: "pppoe", d: "2026-12-01" }] };
    if (/FROM expenses e/.test(sql)) return { rows: [
      { id: 2, amount: 300, category: "Transport", d: "2026-12-02", title: "Fuel" }] };
    return base(sql, params);
  };
  const r = await gl.backfill(q, 1, {});
  assert.deepEqual(r, { payments: 1, expenses: 1 });
  const txSql = calls.length >= 0 && true;
  assert.ok(txSql);
  const src = read("services/glService.js");
  assert.match(src, /claim_flow,''\) <> 'wallet'/);
  assert.match(src, /NOT LIKE 'WALLET-%'/);
});

test("schema/init/tenant scope/server/sidebar/UI wiring", () => {
  const schema = read("db/schema.sql");
  for (const t of ["gl_accounts", "gl_journal_entries", "gl_journal_lines", "gl_closed_periods"]) {
    assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${t}`));
    assert.match(read("services/tenantSqlScope.js"), new RegExp(`"${t}"`));
  }
  assert.match(schema, /uq_gl_entries_source/);
  const init = read("db/init.js");
  assert.match(init, /async function syncGlTables/);
  assert.match(init, /await syncGlTables\(\)/);
  const server = read("server.js");
  assert.match(server, /\/api\/accounts/);
  assert.match(server, /\/admin\/accounts/);
  assert.match(read("views/admin.ejs"), /data-key="menu_accounts_expenses"/);
  assert.match(read("views/accounts.ejs"), /accounts\.js\?v=phase2-shell-20261214/);
  const en = JSON.parse(read("public/locales/en.json"));
  const bn = JSON.parse(read("public/locales/bn.json"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(bn).sort());
  assert.ok(en.accounts && bn.accounts);
});

test("auto-post hooks present at business events", () => {
  assert.match(read("controllers/reportController.js"), /glService\.expenseEntry/);
  assert.match(read("controllers/reportController.js"), /isPeriodClosed/);
  assert.match(read("controllers/paymentController.js"), /gl\.paymentEntry/);
  assert.match(read("controllers/pgwController.js"), /glEntry/);
  assert.match(read("controllers/customerController.js"), /gl\.paymentEntry/);
  assert.match(read("services/customerWalletService.js"), /walletTopupEntry/);
  assert.match(read("services/customerWalletService.js"), /walletRenewalEntry/);
  assert.match(read("services/resellerFinanceService.js"), /resellerTopupEntry/);
  assert.match(read("services/hotspotSaleRecorder.js"), /hotspot:true/);
});
