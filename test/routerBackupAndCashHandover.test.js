"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");

const routerBackupService = require("../services/routerBackupService");
const reportController = require("../controllers/reportController");

test("routerBackupService encrypts .rsc at rest, deduplicates unchanged scheduled backups, decrypts on download, and prunes old backups", async () => {
  const sampleRsc = "/system identity\nset name=Core-CCR\n/ppp secret\nadd name=user1 password=supersecret\n";
  const storedRows = [];
  let nextId = 10;

  const query = async (sql, params = []) => {
    const s = String(sql);
    if (s.includes("SELECT id, sha256_hash FROM router_config_backups")) {
      const last = [...storedRows].reverse().find((r) => r.router_device_id === params[0] && r.status === "success");
      return { rows: last ? [{ id: last.id, sha256_hash: last.sha256_hash }] : [] };
    }
    if (s.includes("INSERT INTO router_config_backups")) {
      // P2-27: tenant_id is the explicit first column/param.
      assert.ok(s.includes("tenant_id"), "backup insert must bind the tenant");
      const row = {
        id: ++nextId,
        tenant_id: params[0],
        router_device_id: params[1],
        router_name: params[2],
        backup_type: params[3],
        format: "rsc",
        size_bytes: params[4],
        sha256_hash: params[5],
        encrypted_content: params[6],
        status: "success",
        created_by: params[7],
        created_at: new Date("2026-12-10T08:00:00Z")
      };
      storedRows.push(row);
      return { rows: [row] };
    }
    if (s.includes("SELECT id, router_device_id, router_name") && s.includes("encrypted_content")) {
      assert.ok(s.includes("tenant_id = $2"), "backup download must filter by tenant");
      const found = storedRows.find((r) => r.id === params[0] && r.tenant_id === params[1]);
      return { rows: found ? [found] : [] };
    }
    if (s.includes("DELETE FROM router_config_backups")) {
      assert.ok(s.includes("tenant_id = $2"), "backup prune must filter by tenant");
      return { rowCount: 2, rows: [{ id: 1 }, { id: 2 }] };
    }
    return { rows: [] };
  };

  // Manual backup stores encrypted content
  const r1 = await routerBackupService.createRouterBackup({
    router: { id: 3, router_name: "Core-CCR", host: "103.54.37.182", api_port: 1039 },
    runtime: {},
    backupType: "manual",
    createdBy: "admin",
    tenantId: 1,
    query,
    exportFn: async () => sampleRsc
  });
  assert.equal(r1.skipped, false);
  assert.equal(storedRows.length, 1);
  assert.ok(storedRows[0].encrypted_content.startsWith("enc:v1:"));
  assert.ok(!storedRows[0].encrypted_content.includes("supersecret"), "Plaintext password must never appear in stored ciphertext");

  // Scheduled backup with identical config is skipped as unchanged
  const r2 = await routerBackupService.createRouterBackup({
    router: { id: 3, router_name: "Core-CCR", host: "103.54.37.182", api_port: 1039 },
    runtime: {},
    backupType: "scheduled",
    createdBy: "nightly-cron",
    tenantId: 1,
    query,
    exportFn: async () => sampleRsc
  });
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, "unchanged");
  assert.equal(storedRows.length, 1);

  // Decrypt on download restores exact .rsc content
  const downloaded = await routerBackupService.getDecryptedBackup(storedRows[0].id, { query, tenantId: 1 });
  assert.equal(downloaded.content, sampleRsc);
  assert.match(downloaded.filename, /^Core-CCR-.*\.rsc$/);

  // Retention pruning
  const pruned = await routerBackupService.pruneOldBackups({ retentionDays: 30, query, tenantId: 1 });
  assert.equal(pruned.retentionDays, 30);
  assert.equal(pruned.deleted, 2);

  // P2-27: a tenant-2 download must not see a tenant-1 backup by id.
  const otherTenant = await routerBackupService.getDecryptedBackup(storedRows[0].id, { query, tenantId: 2 });
  assert.equal(otherTenant, null);
});

test("computeCashHandoverSummary accurately calculates Collected - Verified = Net Cash in Hand", () => {
  const { staffSummary, totals } = reportController.computeCashHandoverSummary({
    staffUsers: [
      { id: 1, username: "rafiq", full_name: "Rafiq Islam", role: "staff" },
      { id: 2, username: "admin", full_name: "Main Admin", role: "super_admin" }
    ],
    cashTxRows: [
      { amount: 1500, trx_id: "CASH-1", claimed_by: "rafiq" },
      { amount: 500, trx_id: "CASH-2", claimed_by: "rafiq" },
      { amount: 800, trx_id: "CASH-3", claimed_by: null } // legacy unattributed
    ],
    auditCashRows: [
      { admin_id: 1, admin_username: "rafiq", amount: 1500, trx_id: "CASH-1" }, // duplicate of CASH-1 -> must not double count
      { admin_id: 2, admin_username: "admin", amount: 1000, trx_id: "CASH-4" }
    ],
    handoverRows: [
      { id: 10, staff_user_id: 1, staff_name: "Rafiq Islam", amount: 1200, status: "verified" },
      { id: 11, staff_user_id: 1, staff_name: "Rafiq Islam", amount: 300, status: "pending" }
    ]
  });

  const rafiq = staffSummary.find((s) => s.staff_user_id === 1);
  const admin = staffSummary.find((s) => s.staff_user_id === 2);

  assert.equal(rafiq.cash_collected, 2000);
  assert.equal(rafiq.verified_handed_over, 1200);
  assert.equal(rafiq.pending_verification, 300);
  assert.equal(rafiq.net_cash_in_hand, 800);

  assert.equal(admin.cash_collected, 1000);
  assert.equal(admin.verified_handed_over, 0);
  assert.equal(admin.net_cash_in_hand, 1000);

  assert.equal(totals.total_collected, 3000);
  assert.equal(totals.total_verified, 1200);
  assert.equal(totals.total_pending, 300);
  assert.equal(totals.total_cash_in_hand, 1800);
});

test("RBAC guards and SPA route registration are enforced for backups and cash handovers", () => {
  const routerRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "routerDeviceRoutes.js"), "utf8");
  assert.match(routerRoutes, /superAdminOnly\s*=\s*requireRole\(\['super_admin'\]\)/);
  assert.match(routerRoutes, /router\.post\('\/devices\/:id\/backup',\s*superAdminOnly/);
  assert.match(routerRoutes, /router\.get\('\/devices\/:id\/backups',\s*superAdminOnly/);
  assert.match(routerRoutes, /router\.get\('\/backups\/:backupId\/download',\s*superAdminOnly/);

  const reportRoutes = fs.readFileSync(path.join(__dirname, "..", "routes", "reportRoutes.js"), "utf8");
  assert.match(reportRoutes, /router\.post\("\/cash-handovers\/:id\/verify",adminOnly/);

  const adminSrc = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(adminSrc, /if\s*\(\s*route\.view\s*===\s*'cash-handovers'\s*\)\s*return\s*\{\s*view:\s*'cash-handovers'\s*\}/);
  assert.match(adminSrc, /'\/admin\/reports\/cash-handovers':\s*\{\s*view:\s*'cash-handovers'\s*\}/);
  assert.match(adminSrc, /case\s*'cash-handovers':\s*return\s*callIfAvailable\('loadCashHandoverModule'\)/);
});
