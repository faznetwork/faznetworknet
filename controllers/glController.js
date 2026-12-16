"use strict";
const db = require("../db");
const gl = require("../services/glService");
const tenantContext = require("../services/tenantContext");

const tenantId = (req) => {
  const id = Number(req?.tenantId || req?.tenant?.id || tenantContext.getCurrentTenantId());
  if (!(id >= 1)) throw Object.assign(new Error("tenant_id is required."), { status: 400, code: "TENANT_REQUIRED" });
  return id;
};
const actor = (req) => String(req.user?.username || req.session?.username || req.adminUser || "admin").slice(0, 120);
const q = (sql, params) => db.query(sql, params);
function fail(res, e) {
  return res.status(e.status || 500).json({ success: false, message: e.message || "Accounting operation failed.", code: e.code });
}

// 60s cache for heavy report aggregations, keyed per tenant + report + range.
const cache = new Map();
async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.value;
  const value = await load();
  cache.set(key, { at: Date.now(), value });
  return value;
}
function clearCache() { cache.clear(); }

async function dashboard(req, res) {
  try {
    const tid = tenantId(req);
    const data = await cached(`${tid}:dashboard`, async () => {
      await gl.ensureChart(q, tid);
      const todayDhaka = gl.dhakaToday();
      const monthKey = todayDhaka.slice(0, 7);
      const [rows, aging, revRes, expRes] = await Promise.all([
        gl.accountBalances(q, tid),
        gl.arApAging(q, tid),
        q(`SELECT
             COALESCE(SUM(t.amount) FILTER (WHERE t.created_at >= date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka'))::timestamp AT TIME ZONE 'Asia/Dhaka'
               AND t.created_at < (date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka')) + INTERVAL '1 month')::timestamp AT TIME ZONE 'Asia/Dhaka'), 0)::numeric(14,2) AS month_total,
             COALESCE(SUM(t.amount) FILTER (WHERE t.created_at >= date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka'))::timestamp AT TIME ZONE 'Asia/Dhaka'
               AND t.created_at < (date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka')) + INTERVAL '1 month')::timestamp AT TIME ZONE 'Asia/Dhaka'
               AND (hp.transaction_id IS NOT NULL OR COALESCE(t.claim_flow,'') IN ('hotspot','manual_hotspot') OR LOWER(COALESCE(t.service_type,''))='hotspot')), 0)::numeric(14,2) AS month_hotspot,
             COALESCE(SUM(t.amount) FILTER (WHERE t.created_at >= date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka'))::timestamp AT TIME ZONE 'Asia/Dhaka'
               AND t.created_at < (date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka')) + INTERVAL '1 month')::timestamp AT TIME ZONE 'Asia/Dhaka'
               AND NOT (hp.transaction_id IS NOT NULL OR COALESCE(t.claim_flow,'') IN ('hotspot','manual_hotspot') OR LOWER(COALESCE(t.service_type,''))='hotspot')), 0)::numeric(14,2) AS month_pppoe,
             COALESCE(SUM(t.amount), 0)::numeric(14,2) AS all_total,
             COALESCE(SUM(t.amount) FILTER (WHERE LOWER(t.channel) IN ('cash','manual','scratch')), 0)::numeric(14,2) AS all_cash,
             COALESCE(SUM(t.amount) FILTER (WHERE LOWER(t.channel) ~ 'bank|pgw|card'), 0)::numeric(14,2) AS all_bank,
             COALESCE(SUM(t.amount) FILTER (WHERE LOWER(t.channel) NOT IN ('cash','manual','scratch') AND NOT (LOWER(t.channel) ~ 'bank|pgw|card')), 0)::numeric(14,2) AS all_mfs
           FROM transactions t
           LEFT JOIN LATERAL (SELECT hp.transaction_id FROM hotspot_voucher_payments hp WHERE hp.transaction_id=t.id AND hp.tenant_id=t.tenant_id LIMIT 1) hp ON TRUE
          WHERE t.tenant_id=$1
            AND LOWER(t.status) IN ('processed','paid')
            AND t.matched_username IS NOT NULL
            AND t.amount > 0
            AND COALESCE(t.claim_flow,'') <> 'wallet'
            AND COALESCE(t.trx_id,'') NOT LIKE 'WALLET-%'`, [tid]),
        q(`SELECT
             COALESCE(SUM(amount) FILTER (WHERE date >= date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka'))::date
               AND date < (date_trunc('month',(NOW() AT TIME ZONE 'Asia/Dhaka')) + INTERVAL '1 month')::date), 0)::numeric(14,2) AS month_expense,
             COALESCE(SUM(amount), 0)::numeric(14,2) AS all_expense
           FROM expenses
          WHERE tenant_id=$1`, [tid])
      ]);
      const byCode = Object.fromEntries(rows.map((r) => [r.code, r.balanceCents]));
      const rev = revRes.rows?.[0] || {};
      const exp = expRes.rows?.[0] || {};
      const monthIncomeCents = gl.toCents(rev.month_total || 0);
      const monthPppoeIncomeCents = gl.toCents(rev.month_pppoe || 0);
      const monthHotspotIncomeCents = gl.toCents(rev.month_hotspot || 0);
      const monthExpenseCents = gl.toCents(exp.month_expense || 0);
      const allTimeIncomeCents = gl.toCents(rev.all_total || 0);
      const allTimeExpenseCents = gl.toCents(exp.all_expense || 0);
      const cashOnlyCents = byCode["1000"] || 0;
      const mfsCents = byCode["1010"] || 0;
      const bankCents = byCode["1020"] || 0;
      return {
        periodMonth: monthKey,
        cashOnlyCents,
        mfsCents,
        bankCents,
        cashCents: cashOnlyCents + mfsCents + bankCents,
        collectedCashCents: gl.toCents(rev.all_cash || 0),
        collectedMfsCents: gl.toCents(rev.all_mfs || 0),
        collectedBankCents: gl.toCents(rev.all_bank || 0),
        receivableCents: aging.arTotalCents,
        payableCents: aging.apTotalCents + Math.max(0, byCode["2100"] || 0),
        walletLiabilityCents: byCode["2200"] || 0,
        resellerLiabilityCents: byCode["2300"] || 0,
        monthIncomeCents,
        monthPppoeIncomeCents,
        monthHotspotIncomeCents,
        monthExpenseCents,
        monthNetProfitCents: monthIncomeCents - monthExpenseCents,
        allTimeIncomeCents,
        allTimeExpenseCents,
        allTimeNetProfitCents: allTimeIncomeCents - allTimeExpenseCents
      };
    });
    return res.json({ success: true, dashboard: data });
  } catch (e) { return fail(res, e); }
}

