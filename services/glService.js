"use strict";

// PR2: double-entry GL core. All amounts integer cents. Every entry is
// balanced (debits = credits) and idempotent on (tenant, source_type,
// source_id). Auto-post hooks use postSafely(): GL must never break billing;
// missed posts are recoverable via backfill() from transactions/expenses.

const CHART = Object.freeze([
  ["1000", "Cash", "asset"], ["1010", "MFS Clearing", "asset"], ["1020", "Bank", "asset"],
  ["1100", "Accounts Receivable", "asset"], ["1200", "Inventory", "asset"],
  ["2000", "Accounts Payable", "liability"], ["2100", "VAT Payable", "liability"],
  ["2200", "Customer Wallet Liability", "liability"], ["2300", "Reseller Liability", "liability"],
  ["3000", "Owner Equity", "equity"], ["3100", "Retained Earnings", "equity"],
  ["4000", "Subscription Income", "income"], ["4010", "Hotspot Income", "income"],
  ["4020", "Other Income", "income"],
  ["5000", "Operating Expense", "expense"], ["5010", "Upstream Bandwidth", "expense"],
  ["5020", "Staff Salary", "expense"], ["5030", "Office Rent", "expense"],
  ["5040", "Electricity & Utilities", "expense"], ["5050", "Transport", "expense"],
  ["5060", "Fiber / Hardware Maintenance", "expense"]
].map(([code, name, type]) => Object.freeze({ code, name, type })));

const EXPENSE_CATEGORY_CODES = Object.freeze({
  "upstream bandwidth": "5010", "staff salary": "5020", "office rent": "5030",
  "electricity": "5040", "transport": "5050", "fiber / hardware maintenance": "5060"
});

const toCents = (amount) => Math.round(Number(amount || 0) * 100);
const dhakaToday = () => new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Dhaka",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
const periodKeyOf = (date) => String(date || dhakaToday()).slice(0, 7);
function glError(message, status = 400, code = "GL_ERROR") {
  const e = new Error(message); e.status = status; e.code = code; return e;
}

function validateLines(lines) {
  if (!Array.isArray(lines) || lines.length < 2) throw glError("A journal entry needs at least two lines.");
  let debit = 0, credit = 0;
  const clean = lines.map((l) => {
    const d = Math.round(Number(l.debitCents || 0)), c = Math.round(Number(l.creditCents || 0));
    if (!l.code || d < 0 || c < 0 || (d > 0 && c > 0) || (d === 0 && c === 0)) {
      throw glError("Each line needs an account code and exactly one of debit/credit.");
    }
    debit += d; credit += c;
    return { code: String(l.code), debitCents: d, creditCents: c };
  });
  if (debit !== credit || debit === 0) throw glError(`Unbalanced entry: debits ${debit} != credits ${credit}.`, 422, "GL_UNBALANCED");
  return clean;
}

async function ensureChart(query, tenantId) {
  for (const a of CHART) {
    await query(
      `INSERT INTO gl_accounts (tenant_id, code, name, type, is_system)
       VALUES ($1,$2,$3,$4,TRUE) ON CONFLICT (tenant_id, code) DO NOTHING`,
      [tenantId, a.code, a.name, a.type]
    );
  }
}

async function isPeriodClosed(query, tenantId, periodKey) {
  const r = await query(
    "SELECT 1 FROM gl_closed_periods WHERE tenant_id=$1 AND period_key=$2 LIMIT 1",
    [tenantId, periodKey]
  );
  return Boolean(r.rows && r.rows.length);
}

