const db = require("../db");
const MAX_RETRIES = 5;
async function enqueue({ tenantId, channel, recipient, message, event, idempotencyKey }) {
  if (!tenantId) throw new Error("tenant_id required");
  const key = idempotencyKey || `${event}:${channel}:${recipient}:${Buffer.from(String(message)).toString("base64").slice(0, 40)}`;
  const r = await db.query(
    `INSERT INTO notification_delivery_outbox (tenant_id,channel,recipient,message,event_key,idempotency_key,next_retry_at)
     VALUES ($1,$2,$3,$4,$5,$6,NOW()+INTERVAL '1 minute')
     ON CONFLICT (tenant_id,idempotency_key) DO NOTHING RETURNING id`,
    [tenantId, channel, recipient, message, event, key]);
  return { queued: r.rowCount > 0, id: r.rows[0]?.id || null };
}
async function flush({ tenantId, send }) {
  const due = await db.query(
    `SELECT * FROM notification_delivery_outbox WHERE tenant_id=$1 AND status='pending' AND next_retry_at<=NOW() ORDER BY id LIMIT 50`, [tenantId]);
  let sent = 0;
  for (const row of due.rows) {
    const claim = await db.query(
      `UPDATE notification_delivery_outbox SET status='sending',updated_at=NOW() WHERE id=$1 AND tenant_id=$2 AND status='pending' RETURNING id`, [row.id, tenantId]);
    if (!claim.rowCount) continue;
    try {
      const res = await send(row);
      if (res && res.success === false) throw new Error(res.reason || res.error || "send failed");
      await db.query(`UPDATE notification_delivery_outbox SET status='sent',sent_at=NOW(),updated_at=NOW() WHERE id=$1 AND tenant_id=$2`, [row.id, tenantId]);
      sent++;
    } catch (e) {
      const retries = Number(row.retry_count) + 1;
      await db.query(
        `UPDATE notification_delivery_outbox SET status=$3,retry_count=$4,next_retry_at=NOW()+($5||' minutes')::interval,last_error=$6,updated_at=NOW() WHERE id=$1 AND tenant_id=$2`,
        [row.id, tenantId, retries >= MAX_RETRIES ? "failed" : "pending", retries, String(Math.min(60, 2 ** retries)), String(e.message || e).slice(0, 500)]);
    }
  }
  return { sent, checked: due.rows.length };
}
module.exports = { enqueue, flush, MAX_RETRIES };
