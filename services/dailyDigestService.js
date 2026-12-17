"use strict";

const CHANNELS = new Set(["whatsapp", "email", "both"]);
const SECTION_KEYS = ["collection", "expiriesDue", "offlineOnus", "lowStock"];
const DEFAULT_SECTIONS = { collection: true, expiriesDue: true, offlineOnus: true, lowStock: true };

function validateSubscription(input = {}) {
  const channel = String(input.channel || "both").toLowerCase();
  if (!CHANNELS.has(channel)) throw Object.assign(new Error("Channel must be whatsapp, email or both."), { statusCode: 400 });
  const sendTime = String(input.sendTime || input.send_time || "08:00").slice(0, 5);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(sendTime)) throw Object.assign(new Error("Send time must be HH:MM (24h, Asia/Dhaka)."), { statusCode: 400 });
  const rawSections = input.sections && typeof input.sections === "object" ? input.sections : {};
  const sections = {};
  for (const key of SECTION_KEYS) sections[key] = rawSections[key] === undefined ? DEFAULT_SECTIONS[key] : Boolean(rawSections[key]);
  const whatsappNumber = String(input.whatsappNumber || input.whatsapp_number || "").replace(/[^\d+]/g, "").slice(0, 20) || null;
  if ((channel === "whatsapp" || channel === "both") && input.enabled && (!whatsappNumber || whatsappNumber.replace(/\D/g, "").length < 10)) {
    throw Object.assign(new Error("Enter a valid WhatsApp number."), { statusCode: 400 });
  }
  const email = String(input.email || "").trim().slice(0, 254) || null;
  // Only validate/require a destination the selected channel actually uses:
  // a hidden field must never block saving, and "both" needs both addresses.
  if ((channel === "email" || channel === "both") && email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw Object.assign(new Error("Enter a valid email address."), { statusCode: 400 });
  if ((channel === "email" || channel === "both") && input.enabled && !email) throw Object.assign(new Error("Enter a valid email address."), { statusCode: 400 });
  const language = String(input.language || "bn").toLowerCase() === "en" ? "en" : "bn";
  return { channel, sendTime, sections, whatsappNumber, email, language, enabled: Boolean(input.enabled) };
}