async function journal(req, res) {
  try {
    const tid = tenantId(req);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    const params = [tid];
    let where = "e.tenant_id=$1";
    if (req.query.sourceType) { params.push(String(req.query.sourceType)); where += ` AND e.source_type=$${params.length}`; }
    if (req.query.from) { params.push(req.query.from); where += ` AND e.entry_date >= $${params.length}::date`; }
    if (req.query.to) { params.push(req.query.to); where += ` AND e.entry_date <= $${params.length}::date`; }
    if (req.query.search) {
      params.push(`%${String(req.query.search).slice(0, 80)}%`);
      where += ` AND (e.memo ILIKE $${params.length} OR e.source_id ILIKE $${params.length})`;
    }
    params.push(limit, (page - 1) * limit);
    const r = await q(
      `SELECT e.id, e.entry_date, e.source_type, e.source_id, e.memo, e.posted_by, e.period_key,
              COALESCE(SUM(l.debit_cents),0)::bigint AS total_cents,
              json_agg(json_build_object('code',a.code,'name',a.name,
                'debitCents',l.debit_cents,'creditCents',l.credit_cents) ORDER BY l.id) AS lines
         FROM gl_journal_entries e
         JOIN gl_journal_lines l ON l.entry_id=e.id AND l.tenant_id=e.tenant_id
         JOIN gl_accounts a ON a.id=l.account_id AND a.tenant_id=l.tenant_id
        WHERE ${where}
        GROUP BY e.id ORDER BY e.entry_date DESC, e.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return res.json({ success: true, page, entries: r.rows || [] });
  } catch (e) { return fail(res, e); }
}

async function chart(req, res) {
  try {
    const tid = tenantId(req);
    await gl.ensureChart(q, tid);
    const rows = await gl.accountBalances(q, tid);
    return res.json({ success: true, accounts: rows });
  } catch (e) { return fail(res, e); }
}

async function createAccount(req, res) {
  try {
    const tid = tenantId(req);
    const { code, name, type, parentCode } = req.body || {};
    if (!/^[0-9A-Za-z-]{2,20}$/.test(String(code || "")) || !String(name || "").trim() ||
        !["asset", "liability", "equity", "income", "expense"].includes(type)) {
      return res.status(400).json({ success: false, message: "Code, name and a valid account type are required." });
    }
    let parentId = null;
    if (parentCode) {
      const p = await q("SELECT id FROM gl_accounts WHERE tenant_id=$1 AND code=$2 LIMIT 1", [tid, String(parentCode)]);
      parentId = p.rows?.[0]?.id || null;
    }
    const r = await q(
      `INSERT INTO gl_accounts (tenant_id, code, name, type, parent_id, is_system)
       VALUES ($1,$2,$3,$4,$5,FALSE) RETURNING id, code, name, type`,
      [tid, String(code), String(name).trim().slice(0, 160), type, parentId]
    );
    clearCache();
    return res.status(201).json({ success: true, account: r.rows[0] });
  } catch (e) {
    if (/duplicate|unique/i.test(e.message || "")) return res.status(409).json({ success: false, message: "Account code already exists." });
    return fail(res, e);
  }
}

async function manualEntry(req, res) {
  try {
    const tid = tenantId(req);
    const b = req.body || {};
    const lines = (b.lines || []).map((l) => ({
      code: l.code,
      debitCents: l.debitCents != null ? Number(l.debitCents) : gl.toCents(l.debit || 0),
      creditCents: l.creditCents != null ? Number(l.creditCents) : gl.toCents(l.credit || 0)
    }));
    const result = await gl.postEntryTx({
      tenantId: tid, entryDate: b.entryDate, sourceType: "manual",
      sourceId: b.sourceId || `manual:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
      memo: b.memo, postedBy: actor(req), lines
    });
    clearCache();
    return res.status(201).json({ success: true, ...result });
  } catch (e) { return fail(res, e); }
}

