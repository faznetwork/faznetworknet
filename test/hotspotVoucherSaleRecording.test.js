"use strict";

// Voucher sale recording: Admin Manual creation and Scratch Card
// activation must each record exactly one PAID transactions row +
// hotspot_voucher_payments row (visible in All Payments -> Hotspot and
// Voucher Sales History), never double-count a voucher already paid via
// MFS/PGW/reseller/admin, and never record free/complimentary vouchers.
// The PPPoE vs Hotspot separation in All Payments stays intact.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { recordHotspotVoucherSale, saleTrxId } = require("../services/hotspotSaleRecorder");

// In-memory ledger fake implementing the recorder's SQL shapes.
function installLedger(seed = {}) {
  const transactions = [...(seed.transactions || [])];
  const payments = [...(seed.payments || [])];
  const vouchers = (seed.vouchers || []).map((v) => ({ ...v }));
  let nextTxId = 1000;

  async function query(sql, params = []) {
    const s = String(sql);
    if (s.startsWith("SELECT id FROM hotspot_vouchers")) return { rows:vouchers.filter(v=>v.id===params[0]) };
    if (s.includes("INSERT INTO gl_journal_entries")) return { rows:[{id:9000}] };
    if (s.includes("INSERT INTO gl_journal_lines")) return { rowCount:1 };
    if (s.includes("FROM hotspot_voucher_payments hp WHERE hp.voucher_id=$1")) {
      const voucherId = params[0];
      const byPayment = payments.find((p) => p.voucher_id === voucherId);
      if (byPayment) return { rows: [{ transaction_id: byPayment.transaction_id }] };
      const voucher = vouchers.find((v) => v.id === voucherId && v.transaction_id);
      if (voucher) return { rows: [{ transaction_id: voucher.transaction_id }] };
      return { rows: [] };
    }
    if (s.startsWith("INSERT INTO transactions(")) {
      const [trxId, senderPhone, amount, matchedUsername, rawSms, saleType, claimedBy, tenantId] = params;
      if (transactions.some((t) => t.trx_id === trxId)) return { rows: [] }; // ON CONFLICT DO NOTHING
      const row = {
        id: nextTxId++, channel: "cash", trx_id: trxId, sender_phone: senderPhone || null,
        amount, status: "PAID", matched_username: matchedUsername, raw_sms: rawSms,
        used: true, claim_flow: "manual_hotspot", sale_type: saleType,
        claimed_by: claimedBy, tenant_id: tenantId
      };
      transactions.push(row);
      return { rows: [{ id: row.id, trx_id: row.trx_id }] };
    }
    if (s.startsWith("SELECT id FROM transactions WHERE trx_id=$1")) {
      const row = transactions.find((t) => t.trx_id === params[0]);
      return { rows: row ? [{ id: row.id }] : [] };
    }
    if (s.startsWith("INSERT INTO hotspot_voucher_payments(")) {
      const [transactionId, voucherId, phone, amount, profile, saleType, tenantId] = params;
      if (payments.some((p) => p.transaction_id === transactionId)) return { rows: [] };
      payments.push({
        transaction_id: transactionId, voucher_id: voucherId,
        phone: phone || "Unlinked", amount, profile, sale_type: saleType, tenant_id: tenantId
      });
      return { rows: [{ transaction_id: transactionId }] };
    }
    if (s.startsWith("UPDATE hotspot_vouchers SET transaction_id=$1")) {
      const voucher = vouchers.find((v) => v.id === params[1] && !v.transaction_id);
      if (voucher) voucher.transaction_id = params[0];
      return { rows: voucher ? [{ id: voucher.id }] : [] };
    }
    return { rows: [] };
  }
  return { query, transactions, payments, vouchers };
}

test("Admin Manual voucher creation records one PAID sale with ADM-MANUAL reference and tenant", async () => {
  const ledger = installLedger({ vouchers: [{ id: 41, transaction_id: null }] });
  const sale = await recordHotspotVoucherSale(ledger.query, {
    voucherId: 41, price: 100, phone: "01712345678", profile: "7Day",
    saleType: "manual", matchedUsername: "FAZ-ABC123",
    rawSms: "Admin manual counter cash sale for voucher 41",
    claimedBy: "admin_manual:41", tenantId: 2
  });
  assert.equal(sale.recorded, true);
  assert.equal(sale.trxId, "ADM-MANUAL-41");
  assert.equal(ledger.transactions.length, 1);
  assert.equal(ledger.transactions[0].status, "PAID");
  assert.equal(ledger.transactions[0].sale_type, "manual");
  assert.equal(ledger.transactions[0].tenant_id, 2);
  assert.equal(ledger.payments.length, 1);
  assert.equal(ledger.payments[0].voucher_id, 41);
  assert.equal(ledger.payments[0].sale_type, "manual");
  assert.equal(ledger.vouchers[0].transaction_id, ledger.transactions[0].id);
});

test("Scratch Card activation records one PAID sale with SCRATCH reference", async () => {
  const ledger = installLedger({ vouchers: [{ id: 52, transaction_id: null }] });
  const sale = await recordHotspotVoucherSale(ledger.query, {
    voucherId: 52, price: 20, phone: "", profile: "1Day",
    saleType: "scratch_card", matchedUsername: "AA:BB:CC:DD:EE:FF",
    rawSms: "Scratch-card redemption for voucher 52",
    claimedBy: "scratch_card:52", tenantId: 1
  });
  assert.equal(sale.recorded, true);
  assert.equal(sale.trxId, "SCRATCH-52");
  assert.equal(ledger.transactions[0].status, "PAID");
  assert.equal(ledger.transactions[0].sale_type, "scratch_card");
  assert.equal(ledger.payments[0].phone, "Unlinked");
  assert.equal(ledger.vouchers[0].transaction_id, ledger.transactions[0].id);
});

