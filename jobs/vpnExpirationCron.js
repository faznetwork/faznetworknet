'use strict';

/**
 * 30-Day (or configured validity) Auto-Expiry & Auto-Suspend Cron for VPN clients.
 * When `expires_at <= NOW()` and `auto_suspend = TRUE`, marks the client `expired`,
 * disables `/ppp/secret`, and drops any active SSTP session on the CHR hub.
 */
const db = require('../db');
const vpnChrService = require('../services/vpnChrService');

const VPN_EXPIRY_LOCK_KEY = 20261212;
let running = false;

async function runVpnExpiration({ query = db.query.bind(db), chrService = vpnChrService, skipLock = false } = {}) {
  if (running) return { skipped: true };
  running = true;
  let lockClient = null;
  let lockHeld = false;
  let expired = 0;
  let suspendedOnChr = 0;
  let failed = 0;
  try {
    if (!skipLock && typeof db.getPool === 'function') {
      try {
        lockClient = await db.getPool().connect();
        const lockRes = await lockClient.query('SELECT pg_try_advisory_lock($1) AS locked', [VPN_EXPIRY_LOCK_KEY]);
        lockHeld = lockRes.rows?.[0]?.locked === true;
        if (!lockHeld) return { skipped: true, reason: 'lock-held' };
      } catch (lockErr) {
        console.warn('[VPN EXPIRY] Advisory lock unavailable:', lockErr.message);
      }
    }

    const due = await query(
      `SELECT vc.*, cfg.public_host, cfg.api_port, cfg.api_username, cfg.encrypted_api_password,
              cfg.use_tls, cfg.ppp_profile_name
         FROM vpn_clients vc
         JOIN vpn_chr_config cfg ON cfg.id = vc.chr_config_id
        WHERE vc.auto_suspend = TRUE
          AND vc.expires_at <= NOW()
          AND vc.status NOT IN ('expired', 'suspended')
        ORDER BY vc.id ASC`
    );

    for (const row of due.rows || []) {
      try {
        // Disable on CHR FIRST: only mark expired after the CHR disable
        // succeeds, so a CHR failure leaves the row due and the next run
        // retries instead of leaving the secret enabled forever.
        if (chrService.isChrConfigured(row)) {
          await chrService.setChrSecretDisabled(row, row, true);
          suspendedOnChr += 1;
        }
        await query(
          `UPDATE vpn_clients SET status='expired', updated_at=NOW() WHERE id=$1`,
          [row.id]
        );
        expired += 1;
      } catch (err) {
        failed += 1;
        console.warn('[VPN EXPIRY] Failed suspending VPN client #' + row.id + ' (will retry next run):', err?.message || err);
      }
    }

    if (expired || failed) {
      console.log('[VPN EXPIRY] Expired=' + expired + ' suspendedOnChr=' + suspendedOnChr + ' failed=' + failed);
    }
    return { expired, suspendedOnChr, failed };
  } catch (error) {
    console.error('[VPN EXPIRY] Cron failed:', error?.message || error);
    return { expired, suspendedOnChr, failed: failed + 1, error: error.message };
  } finally {
    running = false;
    if (lockClient) {
      try { if (lockHeld) await lockClient.query('SELECT pg_advisory_unlock($1)', [VPN_EXPIRY_LOCK_KEY]); } catch (_) {}
      lockClient.release();
    }
  }
}

function startVpnExpirationCron() {
  runVpnExpiration().catch((e) => console.error('[VPN EXPIRY] Initial check failed:', e.message));
  return setInterval(() => runVpnExpiration().catch((e) => console.error('[VPN EXPIRY] Scheduled check failed:', e.message)), 10 * 60 * 1000);
}

module.exports = { runVpnExpiration, startVpnExpirationCron };
