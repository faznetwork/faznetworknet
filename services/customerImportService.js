"use strict";

// P0-4 Customer CSV import: server-side validation (dry-run) + batched commit.
// Rows arrive as JSON parsed client-side from CSV (no new dependencies; XLSX
// is intentionally unsupported until a parser library is adopted).
// Imported customers are NEVER marked verified: phone_verified_at and
// email_verified_at stay NULL so OTP verification discipline is preserved.

const BATCH_SIZE = 200;
const MAX_ROWS = 5000;

const FIELDS = [
  "fullName", "phone", "username", "password", "package", "pop",
  "connectionDate", "expirationDate", "email", "address", "areaZone",
  "nid", "remarks"
];

const TEMPLATE_HEADERS = [
  "Customer Name", "Phone", "PPPoE Username", "PPPoE Password", "Package",
  "POP", "Connection Date", "Expiry Date", "Email", "Address", "Area",
  "NID", "Remarks"
];

function clean(value, max = 255) {
  return String(value ?? "").trim().slice(0, max);
}

function normalizePhone(phone) {
  let digits = String(phone || "").replace(/[^0-9]/g, "");
  if (digits.length === 13 && digits.startsWith("880")) digits = "0" + digits.slice(3);
  else if (digits.startsWith("00880")) digits = "0" + digits.slice(5);
  else if (digits.length === 10 && digits.startsWith("1")) digits = "0" + digits;
  return /^01[3-9]\d{8}$/.test(digits) ? digits : "";
}

// Accepts YYYY-MM-DD and DD/MM/YYYY (same shapes as customerController).
function parseDate(value) {
  const raw = clean(value, 40);
  if (!raw) return "";
  let y, m, d;
  let match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) { [, y, m, d] = match; }
  else {
    match = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!match) return null;
    [, d, m, y] = match;
  }
  const date = new Date(Date.UTC(+y, +m - 1, +d));
  if (date.getUTCFullYear() !== +y || date.getUTCMonth() !== +m - 1 || date.getUTCDate() !== +d) return null;
  return `${y}-${m}-${d}`;
}

function dhakaToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" }).format(new Date());
}

function addMonths(isoDate, months) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(Date.UTC(y, m + months, 0)).getUTCDate();
  date.setUTCDate(Math.min(d, lastDay));
  return date.toISOString().slice(0, 10);
}

function normalizeRow(raw, index) {
  const get = (...keys) => {
    for (const key of keys) if (raw && raw[key] != null && String(raw[key]).trim() !== "") return raw[key];
    return "";
  };
  return {
    row: index + 1,
    fullName: clean(get("fullName", "name", "customerName"), 200),
    phoneRaw: clean(get("phone"), 40),
    phone: normalizePhone(get("phone")),
    username: clean(get("username"), 100),
    password: clean(get("password"), 255),
    packageName: clean(get("package", "packageName", "profile"), 100),
    popName: clean(get("pop", "popName"), 150),
    connectionDateRaw: clean(get("connectionDate", "activationDate"), 40),
    expirationDateRaw: clean(get("expirationDate", "expiryDate"), 40),
    email: clean(get("email"), 254).toLowerCase(),
    address: clean(get("address", "installationAddress"), 500),
    areaZone: clean(get("areaZone", "area"), 150),
    nid: clean(get("nid"), 100),
    remarks: clean(get("remarks", "note"), 1000)
  };
}

function resolveImportTenantId(options = {}) {
  const tenantContext = require("./tenantContext");
  const explicit = tenantContext.parseValidTenantId(options.tenantId);
  if (explicit) return explicit;
  const store = tenantContext.getTenantStore();
  if (store && store.unscoped !== true) {
    const fromCtx = tenantContext.parseValidTenantId(store.tenantId);
    if (fromCtx) return fromCtx;
  }
  throw Object.assign(new Error("Valid tenantId is required for customer import."), { statusCode: 400 });
}

