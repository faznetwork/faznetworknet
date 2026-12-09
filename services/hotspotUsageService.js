'use strict';

/**
 * Shared persistent usage & dynamic quota engine for Hotspot subscribers.
 *
 * CRITICAL INVARIANT:
 * No package names, data caps, or durations are ever hardcoded here.
 * Data-capped vs. time-based unlimited detection, quota size, validity
 * duration, and cycle windows are derived strictly from the voucher row,
 * Hotspot package metadata (app_settings.hotspot_profile_metadata), and
 * live MikroTik /ip/hotspot/user limits (limit-bytes-total, limit-uptime).
 */
const { resolveHotspotPackage } = require('./hotspotProfileConfig');
const { usageDate, dhakaToday, shiftUsageDate } = require('./customerUsageService');

function sumBytes(rows, key) {
  return (rows || []).reduce((total, row) => total + BigInt(row[key] || 0), 0n).toString();
}

const NON_NEG_INT = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
};

/**
 * Dynamically parse any data limit (numeric bytes or string like "5GB",
 * "500 MB", "1.5G", "2TB") into integer bytes. Returns 0 when unlimited/empty.
 */
function parseDataLimitBytes(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  const raw = String(value).trim();
  if (!raw || /^(0|none|unlimited|no\s*limit)$/i.test(raw)) return 0;
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  }
  const match = raw.match(/^(\d+(?:\.\d+)?)\s*(b|bytes?|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)$/i);
  if (!match) return 0;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const unit = match[2].toLowerCase();
  const scale = unit.startsWith('t') ? 1099511627776
    : unit.startsWith('g') ? 1073741824
    : unit.startsWith('m') ? 1048576
    : unit.startsWith('k') ? 1024
    : 1;
  return Math.trunc(amount * scale);
}

/**
 * Compute safe monotonic byte deltas from MikroTik /ip/hotspot/user and
 * /ip/hotspot/active counters.
 *
 * In RouterOS Hotspot:
 *   - bytes-out = Download (router -> client)
 *   - bytes-in  = Upload   (client -> router)
 *   - /ip/hotspot/user holds closed-session totals; /ip/hotspot/active holds
 *     the live session. On logout, RouterOS flushes active bytes into user
 *     bytes, so effective = user + active is monotonic across login/logout
 *     and never double-counts.
 *   - If effective < previous effective (router reboot, counter reset, or
 *     voucher renewal counter clear), rollover is detected and the new
 *     effective reading is counted cleanly as the delta.
 */
function computeHotspotUsageDelta(prev, current) {
  const userDownload = NON_NEG_INT(current?.userDownloadBytes);
  const userUpload = NON_NEG_INT(current?.userUploadBytes);
  const activeDownload = NON_NEG_INT(current?.activeDownloadBytes);
  const activeUpload = NON_NEG_INT(current?.activeUploadBytes);

  const effectiveDownload = userDownload + activeDownload;
  const effectiveUpload = userUpload + activeUpload;

  if (!prev) {
    return {
      isFirstSample: true,
      downloadDelta: 0,
      uploadDelta: 0,
      initialDownload: effectiveDownload,
      initialUpload: effectiveUpload,
      effectiveDownload,
      effectiveUpload
    };
  }

  const prevEffectiveDownload = NON_NEG_INT(prev.download_bytes) + NON_NEG_INT(prev.active_download_bytes);
  const prevEffectiveUpload = NON_NEG_INT(prev.upload_bytes) + NON_NEG_INT(prev.active_upload_bytes);

  const downloadDelta = effectiveDownload >= prevEffectiveDownload
    ? effectiveDownload - prevEffectiveDownload
    : effectiveDownload;
  const uploadDelta = effectiveUpload >= prevEffectiveUpload
    ? effectiveUpload - prevEffectiveUpload
    : effectiveUpload;

  return {
    isFirstSample: false,
    downloadDelta,
    uploadDelta,
    initialDownload: 0,
    initialUpload: 0,
    effectiveDownload,
    effectiveUpload
  };
}

/**
 * Persist one MikroTik sample for a Hotspot voucher into hotspot_usage_counters
 * and accumulate any positive delta into hotspot_usage_daily for the Dhaka date.
 */
