"use strict";

const TIME_ZONE = "Asia/Dhaka";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function dhakaDate(value = new Date()) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError("A valid Date is required to calculate a Dhaka billing date.");
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(value);
  const part = type => parts.find(item => item.type === type)?.value;
  return part("year") + "-" + part("month") + "-" + part("day");
}

function normalizeDate(value, now = new Date()) {
  if (value instanceof Date) return dhakaDate(value);
  if (value === null || value === undefined || String(value).trim() === "") return dhakaDate(now);
  const raw = String(value).trim();
  if (DATE_ONLY.test(raw)) return raw;
  // PostgreSQL drivers may return an expiry as a Date or ISO timestamp. Convert
  // instants to the ISP billing timezone before passing a date-only value onward.
  const timestamp = new Date(raw);
  if (!Number.isNaN(timestamp.getTime())) return dhakaDate(timestamp);
  return raw;
}

function parseDateOnly(value, label = "date") {
  const date = String(value ?? "").trim();
  if (!DATE_ONLY.test(date)) throw new TypeError("Invalid " + label + "; expected YYYY-MM-DD.");
  const [year, month, day] = date.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    throw new TypeError("Invalid " + label + "; expected a real calendar date.");
  }
  return { year, month, day };
}

function addCalendarMonths(value, months) {
  const { year, month, day } = parseDateOnly(value, "base date");
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString().slice(0, 10);
}

function calculateSameDateExpiry(durationMonths = 1, currentExpiryDate = null, now = new Date()) {
  const months = Number(durationMonths);
  if (!Number.isInteger(months) || months < 1 || months > 1200) {
    throw new RangeError("Billing duration must be an integer between 1 and 1200 months.");
  }
  const today = dhakaDate(now);
  const current = normalizeDate(currentExpiryDate, now);
  const baseDate = current && current > today ? (parseDateOnly(current, "current expiry") && current) : today;
  return addCalendarMonths(baseDate, months);
}

function cycleExpiry(currentExpiryDate, options = {}, now = new Date()) {
  const cycle = String(options.billing_cycle ?? options.billingCycle ?? 'monthly').trim().toLowerCase();
  if (cycle === 'monthly') return calculateSameDateExpiry(options.durationMonths ?? 1, currentExpiryDate, now);
  const days = cycle === '15_days' ? 15 : cycle === '30_days' ? 30 :
    cycle === 'custom_days' ? Number(options.custom_billing_days ?? options.billing_duration_days ?? options.billingDurationDays) : NaN;
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error("Custom billing duration must be between 1 and 3650 days.");
  const today = dhakaDate(now);
  const current = normalizeDate(currentExpiryDate, now);
  parseDateOnly(current > today ? current : today, 'current expiry');
  const base = new Date((current > today ? current : today) + 'T00:00:00Z');
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

async function calculateExpiry(options) {
  return cycleExpiry(options.currentExpiryDate, options, options.now);
}

const SLOW_ROUTER_TIMEOUTS = Object.freeze({operationTimeoutMs:30000,handshakeTimeoutMs:30000});

async function applyRouterRenewal(mikrotikService, username, { password, profile, comment, disabled = false, staticIp, onMutation = () => {} }) {
  const stages = { profile: false, staticIp: false, kick: false };
  let stage = "profile";
  try {
    await mikrotikService.updateSecret(username, { password, profile, comment, disabled }, SLOW_ROUTER_TIMEOUTS);
    stages.profile = true;
    onMutation();
    stage = "staticIp";
    if (staticIp === undefined) {
      const result = await require("../db").query("SELECT static_ip FROM customers WHERE LOWER(username)=LOWER($1) LIMIT 1", [username]);
      staticIp = result.rows[0]?.static_ip;
    }
    const ip = String(staticIp ?? "").trim();
    if (ip) await mikrotikService.setSecretRemoteAddress(username, ip);
    stages.staticIp = true;
    stage = "kick";
    await mikrotikService.kickActiveUser(username, SLOW_ROUTER_TIMEOUTS);
    stages.kick = true;
  } catch (error) {
    throw Object.assign(error, { stage, stages });
  }
  return { username, profile, comment, stages };
}

module.exports = {
  cycleExpiry,
  TIME_ZONE,
  dhakaDate,
  normalizeDate,
  calculateSameDateExpiry,
  calculateExpiry,
  applyRouterRenewal
};
