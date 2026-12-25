"use strict";

// Area #4 PR1: churn / retention / win-back analytics.
// All queries are explicitly tenant-scoped; the tables are also registered in
// tenantSqlScope so the SQL rewriter scopes any query that forgets.

const LEFT_REASONS = Object.freeze(["price", "service", "moved", "competitor", "other"]);
const STATUSES = Object.freeze(["active", "inactive", "left", "expired", "suspended", "deleted"]);

function normalizeLeftReason(value) {
  const reason = String(value || "").trim().toLowerCase();
  return LEFT_REASONS.includes(reason) ? reason : "";
}

// Returns an error message when a transition to `left` is not allowed, else null.
function validateLeftTransition(oldStatus, newStatus, reason) {
  if (String(newStatus || "").toLowerCase() !== "left") return null;
  if (String(oldStatus || "").toLowerCase() === "left") return null; // already left, reason kept
  if (!normalizeLeftReason(reason)) {
    return "Select a reason for marking this customer as Left (price, service, moved, competitor, or other).";
  }
  return null;
}

function dhakaDate(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(now);
}

// Append one status transition. No-op when the status did not change.
// customer_id intentionally has NO foreign key: history must survive the
// hard delete of the customer row (username is kept for that case).
async function recordStatusHistory(query, entry = {}) {
  const oldStatus = String(entry.oldStatus || "").trim().toLowerCase() || null;
  const newStatus = String(entry.newStatus || "").trim().toLowerCase();
  if (!newStatus || oldStatus === newStatus) return { recorded: false };
  const tenantId = Number(entry.tenantId) >= 1 ? Number(entry.tenantId) : 1;
  await query(
    `INSERT INTO customer_status_history
       (tenant_id, customer_id, username, old_status, new_status, reason, note, changed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      tenantId,
      entry.customerId == null ? null : Number(entry.customerId),
      entry.username ? String(entry.username).slice(0, 100) : null,
      oldStatus,
      newStatus,
      newStatus === "left" ? (normalizeLeftReason(entry.reason) || null) : (entry.reason ? String(entry.reason).slice(0, 40) : null),
      entry.note ? String(entry.note).slice(0, 500) : null,
      entry.changedBy ? String(entry.changedBy).slice(0, 120) : null
    ]
  );
  return { recorded: true };
}

// Fire-and-forget wrapper for request paths: history must never break billing.
function recordStatusHistorySafe(query, entry) {
  return Promise.resolve()
    .then(() => recordStatusHistory(query, entry))
    .catch((error) => {
      console.warn("[CHURN] status history write failed:", error.message);
      return { recorded: false, error: error.message };
    });
}

// One aggregate snapshot row set per tenant per Dhaka day. Idempotent:
// re-running the same day refreshes counts instead of duplicating.
async function snapshotForTenant(query, tenantId, snapshotDate) {
  const date = snapshotDate || dhakaDate();
  const result = await query(
    `INSERT INTO customer_status_daily
       (tenant_id, snapshot_date, status, package_id, package_name, pop_id, reseller_id, customer_count)
     SELECT c.tenant_id, $2::date, LOWER(COALESCE(c.status,'active')),
            p.id, c.package_name, c.pop_id, pop.reseller_id, COUNT(*)::int
       FROM customers c
       LEFT JOIN packages p ON LOWER(p.plan_name) = LOWER(c.package_name) AND p.tenant_id = c.tenant_id
       LEFT JOIN pops pop ON pop.id = c.pop_id AND pop.tenant_id = c.tenant_id
      WHERE c.tenant_id = $1
      GROUP BY c.tenant_id, LOWER(COALESCE(c.status,'active')), p.id, c.package_name, c.pop_id, pop.reseller_id
     ON CONFLICT (tenant_id, snapshot_date, status, COALESCE(package_id,0), COALESCE(pop_id,0), COALESCE(reseller_id,0))
     DO UPDATE SET customer_count = EXCLUDED.customer_count, package_name = EXCLUDED.package_name`,
    [tenantId, date]
  );
  return { tenantId, snapshotDate: date, rows: result.rowCount || 0 };
}

function pct(part, whole) {
  const w = Number(whole || 0);
  if (!w) return 0;
  return Math.round((Number(part || 0) / w) * 10000) / 100;
}

// Explainable at-risk scoring: overdue days + usage drop + recent open tickets.
function scoreAtRisk(row = {}) {
  const reasons = [];
  let score = 0;
  const overdue = Number(row.days_overdue || 0);
  if (overdue >= 30) { score += 40; reasons.push(`overdue ${overdue}d`); }
  else if (overdue >= 7) { score += 25; reasons.push(`overdue ${overdue}d`); }
  else if (overdue > 0) { score += 10; reasons.push(`overdue ${overdue}d`); }
  const recent = Number(row.usage_recent_bytes || 0);
  const prior = Number(row.usage_prior_bytes || 0);
  if (prior > 0 && recent < prior * 0.4) { score += 30; reasons.push("usage drop >60% (7d vs prior 7d)"); }
  else if (prior > 0 && recent < prior * 0.7) { score += 15; reasons.push("usage drop >30% (7d vs prior 7d)"); }
  const tickets = Number(row.open_tickets_30d || 0);
  if (tickets >= 2) { score += 20; reasons.push(`${tickets} open tickets (30d)`); }
  else if (tickets === 1) { score += 10; reasons.push("1 open ticket (30d)"); }
  if (String(row.status || "").toLowerCase() === "expired") { score += 10; reasons.push("expired"); }
  return { score, reasons };
}

async function getGrowthChurn(query, tenantId, options = {}) {
  const months = Math.min(12, Math.max(1, Number(options.months) || 6));
  const [monthly, byPop, byPackage, byReseller, byReason, cohort, ltv, atRisk, winback, totals] = await Promise.all([
    query(
      `WITH months AS (
         SELECT date_trunc('month', (NOW() AT TIME ZONE 'Asia/Dhaka')::date)
                - (n || ' months')::interval AS month_start
           FROM generate_series(0, $2::int - 1) AS n
       )
       SELECT to_char(m.month_start, 'YYYY-MM') AS month,
              (SELECT COUNT(*)::int FROM customers c
                WHERE c.tenant_id = $1
                  AND c.connection_date >= m.month_start::date
                  AND c.connection_date < (m.month_start + INTERVAL '1 month')::date) AS new_customers,
              (SELECT COUNT(*)::int FROM customer_status_history h
                WHERE h.tenant_id = $1 AND h.new_status = 'left'
                  AND h.created_at >= (m.month_start::timestamp AT TIME ZONE 'Asia/Dhaka')
                  AND h.created_at < ((m.month_start + INTERVAL '1 month')::timestamp AT TIME ZONE 'Asia/Dhaka')) AS left_customers,
              (SELECT COALESCE(SUM(s.customer_count),0)::int FROM customer_status_daily s
                WHERE s.tenant_id = $1 AND s.status = 'active'
                  AND s.snapshot_date = (
                    SELECT MAX(s2.snapshot_date) FROM customer_status_daily s2
                     WHERE s2.tenant_id = $1 AND s2.snapshot_date < m.month_start::date)) AS active_at_start
         FROM months m ORDER BY m.month_start ASC`,
      [tenantId, months]
    ),
    query(
      `SELECT COALESCE(pop.name, 'Direct / unassigned') AS label, COUNT(*)::int AS left_count
         FROM customer_status_history h
         LEFT JOIN customers c ON c.id = h.customer_id AND c.tenant_id = h.tenant_id
         LEFT JOIN pops pop ON pop.id = c.pop_id AND pop.tenant_id = h.tenant_id
        WHERE h.tenant_id = $1 AND h.new_status = 'left'
          AND h.created_at >= NOW() - INTERVAL '90 days'
        GROUP BY COALESCE(pop.name, 'Direct / unassigned')
        ORDER BY left_count DESC LIMIT 20`,
      [tenantId]
    ),
    query(
      `SELECT COALESCE(c.package_name, 'Unknown') AS label, COUNT(*)::int AS left_count
         FROM customer_status_history h
         LEFT JOIN customers c ON c.id = h.customer_id AND c.tenant_id = h.tenant_id
        WHERE h.tenant_id = $1 AND h.new_status = 'left'
          AND h.created_at >= NOW() - INTERVAL '90 days'
        GROUP BY COALESCE(c.package_name, 'Unknown')
        ORDER BY left_count DESC LIMIT 20`,
      [tenantId]
    ),
    query(
      `SELECT COALESCE(r.name, r.username, 'Direct') AS label, COUNT(*)::int AS left_count
         FROM customer_status_history h
         LEFT JOIN customers c ON c.id = h.customer_id AND c.tenant_id = h.tenant_id
         LEFT JOIN pops pop ON pop.id = c.pop_id AND pop.tenant_id = h.tenant_id
         LEFT JOIN resellers r ON r.id = pop.reseller_id AND r.tenant_id = h.tenant_id AND r.deleted_at IS NULL
        WHERE h.tenant_id = $1 AND h.new_status = 'left'
          AND h.created_at >= NOW() - INTERVAL '90 days'
        GROUP BY COALESCE(r.name, r.username, 'Direct')
        ORDER BY left_count DESC LIMIT 20`,
      [tenantId]
    ),
    query(
      `SELECT COALESCE(reason, 'unknown') AS label, COUNT(*)::int AS left_count
         FROM customer_status_history
        WHERE tenant_id = $1 AND new_status = 'left'
          AND created_at >= NOW() - INTERVAL '90 days'
        GROUP BY COALESCE(reason, 'unknown')
        ORDER BY left_count DESC`,
      [tenantId]
    ),
    query(
      `SELECT to_char(date_trunc('month', connection_date), 'YYYY-MM') AS cohort_month,
              COUNT(*)::int AS joined,
              COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'active')) <> 'left')::int AS retained,
              COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'active')) = 'active')::int AS still_active
         FROM customers
        WHERE tenant_id = $1
          AND connection_date >= (date_trunc('month', (NOW() AT TIME ZONE 'Asia/Dhaka')::date)
                                   - (($2::int - 1) || ' months')::interval)::date
        GROUP BY date_trunc('month', connection_date)
        ORDER BY cohort_month ASC`,
      [tenantId, months]
    ),
    query(
      `SELECT
         COALESCE(AVG(monthly_bill) FILTER (WHERE LOWER(COALESCE(status,'active')) = 'active'), 0)::numeric(12,2) AS arpu,
         COALESCE(AVG(GREATEST(0, (COALESCE(left_at::date, (NOW() AT TIME ZONE 'Asia/Dhaka')::date) - connection_date)) / 30.44)
                  FILTER (WHERE connection_date IS NOT NULL), 0)::numeric(10,2) AS avg_lifetime_months,
         COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'active')) = 'active')::int AS active_customers,
         COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'active')) = 'left')::int AS left_customers
       FROM customers WHERE tenant_id = $1`,
      [tenantId]
    ),
    query(
      `SELECT c.id, c.full_name, c.username, c.phone, c.whatsapp_phone, c.package_name, c.status,
              c.expiration_date,
              GREATEST(0, (NOW() AT TIME ZONE 'Asia/Dhaka')::date - COALESCE(c.expiration_date, (NOW() AT TIME ZONE 'Asia/Dhaka')::date))::int AS days_overdue,
              COALESCE(u.recent_bytes, 0)::bigint AS usage_recent_bytes,
              COALESCE(u.prior_bytes, 0)::bigint AS usage_prior_bytes,
              COALESCE(t.open_tickets, 0)::int AS open_tickets_30d
         FROM customers c
         LEFT JOIN (
           SELECT customer_id,
                  SUM(download_bytes + upload_bytes) FILTER (
                    WHERE usage_date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date - 7) AS recent_bytes,
                  SUM(download_bytes + upload_bytes) FILTER (
                    WHERE usage_date <= (NOW() AT TIME ZONE 'Asia/Dhaka')::date - 7
                      AND usage_date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date - 14) AS prior_bytes
             FROM customer_usage_daily
            WHERE tenant_id = $1 AND usage_date > (NOW() AT TIME ZONE 'Asia/Dhaka')::date - 14
            GROUP BY customer_id
         ) u ON u.customer_id = c.id
         LEFT JOIN (
           SELECT customer_id, COUNT(*)::int AS open_tickets
             FROM support_tickets
            WHERE tenant_id = $1 AND status IN ('open','in_progress')
              AND created_at >= NOW() - INTERVAL '30 days'
              AND customer_id IS NOT NULL
            GROUP BY customer_id
         ) t ON t.customer_id = c.id
        WHERE c.tenant_id = $1
          AND LOWER(COALESCE(c.status,'active')) IN ('active','expired')
          AND (
            c.expiration_date <= (NOW() AT TIME ZONE 'Asia/Dhaka')::date
            OR COALESCE(t.open_tickets, 0) > 0
            OR (COALESCE(u.prior_bytes,0) > 0 AND COALESCE(u.recent_bytes,0) < u.prior_bytes * 0.7)
          )
        ORDER BY CASE
                   WHEN COALESCE(u.prior_bytes,0) > 0 AND COALESCE(u.recent_bytes,0) < u.prior_bytes * 0.4 THEN 0
                   WHEN COALESCE(t.open_tickets, 0) > 0 THEN 1
                   ELSE 2
                 END ASC,
                 c.expiration_date ASC NULLS LAST,
                 c.id ASC
        LIMIT 300`,
      [tenantId]
    ),
    query(
      `SELECT COUNT(*)::int AS messaged,
              COUNT(*) FILTER (WHERE reactivated_at IS NOT NULL)::int AS reactivated
         FROM broadcast_recipients
        WHERE tenant_id = $1 AND customer_id IS NOT NULL
          AND created_at >= NOW() - INTERVAL '90 days'`,
      [tenantId]
    ),
    query(
      `SELECT COUNT(*) FILTER (WHERE LOWER(COALESCE(status,'active')) = 'active')::int AS active_customers,
              COUNT(*)::int AS total_customers
         FROM customers WHERE tenant_id = $1`,
      [tenantId]
    )
  ]);

  const activeNow = Number(totals.rows?.[0]?.active_customers || 0);
  const monthlyRows = (monthly.rows || []).map((row) => {
    const left = Number(row.left_customers || 0);
    const joined = Number(row.new_customers || 0);
    // Denominator: snapshot active at month start when available, else an
    // approximation from today's active base (labelled in the UI).
    const startActive = Number(row.active_at_start || 0) || Math.max(activeNow, left);
    const safeDenom = left > startActive ? Math.max(startActive + joined, left) : startActive;
    return {
      month: row.month,
      newCustomers: joined,
      leftCustomers: left,
      netAdds: joined - left,
      activeAtStart: startActive,
      churnPercent: Math.min(100, pct(left, safeDenom)),
      denominatorSource: Number(row.active_at_start || 0) ? "snapshot" : "approx"
    };
  });
  const ltvRow = ltv.rows?.[0] || {};
  const arpu = Number(ltvRow.arpu || 0);
  const avgLifetimeMonths = Number(ltvRow.avg_lifetime_months || 0);
  const atRiskRows = (atRisk.rows || [])
    .map((row) => ({ ...row, ...scoreAtRisk(row) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 50);
  const messaged = Number(winback.rows?.[0]?.messaged || 0);
  const reactivated = Number(winback.rows?.[0]?.reactivated || 0);

  return {
    months: monthlyRows,
    currentMonth: monthlyRows[monthlyRows.length - 1] || null,
    breakdown90d: {
      byPop: byPop.rows || [],
      byPackage: byPackage.rows || [],
      byReseller: byReseller.rows || [],
      byReason: byReason.rows || []
    },
    cohort: (cohort.rows || []).map((row) => ({
      ...row,
      retentionPercent: pct(row.retained, row.joined),
      activePercent: pct(row.still_active, row.joined)
    })),
    ltv: {
      arpu,
      avgLifetimeMonths,
      estimatedLtv: Math.round(arpu * avgLifetimeMonths * 100) / 100,
      activeCustomers: Number(ltvRow.active_customers || 0),
      leftCustomers: Number(ltvRow.left_customers || 0)
    },
    atRisk: atRiskRows,
    winback90d: { messaged, reactivated, reactivationPercent: pct(reactivated, messaged) }
  };
}

module.exports = {
  LEFT_REASONS,
  STATUSES,
  normalizeLeftReason,
  validateLeftTransition,
  dhakaDate,
  recordStatusHistory,
  recordStatusHistorySafe,
  snapshotForTenant,
  scoreAtRisk,
  getGrowthChurn,
  pct
};
