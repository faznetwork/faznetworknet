"use strict";

const db = require("../db");
const appSettings = require("./appSettings");

const DISPATCH_STATUSES = new Set(["pending", "assigned", "on_the_way", "completed"]);

function clean(v, max = 500) {
  return String(v ?? "").trim().slice(0, max);
}

function requireTenant(tenantId){const id=Number(tenantId);if(!Number.isSafeInteger(id)||id<1)throw Object.assign(new Error('Tenant context required.'),{statusCode:403,code:'TENANT_CONTEXT_REQUIRED'});return id;}
async function listTechnicians({ query = db.query.bind(db), tenantId } = {}) { tenantId=requireTenant(tenantId);
  const empRes = await query(
    "SELECT id, full_name AS name, phone, designation FROM hr_employees WHERE tenant_id=$1 AND LOWER(COALESCE(status,'active'))='active' AND (is_technician=TRUE OR designation ILIKE '%technician%') ORDER BY full_name ASC",
    [tenantId]).catch(() => ({ rows: [] }));
  return (empRes.rows || []).filter((e) => clean(e.name, 160)).map((e) => ({
    userId: null, employeeId: e.id, name: clean(e.name, 160),
    role: e.designation || "Technician", phone: e.phone || "", source: "hr_employees" }));
}

async function notifyCustomerDispatch({ phone, customerName, kind, ticketLabel, technicianName, dispatchStatus, completionNote }, deps = {}) {
  const cleanPhone = String(phone || "").trim();
  if (!cleanPhone) return { skipped: true, reason: "no_phone" };
  const settings = deps.settings || await appSettings.getAllSettings().catch(() => ({}));
  const company = require("./tenantBrand").fallbackCompanyName(settings.company_name);
  const label = kind === "connection" ? "New Connection Request" : `Support Ticket (${ticketLabel || "Service"})`;
  const tech = technicianName || "our field technician";

  let message = "";
  if (dispatchStatus === "assigned") {
    message = `Hello ${customerName || "Valued Customer"}, ${tech} has been assigned to your ${label} at ${company}. They will contact you shortly.`;
  } else if (dispatchStatus === "on_the_way") {
    message = `Hello ${customerName || "Valued Customer"}, technician ${tech} is on the way for your ${label} (${company}).`;
  } else if (dispatchStatus === "completed") {
    message = `Hello ${customerName || "Valued Customer"}, your ${label} at ${company} has been marked Completed by ${tech}.${completionNote ? " Note: " + completionNote : ""} Thank you!`;
  } else {
    return { skipped: true, reason: "no_notification_for_status" };
  }

  const whatsappService = deps.whatsappService || require("./whatsappService");
  const smsService = deps.smsService || require("./smsService");
  const result = { whatsapp: false, sms: false };

  try {
    const waRes = await whatsappService.sendMessage({ to: cleanPhone, message, event: `dispatch_${dispatchStatus}`, userType: "pppoe" });
    if (waRes && waRes.success !== false) result.whatsapp = true;
  } catch (_) {}

  if (!result.whatsapp) {
    try {
      const smsRes = await smsService.sendSms({ to: cleanPhone, message, event: `dispatch_${dispatchStatus}`, userType: "pppoe" });
      if (smsRes && !smsRes.skipped) result.sms = true;
    } catch (_) {}
  }
  return result;
}

