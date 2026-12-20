"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const inventoryService = require("../services/inventoryService");
const dispatchService = require("../services/dispatchService");
const routerHealthAlertService = require("../services/routerHealthAlertService");
const invoicePdfService = require("../services/invoicePdfService");

test("1. Stock Inventory: atomic movement prevents negative stock and fires low-stock alert when <= threshold", async () => {
  let stock = 6;
  const lowAlerts = [];
  const withTransaction = async (fn) => {
    const tx = {
      query: async (sql, params = []) => {
        const s = String(sql);
        if (s.includes("SELECT * FROM inventory_items WHERE id=$1 FOR UPDATE")) {
          return { rows: [{ id: 1, name: "EPON ONU", category: "onu", unit: "pcs", quantity_in_stock: stock, low_stock_threshold: 3 }] };
        }
        if (s.includes("UPDATE inventory_items SET quantity_in_stock")) {
          stock = params[1];
          return { rows: [{ id: 1, name: "EPON ONU", category: "onu", unit: "pcs", quantity_in_stock: stock, low_stock_threshold: 3 }] };
        }
        if (s.includes("INSERT INTO inventory_movements")) {
          return { rows: [{ id: 99, item_id: params[0], movement_type: params[1], quantity: params[2] }] };
        }
        return { rows: [] };
      }
    };
    return fn(tx);
  };

  // Issue 4 -> stock becomes 2 (<= threshold 3) -> triggers low stock alert

  // Issue 4 -> stock becomes 2 (<= threshold 3) -> triggers low stock alert
  const res = await inventoryService.recordMovement(
    { itemId: 1, movementType: "assign_customer", quantity: 4, serialOrMac: "AA:BB:CC:11:22:33", ownershipType: "company_asset" },
    { withTransaction, notify: async (item) => { lowAlerts.push(item); } }
  );
  assert.equal(res.item.quantity_in_stock, 2);
  assert.equal(res.crossedLowStock, true);
  assert.equal(lowAlerts.length, 1);

  // Attempt to issue 5 more -> rejected with 409 INSUFFICIENT_STOCK, stock stays 2
  await assert.rejects(
    inventoryService.recordMovement({ itemId: 1, movementType: "issue_tech", quantity: 5 }, { withTransaction }),
    (err) => err.statusCode === 409 && err.code === "INSUFFICIENT_STOCK"
  );
  assert.equal(stock, 2);
});

test("2. Technician Dispatch: updates dispatch status and notifies customer non-blockingly", async () => {
  const notifications = [];
  const executedSql = [];
  const query = async (sql, params = []) => {
    const s = String(sql);
    executedSql.push(s);
    if (s.includes("SELECT status, dispatch_status")) return { rows: [{status:"pending",dispatch_status:"pending"}] };
    if (s.includes("FROM admin_users WHERE id=$1")) {
      assert.ok(!/full_name/i.test(s), "admin_users query must not reference non-existent full_name column");
      return { rows: [{ id: 7, username: "kamal_tech", email: "kamal@faznetwork.com" }] };
    }
    if (s.includes("UPDATE connection_requests")) {
      return {
        rows: [{
          id: params[0],
          name: "Rahim Mia",
          phone: "01711223344",
          assigned_to_user_id: params[1],
          assigned_staff_name: params[2],
          dispatch_status: params[3],
          completion_note: params[4]
        }]
      };
    }
    return { rows: [] };
  };

  const row = await dispatchService.updateDispatch({
    table: "connection_requests",
    id: 12,
    assignedToUserId: 7,
    dispatchStatus: "on_the_way", tenantId: 1,
    query,
    notify: async (payload) => { notifications.push(payload); }
  });
  assert.equal(row.assigned_staff_name, "kamal_tech");
  assert.equal(row.dispatch_status, "on_the_way");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].phone, "01711223344");
  assert.equal(notifications[0].dispatchStatus, "on_the_way");
});

test("2b. Inventory & Dispatch queries never reference non-existent admin_users.full_name column", async () => {
  const seenSql = [];
  const query = async (sql) => {
    const s = String(sql);
    seenSql.push(s);
    return { rows: [] };
  };
  await inventoryService.listInventory({ category: "all", query });
  await dispatchService.listTechnicians({ query, tenantId: 1 });
  const adminUserQueries = seenSql.filter((s) => /admin_users/i.test(s));
  assert.ok(adminUserQueries.length >= 1, "inventory touches admin_users; technicians now come from hr_employees");
  assert.ok(seenSql.some((q) => /hr_employees/i.test(q) && /is_technician/i.test(q)), "dispatch technicians from hr_employees is_technician");
  for (const q of adminUserQueries) {
    assert.ok(!/u\.full_name|SELECT[^\n]*full_name[^\n]*FROM\s+admin_users/i.test(q), `Invalid admin_users full_name reference in: ${q}`);
  }
});

