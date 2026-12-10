'use strict';
// Brand assets served straight from PostgreSQL (brand_assets, bytea).
// Render's filesystem is ephemeral: files written under
// public/uploads/branding/ vanished on every redeploy/restart while the
// settings row kept the dead /uploads/... URL. The settings row now keeps
// only the stable serving URL /api/brand-media/<slot>, so a replaced logo
// keeps the same URL and is served with no-cache (bytes are re-read).
// The route is public: the logo must render on the login page and the
// public portal, which have no session.
const db = require('../db');
const appSettings = require('../services/appSettings');
const tenantContext = require('../services/tenantContext');

const BRAND_MEDIA_SLOTS = ['logo', 'favicon', 'admin_avatar', 'portal_logo', 'portal_banner', 'portal_banner_mobile'];
const BRAND_MEDIA_URLS = new Set(BRAND_MEDIA_SLOTS.map((slot) => '/api/brand-media/' + slot));

function brandMediaUrl(slot) {
  return '/api/brand-media/' + slot;
}

function isBrandMediaUrl(value) {
  return typeof value === 'string' && BRAND_MEDIA_URLS.has(value);
}

async function saveBrandAsset(slot, mime, buffer) {
  if (!BRAND_MEDIA_SLOTS.includes(slot)) throw Object.assign(new Error('Unknown brand image slot.'), { status: 400 });
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw Object.assign(new Error('Brand image bytes are required.'), { status: 400 });
  const tenantId = tenantContext.getCurrentTenantId();
  if (tenantId > 1) {
    await db.query(
      'INSERT INTO brand_assets (tenant_id, slot, mime, data, size_bytes, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,NOW(),NOW()) ON CONFLICT (tenant_id, slot) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data, size_bytes=EXCLUDED.size_bytes, updated_at=NOW()',
      [tenantId, slot, mime, buffer, buffer.length]
    );
  } else {
    await db.query(
      'INSERT INTO brand_assets (slot, mime, data, size_bytes, created_at, updated_at) VALUES ($1,$2,$3,$4,NOW(),NOW()) ON CONFLICT (tenant_id, slot) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data, size_bytes=EXCLUDED.size_bytes, updated_at=NOW()',
      [slot, mime, buffer, buffer.length]
    );
  }
  // A replaced logo can change its mime (e.g. JPEG -> PNG); drop the cached
  // settings so the manifest icon / apple-touch-icon pick it up at once.
  try { appSettings.invalidate(); } catch (_) {}
}

async function deleteBrandAsset(slot) {
  const tenantId = tenantContext.getCurrentTenantId();
  if (tenantId > 1) {
    await db.query('DELETE FROM brand_assets WHERE tenant_id=$1 AND slot=$2', [tenantId, slot]);
  } else {
    await db.query('DELETE FROM brand_assets WHERE slot=$1', [slot]);
  }
  try { appSettings.invalidate(); } catch (_) {}
}

async function getBrandMedia(req, res) {
  const slot = String(req.params.slot || '');
  if (!BRAND_MEDIA_SLOTS.includes(slot)) return res.status(404).json({ success: false, error: 'Unknown brand image.' });
  try {
    const tenantId = tenantContext.getCurrentTenantId();
    const result = tenantId > 1
      ? await db.query('SELECT mime, data, size_bytes FROM brand_assets WHERE tenant_id=$1 AND slot=$2 LIMIT 1', [tenantId, slot])
      : await db.query('SELECT mime, data, size_bytes FROM brand_assets WHERE slot=$1 LIMIT 1', [slot]);
    const row = result.rows[0] || null;
    if (!row || !row.data) return res.status(404).json({ success: false, error: 'No image saved for this slot.' });
    const body = Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data);
    res.setHeader('Content-Type', String(row.mime || 'application/octet-stream'));
    res.setHeader('Content-Length', String(row.size_bytes || body.length));
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Content-Disposition', 'inline');
    return res.send(body);
  } catch (error) {
    console.error('[Brand media]', error.message || error);
    return res.status(500).json({ success: false, error: 'Unable to load brand image.' });
  }
}

module.exports = { BRAND_MEDIA_SLOTS, brandMediaUrl, isBrandMediaUrl, saveBrandAsset, deleteBrandAsset, getBrandMedia };
