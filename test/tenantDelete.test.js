"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { deleteTenant } = require("../services/saasTenantService");

function fakeDb({ tenant, tables, fkFailOnce = new Set() }) {
  const queries = [];
  const failed = new Set();
  const client = {
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      const text = String(sql);
      if (text.includes("information_schema.columns")) {
        return { rows: tables.map((table_name) => ({ table_name })) };
      }
      const del = text.match(/DELETE FROM public\."([a-z_]+)" WHERE tenant_id/);
      if (del) {
        if (fkFailOnce.has(del[1]) && !failed.has(del[1])) {
          failed.add(del[1]);
          throw Object.assign(new Error("fk violation"), { code: "23503" });
        }
        return { rows: [], rowCount: 3 };
      }
      if (text.startsWith("DELETE FROM tenants")) {
        return { rows: [{ id: tenant.id, slug: tenant.slug, name: tenant.name, subdomain: tenant.subdomain }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }
  };
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql: String(sql), params });
      if (String(sql).includes("FROM tenants WHERE id")) return { rows: tenant ? [tenant] : [] };
      return { rows: [], rowCount: 0 };
    },
    async withTransaction(fn) { return fn(client); }
  };
}

const tenant = { id: 2, slug: "ridingisp", name: "ridingisp", subdomain: "ridingisp", is_root: false };

test("full tenant delete clears every tenant_id table, sessions, then the tenant row", async () => {
  const db = fakeDb({ tenant, tables: ["customers", "admin_users", "reseller_ledger_entries"] });
  const result = await deleteTenant(2, "ridingisp", { db });
  assert.equal(result.tenant.slug, "ridingisp");
  assert.deepEqual(result.deleted, { customers: 3, admin_users: 3, reseller_ledger_entries: 3 });
  const sqls = db.queries.map((q) => q.sql);
  assert.ok(sqls.some((s) => s.includes("DISABLE TRIGGER trg_reseller_ledger_append_only")));
  assert.ok(sqls.some((s) => s.includes("ENABLE TRIGGER trg_reseller_ledger_append_only")));
  assert.ok(sqls.some((s) => s.startsWith("DELETE FROM session")));
  const tenantDeleteAt = sqls.findIndex((s) => s.startsWith("DELETE FROM tenants"));
  const lastTableDeleteAt = sqls.map((s, i) => [s, i]).filter(([s]) => s.includes('DELETE FROM public.')).at(-1)[1];
  assert.ok(tenantDeleteAt > lastTableDeleteAt, "tenant row must be deleted last");
});

test("FK-blocked tables are retried in later passes", async () => {
  const db = fakeDb({ tenant, tables: ["customers", "packages"], fkFailOnce: new Set(["packages"]) });
  const result = await deleteTenant(2, "RIDINGISP", { db });
  assert.equal(result.deleted.packages, 3);
  assert.ok(db.queries.some((q) => q.sql === "ROLLBACK TO SAVEPOINT tenant_delete_sp"));
});

test("root tenant and wrong slug confirmation are refused", async () => {
  await assert.rejects(() => deleteTenant(1, "default", { db: fakeDb({ tenant, tables: [] }) }), /non-root/);
  await assert.rejects(
    () => deleteTenant(2, "wrong-slug", { db: fakeDb({ tenant, tables: [] }) }),
    (err) => err.code === "CONFIRM_SLUG_MISMATCH"
  );
  await assert.rejects(
    () => deleteTenant(99, "ghost", { db: fakeDb({ tenant: null, tables: [] }) }),
    /not found/
  );
});

test("delete route is root super_admin only and UI requires typed slug", () => {
  const root = path.join(__dirname, "..");
  const routes = fs.readFileSync(path.join(root, "routes", "saasTenantRoutes.js"), "utf8");
  assert.match(routes, /router\.use\("\/tenants", requireRole\(\["super_admin"\]\), controller\.requireRootTenant\)/);
  assert.match(routes, /router\.delete\("\/tenants\/:id", requireStepUp, controller\.deleteTenant\)/);
  const admin = (fs.readFileSync(path.join(root, "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(admin, /saas-delete-btn/);
  assert.match(admin, /Type the tenant slug/);
  assert.match(admin, /method: 'DELETE'/);
});
