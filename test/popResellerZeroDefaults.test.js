const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const uiPath = path.join(root, 'public', 'js', 'pop-reseller-admin.js');

function createElement(tagName, id = '') {
  const listeners = {};
  const classSet = new Set();
  const el = {
    tagName: String(tagName || 'div').toUpperCase(),
    id,
    value: '',
    checked: false,
    disabled: false,
    required: false,
    textContent: '',
    _innerHTML: '',
    get innerHTML() { return this._innerHTML; },
    set innerHTML(val) {
      this._innerHTML = String(val || '');
      if (this.tagName === 'SELECT') {
        this.options = [];
        this.children = [];
        const optMatches = this._innerHTML.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g);
        for (const m of optMatches) {
          const opt = createElement('option');
          opt.value = m[1];
          opt.textContent = m[2];
          this.options.push(opt);
          this.children.push(opt);
        }
        this.selectedIndex = 0;
        this.value = this.options[0] ? this.options[0].value : '';
      }
    },
    dataset: {},
    attributes: {},
    options: [],
    selectedIndex: 0,
    children: [],
    elements: {},
    style: {},
    classList: {
      add: (...cls) => cls.forEach((c) => classSet.add(c)),
      remove: (...cls) => cls.forEach((c) => classSet.delete(c)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classSet.has(c)) { classSet.delete(c); return false; }
          classSet.add(c); return true;
        }
        if (force) classSet.add(c); else classSet.delete(c);
        return Boolean(force);
      },
      contains: (c) => classSet.has(c)
    },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    getAttribute(k) { return this.attributes[k] ?? null; },
    addEventListener(evt, fn) { (listeners[evt] = listeners[evt] || []).push(fn); },
    appendChild(child) {
      this.children.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
        this.options.push(child);
        if (this.options.length === 1 && this.value === '') this.value = child.value;
      }
      return child;
    },
    querySelector(sel) {
      return this._queryMap && this._queryMap[sel] ? this._queryMap[sel] : null;
    },
    querySelectorAll() { return []; },
    focus() {},
    reset() {
      this.value = '';
      if (this._onReset) this._onReset();
    }
  };
  return el;
}

test('pop-reseller-admin.js: POP ↔ Reseller optional flow and zero defaults on PPPoE/Hotspot servers', () => {
  const ui = fs.readFileSync(uiPath, 'utf8');

  // 1. Create POP hides reseller field & shows Unassigned + Invite Reseller on POP rows
  assert.ok(ui.includes('id="fprPopResellerWrap"'));
  assert.ok(ui.includes('Unassigned'));
  assert.ok(!ui.includes('Company Own (Direct)'));
  assert.ok(!ui.includes('Own POP'));
  assert.ok(ui.includes('data-action="invite-reseller-for-pop"'));
  assert.ok(ui.includes('Invite Reseller'));

  // 2. Reseller Invite & Direct Create require Assigned POP * with Select a POP default
  assert.ok(ui.includes('<option value="">Select a POP</option>'));
  assert.ok(ui.includes('function openResellerModal(preselectPopId)'));
  assert.ok(ui.includes("invitePops.value = '';"));

  // 3. Zero defaults on PPPoE & Hotspot server selects
  assert.ok(ui.includes('<option value="">Select PPPoE Server</option>'));
  assert.ok(ui.includes('<option value="">Select Hotspot Server</option>'));
  assert.ok(!ui.includes('Shared server (none)'));
  assert.ok(!ui.includes('all (default)'));
  assert.ok(!ui.includes('id="fprPopVlan"'));
  assert.ok(ui.includes('form.elements.pppoe_server.required = enabled;'));
  assert.ok(ui.includes('form.elements.hotspot_server.required = enabled;'));
});

test('popController.js allows creating unassigned POP (reseller_id = null) with fail-closed tenant_id', () => {
  const controllerSrc = fs.readFileSync(path.join(root, 'controllers', 'popController.js'), 'utf8');
  assert.ok(controllerSrc.includes("data.pop_type = data.reseller_id != null ? 'reseller' : 'own';"));
  assert.doesNotMatch(controllerSrc, /\|\|\s*1\b/);
});