// Current wall-clock parts in Asia/Dhaka regardless of server timezone.
function dhakaParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t)?.value || "";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${hour}:${get("minute")}` };
}

// Due when enabled, Dhaka time reached send_time, not already sent today.
function isDue(subscription, now = new Date()) {
  if (!subscription || !subscription.enabled) return false;
  const { date, time } = dhakaParts(now);
  const lastSent = subscription.last_sent_date
    ? String(subscription.last_sent_date instanceof Date ? subscription.last_sent_date.toISOString() : subscription.last_sent_date).slice(0, 10)
    : null;
  if (lastSent === date) return false;
  return time >= String(subscription.send_time || "08:00").slice(0, 5);
}

const money = (v) => `৳${Number(v || 0).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

function buildDigestMessage(stats = {}, sections = DEFAULT_SECTIONS, language = "bn", brandName = "") {
  const bn = language !== "en";
  const lines = [bn ? `📊 দৈনিক রিপোর্ট${brandName ? ` — ${brandName}` : ""}` : `📊 Daily Report${brandName ? ` — ${brandName}` : ""}`];
  if (sections.collection) lines.push(bn
    ? `গতকালের কালেকশন: ${money(stats.yesterdayCollection)} (${Number(stats.yesterdayPayments || 0)}টি পেমেন্ট)`
    : `Yesterday's collection: ${money(stats.yesterdayCollection)} (${Number(stats.yesterdayPayments || 0)} payments)`);
  if (sections.expiriesDue) lines.push(bn
    ? `আজ মেয়াদ শেষ/বকেয়া: ${Number(stats.expiringToday || 0)} জন, বকেয়া ${money(stats.dueAmount)} (${Number(stats.dueCount || 0)} জন)`
    : `Expiring today: ${Number(stats.expiringToday || 0)}, due ${money(stats.dueAmount)} (${Number(stats.dueCount || 0)} customers)`);
  if (sections.offlineOnus) lines.push(bn
    ? stats.offlineOnus==null?'অফলাইন ONU: তথ্য পাওয়া যায়নি':`অফলাইন ONU: ${Number(stats.offlineOnus || 0)}টি`
    : stats.offlineOnus==null?'Offline ONUs: data unavailable':`Offline ONUs: ${Number(stats.offlineOnus || 0)}`);
  if (sections.lowStock) lines.push(bn
    ? `কম স্টক: ${stats.lowStock==null?'—':Number(stats.lowStock || 0)}টি আইটেম`
    : `Low stock: ${stats.lowStock==null?'—':Number(stats.lowStock || 0)} items`);
  return lines.join("\n");
}

// One indexed aggregate query per section group; explicit tenant_id on every
// table (tenantSqlScope rewriting also applies under runWithTenant).
async function collectDigestStats(query, tenantId) {
  const [collection, customers, onus, stock] = await Promise.all([
    query(
      `SELECT COALESCE(SUM(amount),0)::numeric(14,2) total, COUNT(*)::int count
         FROM transactions
        WHERE tenant_id=$1 AND status IN ('processed','PAID')
          AND created_at >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::date - INTERVAL '1 day') AT TIME ZONE 'Asia/Dhaka'
          AND created_at < ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::date) AT TIME ZONE 'Asia/Dhaka'`,
      [tenantId]
    ),
    query(
      `SELECT COUNT(*) FILTER (WHERE expiration_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::date)::int expiring_today,
              COUNT(*) FILTER (WHERE expiration_date < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::date
                                  OR LOWER(COALESCE(billing_status,'')) IN ('overdue','expired','unpaid'))::int due_count,
              COALESCE(SUM(GREATEST(0, CEIL(GREATEST(1,((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::date-COALESCE(expiration_date,(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::date))::numeric)/30)*COALESCE(monthly_bill,0) - COALESCE((SELECT SUM(t.amount) FROM transactions t WHERE t.tenant_id=customers.tenant_id AND LOWER(t.matched_username)=LOWER(customers.username) AND t.status IN ('processed','PAID') AND customers.expiration_date IS NOT NULL AND t.created_at>=customers.expiration_date::timestamp),0))) FILTER (WHERE expiration_date < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Dhaka')::date
                                  OR LOWER(COALESCE(billing_status,'')) IN ('overdue','expired','unpaid')),0)::numeric(14,2) due_amount
         FROM customers
        WHERE tenant_id=$1 AND status NOT IN ('left','inactive')`,
      [tenantId]
    ),
    query(
      `SELECT COUNT(DISTINCT onu_id)::int offline FROM olt_onu_inventory
        WHERE tenant_id=$1 AND status IN ('offline','los','power_off')`,
      [tenantId]
    ).catch(() => ({ rows: [{ offline: null }] })),
    query(
      `SELECT COUNT(*)::int low FROM inventory_items
        WHERE tenant_id=$1 AND quantity_in_stock <= low_stock_threshold`,
      [tenantId]
    ).catch(() => ({ rows: [{ low: null }] }))
  ]);
  return {
    yesterdayCollection: Number(collection.rows[0]?.total || 0),
    yesterdayPayments: Number(collection.rows[0]?.count || 0),
    expiringToday: Number(customers.rows[0]?.expiring_today || 0),
    dueCount: Number(customers.rows[0]?.due_count || 0),
    dueAmount: Number(customers.rows[0]?.due_amount || 0),
    offlineOnus: onus.rows[0]?.offline==null?null:Number(onus.rows[0].offline),
    lowStock: stock.rows[0]?.low==null?null:Number(stock.rows[0].low)
  };
}

// Preview only: builds bn+en messages from real stats, sends nothing.
function buildDigestPreview(stats = {}, sections = DEFAULT_SECTIONS, language = "bn") {
  const merged = { ...DEFAULT_SECTIONS, ...(sections || {}) };
  const lang = language === "en" ? "en" : "bn";
  const messages = {
    bn: buildDigestMessage(stats, merged, "bn"),
    en: buildDigestMessage(stats, merged, "en")
  };
  return { language: lang, sections: merged, stats, message: messages[lang], messages, sent: false };
}

module.exports = { CHANNELS, SECTION_KEYS, DEFAULT_SECTIONS, validateSubscription, dhakaParts, isDue, buildDigestMessage, buildDigestPreview, collectDigestStats };
