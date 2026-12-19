(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root && typeof root === 'object') {
    root.OltSignalHealth = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this), function () {
  'use strict';

  /**
   * Shared optical signal health classifier (Node + Browser).
   *
   * 3-tier classification + overload guard based on live RX optical power (dBm):
   *   - Overload:        > -8.0 dBm                 -> Overload (Red badge)
   *   - Good:            -23.0 dBm to -8.0 dBm      -> Good (Green badge)
   *   - Warning:         -26.0 dBm to -23.1 dBm     -> Warning (Amber/Yellow badge)
   *   - Critical / Loss: < -26.0 dBm OR offline/LOS -> Critical / Loss (Red badge)
   *   - Unavailable:     null/empty while online    -> No OPM data (Muted badge)
   */
  const THRESHOLDS = Object.freeze({
    overloadAboveDbm: -8.0,
    goodMinDbm: -23.0,
    warningMinDbm: -26.0
  });

  const LOSS_STATUSES = new Set(['los', 'offline', 'down', 'power_off', 'poweroff', 'dying_gasp']);

  function classifyOpticalSignal(rxPowerDbm, status) {
    const s = String(status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (LOSS_STATUSES.has(s)) {
      const hint = s === 'los'
        ? 'Loss of signal (LOS)'
        : (s === 'power_off' || s === 'poweroff' || s === 'dying_gasp')
          ? 'ONU power off'
          : 'ONU offline';
      return {
        band: s === 'los' ? 'los' : 'critical',
        tier: 'critical',
        label: 'Critical / Loss',
        shortLabel: s === 'los' ? 'LOS' : 'Critical / Loss',
        hint,
        badgeClass: 'text-bg-danger',
        textClass: 'text-danger'
      };
    }

    if (rxPowerDbm === null || rxPowerDbm === undefined || rxPowerDbm === '') {
      return {
        band: 'unknown',
        tier: 'unknown',
        label: 'No OPM data',
        shortLabel: 'No OPM data',
        hint: 'No optical power reading',
        badgeClass: 'text-bg-secondary',
        textClass: 'text-muted'
      };
    }

    const rx = Number(rxPowerDbm);
    if (!Number.isFinite(rx)) {
      return {
        band: 'unknown',
        tier: 'unknown',
        label: 'No OPM data',
        shortLabel: 'No OPM data',
        hint: 'No optical power reading',
        badgeClass: 'text-bg-secondary',
        textClass: 'text-muted'
      };
    }

    if (rx > THRESHOLDS.overloadAboveDbm) {
      return {
        band: 'overload',
        tier: 'overload',
        label: 'Overload',
        shortLabel: 'Overload',
        hint: 'Signal too high',
        badgeClass: 'text-bg-danger',
        textClass: 'text-danger'
      };
    }

    if (rx >= THRESHOLDS.goodMinDbm) {
      return {
        band: 'good',
        tier: 'good',
        label: 'Good',
        shortLabel: 'Good',
        hint: 'Optimal signal',
        badgeClass: 'text-bg-success',
        textClass: 'text-success'
      };
    }

    if (rx >= THRESHOLDS.warningMinDbm) {
      return {
        band: 'warning',
        tier: 'warning',
        label: 'Warning',
        shortLabel: 'Warning',
        hint: 'Weak signal — check fiber/connector',
        badgeClass: 'text-bg-warning text-dark',
        textClass: 'text-warning-emphasis'
      };
    }

    return {
      band: 'critical',
      tier: 'critical',
      label: 'Critical / Loss',
      shortLabel: 'Critical / Loss',
      hint: 'High loss or laser issue',
      badgeClass: 'text-bg-danger',
      textClass: 'text-danger'
    };
  }

  function rxHealthBand(rxPowerDbm, status) {
    return classifyOpticalSignal(rxPowerDbm, status).band;
  }

  function formatRxDbm(rxPowerDbm) {
    if (rxPowerDbm === null || rxPowerDbm === undefined || rxPowerDbm === '') return '—';
    const rx = Number(rxPowerDbm);
    return Number.isFinite(rx) ? rx.toFixed(1) + ' dBm' : '—';
  }

  const RX_BUCKETS = Object.freeze([
    { key: 'best_rx', label: 'Best RX', color: '#10b981' },
    { key: 'good_rx', label: 'Good RX', color: '#3b82f6' },
    { key: 'low_rx', label: 'Low RX', color: '#f59e0b' },
    { key: 'offline', label: 'Offline', color: '#ef4444' },
    { key: 'high_rx', label: 'High RX', color: '#8b5cf6' },
    { key: 'unknown', label: 'Unknown', color: '#94a3b8' }
  ]);

  function classifyRxBucket(rxPowerDbm, status) {
    const s = String(status || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (LOSS_STATUSES.has(s)) return 'offline';
    if (s === 'unknown' || rxPowerDbm === null || rxPowerDbm === undefined || rxPowerDbm === '') return 'unknown';
    const rx = Number(rxPowerDbm);
    if (!Number.isFinite(rx)) return 'unknown';
    if (rx > -8) return 'high_rx';
    if (rx >= -19) return 'best_rx';
    if (rx >= -24) return 'good_rx';
    return 'low_rx';
  }

  return Object.freeze({
    THRESHOLDS,
    RX_BUCKETS,
    classifyOpticalSignal,
    classifyRxBucket,
    rxHealthBand,
    formatRxDbm
  });
});
