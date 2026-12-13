"use strict";
const db = require("../db");
const gl = require("../services/glService");
const tenantContext = require("../services/tenantContext");

const tenantId = (req) => Number(req.tenantId || tenantContext.getCurrentTenantId() || 1);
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
      const rows = await gl.accountBalances(q, tid);
      const byCode = Object.fromEntries(rows.map((r) => [r.code, r.balanceCents]));
      const now = new Date();
      const from = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
      const pl = await gl.profitLoss(q, tid, { from, basis: "cash" });
      const aging = await gl.arApAging(q, tid);
      return {
        cashCents: (byCode["1000"] || 0) + (byCode["1010"] || 0),
        receivableCents: aging.arTotalCents,
        payableCents: aging.apTotalCents + Math.max(0, byCode["2100"] || 0),
        walletLiabilityCents: byCode["2200"] || 0,
        resellerLiabilityCents: byCode["2300"] || 0,
        monthIncomeCents: pl.totalIncomeCents,
        monthExpenseCents: pl.totalExpenseCents,
        monthNetProfitCents: pl.netProfitCents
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
