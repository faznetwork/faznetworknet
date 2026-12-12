"use strict";
// Customer 360 identity upload gaps (found 2026-12-03, customer 10006):
// - The full profile page (/admin/customers/:id) showed NID front/back
//   thumbnails but had NO way to upload an NID there at all (upload existed
//   only in the Add/Edit form), so NID uploads from that page never saved.
// - The photo avatar upload went through the page api() helper with its
//   8-second default timeout, so a slow upload aborted mid-flight.
// - api() threw Error(d.message || 'Request failed') while identity upload
//   errors come back as { success:false, error:... }, so a rejected upload
//   showed only a generic "Request failed" toast and the real reason was lost.
// - The 360 modal in admin.ejs showed NID thumbs display-only, with no
//   NID upload buttons (photo upload already existed there).
// Fixes asserted here: NID upload + camera controls on the profile page and
// in the 360 modal, a 60s timeout for identity uploads on the profile page,
// the server's error message surfaced, and Edit Info stays JSON-only
// (identity upload is a separate endpoint by design, never multipart).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const profile = fs.readFileSync(path.join(__dirname, "..", "views", "customer-profile.ejs"), "utf8");
const admin = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));

test("profile page has NID front/back upload + camera controls and hidden file inputs", () => {
  assert.match(profile, /id="nidFrontUploadBtn"/);
  assert.match(profile, /id="nidBackUploadBtn"/);
  assert.match(profile, /id="nidFrontCameraBtn"/);
  assert.match(profile, /id="nidBackCameraBtn"/);
  assert.match(profile, /id="nidFrontFileInput" accept="image\/\*"/);
  assert.match(profile, /id="nidBackFileInput" accept="image\/\*"/);
});

test("profile page uploads every identity slot through one uploader with a 60s timeout", () => {
  assert.match(profile, /async function uploadIdentitySlot\(slot,file\)/);
  assert.match(profile, /form\.append\(slot,file\)/);
  assert.match(profile, /\/identity-photos',\{method:'POST',body:form,timeout:60000\}/);
  assert.match(profile, /nidSlotInput\('nid_front','nidFrontFileInput'\)/);
  assert.match(profile, /nidSlotInput\('nid_back','nidBackFileInput'\)/);
  // The hero avatar keeps working through the same uploader (same 60s timeout).
  assert.match(profile, /async function uploadHeroAvatar\(file\)\{return uploadIdentitySlot\('photo',file\);\}/);
  assert.match(profile, /NID front updated\./);
  assert.match(profile, /NID back updated\./);
});

test("profile page api() surfaces the server error field, not a generic failure", () => {
  assert.match(profile, /throw Error\(d\.message\|\|d\.error\|\|'Request failed'\)/);
});

test("profile page still renders the NID thumbnails from the profile payload", () => {
  assert.match(profile, /nidThumb\('nidFrontImg','nidFrontLink','nidFrontEmpty',c\.nid_front_url\)/);
  assert.match(profile, /nidThumb\('nidBackImg','nidBackLink','nidBackEmpty',c\.nid_back_url\)/);
  assert.match(profile, /id="heroPhoto"/);
});

test("profile page Edit Info stays JSON-only (identity upload is a separate endpoint)", () => {
  assert.doesNotMatch(profile, /enctype="multipart\/form-data"/);
  const start = profile.indexOf("$('editForm').onsubmit");
  assert.ok(start >= 0, "editForm onsubmit must exist");
  const body = profile.slice(start, start + 2000);
  assert.match(body, /Object\.fromEntries\(new FormData\(e\.target\)\.entries\(\)\)/);
  assert.ok(!body.includes("identity-photos"), "Edit Info must not carry identity files");
});

test("360 modal has NID front/back upload + camera controls and hidden file inputs", () => {
  assert.match(admin, /id="cpNidFrontUploadBtn"/);
  assert.match(admin, /id="cpNidBackUploadBtn"/);
  assert.match(admin, /id="cpNidFrontCameraBtn"/);
  assert.match(admin, /id="cpNidBackCameraBtn"/);
  assert.match(admin, /id="cpNidFrontFileInput" accept="image\/\*"/);
  assert.match(admin, /id="cpNidBackFileInput" accept="image\/\*"/);
  // Display thumbs are still there (upload is added next to them, not instead).
  assert.match(admin, /id="cpNidFrontImg"/);
  assert.match(admin, /id="cpNidBackImg"/);
});

test("360 modal uploads NID slots to identity-photos, surfaces the server error, refreshes the modal", () => {
  assert.match(admin, /const cpUploadIdentitySlot=async\(slot,file\)/);
  assert.match(admin, /form\.append\(slot,file\)/);
  assert.match(admin, /fetch\('\/api\/customers\/'\+encodeURIComponent\(customerId\)\+'\/identity-photos',\{method:'POST',credentials:'include',body:form\}\)/);
  assert.match(admin, /throw new Error\(data\.error\|\|data\.message\|\|'Upload failed\.'\)/);
  assert.match(admin, /cpNidInput\('nid_front','cpNidFrontFileInput'\)/);
  assert.match(admin, /cpNidInput\('nid_back','cpNidBackFileInput'\)/);
  assert.match(admin, /if\(username\)await openCustomerProfile\(username\);if\(typeof refreshCustomerSection==='function'\)await refreshCustomerSection\(\);\}catch\(err\)\{alert\(err\.message\|\|'Upload failed\.'\);/);
});

test("camera buttons open the device camera, upload buttons open the plain picker", () => {
  assert.match(profile, /input\.setAttribute\('capture','environment'\)/);
  assert.match(profile, /input\?\.removeAttribute\('capture'\)/);
  assert.match(admin, /input\.setAttribute\('capture','environment'\)/);
  assert.match(admin, /input\?\.removeAttribute\('capture'\)/);
});
