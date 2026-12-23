"use strict";
// OLT Management Edit + Delete: the device card must offer Edit and Delete,
// the form must submit PUT for an edit (POST for a new device), and Delete
// must confirm then call DELETE /api/devices/:id. These are source-level
// assertions (the admin page is a large EJS template rendered by the
// admin shell); the backend PUT/DELETE endpoints are covered by the
// device-controller tests.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const adminEjs = (fs.readFileSync(path.join(__dirname, "..", "views", "admin.ejs"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));

test("OLT device card offers Edit and Delete next to Test / Sync / Auto-Match", () => {
  assert.ok(adminEjs.includes('data-olt-action="edit"'), "card must have an Edit button");
  assert.ok(adminEjs.includes('data-olt-action="delete"'), "card must have a Delete button");
  assert.ok(adminEjs.includes('data-olt-action="test"'), "Test button must still exist");
  assert.ok(adminEjs.includes('data-olt-action="sync"'), "Sync button must still exist");
  assert.ok(adminEjs.includes('data-olt-action="automatch"'), "Auto-Match button must still exist");
  assert.ok(adminEjs.includes(">Edit</button>"), "Edit button label must be present");
  assert.ok(adminEjs.includes(">Delete</button>"), "Delete button label must be present");
});

test("OLT click handler dispatches Edit and Delete actions", () => {
  assert.ok(adminEjs.includes("if(action==='edit')"), "click handler must dispatch edit");
  assert.ok(adminEjs.includes("if(action==='delete')"), "click handler must dispatch delete");
  assert.ok(adminEjs.includes("oltEditDevice(id)"), "edit must call oltEditDevice");
  assert.ok(adminEjs.includes("oltDeleteDevice(id)"), "delete must call oltDeleteDevice");
});

test("OLT Edit pre-fills the form from the cached device and opens it in edit mode", () => {
  assert.ok(adminEjs.includes("function oltEditDevice(id)"), "oltEditDevice must exist");
  assert.ok(adminEjs.includes("oltInventoryCache.find"), "edit must look the device up from the inventory cache");
  assert.ok(adminEjs.includes("oltEditingId=device.id"), "edit must record which device is being edited");
  assert.ok(adminEjs.includes("oltSetFormField('oltName',device.name)"), "edit must pre-fill the name");
  assert.ok(adminEjs.includes("oltSetFormField('oltVendor'"), "edit must pre-fill the vendor");
  assert.ok(adminEjs.includes("oltSetFormField('oltManagementIp'"), "edit must pre-fill the management IP");
  assert.ok(adminEjs.includes("oltSetFormField('oltSnmpPort'"), "edit must pre-fill the SNMP port");
  assert.ok(adminEjs.includes("oltSetFormField('oltSshPort'"), "edit must pre-fill the SSH port");
  assert.ok(adminEjs.includes("oltSetFormField('oltWebuiUrl'"), "edit must pre-fill the Web UI URL");
  assert.ok(adminEjs.includes("oltSetFormField('oltManagementUsername'"), "edit must pre-fill the management username");
  assert.ok(adminEjs.includes("oltSetFormField('oltSerialNumber'"), "edit must pre-fill the serial number");
  assert.ok(adminEjs.includes("oltSetFormField('oltLocation'"), "edit must pre-fill the location");
  assert.ok(adminEjs.includes("'Edit OLT'"), "form title must switch to Edit mode");
  // Passwords are never shown back: blank keeps the stored value.
  assert.ok(adminEjs.includes("oltSetFormField('oltManagementPassword','')"), "password must be left blank on edit");
});

test("OLT form submit uses PUT for an edit and POST for a new device", () => {
  assert.ok(adminEjs.includes("oltEditingId?'/api/devices/'"), "submit must target the device URL when editing");
  assert.ok(adminEjs.includes("oltEditingId?'PUT':'POST'"), "submit must use PUT for an edit and POST for a new device");
  assert.ok(adminEjs.includes("function oltResetForm()"), "form reset must exist for switching back to Add mode");
  assert.ok(adminEjs.includes("oltResetForm();drawer"), "Add OLT must reset the form before opening it");
});

test("OLT Delete confirms and calls DELETE /api/devices/:id", () => {
  assert.ok(adminEjs.includes("function oltDeleteDevice(id)"), "oltDeleteDevice must exist");
  assert.ok(adminEjs.includes("window.confirm('Delete OLT"), "delete must ask for confirmation first");
  assert.ok(adminEjs.includes("'/api/devices/'+encodeURIComponent(id),{method:'DELETE'}"), "delete must call DELETE /api/devices/:id");
  assert.ok(adminEjs.includes("loadOltManagement('dashboard')"), "delete must reload the inventory after a successful delete");
});
