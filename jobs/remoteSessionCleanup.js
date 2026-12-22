'use strict';
const { forEachActiveTenant } = require('../services/tenantContext');
const { cleanupExpired } = require('../services/remoteTunnelService');
let busy = false;
let timer;

async function run(each = forEachActiveTenant, cleanup = cleanupExpired) {
  if (busy) return;
  busy = true;
  try {
    const results = await each(tenantId => cleanup({ tenantId }));
    for (const result of results) {
      if (!result.ok) console.error('[remote-session] Cleanup failed for tenant', result.tenantId);
    }
  } finally {
    busy = false;
  }
}

function start() {
  if (timer) return;
  const tick = () => run().catch(() => console.error('[remote-session] Cleanup unavailable'));
  timer = setInterval(tick, 15000);
  timer.unref();
  tick();
}
module.exports = { run, start };
