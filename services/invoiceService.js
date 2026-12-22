"use strict";
// Persistent invoices + VAT. Default (no tax_rates row) = 0% VAT, totals
// identical to the pre-VAT behaviour. A stored invoice is the billing truth:
// PDF renders its snapshot totals, never a ?vat= query parameter.
const db = require("../db");
const tenantContext = require("./tenantContext");

const toCents = (v) => Math.round(Math.max(0, Number(v || 0)) * 100);
const dhakaToday = (now = new Date()) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
const HOTSPOT_SOURCE_TYPES = new Set(["hotspot", "hotspot_sale", "manual_hotspot"]);

function proportionalVatCents(vatCents, paidCents, totalCents, status = "") {
  const vat = Math.max(0, Math.round(Number(vatCents || 0)));
  if (!vat) return 0;
  const total = Math.max(0, Math.round(Number(totalCents || 0)));
  const paid = Math.max(0, Math.round(Number(paidCents || 0)));
  if (String(status || "").toLowerCase() === "paid" || total <= 0 || paid >= total) return vat;
  if (paid <= 0) return 0;
  return Math.round((vat * paid) / total);
}

async function isHotspotVatEnabled(tenantId) {
  try {
    const appSettings = require("./appSettings");
    const val = await appSettings.getSetting("include_hotspot_vat", tenantId);
    return String(val || "").toLowerCase() === "true";
  } catch (_) {
    return false;
  }
}

// amountCents is the charged/package amount. Inclusive: VAT is extracted
// from it (total == charged). Exclusive: VAT is added on top (total due =
// amount + VAT; paid may be less until the difference is collected).
function computeVat(amountCents, rateBp, isInclusive) {
  const amount = Math.max(0, Math.round(Number(amountCents || 0)));
  const bp = Math.min(5000, Math.max(0, Math.round(Number(rateBp || 0))));
  if (!bp || !amount) return { subtotalCents: amount, vatCents: 0, totalCents: amount, rateBp: bp };
  if (isInclusive) {
    const subtotalCents = Math.round((amount * 10000) / (10000 + bp));
    return { subtotalCents, vatCents: amount - subtotalCents, totalCents: amount, rateBp: bp };
  }
  const vatCents = Math.round((amount * bp) / 10000);
  return { subtotalCents: amount, vatCents, totalCents: amount + vatCents, rateBp: bp };
}

async function getDefaultTaxRate(query, tenantId, at = null) {
  try {
    const effDate = at instanceof Date ? dhakaToday(at) : (/^\d{4}-\d{2}-\d{2}$/.test(String(at || "")) ? String(at) : dhakaToday());
    const r = await query(
      `SELECT * FROM tax_rates WHERE tenant_id=$1 AND is_default=TRUE AND effective_from <= $2::date
        ORDER BY effective_from DESC, id DESC LIMIT 1`,
      [tenantId, effDate]);
    return r.rows?.[0] || null;
  } catch (_) { return null; } // table not migrated yet -> 0% default
}

