"use strict";
// Persistent invoices + VAT. Default (no tax_rates row) = 0% VAT, totals
// identical to the pre-VAT behaviour. A stored invoice is the billing truth:
// PDF renders its snapshot totals, never a ?vat= query parameter.
const db = require("../db");
const tenantContext = require("./tenantContext");

const toCents = (v) => Math.round(Math.max(0, Number(v || 0)) * 100);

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

async function getDefaultTaxRate(query, tenantId, at = new Date()) {
  try {
    const r = await query(
      `SELECT * FROM tax_rates WHERE tenant_id=$1 AND effective_from <= $2::date
        ORDER BY is_default DESC, effective_from DESC, id DESC LIMIT 1`,
      [tenantId, at.toISOString().slice(0, 10)]);
    return r.rows?.[0] || null;
  } catch (_) { return null; } // table not migrated yet -> 0% default
}

// Idempotent on (tenant_id, source_type, source_id). Sequential number per
// tenant via advisory xact lock inside the insert transaction.
async function issueInvoice({ tenantId, customer, amount, paidAmount, sourceType = "renewal", sourceId = null, description = "", dueAt = null, query = db.query, withTransaction = db.withTransaction } = {}) {
  const tid = Number(tenantId) || tenantContext.getCurrentTenantId() || 1;
  if (!customer?.id || !(Number(amount) > 0)) return null;
  const run = async (q) => {
    if (sourceId) {
      const existing = await q("SELECT * FROM invoices WHERE tenant_id=$1 AND source_type=$2 AND source_id=$3 LIMIT 1", [tid, sourceType, String(sourceId)]);
      if (existing.rows?.[0]) return existing.rows[0];
    }
    const rate = await getDefaultTaxRate(q, tid);
    const calc = computeVat(toCents(amount), rate?.rate_bp || 0, rate ? rate.is_inclusive !== false : true);
    const paidCents = paidAmount == null ? calc.totalCents : Math.min(toCents(paidAmount), calc.totalCents);
    const status = paidCents >= calc.totalCents ? "paid" : paidCents > 0 ? "partially_paid" : "issued";
    await q("SELECT pg_advisory_xact_lock(hashtext($1))", [`invoice-seq:${tid}`]).catch(() => {});
    const seq = await q("SELECT COALESCE(MAX(seq),0)+1 AS next FROM invoices WHERE tenant_id=$1", [tid]);
    const seqNo = Number(seq.rows?.[0]?.next || 1);
    const now = new Date();
    const invoiceNumber = `INV-${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}-${String(seqNo).padStart(6, "0")}`;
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

// Monthly VAT return: output VAT collected on paid invoices, input VAT on
// expenses, net payable. Month = YYYY-MM (Dhaka-naive, issued_at/date based).
async function vatReturn(tenantId, month, query = db.query) {
  const m = /^\d{4}-\d{2}$/.test(String(month || "")) ? month : new Date().toISOString().slice(0, 7);
  const start = `${m}-01`;
  const inv = await query(
    `SELECT COUNT(*)::int AS invoices, COALESCE(SUM(subtotal_cents),0)::bigint AS subtotal_cents,
            COALESCE(SUM(vat_cents),0)::bigint AS vat_collected_cents,
            COALESCE(SUM(total_cents),0)::bigint AS total_cents,
            COALESCE(SUM(paid_cents),0)::bigint AS paid_cents
       FROM invoices WHERE tenant_id=$1 AND status IN ('paid','partially_paid')
        AND issued_at >= $2::date AND issued_at < ($2::date + INTERVAL '1 month')`, [tenantId, start]);
  let inputVat = 0;
  try {
    const exp = await query(
      `SELECT COALESCE(SUM(vat_amount_cents),0)::bigint AS vat_paid_cents FROM expenses
        WHERE tenant_id=$1 AND date >= $2::date AND date < ($2::date + INTERVAL '1 month')`, [tenantId, start]);
    inputVat = Number(exp.rows?.[0]?.vat_paid_cents || 0);
  } catch (_) { /* expenses.vat_amount_cents pre-migration */ }
  const row = inv.rows?.[0] || {};
  const collected = Number(row.vat_collected_cents || 0);
  return {
    month: m, invoices: Number(row.invoices || 0),
    subtotalCents: Number(row.subtotal_cents || 0), vatCollectedCents: collected,
    totalCents: Number(row.total_cents || 0), paidCents: Number(row.paid_cents || 0),
    vatPaidCents: inputVat, netPayableCents: collected - inputVat
  };
}

function vatReturnCsv(r) {
  const taka = (c) => (Number(c || 0) / 100).toFixed(2);
  return ["month,invoices,subtotal_bdt,vat_collected_bdt,total_bdt,paid_bdt,vat_paid_on_expenses_bdt,net_vat_payable_bdt",
    [r.month, r.invoices, taka(r.subtotalCents), taka(r.vatCollectedCents), taka(r.totalCents), taka(r.paidCents), taka(r.vatPaidCents), taka(r.netPayableCents)].join(",")].join("\n") + "\n";
}

module.exports = { computeVat, toCents, getDefaultTaxRate, issueInvoice, issueInvoiceSafe, latestInvoiceForCustomer, vatReturn, vatReturnCsv };
