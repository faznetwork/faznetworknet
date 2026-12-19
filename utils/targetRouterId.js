"use strict";

// PostgreSQL returns the combined POP/customer ID as text. Keep BIGSERIAL
// values beyond JS integer precision exact when passing them back to pg.
function parseTargetRouterId(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  if (!/^[1-9]\d*$/.test(raw)) throw new TypeError("A positive integer router ID is required.");
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : raw;
}

module.exports = { parseTargetRouterId };
