'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bezier, tenantKey, layoutGraph, stats } = require('../public/js/zone-canvas');
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const zones = [
  { id: 10, tenant_id: 42, pop_id: 5, pop_name: 'Bogura Sadar', name: 'Satmatha', customer_count: 200, online_count: 180, sub_zones: [{ id: 101, name: 'Uttar Para', customer_count: 80 }, { id: 102, name: 'Dakshin Para', customer_count: 120 }] },
  { id: 11, tenant_id: 42, pop_id: 5, pop_name: 'Bogura Sadar', name: 'Thanthania', customer_count: 20, online_count: 10, sub_zones: [] },
  { id: 12, tenant_id: 42, pop_id: null, pop_name: 'Direct', name: 'College Road', customer_count: 0, online_count: 0, sub_zones: [] }
];
const node = (g, key) => g.nodes.find(n => n.key === key);

test('SVG cubic Bezier connects actual horizontal card ports', () => {
  assert.equal(bezier(100, 50, 200, 100), 'M 100 50 C 155 50, 145 100, 200 100');
  assert.match(bezier(500, 100, 300, 200), /^M 500 100 C .* 300 200$/);
});

test('POP and Direct roots group existing zones and their child links without duplicating customer totals', () => {
  const g = layoutGraph(zones, new Set(), {});
  assert.deepEqual(g.edges, [['p:5', 'z:10'], ['z:10', 's:101'], ['z:10', 's:102'], ['p:5', 'z:11'], ['p:direct', 'z:12']]);
  assert.equal(node(g, 'p:5').data.customer_count, 220);
  assert.equal(node(g, 'p:5').data.online_count, 190);
  assert.equal(node(g, 'p:direct').name, 'Direct');
  assert.ok(node(g, 'p:5').x < node(g, 'z:10').x);
  assert.ok(node(g, 'z:10').x + node(g, 'z:10').w < node(g, 's:101').x);
  assert.ok(node(g, 's:101').y + node(g, 's:101').h < node(g, 's:102').y);
  assert.ok(node(g, 'z:10').y + node(g, 'z:10').h < node(g, 'z:11').y);
});

test('collapse hides only that zone’s children and preserves hierarchy and aggregate counts', () => {
  const collapsed = new Set(['z:10']);
  const g = layoutGraph(zones, collapsed, {});
  assert.equal(node(g, 's:101'), undefined);
  assert.equal(node(g, 's:102'), undefined);
  assert.equal(node(g, 'z:10').subCount, 2);
  assert.equal(node(g, 'p:5').data.customer_count, 220);
  assert.ok(node(g, 'z:11'));
  assert.ok(!g.edges.some(e => e[1] === 's:101'));
  collapsed.delete('z:10');
  assert.ok(node(layoutGraph(zones, collapsed, {}), 's:101'));
});

test('manual drag offsets affect only coordinates, not IDs, data, parent or edges; reset restores layout', () => {
  const original = JSON.stringify(zones);
  const before = layoutGraph(zones, new Set(), {});
  const after = layoutGraph(zones, new Set(), { 'z:10': { dx: 60, dy: -25 }, 's:101': { dx: -20, dy: 50 } });
  assert.deepEqual(after.edges, before.edges);
  assert.equal(node(after, 'z:10').x, node(before, 'z:10').x + 60);
  assert.equal(node(after, 'z:10').y, node(before, 'z:10').y - 25);
  assert.equal(node(after, 's:101').parent, 'z:10');
  assert.equal(JSON.stringify(zones), original);
  assert.deepEqual(layoutGraph(zones, new Set(), {}), before);
  assert.equal(node(layoutGraph(zones, new Set(), { 'z:10': { dx: 'bad', dy: 0 } }), 'z:10').x, node(before, 'z:10').x);
});

test('canvas storage identity fails closed for missing, invalid or mixed tenants', () => {
  assert.equal(tenantKey(zones), '42');
  assert.equal(tenantKey([]), null);
  assert.equal(tenantKey([{ tenant_id: 0 }]), null);
  assert.equal(tenantKey([{ tenant_id: 42 }, {}]), null);
  assert.equal(tenantKey([{ tenant_id: 42 }, { tenant_id: 43 }]), null);
  assert.equal(tenantKey([{ tenant_id: '9' }]), '9');
});