test('loadPopRouterResources renders blank server defaults and updates Interface/VLAN chips independently', async () => {
  const ui = fs.readFileSync(uiPath, 'utf8');

  const pppoeSelect = createElement('select', 'fprPppoeServer');
  const pppoeIface = createElement('input', 'fprPppoeInterface');
  const pppoeHint = createElement('div', 'fprPppoeIfaceHint');
  pppoeHint.classList.add('d-none');

  const hsSelect = createElement('select', 'fprHotspotServer');
  const hsIface = createElement('input', 'fprHotspotInterface');
  const hsHint = createElement('div', 'fprHotspotIfaceHint');
  hsHint.classList.add('d-none');

  const oltSelect = createElement('select', 'fprPopOlt');
  const routerSelect = createElement('select', 'fprPopRouter');
  const statusEl = createElement('div', 'fprPopAdvancedStatus');
  const pppoeEnabledEl = createElement('input', 'fprPppoeEnabled');
  pppoeEnabledEl.checked = true;
  const hotspotEnabledEl = createElement('input', 'fprHotspotEnabled');
  hotspotEnabledEl.checked = true;

  const form = createElement('form', 'fprPopForm');
  form.elements = {
    pppoe_enabled: pppoeEnabledEl,
    hotspot_enabled: hotspotEnabledEl,
    pppoe_server: pppoeSelect,
    hotspot_server: hsSelect
  };
  form._queryMap = {
    '#fprPopAdvancedStatus': statusEl,
    '#fprPppoeServer': pppoeSelect,
    '#fprPppoeInterface': pppoeIface,
    '#fprPppoeIfaceHint': pppoeHint,
    '#fprHotspotServer': hsSelect,
    '#fprHotspotInterface': hsIface,
    '#fprHotspotIfaceHint': hsHint,
    '#fprPopOlt': oltSelect,
    '#fprPopRouter': routerSelect,
    '#fprPopTopologyWarn': null
  };

  const sandbox = {
    console,
    window: { addEventListener: () => {} },
    document: {
      createElement: (tag) => createElement(tag),
      getElementById: () => null,
      addEventListener: () => {}
    },
    FormData: function () {},
    bootstrap: null,
    fetch: async (url) => {
      if (String(url).includes('/pops/router-resources')) {
        const body = {
          cached: true,
          olts: [{ id: 1, name: 'OLT-1' }],
          routers: [{ id: 1, name: 'RB4011', is_active: true }],
          vlans: [
            { name: '500_PPP', vlanId: 500 },
            { name: '400_Hotspot', vlanId: 400 }
          ],
          pppoeServers: [{ serviceName: 'pppoe-500', interface: '500_PPP', disabled: false }],
          hotspotServers: [{ name: 'hs-400', interface: '400_Hotspot', disabled: false }],
          topology: { vlans: [{ name: '500_PPP', vlanId: 500 }, { name: '400_Hotspot', vlanId: 400 }] }
        };
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => body,
          text: async () => JSON.stringify(body)
        };
      }
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}), text: async () => '{}' };
    }
  };
  sandbox.window.document = sandbox.document;
  const instrumentedUi = ui.replace(/\}\)\(\);\s*$/, '  globalThis.__loadPopRouterResources = loadPopRouterResources;\n})();');
  vm.createContext(sandbox);
  vm.runInContext(instrumentedUi, sandbox, { filename: 'public/js/pop-reseller-admin.js' });

  await sandbox.__loadPopRouterResources(form, null, '1', false);

  // Both selects must start at "" (zero defaults)
  assert.equal(pppoeSelect.value, '');
  assert.equal(hsSelect.value, '');
  assert.equal(pppoeHint.classList.contains('d-none'), true);
  assert.equal(hsHint.classList.contains('d-none'), true);

  // Selecting PPPoE server updates only PPPoE chip, leaves Hotspot untouched
  pppoeSelect.value = 'pppoe-500';
  pppoeSelect.selectedIndex = 1;
  pppoeSelect.onchange();
  assert.equal(pppoeHint.classList.contains('d-none'), false);
  assert.equal(pppoeHint.textContent, 'Interface: 500_PPP · VLAN 500');
  assert.equal(hsHint.classList.contains('d-none'), true);
  assert.equal(hsSelect.value, '');

  // Selecting Hotspot server updates only Hotspot chip
  hsSelect.value = 'hs-400';
  hsSelect.selectedIndex = 1;
  hsSelect.onchange();
  assert.equal(hsHint.classList.contains('d-none'), false);
  assert.equal(hsHint.textContent, 'Interface: 400_Hotspot · VLAN 400');

  // Deselecting PPPoE clears & hides PPPoE chip without touching Hotspot
  pppoeSelect.value = '';
  pppoeSelect.selectedIndex = 0;
  pppoeSelect.onchange();
  assert.equal(pppoeHint.classList.contains('d-none'), true);
  assert.equal(pppoeHint.textContent, '');
  assert.equal(hsHint.classList.contains('d-none'), false);
  assert.equal(hsHint.textContent, 'Interface: 400_Hotspot · VLAN 400');
});