async function recordHotspotSample(query, voucher, { userRow = null, activeSession = null, date = dhakaToday() } = {}) {
  if (!voucher || !voucher.id) return { recorded: false, downloadDelta: 0, uploadDelta: 0 };
  if (!userRow && !activeSession) return { recorded: false, downloadDelta: 0, uploadDelta: 0 };

  const userDownload = NON_NEG_INT(userRow?.bytesOut);
  const userUpload = NON_NEG_INT(userRow?.bytesIn);
  const activeDownload = NON_NEG_INT(activeSession?.bytesOut);
  const activeUpload = NON_NEG_INT(activeSession?.bytesIn);
  const activeSessionId = activeSession?.id ? String(activeSession.id).slice(0, 80) : null;
  const uptime = String(activeSession?.uptime || userRow?.uptime || '').trim().slice(0, 80) || null;

  const prevRes = await query(
    'SELECT download_bytes, upload_bytes, active_session_id, active_download_bytes, active_upload_bytes FROM hotspot_usage_counters WHERE voucher_id=$1',
    [voucher.id]
  );
  const prev = prevRes.rows?.[0] || null;
  const delta = computeHotspotUsageDelta(prev, {
    userDownloadBytes: userDownload,
    userUploadBytes: userUpload,
    activeDownloadBytes: activeDownload,
    activeUploadBytes: activeUpload
  });

  let addDownload = delta.downloadDelta;
  let addUpload = delta.uploadDelta;

  // On the very first sample for a voucher, if it already has router bytes
  // and no daily usage history exists yet, seed today's row so existing
  // subscribers immediately show their real usage.
  if (delta.isFirstSample && (delta.initialDownload > 0 || delta.initialUpload > 0)) {
    const existingDaily = await query(
      'SELECT 1 FROM hotspot_usage_daily WHERE voucher_id=$1 LIMIT 1',
      [voucher.id]
    );
    if (!existingDaily.rows?.length) {
      addDownload = delta.initialDownload;
      addUpload = delta.initialUpload;
    }
  }

  await query(
    `INSERT INTO hotspot_usage_counters
       (voucher_id, username, download_bytes, upload_bytes, active_session_id,
        active_download_bytes, active_upload_bytes, uptime, sampled_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
     ON CONFLICT (voucher_id) DO UPDATE SET
       username=EXCLUDED.username,
       download_bytes=EXCLUDED.download_bytes,
       upload_bytes=EXCLUDED.upload_bytes,
       active_session_id=EXCLUDED.active_session_id,
       active_download_bytes=EXCLUDED.active_download_bytes,
       active_upload_bytes=EXCLUDED.active_upload_bytes,
       uptime=EXCLUDED.uptime,
       sampled_at=NOW()`,
    [
      voucher.id,
      String(voucher.username || '').slice(0, 100),
      userDownload,
      userUpload,
      activeSessionId,
      activeDownload,
      activeUpload,
      uptime
    ]
  );

  if (addDownload > 0 || addUpload > 0) {
    await query(
      `INSERT INTO hotspot_usage_daily (voucher_id, usage_date, download_bytes, upload_bytes, updated_at)
       VALUES ($1, $2::date, $3, $4, NOW())
       ON CONFLICT (voucher_id, usage_date) DO UPDATE SET
         download_bytes = hotspot_usage_daily.download_bytes + EXCLUDED.download_bytes,
         upload_bytes = hotspot_usage_daily.upload_bytes + EXCLUDED.upload_bytes,
         updated_at = NOW()`,
      [voucher.id, date, addDownload, addUpload]
    );
  }

  return { recorded: true, downloadDelta: addDownload, uploadDelta: addUpload };
}

/**
 * Dynamically resolve the active package's quota & cycle window from:
 *   - MikroTik /ip/hotspot/user limits (limit-bytes-total, limit-uptime)
 *   - Package metadata (app_settings.hotspot_profile_metadata) + MikroTik profile
 *   - Voucher row (data_limit, time_limit, validity, first_login_at, expires_at)
 * Zero hardcoded package names, caps, or durations.
 */
function resolveDynamicQuota({ voucher = {}, profileMeta = {}, mikrotikProfile = {}, mikrotikUser = null } = {}) {
  const pkg = resolveHotspotPackage(mikrotikProfile || {}, profileMeta || {});
  const routerLimitBytes = parseDataLimitBytes(mikrotikUser?.limitBytesTotal ?? mikrotikUser?.raw?.['limit-bytes-total']);
  const voucherLimitBytes = parseDataLimitBytes(voucher.data_limit);
  const pkgLimitBytes = parseDataLimitBytes(pkg.limitBytesTotal);
  const limitBytesTotal = routerLimitBytes || voucherLimitBytes || pkgLimitBytes || 0;
  const isDataCapped = limitBytesTotal > 0;

  const limitUptime = String(mikrotikUser?.limitUptime || mikrotikUser?.raw?.['limit-uptime'] || voucher.time_limit || '').trim() || null;
  const validity = String(voucher.validity || pkg.validity || '').trim() || null;
  const expiresAt = voucher.expires_at ? new Date(voucher.expires_at) : null;
  const expiresAtIso = expiresAt && Number.isFinite(expiresAt.getTime()) ? expiresAt.toISOString() : null;

  const today = dhakaToday();
  let cycleStartDate = '';
  if (voucher.first_login_at) {
    cycleStartDate = usageDate(voucher.first_login_at);
  } else if (expiresAt && Number.isFinite(expiresAt.getTime()) && pkg.durationMs > 0) {
    cycleStartDate = usageDate(new Date(expiresAt.getTime() - pkg.durationMs));
  } else if (voucher.created_at) {
    cycleStartDate = usageDate(voucher.created_at);
  }
  if (!cycleStartDate || cycleStartDate > today) cycleStartDate = shiftUsageDate(today, -30);

  const cycleEndDate = expiresAtIso ? usageDate(expiresAtIso) : today;

  return {
    packageType: pkg.type !== 'INVALID' ? pkg.type : (isDataCapped ? (expiresAtIso || limitUptime ? 'COMBO' : 'DATA_ONLY') : 'TIME_ONLY'),
    isDataCapped,
    limitBytesTotal,
    limitUptime,
    durationMs: pkg.durationMs || 0,
    validity,
    expiresAt: expiresAtIso,
    cycleStartDate,
    cycleEndDate
  };
}