async function updateDispatch({
  table,
  id,
  assignedToUserId = undefined,
  assignedStaffName = undefined,
  dispatchStatus = undefined,
  completionNote = undefined,
  query = db.query.bind(db),
  notify = notifyCustomerDispatch,
  tenantId
} = {}) { tenantId=requireTenant(tenantId);
  if (table !== "connection_requests" && table !== "support_tickets") {
    throw Object.assign(new Error("Unsupported dispatch target table."), { statusCode: 400 });
  }
  const rowId = Number(id);
  if (!Number.isSafeInteger(rowId) || rowId < 1) {
    throw Object.assign(new Error("Invalid record ID."), { statusCode: 400 });
  }

  let status = dispatchStatus ? String(dispatchStatus).trim().toLowerCase() : null;
  if (status && !DISPATCH_STATUSES.has(status)) {
    throw Object.assign(new Error("Invalid dispatch status."), { statusCode: 400 });
  }

  let techUserId = assignedToUserId !== undefined && assignedToUserId !== "" && assignedToUserId !== null
    ? Number(assignedToUserId)
    : null;
  let techName = assignedStaffName !== undefined ? clean(assignedStaffName, 160) : null;

  if (techUserId && Number.isSafeInteger(techUserId) && techUserId > 0) {
    const uRes = await query("SELECT id, username, email FROM admin_users WHERE id=$1 AND tenant_id=$2 LIMIT 1", [techUserId, tenantId]);
    if (uRes.rows?.[0]) {
      techName = techName || uRes.rows[0].username || uRes.rows[0].email;
    } else {
      techUserId = null;
    }
  } else {
    techUserId = null;
  }

  if (!status && (techUserId || techName)) {
    status = "assigned";
  }
  if (!status) {
    status = "pending";
  }

  const note = completionNote !== undefined ? clean(completionNote, 1000) || null : null;

  const prev=(await query('SELECT status, dispatch_status FROM '+table+' WHERE id=$1 AND tenant_id=$2 LIMIT 1',[rowId,tenantId])).rows?.[0];
  if(!prev) throw Object.assign(new Error("Record not found."),{statusCode:404});
  if(prev.status==='closed' && status==='completed') throw Object.assign(new Error("Closed ticket cannot be completed."),{statusCode:409});
  const explicitUnassign = assignedToUserId===null || assignedToUserId==='';
  const sql = table === "connection_requests"
    ? `UPDATE connection_requests
          SET assigned_to_user_id = CASE WHEN $7 THEN NULL ELSE COALESCE($2, assigned_to_user_id) END,
              assigned_staff_name = CASE WHEN $7 THEN NULL ELSE COALESCE($3, assigned_staff_name) END,
              dispatch_status = $4::varchar,
              assigned_at = CASE WHEN $4::varchar IN ('assigned','on_the_way','completed') THEN COALESCE(assigned_at, NOW()) ELSE assigned_at END,
              completed_at = CASE WHEN $4::varchar = 'completed' THEN COALESCE(completed_at, NOW()) ELSE NULL END,
              completion_note = COALESCE($5, completion_note),
              status = CASE WHEN $4::varchar = 'completed' THEN 'installed' WHEN $4::varchar IN ('assigned','on_the_way') AND status = 'pending' THEN 'contacted' ELSE status END,
              updated_at = NOW()
        WHERE id = $1 AND tenant_id = $6
        RETURNING *`
    : `UPDATE support_tickets
          SET assigned_to_user_id = CASE WHEN $7 THEN NULL ELSE COALESCE($2, assigned_to_user_id) END,
              assigned_staff_name = CASE WHEN $7 THEN NULL ELSE COALESCE($3, assigned_staff_name) END,
              dispatch_status = $4::varchar,
              assigned_at = CASE WHEN $4::varchar IN ('assigned','on_the_way','completed') THEN COALESCE(assigned_at, NOW()) ELSE assigned_at END,
              completed_at = CASE WHEN $4::varchar = 'completed' THEN COALESCE(completed_at, NOW()) ELSE NULL END,
              completion_note = COALESCE($5, completion_note),
              status = CASE WHEN $4::varchar = 'completed' THEN 'resolved' WHEN $4::varchar IN ('assigned','on_the_way') AND status = 'open' THEN 'in_progress' ELSE status END,
              updated_at = NOW()
        WHERE id = $1 AND tenant_id = $6
        RETURNING *`;

  const updated = await query(sql, [rowId, techUserId, techName, status, note, tenantId, explicitUnassign]);
  const row = updated.rows?.[0];
  if (!row) throw Object.assign(new Error("Record not found."), { statusCode: 404 });

  // Resolve customer phone for non-blocking notification
  let customerPhone = row.phone || null;
  let customerName = row.name || row.customer_name || null;
  if (!customerPhone && row.customer_id) {
    try {
      const cRes = await query("SELECT full_name, phone FROM customers WHERE id=$1 AND tenant_id=$2 LIMIT 1", [row.customer_id, tenantId]);
      if (cRes.rows?.[0]) {
        customerPhone = cRes.rows[0].phone;
        customerName = customerName || cRes.rows[0].full_name;
      }
    } catch (_) {}
  }

  if (customerPhone && prev.dispatch_status!==status && ["assigned", "on_the_way", "completed"].includes(status) && typeof notify === "function") {
    void Promise.resolve(notify({
      phone: customerPhone,
      customerName,
      kind: table === "connection_requests" ? "connection" : "ticket",
      ticketLabel: row.subject || `#${row.id}`,
      technicianName: row.assigned_staff_name || techName,
      dispatchStatus: status,
      completionNote: row.completion_note || note
    })).catch(() => {});
  }

  return row;
}

module.exports = {
  DISPATCH_STATUSES,
  listTechnicians,
  updateDispatch,
  notifyCustomerDispatch
};
