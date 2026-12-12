'use strict';
// Customer list rows (views/admin.ejs customerRowHtml) show the uploaded
// profile photo and a Verified/Unverified badge beside the name.
// Verification truth is the same as Customer 360: Boolean(customer.phone_verified_at).
// The renderer is executed (extracted from the EJS source), not just string-matched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// P0: inline admin JS extracted to public/js/admin-app.js (+ early/css/tokens).
const ADMIN = (fs.readFileSync(path.resolve(__dirname, '../views/admin.ejs'), 'utf8')
  + "\n" + fs.readFileSync(path.resolve(__dirname, '../public/css/admin-app.css'), 'utf8')
  + "\n" + fs.readFileSync(path.resolve(__dirname, '../public/css/faz-tokens.css'), 'utf8')
  + "\n" + fs.readFileSync(path.resolve(__dirname, '../public/js/admin-app-early.js'), 'utf8')
  + "\n" + fs.readFileSync(path.resolve(__dirname, '../public/js/admin-app.js'), 'utf8'));

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

// The single customerRowHtml function ends at the formatOfflineDuration
// comment that follows it in admin.ejs.
const ROW_START = ADMIN.indexOf('function customerRowHtml(user, index, t) {');
assert.notEqual(ROW_START, -1, 'customerRowHtml not found in views/admin.ejs');
const ROW_END = ADMIN.indexOf('// Offline duration for the Customer 360 pill', ROW_START);
assert.notEqual(ROW_END, -1, 'customerRowHtml end marker not found');
const ROW_SLICE = ADMIN.slice(ROW_START, ROW_END);

function loadRowRenderer() {
  const factory = new Function('escapeHtml', 'customerStatus', 'parseCustomerMetadata', 'formatDhakaExpiration', ROW_SLICE + '\nreturn customerRowHtml;');
  return factory(
    escapeHtml,
    (user) => ({ online: Boolean(user && user.online), key: user && user.online ? 'online' : 'offline_status' }),
    (user) => ({ displayName: (user && (user.full_name || user.fullName)) || '', displayPhone: (user && user.phone) || '', rawComment: (user && (user.pppoe_comment || user.remarks)) || '' }),
    (raw) => String(raw || '')
  );
}

const customerRowHtml = loadRowRenderer();
const T = { uptime: 'Uptime' };
const PHOTO_VERIFIED = { id: 7, username: '10001', full_name: 'Md Fozle Rabbi', phone: '01710415717', photo_url: '/api/customers/7/media/photo', phone_verified_at: '2026-12-03T10:00:00.000Z', billing_status: 'paid', billing_label: 'Paid', expiration_date: '2027-01-02', profile: '45 Mbps', online: false };
const PLAIN_UNVERIFIED = { id: 8, username: '10002', full_name: 'Test User', phone: '01800000000', photo_url: null, phone_verified_at: null, billing_status: 'unpaid', billing_label: 'Unpaid / Expired', expiration_date: '2026-12-25', profile: '45 Mbps', online: false };
const STALE_PHOTO = { id: 9, username: '10003', full_name: 'Stale Url', phone: '01900000000', photo_url: '/uploads/customers/9-photo-old.jpg', phone_verified_at: null, billing_status: 'paid', billing_label: 'Paid', expiration_date: '2027-01-02', profile: '45 Mbps', online: false };

function imgTags(html) { return html.match(/<img [^>]*>/g) || []; }
function count(html, re) { return (html.match(re) || []).length; }

test('row renderer reuses the Customer 360 verification truth (phone_verified_at)', () => {
  assert.ok(ROW_SLICE.includes('Boolean(user?.phone_verified_at)'), 'verified = Boolean(user.phone_verified_at)');
  assert.ok(ROW_SLICE.includes('escapeHtml(photoUrl)'), 'photo URL is escaped before it reaches the img src');
});

test('verified customer with a photo renders a lazy cover img in both avatar boxes', () => {
  const html = customerRowHtml(PHOTO_VERIFIED, 1, T);
  const imgs = imgTags(html);
  assert.equal(imgs.length, 2, 'one img in the desktop avatar and one in the mobile avatar');
  for (const img of imgs) {
    assert.ok(img.includes('src="/api/customers/7/media/photo"'), 'img src is the stored photo URL: ' + img);
    assert.ok(img.includes('loading="lazy"'), 'img is lazy-loaded: ' + img);
    assert.ok(img.includes('object-fit:cover'), 'img covers the avatar box: ' + img);
    assert.ok(img.includes('onerror='), 'img has an onerror fallback: ' + img);
  }
  assert.equal(count(html, /style="display:none">MF<\/span>/g), 2, 'initials stay hidden while the photo shows');
});

