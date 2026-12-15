'use strict';
// Brand assets served straight from PostgreSQL (brand_assets, bytea).
// Render's filesystem is ephemeral: files written under
// public/uploads/branding/ vanished on every redeploy/restart while the
// settings row kept the dead /uploads/... URL. The settings row now keeps
// only the stable serving URL /api/brand-media/<slot>, so a replaced logo
// keeps the same URL. Bytes are cached in memory per tenant+slot and served
// with ETag + Cache-Control: public, max-age=300; save/delete invalidate the
// cache entry immediately, so a replaced logo shows at once on this instance
// and within 5 minutes everywhere else (previously every visitor re-read up
// to 2MB of bytea from PostgreSQL on every page load).
// The route is public: the logo must render on the login page and the
// public portal, which have no session.
const crypto = require('crypto');
const db = require('../db');
const appSettings = require('../services/appSettings');
const tenantContext = require('../services/tenantContext');

const BRAND_MEDIA_SLOTS = ['logo', 'favicon', 'admin_avatar', 'portal_logo', 'portal_banner', 'portal_banner_mobile'];
const BRAND_MEDIA_URLS = new Set(BRAND_MEDIA_SLOTS.map((slot) => '/api/brand-media/' + slot));

// tenantId:slot -> { body, contentType, etag }. Slots are few (6) and each
// asset is capped at 2MB on upload; cap entries anyway so a tenant-count
// blow-up can never grow this without bound.
const brandMediaCache = new Map();
const BRAND_MEDIA_CACHE_MAX_ENTRIES = 512;

function cacheKey(tenantId, slot) {
  return tenantId + ':' + slot;
}

function invalidateBrandMediaCache(tenantId, slot) {
  if (slot) brandMediaCache.delete(cacheKey(tenantId, slot));
  else for (const key of brandMediaCache.keys()) if (key.startsWith(tenantId + ':')) brandMediaCache.delete(key);
}

function brandMediaUrl(slot, version) {
  const base = '/api/brand-media/' + slot;
  return version ? base + '?v=' + encodeURIComponent(String(version)) : base;
}

// Accepts the stable stored URL and its cache-busted served form
// (/api/brand-media/logo?v=<updated_at>-<size>), so a settings form echoing
// the versioned URL back still validates as a brand-media URL.
function isBrandMediaUrl(value) {
  if (typeof value !== 'string') return false;
  const m = value.match(/^(\/api\/brand-media\/[a-z0-9_]+)(?:\?v=[A-Za-z0-9._~-]+)?$/i);
  return Boolean(m) && BRAND_MEDIA_URLS.has(m[1]);
}

async function saveBrandAsset(slot, mime, buffer) {
  if (!BRAND_MEDIA_SLOTS.includes(slot)) throw Object.assign(new Error('Unknown brand image slot.'), { status: 400 });
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw Object.assign(new Error('Brand image bytes are required.'), { status: 400 });
  const tenantId = tenantContext.getCurrentTenantId();
  // P2-21: always bind to the tenant explicitly. The old tenant-1 branch
  // omitted tenant_id and relied on ALS rewriting to inject tenant_id = 1.
  await db.query(
    'INSERT INTO brand_assets (tenant_id, slot, mime, data, size_bytes, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,NOW(),NOW()) ON CONFLICT (tenant_id, slot) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data, size_bytes=EXCLUDED.size_bytes, updated_at=NOW()',
    [tenantId, slot, mime, buffer, buffer.length]
  );
  invalidateBrandMediaCache(tenantId, slot);
  // A replaced logo can change its mime (e.g. JPEG -> PNG); drop the cached
  // settings so the manifest icon / apple-touch-icon pick it up at once.
  try { appSettings.invalidate(); } catch (_) {}
}

async function deleteBrandAsset(slot) {
  const tenantId = tenantContext.getCurrentTenantId();
  await db.query('DELETE FROM brand_assets WHERE tenant_id=$1 AND slot=$2', [tenantId, slot]);
  invalidateBrandMediaCache(tenantId, slot);
  try { appSettings.invalidate(); } catch (_) {}
}

async function getBrandMedia(req, res) {
  const slot = String(req.params.slot || '');
  if (!BRAND_MEDIA_SLOTS.includes(slot)) return res.status(404).json({ success: false, error: 'Unknown brand image.' });
  try {
    const tenantId = tenantContext.getCurrentTenantId();
    const key = cacheKey(tenantId, slot);
    let entry = brandMediaCache.get(key);
    if (!entry) {
      const result = await db.query('SELECT mime, data, size_bytes FROM brand_assets WHERE tenant_id=$1 AND slot=$2 LIMIT 1', [tenantId, slot]);
      const row = result.rows[0] || null;
      if (!row || !row.data) return res.status(404).json({ success: false, error: 'No image saved for this slot.' });
      const body = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
      entry = {
        body,
        contentType: String(row.mime || 'application/octet-stream'),
        etag: '"' + crypto.createHash('sha256').update(body).digest('hex') + '"',
      };
      if (brandMediaCache.size >= BRAND_MEDIA_CACHE_MAX_ENTRIES) brandMediaCache.clear();
      brandMediaCache.set(key, entry);
    }
    res.setHeader('ETag', entry.etag);
    // A ?v= URL is versioned by the asset row's updated_at+size (see
    // appSettings.cacheBustBrandMediaUrl): a replaced image is a new URL,
    // so it may be cached immutably. The bare stable URL keeps the short
    // TTL so unversioned references still refresh within 5 minutes.
    const versioned = Boolean(req.query && req.query.v);
    res.setHeader('Cache-Control', versioned ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
    const ifNoneMatch = String((req.headers && req.headers['if-none-match']) || '');
    if (ifNoneMatch && ifNoneMatch.split(',').map((tag) => tag.trim().replace(/^W\//, '')).includes(entry.etag)) {
      return res.status(304).end();
    }
    res.setHeader('Content-Type', entry.contentType);
    res.setHeader('Content-Length', String(entry.body.length));
    res.setHeader('Content-Disposition', 'inline');
    return res.send(entry.body);
  } catch (error) {
    console.error('[Brand media]', error.message || error);
    return res.status(500).json({ success: false, error: 'Unable to load brand image.' });
  }
}

module.exports = { BRAND_MEDIA_SLOTS, brandMediaUrl, isBrandMediaUrl, saveBrandAsset, deleteBrandAsset, getBrandMedia, invalidateBrandMediaCache };