// Idempotent on (tenant_id, source_type, source_id). Sequential number per
// tenant via advisory xact lock inside the insert transaction.
async function issueInvoice({ tenantId, customer, amount, paidAmount, sourceType = "renewal", sourceId = null, description = "", dueAt = null, includeHotspotVat = false, query = db.query, withTransaction = db.withTransaction } = {}) {
  const tid = Number(tenantId ?? tenantContext.getCurrentTenantId());
  if (!Number.isSafeInteger(tid) || tid < 1) throw Object.assign(new Error("tenant_id is required."), { status: 400 });
  if (!customer?.id || !(Number(amount) > 0)) return null;
  const isHotspot = HOTSPOT_SOURCE_TYPES.has(String(sourceType || "").toLowerCase());
  const run = async (q) => {
    if (sourceId) {
      const existing = await q("SELECT * FROM invoices WHERE tenant_id=$1 AND source_type=$2 AND source_id=$3 LIMIT 1", [tid, sourceType, String(sourceId)]);
      if (existing.rows?.[0]) return existing.rows[0];
    }
    const rate = (isHotspot && !includeHotspotVat) ? null : await getDefaultTaxRate(q, tid);
    const calc = computeVat(toCents(amount), rate?.rate_bp || 0, rate ? rate.is_inclusive !== false : true);
    const paidCents = paidAmount == null ? calc.totalCents : Math.min(toCents(paidAmount), calc.totalCents);
    const status = paidCents >= calc.totalCents ? "paid" : paidCents > 0 ? "partially_paid" : "issued";
    await q("SELECT pg_advisory_xact_lock(hashtext($1))", [`invoice-seq:${tid}`]).catch(() => {});
    const seq = await q("SELECT COALESCE(MAX(seq),0)+1 AS next FROM invoices WHERE tenant_id=$1", [tid]);
    const seqNo = Number(seq.rows?.[0]?.next || 1);
    const ym = dhakaToday().slice(0, 7).replace("-", "");
    const invoiceNumber = `INV-${ym}-${String(seqNo).padStart(6, "0")}`;
    const snapshot = {
      customer: { id: customer.id, username: customer.username || null, full_name: customer.full_name || null, phone: customer.phone || null, email: customer.email || null, address: customer.address || customer.installation_address || null },
      package_name: customer.package_name || customer.profile || null,
      tax_rate_name: rate?.name || null, is_inclusive: rate ? rate.is_inclusive !== false : true
    };
    const ins = await q(
      `INSERT INTO invoices (tenant_id, customer_id, invoice_number, seq, source_type, source_id,
         subtotal_cents, tax_rate_bp, vat_cents, total_cents, paid_cents, status, issued_at, due_at, snapshot_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW(),$13,$14::jsonb)
       ON CONFLICT (tenant_id, source_type, source_id) WHERE source_id IS NOT NULL DO NOTHING
       RETURNING *`,
      [tid, customer.id, invoiceNumber, seqNo, sourceType, sourceId ? String(sourceId) : null,
       calc.subtotalCents, calc.rateBp, calc.vatCents, calc.totalCents, paidCents, status,
       dueAt || customer.expiration_date || null, JSON.stringify(snapshot)]);
    const invoice = ins.rows?.[0];
    if (!invoice) { // lost an idempotency race: return the winner
      const again = await q("SELECT * FROM invoices WHERE tenant_id=$1 AND source_type=$2 AND source_id=$3 LIMIT 1", [tid, sourceType, String(sourceId)]);
      return again.rows?.[0] || null;
    }
    await q(
      `INSERT INTO invoice_lines (tenant_id, invoice_id, description, quantity, unit_cents, subtotal_cents, tax_rate_bp, vat_cents, total_cents)
       VALUES ($1,$2,$3,1,$4,$5,$6,$7,$8)`,
      [tid, invoice.id, description || `Broadband Internet — ${snapshot.package_name || "Monthly"}`, calc.subtotalCents, calc.subtotalCents, calc.rateBp, calc.vatCents, calc.totalCents]);
    return invoice;
  };
  return withTransaction ? withTransaction((client) => run(client.query.bind(client))) : run(query);
}

// Fire-and-forget wrapper for payment/renewal hooks: invoice failure must
// never break a payment that already succeeded.
function issueInvoiceSafe(args) {
  return Promise.resolve().then(() => issueInvoice(args)).catch((e) => {
    console.warn("[Invoice] issue failed:", e?.message || e); return null;
  });
}

async function latestInvoiceForCustomer(tenantId, customerId, query = db.query) {
  try {
    const r = await query("SELECT * FROM invoices WHERE tenant_id=$1 AND customer_id=$2 ORDER BY issued_at DESC, id DESC LIMIT 1", [tenantId, customerId]);
    return r.rows?.[0] || null;
  } catch (_) { return null; }
}