// query = (sql, params) => Promise<{rows,rowCount}>. Caller wraps in a
// transaction for atomicity (postEntryTx below does for the default pool).
async function postEntry(query, entry = {}) {
  const tenantId = Number(entry.tenantId); if(!(tenantId>=1)) throw glError("tenant_id is required for GL posting.",400,"GL_TENANT_REQUIRED");
  const lines = validateLines(entry.lines);
  const entryDate = String(entry.entryDate || dhakaToday()).slice(0, 10);
  const periodKey = periodKeyOf(entryDate);
  const sourceType = String(entry.sourceType || "manual").slice(0, 40);
  const sourceId = entry.sourceId == null ? null : String(entry.sourceId).slice(0, 120);
  if (sourceId) {
    const prior = await query(
      "SELECT id FROM gl_journal_entries WHERE tenant_id=$1 AND source_type=$2 AND source_id=$3 LIMIT 1",
      [tenantId, sourceType, sourceId]
    );
    if (prior.rows && prior.rows.length) return { posted: false, replayed: true, entryId: prior.rows[0].id };
  }
  // VAT split (PPPoE 4000 only by default; Hotspot 4010 excluded unless
  // includeHotspotVat is explicitly enabled): proportional to paid amount on
  // invoices, with a race-free fallback to manual tax_rates (0% if unset).
  if (((sourceType === "payment" && sourceId && sourceId.startsWith("trx:")) ||
       (sourceType === "wallet_renewal" && sourceId) ||
       (sourceType === "reseller_issuance" && sourceId)) &&
      !lines.some((l) => l.code === "2100")) {
    let allowHotspot = Boolean(entry.includeHotspotVat);
    if (!allowHotspot && entry.includeHotspotVat !== false && lines.some((l) => l.code === "4010" && l.creditCents > 0)) {
      try {
        allowHotspot = await require("./invoiceService").isHotspotVatEnabled(tenantId);
      } catch (_) { allowHotspot = false; }
    }
    const income = lines.find((l) => (l.code === "4000" || (allowHotspot && l.code === "4010")) && l.creditCents > 0);
    if (income) {
      try {
        const invService = require("./invoiceService");
        const lookupSourceId = sourceType === "payment" ? sourceId.slice(4) : sourceId;
        const inv = await query(
          "SELECT vat_cents, paid_cents, total_cents, status FROM invoices WHERE tenant_id=$1 AND source_id=$2 AND vat_cents > 0 ORDER BY id DESC LIMIT 1",
          [tenantId, lookupSourceId]
        );
        let vat = 0;
        if (inv.rows?.[0]) {
          const r0 = inv.rows[0];
          vat = invService.proportionalVatCents(r0.vat_cents, r0.paid_cents, r0.total_cents, r0.status);
        } else {
          const rate = await invService.getDefaultTaxRate(query, tenantId, entryDate);
          if (rate && Number(rate.rate_bp) > 0) {
            vat = invService.computeVat(income.creditCents, Number(rate.rate_bp), rate.is_inclusive !== false).vatCents;
          }
        }
        if (vat > 0 && income.creditCents > vat) {
          income.creditCents -= vat;
          lines.push({ code: "2100", debitCents: 0, creditCents: vat });
        }
      } catch (_) { /* invoices / tax_rates tables may not exist yet */ }
    }
  }
  if (await isPeriodClosed(query, tenantId, periodKey)) {
    throw glError(`Period ${periodKey} is closed. Post a reversing/correcting entry in an open period.`, 409, "GL_PERIOD_CLOSED");
  }
  await ensureChart(query, tenantId);
  const inserted = await query(
    `INSERT INTO gl_journal_entries (tenant_id, entry_date, source_type, source_id, memo, posted_by, period_key)
     VALUES ($1,$2::date,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, source_type, source_id) WHERE source_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [tenantId, entryDate, sourceType, sourceId,
     entry.memo ? String(entry.memo).slice(0, 500) : null,
     entry.postedBy ? String(entry.postedBy).slice(0, 120) : null, periodKey]
  );
  if (!inserted.rows || !inserted.rows.length) {
    const prior = await query(
      "SELECT id FROM gl_journal_entries WHERE tenant_id=$1 AND source_type=$2 AND source_id=$3 LIMIT 1",
      [tenantId, sourceType, sourceId]
    );
    return { posted: false, replayed: true, entryId: prior.rows?.[0]?.id || null };
  }
  const entryId = inserted.rows[0].id;
  for (const l of lines) {
    const r = await query(
      `INSERT INTO gl_journal_lines (tenant_id, entry_id, account_id, debit_cents, credit_cents)
       SELECT $1::bigint, $2::bigint, id, $4::bigint, $5::bigint FROM gl_accounts WHERE tenant_id=$1::bigint AND code=$3`,
      [tenantId, entryId, l.code, l.debitCents, l.creditCents]
    );
    if (!r.rowCount) throw glError(`Unknown GL account code ${l.code}.`, 422, "GL_UNKNOWN_ACCOUNT");
  }
  return { posted: true, replayed: false, entryId };
}

function defaultDb() { return require("../db"); }
async function postEntryTx(entry) {
  const db = defaultDb();
  if (typeof db.withTransaction === "function") {
    return db.withTransaction((client) => postEntry(client.query.bind(client), entry));
  }
  return postEntry(db.query.bind(db), entry);
}
function postSafely(entry) {
  return Promise.resolve().then(() => postEntryTx(entry)).catch((error) => {
    console.warn("[GL] auto-post failed:", entry && entry.sourceType, entry && entry.sourceId, error.message);
    return { posted: false, error: error.message };
  });
}

// ---- Business-event helpers (amounts in taka) ----
const cashCode = (channel) => (/bank|pgw|card/i.test(String(channel||"")) ? "1020" : /cash|manual|scratch/i.test(String(channel||"")) ? "1000" : "1010");

function paymentEntry({ tenantId, sourceId, amount, vatCents = 0, channel, hotspot = false, includeHotspotVat, entryDate, memo, postedBy }) {
  const total = toCents(amount), vat = Math.max(0, Math.min(total, Math.round(Number(vatCents || 0))));
  const lines = [{ code: cashCode(channel), debitCents: total },
    { code: hotspot ? "4010" : "4000", creditCents: total - vat }];
  if (vat > 0) lines.push({ code: "2100", creditCents: vat });
  return { tenantId, entryDate, sourceType: "payment", sourceId, memo: memo || "Payment received", postedBy, lines, ...(includeHotspotVat !== undefined ? { includeHotspotVat: Boolean(includeHotspotVat) } : {}) };
}
function expenseEntry({ tenantId, sourceId, amount, category, entryDate, memo, postedBy, vatCents = 0 , channel }) {
  const code = EXPENSE_CATEGORY_CODES[String(category || "").trim().toLowerCase()] || "5000";
  const cents = toCents(amount);
  const vat = Math.max(0, Math.min(cents, Math.round(Number(vatCents || 0))));
  const lines = [{ code, debitCents: cents - vat }];
  if (vat > 0) lines.push({ code: "2100", debitCents: vat }); // input VAT credit
  lines.push({ code: cashCode(channel || "cash"), creditCents: cents });
  return { tenantId, entryDate, sourceType: "expense", sourceId, memo: memo || `Expense: ${category || "Other"}`,
    postedBy, lines: lines.filter((l) => l.debitCents > 0 || l.creditCents > 0) };
}
function resellerTopupEntry({ tenantId, sourceId, amount, channel, entryDate, postedBy }) {
  const cents = toCents(amount);
  return { tenantId, entryDate, sourceType: "reseller_topup", sourceId, memo: "Reseller wallet top-up / settlement",
    postedBy, lines: [{ code: cashCode(channel || "cash"), debitCents: cents }, { code: "2300", creditCents: cents }] };
}
function resellerReceivableSettlementEntry({ tenantId, sourceId, amount, channel, entryDate, postedBy }) {
  const cents = toCents(amount);
  return { tenantId, entryDate, sourceType: "reseller_settlement", sourceId, memo: "Reseller receivable settlement",
    postedBy, lines: [{ code: cashCode(channel || "cash"), debitCents: cents }, { code: "1100", creditCents: cents }] };
}
function resellerPppoeChargeEntry({ tenantId, sourceId, amount, billingMode = "prepaid", entryDate, memo, postedBy }) {
  const cents = toCents(amount);
  const debitCode = String(billingMode || "").trim().toLowerCase() === "postpaid" ? "1100" : "2300";
  return {
    tenantId,
    entryDate,
    sourceType: "payment",
    sourceId,
    memo: memo || ("Reseller PPPoE charge (" + (debitCode === "1100" ? "postpaid" : "prepaid") + ")"),
    postedBy,
    lines: [{ code: debitCode, debitCents: cents }, { code: "4000", creditCents: cents }]
  };
}
function resellerIssuanceEntry({ tenantId, sourceId, amount, billingMode = "prepaid", entryDate, memo, postedBy, includeHotspotVat }) {
  const cents = toCents(amount);
  const debitCode = String(billingMode || "").trim().toLowerCase() === "postpaid" ? "1100" : "2300";
  return {
    tenantId,
    entryDate,
    sourceType: "reseller_issuance",
    sourceId,
    memo: memo || ("Reseller wholesale voucher issuance (" + (debitCode === "1100" ? "postpaid" : "prepaid") + ")"),
    postedBy,
    lines: [{ code: debitCode, debitCents: cents }, { code: "4010", creditCents: cents }],
    ...(includeHotspotVat !== undefined ? { includeHotspotVat: Boolean(includeHotspotVat) } : {})
  };
}
function walletTopupEntry({ tenantId, sourceId, amount, channel, entryDate, postedBy }) {
  const cents = toCents(amount);
  return { tenantId, entryDate, sourceType: "wallet_topup", sourceId, memo: "Customer wallet top-up",
    postedBy, lines: [{ code: cashCode(channel), debitCents: cents }, { code: "2200", creditCents: cents }] };
}
function walletRenewalEntry({ tenantId, sourceId, amount, entryDate, postedBy }) {
  const cents = toCents(amount);
  return { tenantId, entryDate, sourceType: "wallet_renewal", sourceId, memo: "Renewal paid from customer wallet",
    postedBy, lines: [{ code: "2200", debitCents: cents }, { code: "4000", creditCents: cents }] };
}

async function reverseEntry(query, tenantId, entryId, { postedBy, entryDate } = {}) {
  const head = await query(
    "SELECT id, source_type, source_id, memo FROM gl_journal_entries WHERE tenant_id=$1 AND id=$2 LIMIT 1",
    [tenantId, entryId]
  );
  if (!head.rows?.length) throw glError("Journal entry not found.", 404, "GL_NOT_FOUND");
  const lines = await query(
    `SELECT a.code, l.debit_cents, l.credit_cents FROM gl_journal_lines l
       JOIN gl_accounts a ON a.id=l.account_id AND a.tenant_id=l.tenant_id
      WHERE l.tenant_id=$1 AND l.entry_id=$2`,
    [tenantId, entryId]
  );
  return postEntry(query, {
    tenantId, entryDate, sourceType: "reversal", sourceId: `entry:${entryId}`,
    memo: `Reversal of entry ${entryId}${head.rows[0].memo ? ": " + head.rows[0].memo : ""}`, postedBy,
    lines: (lines.rows || []).map((l) => ({
      code: l.code, debitCents: Number(l.credit_cents), creditCents: Number(l.debit_cents)
    }))
  });
}

// Recover missed hooks / history. Idempotent; wallet top-ups and
// wallet-paid renewals are excluded from payment posting (liability flow).
async function backfill(query, tenantId, { limit = 1000 } = {}) {
  const cap = Math.max(1, Math.min(5000, Number(limit) || 1000));
  let payments = 0, expenses = 0;
  const tx = await query(
    `SELECT t.id, t.trx_id, t.amount, t.channel, t.service_type, t.sale_type, t.claim_flow,
            (t.created_at AT TIME ZONE 'Asia/Dhaka')::date AS d
       FROM transactions t
      WHERE t.tenant_id=$1 AND LOWER(t.status) IN ('paid','processed')
        AND t.matched_username IS NOT NULL AND t.amount > 0
        AND COALESCE(t.claim_flow,'') <> 'wallet'
        AND COALESCE(t.trx_id,'') NOT LIKE 'WALLET-%'
        AND COALESCE(t.sale_type,'') <> 'reseller_wholesale'
        AND COALESCE(t.trx_id,'') NOT LIKE 'RESELLER-BATCH-%'
        AND NOT EXISTS (SELECT 1 FROM gl_journal_entries g
                         WHERE g.tenant_id=t.tenant_id AND g.source_type='payment'
                           AND g.source_id='trx:' || t.trx_id)
      ORDER BY t.id LIMIT $2`,
    [tenantId, cap]
  );
  for (const row of tx.rows || []) {
    const r = await postEntry(query, paymentEntry({
      tenantId, sourceId: `trx:${row.trx_id}`, amount: row.amount, channel: row.channel,
      hotspot: /hotspot/i.test(`${row.service_type || ""} ${row.sale_type || ""} ${row.claim_flow || ""}`),
      entryDate: row.d, memo: "Payment received (backfill)", postedBy: "gl-backfill"
    }));
    if (r.posted) payments++;
  }
  const ex = await query(
    `SELECT e.id, e.amount, e.category, COALESCE(e.vat_amount_cents,0)::bigint AS vat_amount_cents, COALESCE(e.channel,'cash') AS channel, e.date AS d, e.title FROM expenses e
      WHERE e.tenant_id=$1 AND e.amount > 0
        AND NOT EXISTS (SELECT 1 FROM gl_journal_entries g
                         WHERE g.tenant_id=e.tenant_id AND g.source_type='expense'
                           AND g.source_id='expense:' || e.id::text)
      ORDER BY e.id LIMIT $2`,
    [tenantId, cap]
  );
  for (const row of ex.rows || []) {
    const r = await postEntry(query, expenseEntry({
      tenantId, sourceId: `expense:${row.id}`, amount: row.amount, category: row.category,
      vatCents: Number(row.vat_amount_cents || 0),
      channel: row.channel || "cash",
      entryDate: row.d, memo: row.title || undefined, postedBy: "gl-backfill"
    }));
    if (r.posted) expenses++;
  }
  return { payments, expenses };
}

// ---- Reports (server-aggregated; controller caches 60s) ----
async function accountBalances(query, tenantId, { from, to, types } = {}) {
  const params = [tenantId];
  let joinWhere = "e.tenant_id=$1";
  if (from) { params.push(from); joinWhere += ` AND e.entry_date >= $${params.length}::date`; }
  if (to) { params.push(to); joinWhere += ` AND e.entry_date <= $${params.length}::date`; }
  let accountWhere = "a.tenant_id=$1";
  if (types && types.length) { params.push(types); accountWhere += ` AND a.type = ANY($${params.length})`; }
  const r = await query(
    `SELECT a.code, a.name, a.type,
            COALESCE(SUM(l.debit_cents) FILTER (WHERE e.id IS NOT NULL),0)::bigint AS debit_cents,
            COALESCE(SUM(l.credit_cents) FILTER (WHERE e.id IS NOT NULL),0)::bigint AS credit_cents
       FROM gl_accounts a
       LEFT JOIN gl_journal_lines l ON l.account_id=a.id AND l.tenant_id=a.tenant_id
       LEFT JOIN gl_journal_entries e ON e.id=l.entry_id AND ${joinWhere}
      WHERE ${accountWhere}
      GROUP BY a.code, a.name, a.type ORDER BY a.code`,
    params
  );
  return (r.rows || []).map((row) => {
    const debit = Number(row.debit_cents), credit = Number(row.credit_cents);
    const debitNormal = row.type === "asset" || row.type === "expense";
    return { code: row.code, name: row.name, type: row.type, debitCents: debit, creditCents: credit,
      balanceCents: debitNormal ? debit - credit : credit - debit };
  });
}

function summarizeTrialBalance(rows) {
  const totalDebitCents = rows.reduce((s, r) => s + r.debitCents, 0);
  const totalCreditCents = rows.reduce((s, r) => s + r.creditCents, 0);
  return { rows, totalDebitCents, totalCreditCents, balanced: totalDebitCents === totalCreditCents };
}
function summarizeProfitLoss(rows) {
  const income = rows.filter((r) => r.type === "income");
  const expense = rows.filter((r) => r.type === "expense");
  const totalIncomeCents = income.reduce((s, r) => s + r.balanceCents, 0);
  const totalExpenseCents = expense.reduce((s, r) => s + r.balanceCents, 0);
  return { income, expense, totalIncomeCents, totalExpenseCents, netProfitCents: totalIncomeCents - totalExpenseCents };
}
function summarizeBalanceSheet(rows) {
  const pick = (t) => rows.filter((r) => r.type === t);
  const sum = (list) => list.reduce((s, r) => s + r.balanceCents, 0);
  const assets = pick("asset"), liabilities = pick("liability"), equity = pick("equity");
  const retainedCents = sum(pick("income")) - sum(pick("expense"));
  const totalAssetsCents = sum(assets);
  const totalLiabilitiesEquityCents = sum(liabilities) + sum(equity) + retainedCents;
  return { assets, liabilities, equity, retainedCents, totalAssetsCents,
    totalLiabilitiesEquityCents, balanced: totalAssetsCents === totalLiabilitiesEquityCents };
}

async function profitLoss(query, tenantId, { from, to, basis = "cash" } = {}) {
  // Cash basis excludes accrual invoice postings (source_type='invoice');
  // accrual includes them. All other auto-posts are cash events.
  const params = [tenantId];
  let where = "e.tenant_id=$1";
  if (from) { params.push(from); where += ` AND e.entry_date >= $${params.length}::date`; }
  if (to) { params.push(to); where += ` AND e.entry_date <= $${params.length}::date`; }
  if (basis !== "accrual") where += " AND e.source_type <> 'invoice'";
  const r = await query(
    `SELECT a.code, a.name, a.type,
            COALESCE(SUM(l.debit_cents) FILTER (WHERE e.id IS NOT NULL),0)::bigint AS debit_cents,
            COALESCE(SUM(l.credit_cents) FILTER (WHERE e.id IS NOT NULL),0)::bigint AS credit_cents
       FROM gl_accounts a
       LEFT JOIN gl_journal_lines l ON l.account_id=a.id AND l.tenant_id=a.tenant_id
       LEFT JOIN gl_journal_entries e ON e.id=l.entry_id AND ${where}
      WHERE a.tenant_id=$1 AND a.type IN ('income','expense')
      GROUP BY a.code, a.name, a.type ORDER BY a.code`,
    params
  );
  const rows = (r.rows || []).map((row) => {
    const debit = Number(row.debit_cents), credit = Number(row.credit_cents);
    return { code: row.code, name: row.name, type: row.type, debitCents: debit, creditCents: credit,
      balanceCents: row.type === "expense" ? debit - credit : credit - debit };
  });
  return { basis: basis === "accrual" ? "accrual" : "cash", ...summarizeProfitLoss(rows) };
}

async function arApAging(query, tenantId) {
  const ar = await query(
    `SELECT CASE WHEN d <= 30 THEN '0-30' WHEN d <= 60 THEN '31-60'
                 WHEN d <= 90 THEN '61-90' ELSE '90+' END AS bucket,
            COUNT(*)::int AS customers, COALESCE(SUM(monthly_bill),0)::numeric AS amount
       FROM (SELECT monthly_bill,
                    GREATEST(0, (NOW() AT TIME ZONE 'Asia/Dhaka')::date - expiration_date::date) AS d
               FROM customers
              WHERE tenant_id=$1 AND expiration_date IS NOT NULL
                AND expiration_date::date <= (NOW() AT TIME ZONE 'Asia/Dhaka')::date
                AND LOWER(COALESCE(status,'')) NOT IN ('left','deleted')
                AND COALESCE(monthly_bill,0) > 0) s
      GROUP BY bucket`,
    [tenantId]
  );
  const ap = await query(
    `SELECT COALESCE(SUM(l.credit_cents - l.debit_cents),0)::bigint AS ap_cents
       FROM gl_journal_lines l JOIN gl_accounts a ON a.id=l.account_id AND a.tenant_id=l.tenant_id
      WHERE l.tenant_id=$1 AND a.code='2000'`,
    [tenantId]
  );
  const buckets = ["0-30", "31-60", "61-90", "90+"].map((bucket) => {
    const row = (ar.rows || []).find((r) => r.bucket === bucket) || {};
    return { bucket, customers: Number(row.customers || 0), amountCents: toCents(row.amount || 0) };
  });
  return { ar: buckets, arTotalCents: buckets.reduce((s, b) => s + b.amountCents, 0),
    apTotalCents: Number(ap.rows?.[0]?.ap_cents || 0) };
}

async function closePeriod(query, tenantId, periodKey, closedBy) {
  if (!/^\d{4}-\d{2}$/.test(String(periodKey || ""))) throw glError("Period must be YYYY-MM.");
  const r = await query(
    `INSERT INTO gl_closed_periods (tenant_id, period_key, closed_by)
     VALUES ($1,$2,$3) ON CONFLICT (tenant_id, period_key) DO NOTHING RETURNING period_key`,
    [tenantId, periodKey, closedBy ? String(closedBy).slice(0, 120) : null]
  );
  return { closed: Boolean(r.rows?.length), periodKey };
}

module.exports = {
  CHART, EXPENSE_CATEGORY_CODES, toCents, dhakaToday, periodKeyOf, validateLines,
  ensureChart, isPeriodClosed, postEntry, postEntryTx, postSafely,
  paymentEntry, expenseEntry, resellerTopupEntry, resellerReceivableSettlementEntry, resellerPppoeChargeEntry, resellerIssuanceEntry, walletTopupEntry, walletRenewalEntry,
  reverseEntry, backfill, accountBalances, summarizeTrialBalance,
  summarizeProfitLoss, summarizeBalanceSheet, profitLoss, arApAging, closePeriod
};