test("3. Router Overload & WAN Saturation: triggers alert, respects cooldown, and sends recovery notice", async () => {
  routerHealthAlertService.resetAlertState();
  const settings = {
    company_name: "FAZ NETWORK",
    router_health_alert_enabled: "true",
    router_cpu_threshold_pct: "85",
    router_ram_threshold_pct: "90",
    router_wan_threshold_pct: "90",
    router_health_cooldown_minutes: "30"
  };
  const alerts = [];
  const t0 = new Date("2026-12-10T10:00:00Z");

  // High CPU (92%) and High WAN (950 Mbps on 1Gbps = 95%)
  const highSnapshot = {
    identity: { identity: "Core-CCR" },
    resources: { cpuLoad: 92, totalMemory: 1000, freeMemory: 500 },
    interfaces: [{ name: "ether1-wan", speed: "1Gbps" }],
    trafficByInterface: { "ether1-wan": { rxBitsPerSecond: 950_000_000, txBitsPerSecond: 100_000_000 } }
  };
  const r1 = await routerHealthAlertService.evaluateRouterHealth(highSnapshot, {
    settings,
    now: t0,
    dispatch: async (p) => { alerts.push(p); }
  });
  assert.equal(r1.triggered.length, 2);
  assert.equal(alerts.length, 2);

  // 5 minutes later (within cooldown) -> suppressed
  const r2 = await routerHealthAlertService.evaluateRouterHealth(highSnapshot, {
    settings,
    now: new Date(t0.getTime() + 5 * 60 * 1000),
    dispatch: async (p) => { alerts.push(p); }
  });
  assert.equal(r2.triggered.length, 0);
  assert.equal(alerts.length, 2);

  // Back to normal (CPU 30%, WAN 200 Mbps = 20%) -> sends 2 recovery notices
  const normalSnapshot = {
    identity: { identity: "Core-CCR" },
    resources: { cpuLoad: 30, totalMemory: 1000, freeMemory: 700 },
    interfaces: [{ name: "ether1-wan", speed: "1Gbps" }],
    trafficByInterface: { "ether1-wan": { rxBitsPerSecond: 200_000_000, txBitsPerSecond: 50_000_000 } }
  };
  const r3 = await routerHealthAlertService.evaluateRouterHealth(normalSnapshot, {
    settings,
    now: new Date(t0.getTime() + 10 * 60 * 1000),
    dispatch: async (p) => { alerts.push(p); }
  });
  assert.equal(r3.recovered.length, 2);
  assert.equal(alerts.filter((a) => a.kind === "recovery").length, 2);
});

test("4. Branded PDF Invoice Generator produces a valid PDF buffer", async () => {
  const buf = await invoicePdfService.generateInvoicePdfBuffer({
    customer: {
      id: 42,
      full_name: "Acme Corp BD",
      username: "10042",
      phone: "01711000042",
      email: "billing@acmecorp.example",
      address: "Atwari, Panchagarh",
      package_name: "Dedicated 50 Mbps",
      monthly_bill: 5000,
      billing_status: "unpaid",
      expiration_date: "2026-12-31"
    },
    brand: { company_name: "FAZ NETWORK", support_phone: "01339932887", btrc_license_number: "BTRC-ISP-100" },
    settings: { mfs_bkash_number: "01700000001", mfs_nagad_number: "01800000002" },
    vatPercent: 5
  });
  assert.ok(Buffer.isBuffer(buf));
  assert.ok(buf.length > 1000, "PDF buffer should contain full rendered invoice content");
  assert.equal(buf.subarray(0, 5).toString("ascii"), "%PDF-");
});

test("P2-28: stock movement refuses a customer or technician that does not exist in this tenant", async () => {
  let stock = 10;
  const withTransaction = async (fn) => {
    const tx = {
      query: async (sql, params = []) => {
        const s = String(sql);
        if (s.includes("SELECT * FROM inventory_items WHERE id=$1 FOR UPDATE")) {
          return { rows: [{ id: 1, name: "EPON ONU", category: "onu", unit: "pcs", quantity_in_stock: stock, low_stock_threshold: 3 }] };
        }
        if (s.includes("UPDATE inventory_items SET quantity_in_stock")) {
          stock = params[1];
          return { rows: [{ id: 1, name: "EPON ONU", quantity_in_stock: stock, low_stock_threshold: 3 }] };
        }
        // Tenant-scoped lookups: only customer 5 and technician 7 exist here.
        if (s.includes("FROM customers WHERE id=$1")) {
          return { rows: params[0] === 5 ? [{ id: 5 }] : [], rowCount: params[0] === 5 ? 1 : 0 };
        }
        if (s.includes("SELECT status, dispatch_status")) return { rows: [{status:"pending",dispatch_status:"pending"}] };
    if (s.includes("FROM admin_users WHERE id=$1")) {
          return { rows: params[0] === 7 ? [{ id: 7 }] : [], rowCount: params[0] === 7 ? 1 : 0 };
        }
        if (s.includes("INSERT INTO inventory_movements")) {
          return { rows: [{ id: 100, item_id: params[0] }] };
        }
        return { rows: [] };
      }
    };
    // Real transactions roll back the stock update on validation failure.
    const snapshot = stock;
    try {
      return await fn(tx);
    } catch (err) {
      stock = snapshot;
      throw err;
    }
  };

  await assert.rejects(
    inventoryService.recordMovement({ itemId: 1, movementType: "assign_customer", quantity: 1, customerId: 999 }, { withTransaction }),
    (err) => err.statusCode === 400 && /customer/i.test(err.message)
  );
  await assert.rejects(
    inventoryService.recordMovement({ itemId: 1, movementType: "issue_tech", quantity: 1, technicianId: 888 }, { withTransaction }),
    (err) => err.statusCode === 400 && /staff/i.test(err.message)
  );
  const ok = await inventoryService.recordMovement(
    { itemId: 1, movementType: "assign_customer", quantity: 1, customerId: 5, technicianId: 7 },
    { withTransaction, notify: async () => {} }
  );
  assert.equal(ok.movement.id, 100);
  assert.equal(stock, 9);
});