/**
 * Load persistent daily + cycle usage and dynamic quota metrics for one
 * Hotspot subscriber.
 */
async function getHotspotSubscriberUsage(query, voucher, { profileMeta = {}, mikrotikProfile = {}, mikrotikUser = null, activeSession = null } = {}) {
  const today = dhakaToday();
  const quotaBase = resolveDynamicQuota({ voucher, profileMeta, mikrotikProfile, mikrotikUser });
  const historyStart = shiftUsageDate(today, -90);
  const readStart = quotaBase.cycleStartDate < historyStart ? quotaBase.cycleStartDate : historyStart;

  const dailyRes = await query(
    `SELECT usage_date, download_bytes, upload_bytes
       FROM hotspot_usage_daily
      WHERE voucher_id=$1 AND usage_date >= $2::date AND usage_date <= $3::date
      ORDER BY usage_date DESC`,
    [voucher.id, readStart, today]
  );

  const daily = (dailyRes.rows || []).map((row) => {
    const dl = BigInt(row.download_bytes || 0);
    const ul = BigInt(row.upload_bytes || 0);
    return {
      date: usageDate(row.usage_date),
      downloadBytes: dl.toString(),
      uploadBytes: ul.toString(),
      totalBytes: (dl + ul).toString()
    };
  });

  const todayRow = daily.find((r) => r.date === today) || {
    date: today,
    downloadBytes: '0',
    uploadBytes: '0',
    totalBytes: '0'
  };

  const cycleRows = daily.filter((r) => r.date >= quotaBase.cycleStartDate && r.date <= today);
  const cycleDownload = sumBytes(cycleRows, 'downloadBytes');
  const cycleUpload = sumBytes(cycleRows, 'uploadBytes');
  const cycleTotalBig = BigInt(cycleDownload) + BigInt(cycleUpload);

  // If no daily rows have been collected yet, fall back to live MikroTik bytes
  // so the profile view still reflects real usage on first open.
  const liveFallbackDl = NON_NEG_INT(mikrotikUser?.bytesOut) + NON_NEG_INT(activeSession?.bytesOut);
  const liveFallbackUl = NON_NEG_INT(mikrotikUser?.bytesIn) + NON_NEG_INT(activeSession?.bytesIn);
  const useFallback = cycleTotalBig === 0n && (liveFallbackDl > 0 || liveFallbackUl > 0);

  const effectiveCycleDl = useFallback ? BigInt(liveFallbackDl) : BigInt(cycleDownload);
  const effectiveCycleUl = useFallback ? BigInt(liveFallbackUl) : BigInt(cycleUpload);
  const effectiveCycleTotal = effectiveCycleDl + effectiveCycleUl;

  const limitBig = BigInt(quotaBase.limitBytesTotal || 0);
  const remainingBig = quotaBase.isDataCapped
    ? (limitBig > effectiveCycleTotal ? limitBig - effectiveCycleTotal : 0n)
    : null;
  const percentUsed = quotaBase.isDataCapped && quotaBase.limitBytesTotal > 0
    ? Math.min(100, Math.round((Number(effectiveCycleTotal) / quotaBase.limitBytesTotal) * 1000) / 10)
    : null;

  return {
    today: todayRow,
    cycle: {
      startDate: quotaBase.cycleStartDate,
      endDate: quotaBase.cycleEndDate,
      downloadBytes: effectiveCycleDl.toString(),
      uploadBytes: effectiveCycleUl.toString(),
      totalBytes: effectiveCycleTotal.toString(),
      recordedDays: cycleRows.length
    },
    quota: {
      packageType: quotaBase.packageType,
      isDataCapped: quotaBase.isDataCapped,
      limitBytesTotal: quotaBase.limitBytesTotal,
      usedBytes: effectiveCycleTotal.toString(),
      remainingBytes: remainingBig !== null ? remainingBig.toString() : null,
      percentUsed,
      limitUptime: quotaBase.limitUptime,
      validity: quotaBase.validity,
      expiresAt: quotaBase.expiresAt
    },
    daily: daily.slice(0, 30)
  };
}

module.exports = {
  parseDataLimitBytes,
  computeHotspotUsageDelta,
  recordHotspotSample,
  resolveDynamicQuota,
  getHotspotSubscriberUsage
};
