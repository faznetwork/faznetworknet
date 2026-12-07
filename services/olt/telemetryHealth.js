'use strict';

/**
 * OLT telemetry health bands and freshness, derived only from real readings.
 * Never invents a reading: no RX value means 'unknown' / 'awaiting'.
 */
const { getRxPowerStatus } = require('../../lib/network/rxPowerStatus');

function rxHealthBand(rxPowerDbm, status) {
  if (String(status || '').trim().toLowerCase() === 'los') return 'los';
  if (rxPowerDbm === null || rxPowerDbm === undefined || rxPowerDbm === '') return 'unknown';
  const rx = Number(rxPowerDbm);
  if (!Number.isFinite(rx)) return 'unknown';
  if (rx >= -25) return 'good';
  if (rx >= -27) return 'weak';
  return 'critical';
}

function getTelemetryFreshness(observedAt, rxPowerDbm) {
  const status = getRxPowerStatus(observedAt, rxPowerDbm);
  if (status === 'measured') return 'live';
  if (status === 'stale') return 'stale';
  return 'awaiting';
}

module.exports = { rxHealthBand, getTelemetryFreshness };