async function validateRows(rows, options = {}) {
  const query = options.query;
  const tenantId = resolveImportTenantId(options);
  if (!Array.isArray(rows)) throw Object.assign(new Error("rows must be an array"), { statusCode: 400 });
  if (rows.length > MAX_ROWS) throw Object.assign(new Error(`Import is limited to ${MAX_ROWS} rows per file`), { statusCode: 400 });

  const normalized = rows.map(normalizeRow);

  const [pkgRes, popRes] = await Promise.all([
    query("SELECT id, plan_name, profile_name, price, duration_months FROM packages WHERE tenant_id = $1", [tenantId]),
    query("SELECT id, name FROM pops WHERE tenant_id = $1 AND status = 'active'", [tenantId])
  ]);
  const packages = new Map();
  for (const p of pkgRes.rows || []) {
    const def = { id: p.id, name: p.plan_name, profile: p.profile_name || p.plan_name, price: Number(p.price || 0), durationMonths: Math.max(1, Number(p.duration_months || 1)) };
    packages.set(String(p.plan_name).toLowerCase(), def);
    if (p.profile_name) packages.set(String(p.profile_name).toLowerCase(), def);
  }
  const pops = new Map((popRes.rows || []).map(p => [String(p.name).toLowerCase(), p]));

  const usernames = normalized.map(r => r.username.toLowerCase()).filter(Boolean);
  const phones = normalized.map(r => r.phone).filter(Boolean);
  let existingUsernames = new Set(), existingPhones = new Set();
  if (usernames.length || phones.length) {
    const existing = await query(
      `SELECT LOWER(username) AS username, phone FROM customers
        WHERE tenant_id = $1 AND (LOWER(username) = ANY($2::text[]) OR phone = ANY($3::text[]))`,
      [tenantId, usernames, phones]
    );
    for (const row of existing.rows || []) {
      if (row.username) existingUsernames.add(String(row.username).toLowerCase());
      const p = normalizePhone(row.phone);
      if (p) existingPhones.add(p);
    }
  }

  // Tenant quota: root tenant is unlimited; others may import only up to
  // (limit - current). Excess otherwise-valid rows get a quota error.
  let allowance = Infinity;
  if (options.quotaChecker) {
    const quota = await options.quotaChecker("customers", { tenantId, db: { query } });
    if (quota && !quota.isRoot && Number.isFinite(quota.limit)) {
      allowance = Math.max(0, quota.limit - Number(quota.current || 0));
      if (!quota.allowed) allowance = 0;
    }
  }

  const seenUsernames = new Map(), seenPhones = new Map();
  const today = dhakaToday();
  let accepted = 0;
  const results = normalized.map(r => {
    const errors = [];
    if (!r.fullName) errors.push("name_required");
    if (!r.phone) errors.push("phone_invalid");
    if (!r.username) errors.push("username_required");
    if (!r.password) errors.push("password_required");
    if (!r.packageName) errors.push("package_required");
    if (r.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)) errors.push("email_invalid");

    const pkg = r.packageName ? packages.get(r.packageName.toLowerCase()) : null;
    if (r.packageName && !pkg) errors.push("package_not_found");

    let pop = null;
    if (r.popName) {
      pop = pops.get(r.popName.toLowerCase()) || null;
      if (!pop) errors.push("pop_not_found");
    }
    // No POP named in the file = Direct customer (pop_id NULL).

    const connectionDate = r.connectionDateRaw ? parseDate(r.connectionDateRaw) : today;
    if (connectionDate === null) errors.push("connection_date_invalid");
    let expirationDate = r.expirationDateRaw ? parseDate(r.expirationDateRaw) : "";
    if (expirationDate === null) errors.push("expiry_date_invalid");
    if (!expirationDate && connectionDate && pkg) expirationDate = addMonths(connectionDate, pkg.durationMonths);

    const unameKey = r.username.toLowerCase();
    if (unameKey) {
      if (seenUsernames.has(unameKey)) errors.push("duplicate_username_in_file");
      else seenUsernames.set(unameKey, r.row);
      if (existingUsernames.has(unameKey)) errors.push("duplicate_username");
    }
    if (r.phone) {
      if (seenPhones.has(r.phone)) errors.push("duplicate_phone_in_file");
      else seenPhones.set(r.phone, r.row);
      if (existingPhones.has(r.phone)) errors.push("duplicate_phone");
    }

    if (!errors.length) {
      if (accepted >= allowance) errors.push("tenant_quota_exceeded");
      else accepted += 1;
    }

    return {
      ...r,
      connectionDate: connectionDate || "",
      expirationDate: expirationDate || "",
      packageDef: pkg,
      popId: pop ? pop.id : null,
      popResolvedName: pop ? pop.name : "",
      errors,
      valid: errors.length === 0
    };
  });

  return {
    total: results.length,
    validCount: results.filter(r => r.valid).length,
    errorCount: results.filter(r => !r.valid).length,
    allowance: allowance === Infinity ? null : allowance,
    rows: results
  };
}