test("idempotency: recording the same voucher sale twice never double-counts", async () => {
  const ledger = installLedger({ vouchers: [{ id: 63, transaction_id: null }] });
  const args = {
    voucherId: 63, price: 50, phone: "01812345678", profile: "3Day",
    saleType: "scratch_card", matchedUsername: "AA:BB:CC:DD:EE:01", tenantId: 1
  };
  const first = await recordHotspotVoucherSale(ledger.query, args);
  const second = await recordHotspotVoucherSale(ledger.query, args);
  assert.equal(first.recorded, true);
  assert.equal(second.recorded, false);
  assert.equal(second.reason, "already_recorded");
  assert.equal(ledger.transactions.length, 1);
  assert.equal(ledger.payments.length, 1);
  assert.equal(ledger.transactions[0].amount, 50);
});

test("a voucher already linked to an MFS/PGW/reseller payment records no second sale", async () => {
  const ledger = installLedger({
    vouchers: [{ id: 74, transaction_id: 900 }],
    transactions: [{ id: 900, trx_id: "BK1234567890", status: "processed", sale_type: "online_mfs", amount: 20 }],
    payments: [{ transaction_id: 900, voucher_id: 74, phone: "01712345678", amount: 20, sale_type: "online_mfs" }]
  });
  const sale = await recordHotspotVoucherSale(ledger.query, {
    voucherId: 74, price: 20, profile: "1Day", saleType: "scratch_card", tenantId: 1
  });
  assert.equal(sale.recorded, false);
  assert.equal(sale.reason, "already_recorded");
  assert.equal(sale.transactionId, 900);
  assert.equal(ledger.transactions.length, 1);
  assert.equal(ledger.payments.length, 1);
});

test("free/complimentary vouchers record no sale", async () => {
  const ledger = installLedger({ vouchers: [{ id: 85, transaction_id: null }, { id: 86, transaction_id: null }] });
  const free = await recordHotspotVoucherSale(ledger.query, {
    voucherId: 85, price: 0, profile: "1Day", saleType: "manual", tenantId: 1
  });
  const complimentary = await recordHotspotVoucherSale(ledger.query, {
    voucherId: 86, price: 100, profile: "7Day", saleType: "manual", complimentary: true, tenantId: 1
  });
  assert.equal(free.recorded, false);
  assert.equal(free.reason, "free");
  assert.equal(complimentary.recorded, false);
  assert.equal(complimentary.reason, "free");
  assert.equal(ledger.transactions.length, 0);
  assert.equal(ledger.payments.length, 0);
});

test("deterministic trx ids per sale type", () => {
  assert.equal(saleTrxId("manual", 7), "ADM-MANUAL-7");
  assert.equal(saleTrxId("scratch_card", 7), "SCRATCH-7");
});

test("All Payments PPPoE vs Hotspot separation stays intact", () => {
  const source = fs.readFileSync(path.join(__dirname, "..", "controllers", "paymentController.js"), "utf8");
  // Hotspot tab: voucher-payment link or SCRATCH reference or MAC username.
  assert.match(source, /EXISTS \(SELECT 1 FROM hotspot_voucher_payments hvp WHERE hvp\.transaction_id=t\.id\)/);
  assert.match(source, /LIKE 'SCRATCH-%'/);
  // PPPoE tab: pppoe_users/customers username match, evaluated first.
  assert.match(source, /EXISTS \(SELECT 1 FROM pppoe_users pu/);
  assert.match(source, /CASE WHEN "\+pppoeTransactionSql\+" THEN 'pppoe' WHEN EXISTS \(SELECT 1 FROM hotspot_voucher_payments/);
  assert.match(source, /if\(serviceType==="hotspot"\)conditions\.push\(hotspotTransactionSql\);/);
  assert.match(source, /else if\(serviceType==="pppoe"\)conditions\.push\(pppoeTransactionSql\);/);
  // Unmatched/duplicate rows never surface in the ledger.
  assert.match(source, /(?:LOWER\()?t\.status(?:\))? IN \('processed','(?:PAID|paid)','processing'\)/);
});

test("admin create and scratch claim both go through the idempotent recorder", () => {
  const hotspot = fs.readFileSync(path.join(__dirname, "..", "controllers", "hotspotController.js"), "utf8");
  const auth = fs.readFileSync(path.join(__dirname, "..", "controllers", "hotspotAuthController.js"), "utf8");
  assert.match(hotspot, /hotspotSaleRecorder"\)\.recordHotspotVoucherSale\(client\.query\.bind\(client\)/);
  assert.match(hotspot, /saleType: "manual"/);
  assert.match(auth, /db\.withTransaction\(client =>\s*require\("\.\.\/services\/hotspotSaleRecorder"\)\.recordHotspotVoucherSale\(client\.query\.bind\(client\)/);
  assert.doesNotMatch(auth, /SCRATCH-"\)\+claimed\.id\+"-"\+Date\.now\(\)/);
});