test('customer without a photo renders initials and no img', () => {
  const html = customerRowHtml(PLAIN_UNVERIFIED, 1, T);
  assert.equal(imgTags(html).length, 0, 'no img when there is no photo URL');
  assert.ok(html.includes('>TU</span>'), 'initials render when there is no photo');
  assert.ok(!html.includes('style="display:none">TU</span>'), 'initials are visible when there is no photo');
});

test('a photo URL that 404s falls back to initials via onerror', () => {
  const html = customerRowHtml(STALE_PHOTO, 1, T);
  const imgs = imgTags(html);
  assert.equal(imgs.length, 2, 'a stale URL still renders an img (fallback happens in the browser)');
  for (const img of imgs) {
    assert.ok(img.includes('src="/uploads/customers/9-photo-old.jpg"'), 'stale URL is rendered as-is: ' + img);
    assert.ok(img.includes("onerror=\"this.style.display='none'"), 'broken img hides itself: ' + img);
    assert.ok(img.includes('nextElementSibling'), 'broken img reveals the initials fallback: ' + img);
  }
  assert.equal(count(html, /style="display:none">SU<\/span>/g), 2, 'hidden initials wait behind each img');
});

test('verified customer shows the Verified badge beside the name in both renderers', () => {
  const html = customerRowHtml(PHOTO_VERIFIED, 1, T);
  assert.equal(count(html, /bi-patch-check-fill/g), 2, 'verified check in both renderers');
  assert.equal(count(html, /title="Verified"/g), 2, 'Verified tooltip in both renderers');
  assert.equal(count(html, />Verified<\/span>/g), 2, 'Verified pill label in both renderers');
  assert.ok(!html.includes('Unverified'), 'no Unverified marker on a verified customer');
  assert.equal(count(html, />Md Fozle Rabbi <span class="badge badge-verified"/g), 2, 'badge sits right after the name in both renderers');
});

test('unverified customer shows the Unverified indicator beside the name in both renderers', () => {
  const html = customerRowHtml(PLAIN_UNVERIFIED, 1, T);
  assert.equal(count(html, /bi-patch-exclamation/g), 2, 'unverified icon in both renderers');
  assert.equal(count(html, /title="Unverified"/g), 2, 'Unverified tooltip in both renderers');
  assert.equal(count(html, />Unverified<\/span>/g), 2, 'Unverified label in both renderers');
  assert.ok(!html.includes('bi-patch-check-fill'), 'no verified check on an unverified customer');
  assert.equal(count(html, />Test User <span class="customer-unverified-badge"/g), 2, 'indicator sits right after the name in both renderers');
});

test('avatar boxes clip the photo and badge styles exist', () => {
  assert.ok(ADMIN.includes('.customer-avatar img, .mc-avatar img { width: 100%; height: 100%; object-fit: cover;'), 'avatar img fills the box with object-fit cover');
  assert.ok(ADMIN.includes('letter-spacing: .02em; overflow: hidden; }'), 'desktop avatar clips to its circle');
  assert.ok(ADMIN.includes('font-weight:800;overflow:hidden}'), 'mobile avatar clips to its rounded box');
  assert.ok(ADMIN.includes('.badge.badge-verified'), 'verified badge style exists');
  assert.ok(ADMIN.includes('.customer-unverified-badge {'), 'unverified badge style exists');
});

test('quick-view modal avatar shows the uploaded photo with initials fallback', () => {
  assert.ok(ADMIN.includes('const quickAvatarImg = quickPhotoUrl'), 'quick-view builds a photo img for the avatar');
  assert.ok(ADMIN.includes('<div class="quick-avatar">${quickAvatarImg}<span${quickPhotoUrl'), 'quick-view renders the photo img plus the initials span');
  assert.ok(!ADMIN.includes('<div class="quick-avatar">${escapeHtml(initials)}</div>'), 'the initials-only avatar is gone');
  assert.ok(ADMIN.includes('id="quickViewBadge"'), 'quick-view has the Verified/Unverified badge slot');
});
