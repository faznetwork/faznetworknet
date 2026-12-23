'use strict';

/**
 * 30-Day (or configured validity) Auto-Expiry & Auto-Suspend Cron for VPN clients.
 * When `expires_at <= NOW()` and `auto_suspend = TRUE`, marks the client `expired`,
 * disables `/ppp/secret`, and drops any active SSTP session on the CHR hub.
 */
const db = require('../db');
const linuxProvider = require('../services/vpn/linuxVpnProvider');
const vpnChrService = require('../services/vpnChrService');
const { acquireJobLease } = require('../services/jobLeaseService');

const VPN_EXPIRY_LOCK_KEY = 20261212;
const VPN_EXPIRY_LEASE_TTL_MS = 300000;
let running = false;

async function runVpnExpiration({ query = db.query.bind(db), chrService = vpnChrService, linux = linuxProvider, skipLock = false } = {}) {
  if (running) return { skipped: true };
  running = true;
  let lease = null;
  let expired = 0;
  let suspendedOnChr = 0;
  let failed = 0;
  try {
    if (!skipLock && typeof db.query === 'function') {
      try {
        lease = await acquireJobLease(db, VPN_EXPIRY_LOCK_KEY, { jobName: 'vpn_expiration', ttlMs: VPN_EXPIRY_LEASE_TTL_MS });
        if (!lease.acquired) return { skipped: true, reason: 'lock-held' };
      } catch (lockErr) {
        console.warn('[VPN EXPIRY] Lease unavailable:', lockErr.message);
        return { skipped:true, reason:'lease-unavailable' };
      }
    }

    try {
      const hybrid = await query("SELECT 1 FROM vpn_clients WHERE provider='linux_hybrid' LIMIT 1");
      if (hybrid.rows.length) expired += await linux.expire(query);
    } catch {
      failed++;
      console.warn('[VPN EXPIRY] Linux gateway sync pending');
    }
    const due = await query(
      `SELECT vc.*, cfg.public_host, cfg.api_port, cfg.api_username, cfg.encrypted_api_password,
              cfg.use_tls, cfg.ppp_profile_name
         FROM vpn_clients vc
         JOIN vpn_chr_config cfg ON cfg.id = vc.chr_config_id
        WHERE vc.provider='chr' AND vc.auto_suspend = TRUE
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
    if (lease && typeof lease.release === 'function') await lease.release();
  }
}

function startVpnExpirationCron() {
  runVpnExpiration().catch((e) => console.error('[VPN EXPIRY] Initial check failed:', e.message));
  return setInterval(() => runVpnExpiration().catch((e) => console.error('[VPN EXPIRY] Scheduled check failed:', e.message)), 10 * 60 * 1000);
}

module.exports = { runVpnExpiration, startVpnExpirationCron };
