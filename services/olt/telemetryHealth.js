'use strict';

/**
 * OLT telemetry health bands and freshness, derived only from real readings.
 * Never invents a reading: no RX value means 'unknown' / 'awaiting'.
 *
 * Thresholds live in the shared UMD helper public/js/olt-signal-health.js so
 * backend APIs and browser views always agree on Good / Warning / Critical /
 * Overload classification.
 */
const { getRxPowerStatus } = require('../../lib/network/rxPowerStatus');
const { THRESHOLDS, RX_BUCKETS, classifyOpticalSignal, classifyRxBucket, rxHealthBand } = require('../../public/js/olt-signal-health');

function getTelemetryFreshness(observedAt, rxPowerDbm) {
  const status = getRxPowerStatus(observedAt, rxPowerDbm);
  if (status === 'measured') return 'live';
  if (status === 'stale') return 'stale';
  return 'awaiting';
}

module.exports = { THRESHOLDS, RX_BUCKETS, classifyOpticalSignal, classifyRxBucket, rxHealthBand, getTelemetryFreshness };