async function reverse(req, res) {
  try {
    const tid = tenantId(req);
    const result = await db.withTransaction((client) =>
      gl.reverseEntry(client.query.bind(client), tid, Number(req.params.id),
        { postedBy: actor(req), entryDate: req.body?.entryDate }));
    clearCache();
    return res.json({ success: true, ...result });
  } catch (e) { return fail(res, e); }
}

async function reports(req, res) {
  try {
    const tid = tenantId(req);
    const kind = String(req.params.kind || "");
    const from = req.query.from || undefined, to = req.query.to || undefined;
    const basis = req.query.basis === "accrual" ? "accrual" : "cash";
    const data = await cached(`${tid}:${kind}:${from || ""}:${to || ""}:${basis}`, async () => {
      await gl.ensureChart(q, tid);
      if (kind === "trial-balance") return gl.summarizeTrialBalance(await gl.accountBalances(q, tid, { from, to }));
      if (kind === "profit-loss") return gl.profitLoss(q, tid, { from, to, basis });
      if (kind === "balance-sheet") return gl.summarizeBalanceSheet(await gl.accountBalances(q, tid, { to }));
      if (kind === "aging") return gl.arApAging(q, tid);
      throw Object.assign(new Error("Unknown report."), { status: 404 });
    });
    return res.json({ success: true, report: data });
  } catch (e) { return fail(res, e); }
}

async function closePeriod(req, res) {
  try {
    const result = await gl.closePeriod(q, tenantId(req), req.body?.periodKey, actor(req));
    clearCache();
    return res.json({ success: true, ...result });
  } catch (e) { return fail(res, e); }
}

async function closedPeriods(req, res) {
  try {
    const r = await q(
      "SELECT period_key, closed_by, closed_at FROM gl_closed_periods WHERE tenant_id=$1 ORDER BY period_key DESC",
      [tenantId(req)]
    );
    return res.json({ success: true, periods: r.rows || [] });
  } catch (e) { return fail(res, e); }
}

async function backfill(req, res) {
  try {
    const result = await gl.backfill(q, tenantId(req), { limit: req.body?.limit });
    clearCache();
    return res.json({ success: true, ...result });
  } catch (e) { return fail(res, e); }
}

module.exports = { dashboard, journal, chart, createAccount, manualEntry, reverse,
  reports, closePeriod, closedPeriods, backfill, clearCache };