// Monthly VAT return: proportional output VAT collected on paid/partially_paid
// PPPoE invoices (excluding Hotspot unless includeHotspotVat=true), input VAT
// on expenses, and net payable — reconciled 100% with GL 2100 on Asia/Dhaka dates.
async function vatReturn(tenantId, month, query = db.query, { includeHotspotVat = false } = {}) {
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) throw Object.assign(new Error("tenant_id is required."), { status: 400 });
  const m = /^\d{4}-\d{2}$/.test(String(month || "")) ? String(month) : dhakaToday().slice(0, 7);
  const start = `${m}-01`;
  const hotspotClause = includeHotspotVat
    ? ""
    : " AND LOWER(COALESCE(source_type,'')) NOT IN ('hotspot','hotspot_sale','manual_hotspot')";
  const inv = await query(
    `SELECT COUNT(*)::int AS invoices, COALESCE(SUM(subtotal_cents),0)::bigint AS subtotal_cents,
            COALESCE(SUM(
              CASE
                WHEN status = 'paid' OR total_cents <= 0 OR paid_cents >= total_cents THEN vat_cents
                ELSE ROUND((vat_cents::numeric * GREATEST(0, paid_cents)::numeric) / total_cents::numeric)::bigint
              END
            ), 0)::bigint AS vat_collected_cents,
            COALESCE(SUM(total_cents),0)::bigint AS total_cents,
            COALESCE(SUM(paid_cents),0)::bigint AS paid_cents
       FROM invoices
      WHERE tenant_id=$1 AND status IN ('paid','partially_paid')${hotspotClause}
        AND issued_at >= ($2::date)::timestamp AT TIME ZONE 'Asia/Dhaka'
        AND issued_at < (($2::date + INTERVAL '1 month')::timestamp AT TIME ZONE 'Asia/Dhaka')`,
    [tid, start]);
  let inputVat = 0;
  try {
    const exp = await query(
      `SELECT COALESCE(SUM(vat_amount_cents),0)::bigint AS vat_paid_cents FROM expenses
        WHERE tenant_id=$1 AND date >= $2::date AND date < ($2::date + INTERVAL '1 month')::date`, [tid, start]);
    inputVat = Number(exp.rows?.[0]?.vat_paid_cents || 0);
  } catch (_) { /* expenses.vat_amount_cents pre-migration */ }
  let gl2100NetPayableCents = null;
  try {
    const glr = await query(
      `SELECT COALESCE(SUM(l.credit_cents - l.debit_cents),0)::bigint AS net_cents
         FROM gl_journal_lines l
         JOIN gl_accounts a ON a.id=l.account_id AND a.tenant_id=l.tenant_id
         JOIN gl_journal_entries e ON e.id=l.entry_id AND e.tenant_id=l.tenant_id
        WHERE l.tenant_id=$1 AND a.code='2100'
          AND e.entry_date >= $2::date AND e.entry_date < ($2::date + INTERVAL '1 month')::date`,
      [tid, start]);
    if (glr?.rows?.[0] && glr.rows[0].net_cents !== undefined) {
      gl2100NetPayableCents = Number(glr.rows[0].net_cents);
    }
  } catch (_) { /* GL tables optional in unit tests */ }
  const row = inv.rows?.[0] || {};
  let collected = Number(row.vat_collected_cents || 0);
  // Separate PPPoE vs Hotspot breakdown. Hotspot sales often have no invoice
  // row, so when enabled fall back to hotspot transactions at manual rate.
  const pppoe = { count: Number(row.invoices || 0), subtotalCents: Number(row.subtotal_cents || 0), totalCents: Number(row.total_cents || 0), paidCents: Number(row.paid_cents || 0), vatCents: collected };
  const hotspot = { count: 0, subtotalCents: 0, totalCents: 0, paidCents: 0, vatCents: 0 };
  if (includeHotspotVat) {
    try {
      const rate = await getDefaultTaxRate(query, tid, start);
      const hs = await query(
        `SELECT COUNT(*)::int AS c, COALESCE(SUM(amount),0)::numeric AS total FROM transactions
          WHERE tenant_id=$1 AND status IN ('PAID','processed') AND COALESCE(claim_flow,'') IN ('hotspot','manual_hotspot')
            AND created_at >= ($2::date)::timestamp AT TIME ZONE 'Asia/Dhaka'
            AND created_at < (($2::date + INTERVAL '1 month')::timestamp AT TIME ZONE 'Asia/Dhaka')`, [tid, start]);
      const totalCents = Math.round(Number(hs.rows?.[0]?.total || 0) * 100);
      const calc = computeVat(totalCents, rate?.rate_bp || 0, rate ? rate.is_inclusive !== false : true);
      hotspot.count = Number(hs.rows?.[0]?.c || 0);
      hotspot.subtotalCents = calc.subtotalCents; hotspot.totalCents = calc.totalCents;
      hotspot.paidCents = totalCents; hotspot.vatCents = calc.vatCents;
      collected += hotspot.vatCents;
    } catch (_) {}
  }
  return {
    month: m, invoices: Number(row.invoices || 0) + hotspot.count,
    subtotalCents: Number(row.subtotal_cents || 0) + hotspot.subtotalCents, vatCollectedCents: collected,
    totalCents: Number(row.total_cents || 0) + hotspot.totalCents, paidCents: Number(row.paid_cents || 0) + hotspot.paidCents,
    vatPaidCents: inputVat, netPayableCents: collected - inputVat,
    includeHotspotVat: Boolean(includeHotspotVat),
    pppoe, hotspot,
    gl2100NetPayableCents
  };
}

