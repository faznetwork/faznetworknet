"use strict";

const db = require("../db");
const mikrotikService = require("../services/mikrotikService");
const { normalizeProfileValidity, parseStoredValidity, buildHotspotOnLoginScript } = require("../services/hotspotProfileConfig");

const LEGACY_HOTSPOT_HOOK = /FAZ\|(?:EXP|PROFILE|INIT)=|FIRST_LOGIN=/i;
const MANAGED_HOTSPOT_HOOK = /FAZ_HOTSPOT_(?:EXPIRY_V[23]|SESSION_BINDING_V[45])/i;
const CUSTOM_HOOK_MARKER = "FAZ_CUSTOM_ON_LOGIN_HOOK_START";

function parseMetadata(value) {
  try {
    const parsed = JSON.parse(String(value || "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function customHookFrom(oldLogin) {
  const script = String(oldLogin || "").trim();
  const markerAt = script.indexOf(CUSTOM_HOOK_MARKER);
  if (markerAt >= 0) {
    const markerEnd = script.indexOf(";", markerAt);
    return markerEnd >= 0 ? script.slice(markerEnd + 1).trim() : "";
  }
  if (!script || LEGACY_HOTSPOT_HOOK.test(script) || MANAGED_HOTSPOT_HOOK.test(script)) return "";
  return script;
}

function validityForProfile(profile, metadata) {
  if (metadata && metadata.validityValue !== undefined && metadata.validityValue !== null &&
      String(metadata.validityValue).trim() !== "" && metadata.validityUnit) {
    try {
      return normalizeProfileValidity(metadata.validityValue, metadata.validityUnit);
    } catch (_) {}
  }

  const oldLogin = String(profile?.raw?.["on-login"] || "");
  const legacyValidity = oldLogin.match(/VALIDITY\s*=\s*(\d+(?:\.\d+)?)\s*(m|min|minutes?|h|hr|hours?|d|days?|gb)\b/i);
  if (legacyValidity) {
    const unit = legacyValidity[2].toLowerCase().startsWith("g") ? "gb"
      : legacyValidity[2].toLowerCase().startsWith("m") ? "minutes"
      : legacyValidity[2].toLowerCase().startsWith("h") ? "hours" : "days";
    try {
      return normalizeProfileValidity(Number(legacyValidity[1]), unit);
    } catch (_) {}
  }

  const bytes = Number(metadata?.limitBytesTotal || 0);
  if (Number.isSafeInteger(bytes) && bytes > 0 && bytes % 1073741824 === 0) {
    try { return normalizeProfileValidity(bytes / 1073741824, "gb"); } catch (_) {}
  }

  return parseStoredValidity(profile);
}

/**
 * Idempotently normalize FAZ-managed / package-configured Hotspot User Profiles.
 * This only writes each profile's on-login field; it does not alter rate limits,
 * session timeouts, shared-user counts, user passwords, or RouterOS server login-by.
 */
async function syncHotspotProfileScriptsForTenant(deps = {}) {
  const database = deps.db || db;
  const router = deps.mikrotikService || await mikrotikService.getMikroTikService(deps.routerId);
  const logger = deps.logger || console;
  const timeouts = deps.timeouts;
  const settings = await database.query("SELECT value FROM app_settings WHERE key='hotspot_profile_metadata' LIMIT 1");
  const metadata = parseMetadata(settings.rows?.[0]?.value);
  const profiles = await router.getHotspotProfiles(timeouts);
  const expected = new Map();
  let checked = 0, updated = 0, skipped = 0, unchanged = 0, ineligible = 0, failed = 0;

  for (const profile of profiles || []) {
    const name = String(profile?.name || "").trim();
    if (!name) { skipped++; ineligible++; continue; }
    const oldLogin = String(profile?.raw?.["on-login"] || "");
    if (typeof router.ensureHotspotUserProfileMacCookie === "function") {
      try { await router.ensureHotspotUserProfileMacCookie(name, timeouts); }
      catch (error) { failed++; logger.warn("[HOTSPOT USER PROFILE COOKIE SYNC] Could not normalize " + name + ": " + (error?.message || error)); }
    }
    const configured = metadata[name] && typeof metadata[name] === "object";
    const legacy = LEGACY_HOTSPOT_HOOK.test(oldLogin);
    const alreadyManaged = MANAGED_HOTSPOT_HOOK.test(oldLogin);
    const storedTimeout = String(profile?.sessionTimeout || profile?.["session-timeout"] || "").trim().toLowerCase();
    const hasKnownTimeValidity = Boolean(storedTimeout && storedTimeout !== "none" && /^(?:\d+\s*[wdhm]\s*)+$/i.test(storedTimeout));
    // Sync every package-managed/legacy profile and every manual profile with a
    // concrete time validity. Preserve unconfigured hooks when validity is unknown.
    if (!configured && !legacy && !alreadyManaged && !hasKnownTimeValidity) { skipped++; ineligible++; continue; }

    checked++;
    try {
      const validity = validityForProfile(profile, configured ? metadata[name] : {});
      const onLogin = buildHotspotOnLoginScript({
        name,
        sharedUsers: Number(profile.sharedUsers) || 1,
        validityValue: validity.value,
        validityUnit: validity.unit
      });
      const customHook = customHookFrom(oldLogin);
      const nextScript = onLogin + (customHook
        ? '; :local fazCustomHookMarker "' + CUSTOM_HOOK_MARKER + '"; ' + customHook
        : "");
      expected.set(name, nextScript);
      if (nextScript === oldLogin) { skipped++; unchanged++; continue; }
      const patch = { name, onLogin: nextScript };
      // The router adapter defaults omitted shared-users to one.
      if (profile.sharedUsers && String(profile.sharedUsers) !== "1") patch.sharedUsers = profile.sharedUsers;
      await router.updateHotspotProfile(patch, timeouts);
      updated++;
    } catch (error) {
      failed++;
      logger.warn("[HOTSPOT PROFILE SYNC] Could not normalize " + name + ": " + (error?.message || error));
    }
  }

  // A Hotspot Server Profile is separate from the User Profile above.
  // Normalize auth only on profiles referenced by enabled Hotspot servers.
  const authResult = { checked: 0, updated: 0, skipped: 0, failed: 0 };
  if (typeof router.getHotspotServers === "function" &&
      typeof router.ensureHotspotServerProfileAuth === "function") {
    try {
      const servers = await router.getHotspotServers(timeouts);
      const profileNames = [...new Set((servers || []).map(server => String(server?.profile || "").trim()).filter(Boolean))];
      for (const profileName of profileNames) {
        authResult.checked++;
        try {
          const outcome = await router.ensureHotspotServerProfileAuth(profileName, undefined, timeouts);
          if (outcome?.updated) authResult.updated++;
          else authResult.skipped++;
        } catch (error) {
          authResult.failed++;
          failed++;
          logger.warn("[HOTSPOT SERVER AUTH SYNC] Could not normalize " + profileName + ": " + (error?.message || error));
        }
      }
    } catch (error) {
      authResult.failed++;
      failed++;
      logger.warn("[HOTSPOT SERVER AUTH SYNC] Could not inspect active Hotspot servers: " + (error?.message || error));
    }
  }
  logger.log("[HOTSPOT SERVER AUTH SYNC] Completed.", authResult);

  // Only retire legacy timers after readback on the same router.
  const schedulerCleanup = { checked: 0, removed: 0, failed: 0 };
  if (typeof router.cleanupHotspotExpirationSchedulers === "function") {
    try {
      if (failed || !expected.size || profiles.some(p => !p?.name)) {
        throw new Error("Profile migration incomplete; preserving legacy schedulers");
      }
      const observed = await router.getHotspotProfiles(timeouts);
      if (observed.length !== profiles.length || observed.some(p => !profiles.some(old => old.name === p.name))) {
        throw new Error("Profile inventory changed during verification");
      }
      const scripts = new Map(observed.map(p => [p.name, p.raw?.["on-login"]]));
      for (const [name, script] of expected) {
        if (scripts.get(name) !== script) throw new Error("Profile verification failed: " + name);
      }
      const cleanup = await router.cleanupHotspotExpirationSchedulers(timeouts);
      schedulerCleanup.checked = Number(cleanup?.checked) || 0;
      schedulerCleanup.removed = Number(cleanup?.removed) || 0;
      schedulerCleanup.failed = Number(cleanup?.failed) || 0;
      failed += schedulerCleanup.failed;
    } catch (error) {
      schedulerCleanup.failed++;
      failed++;
      logger.warn("[HOTSPOT SCHEDULER CLEANUP] Could not remove legacy expiry schedulers:", error?.message || error);
    }
  }

  const result = { checked, updated, skipped, unchanged, ineligible, failed, serverAuth: authResult, schedulerCleanup };
  logger.log("[HOTSPOT PROFILE SYNC] Completed.", result);
  return result;
}

// Startup call (no injected deps, no tenant context) syncs EVERY active
// tenant's router; calls inside a tenant request/job context, or with
// injected deps (tests), sync only the current tenant.
async function syncHotspotProfileScripts(deps = {}) {
  const tenantContext = require("../services/tenantContext");
  const injected = Boolean(deps.db || deps.mikrotikService);
  if (injected || tenantContext.getTenantStore()) {
    return syncHotspotProfileScriptsForTenant(deps);
  }
  const totals = { checked: 0, updated: 0, skipped: 0, unchanged: 0, ineligible: 0, failed: 0, tenants: 0 };
  await tenantContext.forEachActiveTenant(async () => {
    totals.tenants += 1;
    try {
      const { rows } = await db.query("SELECT id FROM router_devices WHERE is_active=TRUE AND api_type='native_api' ORDER BY id");
      for (const {id} of rows) {
        try {
          const result = await syncHotspotProfileScriptsForTenant({...deps, routerId:id});
          for (const key of ["checked","updated","skipped","unchanged","ineligible","failed"]) {
            totals[key] += Number(result[key] || 0);
          }
        } catch (error) {
          totals.failed++;
          (deps.logger || console).warn("[HOTSPOT PROFILE SYNC] Router migration pending",id,error.code);
        }
      }
    } catch (error) {
      totals.failed += 1;
      (deps.logger || console).warn("[HOTSPOT PROFILE SYNC] Tenant sync failed:", error?.message || error);
    }
  });
  return totals;
}

module.exports = { syncHotspotProfileScripts, syncHotspotProfileScriptsForTenant, validityForProfile, customHookFrom };
