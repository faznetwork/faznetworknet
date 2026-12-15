"use strict";

const db = require("../db");
const appSettings = require("./appSettings");

const CATEGORIES = new Set(["onu", "router", "splitter", "cable", "accessory"]);
const UNITS = new Set(["pcs", "meters", "boxes"]);
const MOVEMENT_TYPES = new Set(["stock_in", "assign_customer", "issue_tech", "return", "damaged"]);
const OWNERSHIP_TYPES = new Set(["sold", "company_asset", "internal"]);
const OUTBOUND_TYPES = new Set(["assign_customer", "issue_tech", "damaged"]);

function clean(v, max = 160) {
  return String(v ?? "").trim().slice(0, max);
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

async function notifyLowStock(item) {
  try {
    const settings = await appSettings.getAllSettings();
    const { parseList } = require("./oltOutageService");
    const phones = parseList(settings.olt_outage_alert_phones);
    const targetPhones = phones.length ? phones : parseList(settings.whatsapp_number || settings.support_phone || "");
    const tenantContext = require("./tenantContext");
    const emails = parseList(settings.olt_outage_alert_emails);
    const targetEmails = emails.length ? emails : parseList((tenantContext.isRootTenant() ? process.env.ADMIN_ALERT_EMAIL : "") || settings.email_from_address || "");
    const company = require("./tenantBrand").fallbackCompanyName(settings.company_name);
    const text = `⚠️ LOW STOCK ALERT — ${company}\nItem: ${item.name} (${item.category})\nRemaining: ${item.quantity_in_stock} ${item.unit} (threshold: ${item.low_stock_threshold})`;

    if ((appSettings.bool(settings.whatsapp_enabled) || appSettings.bool(settings.notification_channel_whatsapp_enabled)) && targetPhones.length) {
      const whatsappService = require("./whatsappService");
      for (const phone of targetPhones) {
        try { await whatsappService.sendMessage({ to: phone, message: text, event: "inventory_low_stock" }); } catch (_) {}
      }
    }
    if ((appSettings.bool(settings.notification_channel_email_enabled) || emails.length > 0) && targetEmails.length) {
      const emailService = require("./emailService");
      for (const email of targetEmails) {
        try {
          await emailService.sendEmail({
            to: email,
            subject: `[LOW STOCK] ${company} — ${item.name} (${item.quantity_in_stock} ${item.unit} left)`,
            text,
            event: "inventory_low_stock"
          });
        } catch (_) {}
      }
    }
  } catch (_) {}
}

async function listInventory({ category = "all", query = db.query.bind(db) } = {}) {
  const params = [];
  let where = "";
  if (category && category !== "all" && CATEGORIES.has(String(category).toLowerCase())) {
    params.push(String(category).toLowerCase());
    where = "WHERE category = $1";
  }
  const [itemsRes, movementsRes] = await Promise.all([
    query(`SELECT * FROM inventory_items ${where} ORDER BY (quantity_in_stock <= low_stock_threshold) DESC, name ASC`, params),
    query(
      `SELECT m.*, i.name AS item_name, i.unit AS item_unit,
              c.full_name AS customer_name, c.username AS customer_username,
              COALESCE(NULLIF(u.username, ''), u.email) AS technician_name, u.username AS technician_username
         FROM inventory_movements m
         JOIN inventory_items i ON i.id = m.item_id
         LEFT JOIN customers c ON c.id = m.customer_id
         LEFT JOIN admin_users u ON u.id = m.technician_id
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 100`
    )
  ]);
  const items = itemsRes.rows || [];
  const summary = {
    totalItems: items.length,
    lowStockCount: items.filter((i) => Number(i.quantity_in_stock) <= Number(i.low_stock_threshold)).length,
    totalValue: Number(items.reduce((acc, i) => acc + (Number(i.quantity_in_stock) * Number(i.unit_cost)), 0).toFixed(2))
  };
  return { items, movements: movementsRes.rows || [], summary };
}

async function createItem(input, { query = db.query.bind(db) } = {}) {
  const name = clean(input.name, 160);
  const category = CATEGORIES.has(String(input.category || "").toLowerCase()) ? String(input.category).toLowerCase() : "accessory";
  const sku = clean(input.skuOrModel || input.sku_or_model || "", 120) || null;
  const unit = UNITS.has(String(input.unit || "").toLowerCase()) ? String(input.unit).toLowerCase() : "pcs";
  const qty = Math.max(0, num(input.quantityInStock ?? input.quantity_in_stock, 0));
  const threshold = Math.max(0, num(input.lowStockThreshold ?? input.low_stock_threshold, 5));
  const unitCost = Math.max(0, num(input.unitCost ?? input.unit_cost, 0));
  if (!name) throw Object.assign(new Error("Item name is required."), { statusCode: 400 });

  const res = await query(
    `INSERT INTO inventory_items (name, category, sku_or_model, unit, quantity_in_stock, low_stock_threshold, unit_cost, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
     RETURNING *`,
    [name, category, sku, unit, qty, threshold, unitCost]
  );
  return res.rows[0];
}

async function updateItem(id, input, { query = db.query.bind(db) } = {}) {
  const itemId = Number(id);
  if (!Number.isSafeInteger(itemId) || itemId < 1) throw Object.assign(new Error("Invalid item ID."), { statusCode: 400 });
  const name = clean(input.name, 160);
  const category = CATEGORIES.has(String(input.category || "").toLowerCase()) ? String(input.category).toLowerCase() : "accessory";
  const sku = clean(input.skuOrModel || input.sku_or_model || "", 120) || null;
  const unit = UNITS.has(String(input.unit || "").toLowerCase()) ? String(input.unit).toLowerCase() : "pcs";
  const threshold = Math.max(0, num(input.lowStockThreshold ?? input.low_stock_threshold, 5));
  const unitCost = Math.max(0, num(input.unitCost ?? input.unit_cost, 0));
  if (!name) throw Object.assign(new Error("Item name is required."), { statusCode: 400 });

  const res = await query(
    `UPDATE inventory_items
        SET name=$2, category=$3, sku_or_model=$4, unit=$5, low_stock_threshold=$6, unit_cost=$7, updated_at=NOW()
      WHERE id=$1
      RETURNING *`,
    [itemId, name, category, sku, unit, threshold, unitCost]
  );
  if (!res.rowCount) throw Object.assign(new Error("Inventory item not found."), { statusCode: 404 });
  return res.rows[0];
}

async function deleteItem(id, { query = db.query.bind(db) } = {}) {
  const itemId = Number(id);
  if (!Number.isSafeInteger(itemId) || itemId < 1) throw Object.assign(new Error("Invalid item ID."), { statusCode: 400 });
  const res = await query("DELETE FROM inventory_items WHERE id=$1 RETURNING id", [itemId]);
  if (!res.rowCount) throw Object.assign(new Error("Inventory item not found."), { statusCode: 404 });
  return { id: itemId };
}

/**
 * Atomically apply a stock movement inside a DB transaction (FOR UPDATE row lock),
 * strictly preventing negative stock. Triggers non-blocking low-stock alert when stock crosses <= threshold.
 */
async function recordMovement(input, { withTransaction = db.withTransaction.bind(db), notify = notifyLowStock } = {}) {
  const itemId = Number(input.itemId ?? input.item_id);
  const movementType = String(input.movementType ?? input.movement_type ?? "").trim().toLowerCase();
  const quantity = num(input.quantity, 0);
  const serialOrMac = clean(input.serialOrMac ?? input.serial_or_mac ?? "", 120) || null;
  const customerId = Number.isSafeInteger(Number(input.customerId ?? input.customer_id)) && Number(input.customerId ?? input.customer_id) > 0
    ? Number(input.customerId ?? input.customer_id) : null;
  const technicianId = Number.isSafeInteger(Number(input.technicianId ?? input.technician_id)) && Number(input.technicianId ?? input.technician_id) > 0
    ? Number(input.technicianId ?? input.technician_id) : null;
  const rawOwnership = String(input.ownershipType ?? input.ownership_type ?? "internal").trim().toLowerCase();
  const ownershipType = OWNERSHIP_TYPES.has(rawOwnership) ? rawOwnership : "internal";
  const note = clean(input.note || "", 500) || null;
  const createdBy = clean(input.createdBy || "admin", 120);

  if (!Number.isSafeInteger(itemId) || itemId < 1) throw Object.assign(new Error("Valid inventory item is required."), { statusCode: 400 });
  if (!MOVEMENT_TYPES.has(movementType)) throw Object.assign(new Error("Invalid movement type."), { statusCode: 400 });
  if (!Number.isFinite(quantity) || quantity <= 0) throw Object.assign(new Error("Quantity must be greater than 0."), { statusCode: 400 });

  const isOutbound = OUTBOUND_TYPES.has(movementType);
  const delta = isOutbound ? -quantity : quantity;

  const outcome = await withTransaction(async (tx) => {
    const locked = await tx.query("SELECT * FROM inventory_items WHERE id=$1 FOR UPDATE", [itemId]);
    const item = locked.rows?.[0];
    if (!item) throw Object.assign(new Error("Inventory item not found."), { statusCode: 404 });

    const prevQty = Number(item.quantity_in_stock || 0);
    const nextQty = Number((prevQty + delta).toFixed(2));
    if (nextQty < 0) {
      throw Object.assign(
        new Error(`Insufficient stock for ${item.name}: only ${prevQty} ${item.unit} available.`),
        { statusCode: 409, code: "INSUFFICIENT_STOCK" }
      );
    }

    const upd = await tx.query(
      "UPDATE inventory_items SET quantity_in_stock=$2, updated_at=NOW() WHERE id=$1 RETURNING *",
      [itemId, nextQty]
    );
    // P2-28: validate the referenced customer / technician belongs to this
    // tenant. The tx client is ALS-scoped, so a cross-tenant id simply
    // misses and the movement is refused instead of persisting a dangling
    // cross-tenant reference.
    if (customerId) {
      const found = await tx.query("SELECT id FROM customers WHERE id=$1 LIMIT 1", [customerId]);
      if (!found.rowCount) throw Object.assign(new Error("Select an existing customer."), { statusCode: 400 });
    }
    if (technicianId) {
      const found = await tx.query("SELECT id FROM admin_users WHERE id=$1 LIMIT 1", [technicianId]);
      if (!found.rowCount) throw Object.assign(new Error("Select an existing staff member."), { statusCode: 400 });
    }
    const mov = await tx.query(
      `INSERT INTO inventory_movements
         (item_id, movement_type, quantity, serial_or_mac, customer_id, technician_id, ownership_type, note, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
       RETURNING *`,
      [itemId, movementType, quantity, serialOrMac, customerId, technicianId, ownershipType, note, createdBy]
    );
    return {
      item: upd.rows[0],
      movement: mov.rows[0],
      crossedLowStock: isOutbound && nextQty <= Number(item.low_stock_threshold || 0)
    };
  });

  if (outcome.crossedLowStock && typeof notify === "function") {
    void Promise.resolve(notify(outcome.item)).catch(() => {});
  }
  return outcome;
}

module.exports = {
  listInventory,
  createItem,
  updateItem,
  deleteItem,
  recordMovement,
  notifyLowStock
};