test('sub-zone metrics do not claim zero online when the API has no live counts', () => {
  assert.deepEqual(stats(zones[0]), { total: 200, online: 180, offline: 20 });
  assert.deepEqual(stats(zones[0].sub_zones[0]), { total: 80, online: null, offline: null });
  assert.deepEqual(stats({ customer_count: 0, online_count: 0 }), { total: 0, online: 0, offline: 0 });
});

test('view toggle reuses existing edit modal and validated sub-zone API, with visual-only pointer handlers', () => {
  const js = read('public/js/zone-canvas.js'), pop = read('public/js/pop-reseller-admin.js'), app = read('public/js/admin-app.js');
  assert.match(pop, /List View/); assert.match(pop, /Canvas View/);
  assert.match(pop, /window\.innerWidth >= 768/); assert.match(pop, /zoneViewPref:/);
  assert.match(pop, /apiRequest\('\/zones\/' \+ encodeURIComponent\(zoneId\) \+ '\/sub-zones', \{ method: 'POST'/);
  assert.match(js, /data-action="edit-zone"/); assert.match(js, /data-collapse/);
  assert.match(js, /zoneCanvasLayout:v2:/); assert.match(js, /localStorage\.setItem/);
  assert.match(js, /data-addsub/); assert.match(js, /sub_zone_id=/);
  assert.match(app, /customerQuery\.set\('sub_zone_id', coverageScope\.subZoneId\)/);
  assert.match(app, /Clear area filter/);
  assert.match(app, /replace && url === '\/admin\/customers\/all' && customerCoverageScope\(\)/);
  const drag = js.slice(js.indexOf('function pointerDown'), js.indexOf('shell.addEventListener'));
  assert.doesNotMatch(drag, /fetch\(|apiRequest\(|onAddSubZone\(|\.parent\s*=|\.zone_id\s*=|\.pop_id\s*=/);
  assert.match(drag, /session\.offsets\[completed\.n\.key\]/);
});

test('canvas exposes complete scoped customer actions on node and full controls, respecting access and archive status', () => {
  const { subZoneActions, customerControls, initialSelection } = require('../public/js/zone-canvas');
  const z = zones[0], sub = z.sub_zones[1];
  for (const compact of [false, true]) {
    const html = subZoneActions(z, sub, true, compact);
    assert.match(html, /data-action="assign-sub-zone-customers" data-zone-id="10" data-id="102"/);
    assert.match(html, /href="\/admin\/customers\/add\?zone_id=10&amp;sub_zone_id=102"/);
    assert.match(html, /href="\/admin\/customers\/all\?zone_id=10&amp;sub_zone_id=102"/);
    for (const label of ['Assign Customers', 'Add New Customer', 'View Customers']) assert.ok(html.includes(label));
  }
  for (const html of [
    subZoneActions(z, sub, false),
    subZoneActions({ ...z, is_active: false }, sub, true),
    subZoneActions(z, { ...sub, is_active: false }, true)
  ]) {
    assert.doesNotMatch(html, /data-action="assign-sub-zone-customers"|\/admin\/customers\/add/);
    assert.match(html, /\/admin\/customers\/all\?zone_id=10&amp;sub_zone_id=102/);
  }
  assert.equal(subZoneActions(z, { id: 999, name: 'Wrong area' }, true), '');
  assert.equal(subZoneActions({ ...z, id: null }, sub, true), '');
  const g = layoutGraph(zones, new Set(), {});
  assert.equal(initialSelection(g.nodes), 's:101', 'first active sub-zone is ready on entering canvas');
  const parentHtml = customerControls(zones, node(g, 'z:10'), true);
  assert.match(parentHtml, /Choose a Sub-Zone/);
  assert.match(parentHtml, /<option value="s:102">Dakshin Para/);
  assert.doesNotMatch(parentHtml, /data-action="assign-sub-zone-customers"/, 'never assign until exact sub-zone is selected');
  const selectedHtml = customerControls(zones, node(g, 's:102'), true);
  assert.match(selectedHtml, /value="s:102" selected/);
  assert.match(selectedHtml, /Satmatha \/ <strong>Dakshin Para<\/strong>/);
  assert.match(selectedHtml, /data-id="102"/);
  assert.doesNotMatch(selectedHtml, /data-id="101"/);
  assert.match(subZoneActions(z, { ...sub, name: '<script>"bad"' }, true), /&lt;script&gt;&quot;bad&quot;/);
});

test('renderer opens an exact selected child from mobile and desktop controls, even if its parent is collapsed', () => {
  const vm = require('node:vm');
  // Exercise real renderZoneCanvas event handlers without a browser dependency.
  const element = () => ({
    innerHTML: '', style: {}, dataset: {}, hidden: false, listeners: {},
    addEventListener(type, cb) { this.listeners[type] = cb; },
    contains() { return true; }, querySelector() { return { focus() {} }; }
  });
  const shell = element(), canvas = { ...element(), clientWidth: 380, clientHeight: 440 };
  const world = element(), svg = element(), nodes = element(), inspector = element(), mobile = element();
  const minimap = element(), search = element(), empty = element(), zoom = element();
  const map = { '.zc-canvas': canvas, '.zc-world': world, '.zc-svg': svg, '.zc-nodes': nodes,
    '.zc-inspector': inspector, '.zc-mobile-customer-controls': mobile, '.zc-minimap': minimap,
    '.zc-search': search, '.zc-empty': empty, '.zc-zoom': zoom };
  shell.querySelector = selector => map[selector];
  const host = { ...element(), querySelector: selector => selector === '.zc-shell' ? shell : null };
  const picker = { value: 's:102', closest: selector => selector === '.zc-subzone-select' ? picker : null };
  mobile.contains = el => el === picker;
  const window = { document: {}, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    requestAnimationFrame: fn => { fn(); return 1; }, cancelAnimationFrame() {} };
  vm.runInNewContext(read('public/js/zone-canvas.js'), { window });
  window.renderZoneCanvas(host, zones, [], { canManageCustomers: true });
  assert.match(host.innerHTML, /zc-mobile-customer-controls[\s\S]*zc-canvas/);
  assert.match(nodes.innerHTML, /data-node-key="s:101"[\s\S]*Assign Customers/);
  assert.match(mobile.innerHTML, /data-id="101"/);
  assert.match(inspector.innerHTML, /data-id="101"/);
  assert.equal(mobile.hidden, false);
  const click = dataset => shell.listeners.click({ target: { closest: () => ({ dataset }) } });
  click({ collapse: 'z:10' });
  assert.doesNotMatch(nodes.innerHTML, /data-node-key="s:102"/);
  assert.match(mobile.innerHTML, /Choose a Sub-Zone/);
  shell.listeners.change({ target: picker });
  assert.match(nodes.innerHTML, /zc-node--sub is-selected" data-node-key="s:102"/);
  for (const region of [mobile, inspector]) {
    assert.match(region.innerHTML, /data-zone-id="10" data-id="102"/);
    assert.match(region.innerHTML, /\/admin\/customers\/add\?zone_id=10&amp;sub_zone_id=102/);
    assert.match(region.innerHTML, /\/admin\/customers\/all\?zone_id=10&amp;sub_zone_id=102/);
    assert.doesNotMatch(region.innerHTML, /data-id="101"/);
  }
  // Same delegated assignment handler accepts an inline node button or a panel button.
  const list = read('public/js/pop-reseller-admin.js');
  const source = list.slice(list.indexOf('  function bindSection(section, kind)'), list.indexOf('  async function savePopForm'));
  let clicked, handler;
  const section = { dataset: {}, contains: () => true, addEventListener: (name, cb) => { if (name === 'click') handler = cb; } };
  vm.runInNewContext(source + '\nbindSection(section, "pop");', {
    section, openSubZoneCustomerPicker: (_section, zoneId, subId) => { clicked = [zoneId, subId]; }
  });
  return handler({ target: { closest: () => ({ dataset: { action: 'assign-sub-zone-customers', zoneId: '10', id: '102' } }) } }).then(() => {
    assert.deepEqual(clicked, ['10', '102']);
    assert.match(list, /canManageCustomers: canManageSubZoneCustomers\(\)/);
    const css = read('public/css/admin-app.css');
    assert.match(css, /@media \(max-width: 767\.98px\)[\s\S]*\.zc-mobile-customer-controls \{ display: block/);
    assert.match(css, /\.zc-mobile-customer-controls \.zc-customer-actions > a \{ min-height: 44px/);
  });
});