const INSERT_COLUMNS = [
  "tenant_id", "full_name", "phone", "connection_date", "username", "password",
  "package_name", "profile", "monthly_bill", "nid", "installation_address",
  "area_zone", "remarks", "expiration_date", "billing_status", "provisioning_status",
  "status", "email", "whatsapp_phone", "pop_id", "phone_verified_at", "email_verified_at"
];

async function commitRows(rows, options = {}) {
  const tenantId = resolveImportTenantId(options);
  // An injected query belongs to the caller's transaction. HTTP commits
  // use one tenant-scoped client for validation and every insert batch.
  const scoped = { ...options, tenantId };
  if (options.query) return commitBatches(rows, scoped);
  return require("../db").withTransaction(client =>
    commitBatches(rows, { ...scoped, query: client.query.bind(client) }));
}

async function commitBatches(rows, options) {
  const { query, tenantId } = options;
  const validation = await validateRows(rows, options);
  const valid = validation.rows.filter(r => r.valid);
  const today = dhakaToday();
  let inserted = 0;
  const insertedUsernames = [];

  for (let start = 0; start < valid.length; start += BATCH_SIZE) {
    const batch = valid.slice(start, start + BATCH_SIZE);
    const values = [];
    const placeholders = batch.map((r, i) => {
      const base = i * INSERT_COLUMNS.length;
      values.push(
        tenantId, r.fullName, r.phone, r.connectionDate, r.username, r.password,
        r.packageDef.name, r.packageDef.profile, r.packageDef.price,
        r.nid || null, r.address || null, r.areaZone || null, r.remarks || null,
        r.expirationDate, "unpaid", "pending",
        r.expirationDate && r.expirationDate <= today ? "expired" : "active",
        r.email || null, r.phone, r.popId, null, null
      );
      return "(" + INSERT_COLUMNS.map((_, j) => `$${base + j + 1}`).join(",") + ",NOW(),NOW())";
    });
    const result = await query(
      `INSERT INTO customers (${INSERT_COLUMNS.join(",")}, created_at, updated_at)
       VALUES ${placeholders.join(",")}
       ON CONFLICT DO NOTHING
       RETURNING username`,
      values
    );
    const returned = result.rows || [];
    inserted += returned.length;
    for (const row of returned) insertedUsernames.push(row.username);
  }

  return {
    total: validation.total,
    validCount: validation.validCount,
    errorCount: validation.errorCount,
    inserted,
    skippedConflicts: valid.length - inserted,
    insertedUsernames,
    // Imported rows stay provisioning_status='pending' (unverified); router
    // provisioning happens through the existing Sync from Panel flow.
    routerSync: "pending_provisioning",
    rows: validation.rows
  };
}

function templateCsv() {
  const example = [
    "Example Customer", "01712345678", "example1234", "secret123",
    "Home 500", "", "2026-01-01", "2026-02-01", "", "Village, Upazila",
    "", "", "Imported customer"
  ];
  const cell = v => '"' + String(v).replace(/"/g, '""') + '"';
  return [TEMPLATE_HEADERS.map(cell).join(","), example.map(cell).join(",")].join("\r\n") + "\r\n";
}

module.exports = { validateRows, commitRows, templateCsv, normalizePhone, parseDate, BATCH_SIZE, MAX_ROWS, FIELDS };
