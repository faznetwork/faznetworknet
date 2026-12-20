'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const read = path => fs.readFileSync(path, 'utf8');
const profile = read('views/customer-profile.ejs');

// Run the actual inline cascade, click handler and save function in one scope,
// with DOM and HTTP mocks. A source-only regex missed the original ReferenceError.
function setup({customer = {}, failZones = false, failPops = false} = {}) {
  const options = {
    zones: [{id: 10, name: 'Ward 1', pop_id: 5, sub_zones: [
      {id: 101, name: 'Bania Para'}, {id: 102, name: 'Inactive Para', is_active: false}
    ]}, {id: 20, name: 'Ward 2', sub_zones: [{id: 201, name: 'Dinmara'}]}],
    pops: [{id: 5, name: 'Local POP'}]
  };
  const record = {fullName: 'Test customer', phone: '01712345678', alternativePhone: '01812345678',
    email: 'test@example.com', whatsapp_phone: '01912345678', nid: '123456', zone_id: 10,
    sub_zone_id: 101, subZone: 'Bania Para', connectionDate: '2026-01-01', expirationDate: '2027-01-01',
    billingCycle: 'custom_days', billingDurationDays: 45, billingExpiryOverride: false,
    installationAddress: 'Test address', splitterBox: 'Box', fiberCore: 'Core', password: 'test-secret',
    ...customer};
  class FakeOption { constructor(text, value) { this.text = text; this.value = String(value); this.dataset = {}; } }
  class Element {
    constructor(id) {
      this.id = id; this.options = []; this.dataset = {}; this.events = {}; this.value = '';
      this.disabled = false; this.checked = false;
      this.classList = {add(){}, remove(){}, toggle(){}, contains(){return false;}};
    }
    replaceChildren(...opts) { this.options = opts; this.value = opts[0]?.value || ''; }
    add(opt) { this.options.push(opt); }
    get selectedIndex() { return this.options.findIndex(o => o.value === this.value); }
    get selectedOptions() { return this.options.filter(o => o.value === this.value); }
    addEventListener(type, fn) { (this.events[type] ||= []).push(fn); }
    emit(type) { this.events[type]?.forEach(fn => fn()); }
  }
  const elements = new Map([...profile.matchAll(/id="([^"]+)"/g)].map(m => [m[1], new Element(m[1])]));
  const $ = id => elements.get(id);
  const calls = [], shown = [], toasts = [], verified = [];
  const verification = {state: {}, isVerified: () => true, setOriginal: (...args) => verified.push(args)};
  const sandbox = {$, state: {customer: record}, id: '42', Option: FakeOption, console: {error(){}},
    window: {}, isCustomerAdmin: true, activeZoneOptions: [], activePopOptions: [],
    zoneOptionsLoaded: false, zoneOptionsPromise: null, popOptionsLoaded: false,
    fetch: async url => {
      if (url === '/api/zones') return {ok: !failZones, json: async () => ({zones: options.zones, message: 'Zones unavailable'})};
      assert.equal(url, '/api/pops/options');
      return {ok: !failPops, json: async () => ({pops: options.pops})};
    },
    api: async (url, opts) => { calls.push({url, opts}); return opts?.method === 'PUT' ? {message: 'Saved'} : {customer: {pop_id: 5}}; },
    toast: (...args) => toasts.push(args), open: name => shown.push(name),
    profilePhoneVerification: verification, profileEmailVerification: verification,
    editFormDirtyApi: {refreshBaseline: () => shown.push('baseline')},
    FormData: class { entries() {return [['fullName', $('eName').value], ['email', $('eEmail').value], ['phone', $('ePhone').value]][Symbol.iterator]();} },
    bootstrap: {Modal: {getInstance: () => ({hide(){shown.push('hidden');}})}}, load: async () => {}
  };
  // Keep production scopes intact by evaluating the entire contiguous helper block.
  const helpers = profile.slice(profile.indexOf('async function ensureCustomerZoneOptions()'), profile.indexOf('function renderWallet()'));
  const handler = profile.split('\n').find(line => line.startsWith("$('edit').onclick="));
  const save = profile.split('\n').find(line => line.startsWith('async function saveEditForm('));
  vm.createContext(sandbox);
  vm.runInContext(helpers + '\n' + handler + '\n' + save, sandbox);
  return {$, sandbox, calls, shown, toasts, verified, record, click: () => $('edit').onclick(),
    save: () => sandbox.saveEditForm({target: $('editForm')})};
}

test('Customer 360 Edit opens and prefills all fields, including cascading zone and sub-zone, then PUTs the chosen IDs', async () => {
  const h = setup();
  await h.click();
  assert.deepEqual(h.shown, ['editModal', 'baseline']);
  assert.deepEqual(h.toasts, []);
  const expected = {eName:'Test customer',ePhone:'01712345678',eAlt:'01812345678',eEmail:'test@example.com',
    eWhatsapp:'01912345678',eNid:'123456',eZoneSelect:'10',eSubZone:'101',ePop:'5',eConnection:'2026-01-01',
    eExpiry:'2027-01-01',eBillingCycle:'custom_days',eBillingDays:45,eAddress:'Test address',eBox:'Box',eCore:'Core',ePass:'test-secret'};
  for (const [id, value] of Object.entries(expected)) assert.equal(h.$(id).value, value, id);
  assert.equal(h.$('eAutoExpire').checked, true);
  assert.deepEqual(h.$('eSubZone').options.map(o => o.value), ['', '101']);
  await h.save();
  const put = h.calls.find(c => c.opts?.method === 'PUT');
  assert.equal(put.url, '/api/customers/42');
  const payload = JSON.parse(put.opts.body);
  assert.equal(payload.zone_id, '10');
  assert.equal(payload.sub_zone_id, 101);
  assert.equal(payload.subZone, 'Bania Para');
  assert.equal('pop_id' in payload, false);
  assert.ok(h.shown.includes('hidden'));
});

test('Zone changes clear stale child and repeated Edit clicks do not bind duplicate listeners', async () => {
  const h = setup();
  await h.click(); await h.click();
  const zone = h.$('eZoneSelect'), sub = h.$('eSubZone');
  assert.equal(zone.events.change.length, 1);
  zone.value = '20'; zone.emit('change');
  assert.deepEqual(sub.options.map(o => o.value), ['', '201']);
  assert.equal(sub.value, '');
  sub.value = '201'; await h.save();
  const payload = JSON.parse(h.calls.find(c => c.opts?.method === 'PUT').opts.body);
  assert.equal(payload.zone_id, '20'); assert.equal(payload.sub_zone_id, 201); assert.equal(payload.subZone, 'Dinmara');
});

test('assigned inactive sub-zone and legacy free text still prefill', async () => {
  const inactive = setup({customer:{sub_zone_id:102, subZone:'Inactive Para'}});
  await inactive.click();
  assert.equal(inactive.$('eSubZone').value, '102');
  const legacy = setup({customer:{sub_zone_id:null, subZone:'Old locality'}});
  await legacy.click();
  assert.equal(legacy.$('eSubZone').value, '__legacy__:Old locality');
  await legacy.save();
  const payload = JSON.parse(legacy.calls.find(c => c.opts?.method === 'PUT').opts.body);
  assert.equal(payload.sub_zone_id, null); assert.equal(payload.subZone, 'Old locality');
});

test('unavailable zones or missing assigned sub-zone fail visibly without clearing customer assignments', async () => {
  for (const h of [setup({failZones:true}), setup({customer:{sub_zone_id:999}})]) {
    await h.click();
    assert.deepEqual(h.shown, []);
    assert.equal(h.toasts[0][1], 'danger');
    assert.equal(h.$('edit').disabled, false);
    assert.equal(h.calls.some(c => c.opts?.method === 'PUT'), false);
  }
});

test('failed POP options cannot silently clear saved POP when editing other fields', async () => {
  const h = setup({failPops:true});
  await h.click();
  assert.equal(h.$('ePop').disabled, true);
  await h.save();
  const payload = JSON.parse(h.calls.find(c => c.opts?.method === 'PUT').opts.body);
  assert.equal('pop_id' in payload, false);
});

test('Manage Router label uses unchanged translation key, button ID, RBAC and URLs', () => {
  for (const file of ['views/admin.ejs','views/partials/admin-shell-open.ejs']) {
    const view = read(file);
    assert.match(view, /data-key="manage_customer_router">Manage Router<\/span>/);
    assert.match(view, /href="\/admin\/manage-customer-router\?mode=remote"/);
    assert.match(view, /href="\/admin\/manage-customer-router\?mode=app"/);
  }
  assert.equal(JSON.parse(read('public/locales/en.json')).manage_customer_router, 'Manage Router');
  assert.equal(JSON.parse(read('public/locales/bn.json')).manage_customer_router, 'রাউটার পরিচালনা');
  const remote = read('public/js/router-remote.js');
  assert.match(remote, /t\("manage_customer_router", "Manage Router"\)/);
  assert.match(remote, /manageBtn.id = "manageCustomerRouterBtn"/);
  assert.match(read('public/js/rbac-sidebar.js'), /'manage_customer_router'/);
  assert.match(read('public/js/rbac-sidebar.js'), /'Manage Router'/);
  assert.doesNotMatch(read('views/manage-customer-router.ejs'), /Manage Customer Router/);
  for (const file of ['views/admin.ejs','views/customer-profile.ejs','views/manage-customer-router.ejs']) {
    assert.match(read(file), /router-remote\.js\?v=[^"]*manage-router-v1/);
  }
  for (const file of ['views/admin.ejs','views/partials/admin-shell-close.ejs']) {
    assert.match(read(file), /rbac-sidebar\.js\?v=[^"]*manage-router-v1/);
  }
});