function vatReturnCsv(r) {
  const taka = (c) => (Number(c || 0) / 100).toFixed(2);
  return ["month,invoices,subtotal_bdt,vat_collected_bdt,total_bdt,paid_bdt,vat_paid_on_expenses_bdt,net_vat_payable_bdt",
    [/^\d{4}-\d{2}$/.test(r.month) ? r.month : "", Number(r.invoices)||0, taka(r.subtotalCents), taka(r.vatCollectedCents), taka(r.totalCents), taka(r.paidCents), taka(r.vatPaidCents), taka(r.netPayableCents)].join(",")].join("\n") + "\n";
}


function toIsoDateDhaka(val) {
  if (!val) return dhakaToday();
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? dhakaToday() : dhakaToday(val);
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? dhakaToday() : dhakaToday(parsed);
}

// Retroactive recalculation from the saved rate's effective_from (explicit
// user action only). Idempotent: recomputes invoice VAT + GL 4000/2100 split
// to the same target every run; balanced (4000 credit moves to 2100 credit).
async function recalculateVatFromEffective(tenantId, { includeHotspotVat = false, query = db.query, withTransaction = db.withTransaction } = {}) {
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) throw Object.assign(new Error("tenant_id is required."), { status: 400 });
  const run = async (q, inTx) => {
    const rateR = await q("SELECT *, to_char(effective_from, 'YYYY-MM-DD') AS effective_from_iso FROM tax_rates WHERE tenant_id=$1 AND is_default=TRUE ORDER BY effective_from DESC, id DESC LIMIT 1", [tid]);
    const rate = rateR.rows?.[0];
    if (!rate || !(Number(rate.rate_bp) > 0)) return { updated: 0, glAdjusted: 0, invoicesUpdated: 0, glUpdated: 0, reason: "no_rate" };
    const eff = (/^\d{4}-\d{2}-\d{2}$/.test(String(rate.effective_from_iso || "")))
      ? String(rate.effective_from_iso)
      : toIsoDateDhaka(rate.effective_from);
    const hotspotClause = includeHotspotVat ? "" : " AND LOWER(COALESCE(source_type,'')) NOT IN ('hotspot','hotspot_sale','manual_hotspot')";
    const safeOptional = async (name, fn) => {
      if (inTx) await q("SAVEPOINT " + name);
      try {
        await fn();
        if (inTx) await q("RELEASE SAVEPOINT " + name);
      } catch (_) {
        if (inTx) await q("ROLLBACK TO SAVEPOINT " + name);
      }
    };
    // Backfill missing PPPoE invoices from matched transactions since effective_from.
    // Acquire per-tenant invoice-seq advisory lock and assign unique sequential seq
    // values via ROW_NUMBER() so uq_invoices_tenant_seq (tenant_id, seq) never drops
    // additional rows on conflict.
    await safeOptional("sp_vat_backfill", async () => {
      await q("SELECT pg_advisory_xact_lock(hashtext($1))", [`invoice-seq:${tid}`]);
      await q(`INSERT INTO invoices (tenant_id, customer_id, invoice_number, seq, source_type, source_id, subtotal_cents, tax_rate_bp, vat_cents, total_cents, paid_cents, status, issued_at)
      SELECT $1, c.id, 'INV-BF-' || t.id,
             (SELECT COALESCE(MAX(seq), 0) FROM invoices WHERE tenant_id=$1) + ROW_NUMBER() OVER (ORDER BY t.created_at, t.id),
             'renewal', t.trx_id,
             ROUND(t.amount*100)::bigint, 0, 0, ROUND(t.amount*100)::bigint, ROUND(t.amount*100)::bigint, 'paid', t.created_at
        FROM transactions t JOIN customers c ON c.tenant_id=t.tenant_id AND LOWER(c.username)=LOWER(t.matched_username)
       WHERE t.tenant_id=$1 AND LOWER(t.status) IN ('processed','paid') AND t.matched_username IS NOT NULL
         AND t.amount > 0
         AND COALESCE(t.claim_flow,'pppoe') NOT IN ('hotspot','manual_hotspot','wallet')
         AND COALESCE(t.trx_id,'') NOT LIKE 'WALLET-%'
         AND t.created_at >= ($2::date)::timestamp AT TIME ZONE 'Asia/Dhaka'
         AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.tenant_id=$1 AND i.source_id=t.trx_id)
      ON CONFLICT DO NOTHING`, [tid, eff]);
    });
    const invs = await q(
      `SELECT id, source_type, source_id, subtotal_cents, vat_cents, total_cents, paid_cents, status,
              to_char(issued_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS issued_date_dhaka
         FROM invoices
        WHERE tenant_id=$1 AND status IN ('paid','partially_paid')${hotspotClause}
          AND issued_at >= ($2::date)::timestamp AT TIME ZONE 'Asia/Dhaka' ORDER BY id`, [tid, eff]);
    const glService = require("./glService");
    let updated = 0, glAdjusted = 0;
    for (const inv of invs.rows || []) {
      const inclusive = rate.is_inclusive !== false;
      const base = inclusive ? Number(inv.total_cents) : Number(inv.subtotal_cents);
      const calc = computeVat(base, Number(rate.rate_bp), inclusive);
      if (calc.vatCents !== Number(inv.vat_cents) || calc.subtotalCents !== Number(inv.subtotal_cents)) {
        await q("UPDATE invoices SET subtotal_cents=$3, vat_cents=$4, total_cents=$5, tax_rate_bp=$6 WHERE tenant_id=$1 AND id=$2",
          [tid, inv.id, calc.subtotalCents, calc.vatCents, calc.totalCents, calc.rateBp]);
        await safeOptional("sp_vat_line_" + Number(inv.id), () => q("UPDATE invoice_lines SET subtotal_cents=$3, vat_cents=$4, total_cents=$5, tax_rate_bp=$6 WHERE tenant_id=$1 AND invoice_id=$2",
          [tid, inv.id, calc.subtotalCents, calc.vatCents, calc.totalCents, calc.rateBp]));
        updated++;
      }
      if (!inv.source_id) continue;
      const targetVat = proportionalVatCents(calc.vatCents, inv.paid_cents, calc.totalCents, inv.status);
      const isWalletRenewal = String(inv.source_type || "").toLowerCase() === "wallet_renewal";
      const entry = isWalletRenewal
        ? await q("SELECT id FROM gl_journal_entries WHERE tenant_id=$1 AND source_type='wallet_renewal' AND source_id=$2 LIMIT 1", [tid, inv.source_id])
        : await q("SELECT id FROM gl_journal_entries WHERE tenant_id=$1 AND source_type='payment' AND source_id=$2 LIMIT 1", [tid, "trx:" + inv.source_id]);
      const entryId = entry.rows?.[0]?.id;
      if (!entryId) {
        if (!isWalletRenewal && Number(inv.paid_cents) > 0) {
          const txR = await q("SELECT channel, claim_flow, service_type, to_char(created_at AT TIME ZONE 'Asia/Dhaka', 'YYYY-MM-DD') AS d FROM transactions WHERE tenant_id=$1 AND trx_id=$2 LIMIT 1", [tid, inv.source_id]);
          const txChannel = txR.rows?.[0]?.channel || "cash";
          const entryDate = txR.rows?.[0]?.d || inv.issued_date_dhaka || eff;
          const isHotspotInv = HOTSPOT_SOURCE_TYPES.has(String(inv.source_type || "").toLowerCase()) ||
            ["hotspot", "manual_hotspot"].includes(String(txR.rows?.[0]?.claim_flow || "").toLowerCase()) ||
            String(txR.rows?.[0]?.service_type || "").toLowerCase() === "hotspot";
          await safeOptional("sp_gl_post_" + Number(inv.id), async () => {
            const posted = await glService.postEntry(q, glService.paymentEntry({
              tenantId: tid,
              sourceId: "trx:" + inv.source_id,
              amount: Number(inv.paid_cents) / 100,
              vatCents: targetVat,
              channel: txChannel,
              hotspot: isHotspotInv,
              includeHotspotVat: Boolean(includeHotspotVat),
              entryDate,
              memo: "Payment received (VAT recalculate)",
              postedBy: "vat-recalculate"
            }));
            if (posted && posted.posted) glAdjusted++;
          });
        }
        continue;
      }
      const lines = await q(
        `SELECT l.id, a.code, l.credit_cents FROM gl_journal_lines l JOIN gl_accounts a ON a.id=l.account_id AND a.tenant_id=l.tenant_id
          WHERE l.tenant_id=$1 AND l.entry_id=$2 AND a.code IN ('4000','4010','2100')`, [tid, entryId]);
      const income = (lines.rows || []).find((l) => l.code === "4000" || (includeHotspotVat && l.code === "4010"));
      const vatLine = (lines.rows || []).find((l) => l.code === "2100");
      const currentVat = vatLine ? Number(vatLine.credit_cents) : 0;
      const delta = targetVat - currentVat;
      if (!income || !delta) continue;
      await q("UPDATE gl_journal_lines SET credit_cents=credit_cents-$3 WHERE tenant_id=$1 AND id=$2", [tid, income.id, delta]);
      if (vatLine) {
        await q("UPDATE gl_journal_lines SET credit_cents=$3 WHERE tenant_id=$1 AND id=$2", [tid, vatLine.id, targetVat]);
      } else {
        await q(`INSERT INTO gl_journal_lines (tenant_id, entry_id, account_id, debit_cents, credit_cents)
                 SELECT $1, $2, id, 0, $3 FROM gl_accounts WHERE tenant_id=$1 AND code='2100'`, [tid, entryId, targetVat]);
      }
      glAdjusted++;
    }
    return { updated, glAdjusted, invoicesUpdated: updated, glUpdated: glAdjusted, effectiveFrom: eff, rateBp: Number(rate.rate_bp) };
  };
  return withTransaction ? withTransaction((client) => run(client.query.bind(client), true)) : run(query, false);
}

module.exports = { computeVat, recalculateVatFromEffective, proportionalVatCents, toCents, dhakaToday, isHotspotVatEnabled, getDefaultTaxRate, issueInvoice, issueInvoiceSafe, latestInvoiceForCustomer, vatReturn, vatReturnCsv };
