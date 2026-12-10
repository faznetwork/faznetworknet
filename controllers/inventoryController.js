"use strict";

const inventoryService = require("../services/inventoryService");

function actor(req) {
  return req.session?.adminUser || req.session?.username || "admin";
}

function sendError(res, err) {
  return res.status(err?.statusCode || 500).json({
    success: false,
    code: err?.code || undefined,
    message: err?.message || "Inventory operation failed."
  });
}

async function list(req, res) {
  try {
    const data = await inventoryService.listInventory({ category: req.query.category || "all" });
    return res.json({ success: true, ...data });
  } catch (err) {
    return sendError(res, err);
  }
}

async function create(req, res) {
  try {
    const item = await inventoryService.createItem(req.body || {});
    return res.status(201).json({ success: true, message: "Inventory item created.", item });
  } catch (err) {
    return sendError(res, err);
  }
}

async function update(req, res) {
  try {
    const item = await inventoryService.updateItem(req.params.id, req.body || {});
    return res.json({ success: true, message: "Inventory item updated.", item });
  } catch (err) {
    return sendError(res, err);
  }
}

async function remove(req, res) {
  try {
    const result = await inventoryService.deleteItem(req.params.id);
    return res.json({ success: true, message: "Inventory item deleted.", ...result });
  } catch (err) {
    return sendError(res, err);
  }
}

async function move(req, res) {
  try {
    const result = await inventoryService.recordMovement({ ...(req.body || {}), createdBy: actor(req) });
    return res.status(201).json({
      success: true,
      message: result.crossedLowStock
        ? `Stock updated (${result.item.quantity_in_stock} ${result.item.unit} left — Low Stock alert triggered).`
        : "Stock movement recorded.",
      ...result
    });
  } catch (err) {
    return sendError(res, err);
  }
}

module.exports = { list, create, update, remove, move };
