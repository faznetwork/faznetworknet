"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function mockEl() {
  return {
    children: [], className: "", textContent: "", value: "",
    classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      toggle(c, force) { force ? this._s.add(c) : this._s.delete(c); }, contains(c) { return this._s.has(c); } },
    addEventListener() {}, appendChild(c) { this.children.push(c); return c; },
    replaceChildren() { this.children = []; }, focus() {}, setAttribute() {},
    contains() { return false; },
  };
}
function run(mode, withI18n) {
  const els = {};
  const document = {
    getElementById(id) { return els[id] || (els[id] = mockEl()); },
    createElement() { return mockEl(); },
    addEventListener() {},
    querySelectorAll() { return []; },
  };
  const window = { FazRemoteCode: { open() {} } };
  if (withI18n) window.FazI18n = { t: (k) => k };
  const sandbox = { document, window, location: { search: "?mode=" + mode },
    URLSearchParams, setTimeout, clearTimeout, setInterval: () => 0, console,
    fetch: async () => ({ ok: true, json: async () => ({ success: true, sessions: [], routers: [] }) }) };
  sandbox.window = window; window.document = document;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync("public/js/manage-customer-router.js", "utf8"), sandbox);
  return els;
}
for (const mode of ["remote", "app"]) {
  for (const withI18n of [false, true]) {
    test(`manage-customer-router ?mode=${mode} i18n=${withI18n} no ReferenceError`, async () => {
      const els = run(mode, withI18n);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(els.mcrTitle.textContent, mode === "app" ? "FAZ Care App" : "Remote Management");
      assert.equal(els.mcrCareRow.classList.contains("d-none"), mode !== "app");
      assert.equal(els.mcrOnlineSection.classList.contains("d-none"), mode !== "remote");
    });
  }
}
