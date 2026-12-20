// Zones & Areas: dependency-free, visual-only SVG/HTML network canvas.
(function (global) {
  'use strict';
  const SIZES = { pop: [154, 88], zone: [202, 126], sub: [214, 118] };
  const sessions = new Map();
  const safeId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? String(Number(value)) : null;
  const esc = value => String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  const icon = name => '<i class="bi bi-' + name + '" aria-hidden="true"></i>';
  const count = value => value == null || value === '' || !Number.isFinite(Number(value)) || Number(value) < 0 ? null : Number(value);
  const fmt = value => value == null ? '—' : Number(value).toLocaleString('en-BD');
  const children = zone => Array.isArray(zone.sub_zones) ? zone.sub_zones : [];

  function tenantKey(zones) {
    // Only use the server-provided tenant id. Missing/mixed identity means no
    // persisted layout; there is deliberately no shared or inferred fallback.
    const ids = (Array.isArray(zones) ? zones : []).map(z => safeId(z.tenant_id));
    return ids.length && ids.every(id => id && id === ids[0]) ? ids[0] : null;
  }
  function bezier(x1, y1, x2, y2) {
    const dx = Math.max(24, Math.abs(x2 - x1) * 0.55);
    return 'M ' + x1 + ' ' + y1 + ' C ' + (x1 + dx) + ' ' + y1 + ', ' + (x2 - dx) + ' ' + y2 + ', ' + x2 + ' ' + y2;
  }
  function stats(data) {
    const total = count(data.customer_count);
    const online = count(data.online_count);
    const suppliedOffline = count(data.offline_count);
    const offline = suppliedOffline !== null ? suppliedOffline : total !== null && online !== null && online <= total ? total - online : null;
    return { total, online, offline };
  }
  function layoutGraph(zones, collapsed, offsets) {
    const nodes = [], edges = [], groups = new Map();
    (Array.isArray(zones) ? zones : []).forEach(zone => {
      const id = safeId(zone.id); if (!id) return;
      const popId = safeId(zone.pop_id), key = popId ? 'p:' + popId : 'p:direct';
      if (!groups.has(key)) groups.set(key, { key, name: popId ? String(zone.pop_name || 'POP #' + popId) : 'Direct', zones: [] });
      groups.get(key).zones.push(zone);
    });
    let y = 22;
    function put(node, x, top) {
      const [w, h] = SIZES[node.kind];
      const offset = offsets && Object.prototype.hasOwnProperty.call(offsets, node.key) ? offsets[node.key] : null;
      const validOffset = offset && Number.isFinite(offset.dx) && Number.isFinite(offset.dy) && Math.abs(offset.dx) <= 100000 && Math.abs(offset.dy) <= 100000;
      const n = { ...node, x: x + (validOffset ? offset.dx : 0), y: top + (validOffset ? offset.dy : 0), baseX: x, baseY: top, w, h };
      nodes.push(n); return n;
    }
    groups.forEach(group => {
      const first = y;
      const rootStats = group.zones.map(stats);
      const sum = field => rootStats.every(s => s[field] !== null) ? rootStats.reduce((a, s) => a + s[field], 0) : null;
      group.zones.forEach(z => {
        const key = 'z:' + safeId(z.id);
        const subs = collapsed.has(key) ? [] : children(z).filter(s => safeId(s.id));
        const subStep = SIZES.sub[1] + 16;
        const subSpan = subs.length ? subs.length * subStep - 16 : 0;
        const span = Math.max(SIZES.zone[1], subSpan);
        put({ key, kind: 'zone', name: z.name, data: z, zone: z, popName: group.name, subCount: children(z).length, parent: group.key }, 220, y + (span - SIZES.zone[1]) / 2);
        edges.push([group.key, key]);
        subs.forEach((s, i) => {
          const subKey = 's:' + safeId(s.id);
          put({ key: subKey, kind: 'sub', name: s.name, data: s, zone: z, popName: group.name, parent: key }, 478, y + (span - subSpan) / 2 + i * subStep);
          edges.push([key, subKey]);
        });
        y += span + 26;
      });
      put({ key: group.key, kind: 'pop', name: group.name, popName: group.name, subCount: group.zones.length, data: { customer_count: sum('total'), online_count: sum('online'), offline_count: sum('offline') } }, 18, first + (y - first - 26 - SIZES.pop[1]) / 2);
      y += 20;
    });
    return { nodes, edges };
  }
  // The exact same scoped links and delegated assignment action are used
  // by the node card and the unscaled customer controls.
  function subZoneActions(zone, sub, canManage, compact = false) {
    const zoneId = safeId(zone?.id), subId = safeId(sub?.id);
    if (!zoneId || !subId || !children(zone).some(child => safeId(child.id) === subId)) return '';
    const allowed = canManage === true && zone.is_active !== false && sub.is_active !== false;
    const scope = '?zone_id=' + encodeURIComponent(zoneId) + '&amp;sub_zone_id=' + encodeURIComponent(subId);
    const label = (full, short) => compact ? short : full;
    const attr = full => ' title="' + full + '" aria-label="' + full + ' for ' + esc(sub.name) + '"';
    return '<div class="zc-customer-actions' + (compact ? ' zc-customer-actions--compact' : '') + '">' +
      (allowed ? '<button type="button" class="zc-primary" data-action="assign-sub-zone-customers" data-zone-id="' + esc(zoneId) + '" data-id="' + esc(subId) + '"' + attr('Assign Customers') + '>' + icon('person-check') + ' ' + label('Assign Customers', 'Assign') + '</button>' +
        '<a class="zc-action-link" href="/admin/customers/add' + scope + '"' + attr('Add New Customer') + '>' + icon('person-plus') + ' ' + label('Add New Customer', 'Add') + '</a>' : '') +
      '<a class="zc-action-link" href="/admin/customers/all' + scope + '"' + attr('View Customers') + '>' + icon('people') + ' ' + label('View Customers', 'View') + '</a></div>';
  }

  function subZonePicker(zones, selected) {
    const groups = (Array.isArray(zones) ? zones : []).filter(z => safeId(z.id) && children(z).some(s => safeId(s.id)));
    if (!groups.length) return '';
    const selectedKey = selected?.kind === 'sub' ? selected.key : '';
    return '<label class="zc-subzone-picker"><span>Sub-Zone</span><select class="zc-subzone-select" aria-label="Select sub-zone for customer actions">' +
      '<option value=""' + (!selectedKey ? ' selected' : '') + '>Choose a Sub-Zone</option>' +
      groups.map(z => '<optgroup label="' + esc(z.name) + '">' + children(z).filter(s => safeId(s.id)).map(s => {
        const key = 's:' + safeId(s.id);
        return '<option value="' + esc(key) + '"' + (key === selectedKey ? ' selected' : '') + '>' +
          esc(s.name) + ' · ' + fmt(count(s.customer_count)) + ' customers' + (z.is_active === false || s.is_active === false ? ' (Archived)' : '') + '</option>';
      }).join('') + '</optgroup>').join('') + '</select></label>';
  }

  function customerControls(zones, selected, canManage) {
    const picker = subZonePicker(zones, selected);
    if (!picker) return '';
    return '<div class="zc-customer-controls"><div class="zc-customer-controls-title">' + icon('people') + ' Customer actions</div>' + picker +
      (selected?.kind === 'sub' ? '<div class="zc-customer-context">' + esc(selected.zone.name) + ' / <strong>' + esc(selected.name) + '</strong></div>' +
        subZoneActions(selected.zone, selected.data, canManage) : '<div class="zc-customer-context">Choose a Sub-Zone to ' + (canManage ? 'assign, add or view' : 'view') + ' its customers.</div>') + '</div>';
  }

  function initialSelection(nodes) {
    return nodes.find(n => n.kind === 'sub' && n.data.is_active !== false && n.zone?.is_active !== false)?.key ||
      nodes.find(n => n.kind === 'zone')?.key || null;
  }

  const api = { bezier, tenantKey, layoutGraph, stats, subZoneActions, subZonePicker, customerControls, initialSelection };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (!global || !global.document) return;
  global.zoneCanvasBezier = bezier;
  global.zoneCanvasTenantKey = tenantKey;

  function readLayout(key) {
    if (!key) return {};
    try {
      const parsed = JSON.parse(global.localStorage.getItem(key) || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) { return {}; }
  }
  function disposeZoneCanvas(host) {
    if (host && typeof host._disposeZoneCanvas === 'function') host._disposeZoneCanvas();
  }
  global.disposeZoneCanvas = disposeZoneCanvas;
  global.renderZoneCanvas = function (host, zones, pops, options) {
    disposeZoneCanvas(host);
    const opts = options || {};
    // List View supplies its own role decision so the two views cannot diverge.
    const canManage = opts.canManageCustomers === true;
    const tenant = tenantKey(zones);
    const storageKey = tenant ? 'zoneCanvasLayout:v2:' + tenant : null;
    let session = tenant ? sessions.get(tenant) : null;
    if (!session) {
      session = { selected: null, collapsed: new Set(), offsets: readLayout(storageKey) };
      if (tenant) sessions.set(tenant, session);
    }
    let zoom = 1, panX = 0, panY = 0, graph, activeForm = null, drag = null, disposed = false, observer, frame;
    host.innerHTML = '<div class="zc-shell"><div class="zc-workspace"><div class="zc-main">' +
      '<div class="zc-toolbar"><div class="zc-tools"><button type="button" data-zc="out" class="zc-icon-btn" aria-label="Zoom out">' + icon('dash-lg') + '</button><span class="zc-zoom" aria-live="polite">100%</span><button type="button" data-zc="in" class="zc-icon-btn" aria-label="Zoom in">' + icon('plus-lg') + '</button></div>' +
      '<div class="zc-tools"><button type="button" data-zc="fit">' + icon('arrows-fullscreen') + ' Fit View</button><button type="button" data-zc="auto">' + icon('diagram-3') + ' Auto Layout</button></div>' +
      '<label class="zc-search-wrap">' + icon('search') + '<input type="search" class="zc-search" aria-label="Search zones or sub-zones" placeholder="Search / Focus"></label></div>' +
      '<div class="zc-mobile-customer-controls" hidden></div>' +
      '<div class="zc-canvas" aria-label="Interactive POP, zone and sub-zone hierarchy"><div class="zc-world"><svg class="zc-svg" width="1" height="1" aria-hidden="true"></svg><div class="zc-nodes"></div></div>' +
      '<div class="zc-empty" hidden>No zones configured yet. Use Add Zone to create a coverage area.</div><div class="zc-canvas-hint">' + icon('arrows-move') + ' Drag to pan · Scroll to zoom</div><svg class="zc-minimap" viewBox="0 0 112 76" aria-hidden="true"></svg></div></div>' +
      '<aside class="zc-inspector" aria-label="Node details"></aside></div></div>';
    const shell = host.querySelector('.zc-shell'), canvas = shell.querySelector('.zc-canvas'), world = shell.querySelector('.zc-world');
    const svg = shell.querySelector('.zc-svg'), nodesEl = shell.querySelector('.zc-nodes'), inspector = shell.querySelector('.zc-inspector'), mobileControls = shell.querySelector('.zc-mobile-customer-controls'), minimap = shell.querySelector('.zc-minimap'), search = shell.querySelector('.zc-search');
    const nodeByKey = key => graph.nodes.find(n => n.key === key);
    function bounds() {
      if (!graph.nodes.length) return { left: 0, top: 0, right: 1, bottom: 1 };
      return graph.nodes.reduce((b, n) => ({ left: Math.min(b.left, n.x), top: Math.min(b.top, n.y), right: Math.max(b.right, n.x + n.w), bottom: Math.max(b.bottom, n.y + n.h) }), { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity });
    }
    function persist() {
      if (!storageKey) return;
      try { global.localStorage.setItem(storageKey, JSON.stringify(session.offsets)); } catch (_) { /* visual state can remain in memory */ }
    }
    function minimapUpdate() {
      const b = bounds(), width = Math.max(1, b.right - b.left), height = Math.max(1, b.bottom - b.top);
      const scale = Math.min(96 / width, 60 / height), x = v => 8 + (v - b.left) * scale, y = v => 8 + (v - b.top) * scale;
      minimap.innerHTML = graph.nodes.map(n => '<rect class="zc-mini-node" x="' + x(n.x) + '" y="' + y(n.y) + '" width="' + n.w * scale + '" height="' + n.h * scale + '" rx="1.5"/>').join('') +
        '<rect class="zc-mini-view" x="' + x(-panX / zoom) + '" y="' + y(-panY / zoom) + '" width="' + canvas.clientWidth / zoom * scale + '" height="' + canvas.clientHeight / zoom * scale + '" rx="2"/>';
    }
    function transform() {
      world.style.transform = 'translate(' + panX + 'px,' + panY + 'px) scale(' + zoom + ')';
      shell.querySelector('.zc-zoom').textContent = Math.round(zoom * 100) + '%';
      minimapUpdate();
    }
    function fit() {
      if (!canvas.clientWidth || !canvas.clientHeight || !graph.nodes.length) return;
      const b = bounds(), w = b.right - b.left, h = b.bottom - b.top;
      zoom = Math.max(0.08, Math.min(1.15, (canvas.clientWidth - 36) / Math.max(w, 1), (canvas.clientHeight - 40) / Math.max(h, 1)));
      panX = (canvas.clientWidth - w * zoom) / 2 - b.left * zoom;
      panY = (canvas.clientHeight - h * zoom) / 2 - b.top * zoom;
      transform();
    }
    function zoomAt(factor, x, y) {
      const old = zoom;
      zoom = Math.max(0.08, Math.min(2.4, zoom * factor));
      panX = x - (x - panX) * zoom / old; panY = y - (y - panY) * zoom / old;
      transform();
    }
    function drawEdges() {
      const map = new Map(graph.nodes.map(n => [n.key, n]));
      svg.innerHTML = graph.edges.map(([from, to]) => {
        const a = map.get(from), b = map.get(to);
        return '<path class="zc-edge' + (session.selected === from || session.selected === to ? ' is-selected' : '') + '" d="' + bezier(a.x + a.w, a.y + a.h / 2, b.x, b.y + b.h / 2) + '"/>';
      }).join('');
      minimapUpdate();
    }
    function kindLabel(n) { return n.kind === 'pop' ? (n.name === 'Direct' ? 'Direct' : 'POP') : n.kind === 'zone' ? 'Zone' : 'Sub-zone'; }
    function kindIcon(n) { return icon(n.kind === 'pop' ? 'server' : n.kind === 'zone' ? 'map' : 'geo-alt'); }
    function nodeCard(n) {
      const s = stats(n.data), closed = session.collapsed.has(n.key);
      return '<article class="zc-node zc-node--' + n.kind + (session.selected === n.key ? ' is-selected' : '') + '" data-node-key="' + esc(n.key) + '" style="left:' + n.x + 'px;top:' + n.y + 'px;width:' + n.w + 'px;height:' + n.h + 'px">' +
        (n.parent ? '<span class="zc-port zc-port-in"></span>' : '') + (n.kind !== 'sub' ? '<span class="zc-port zc-port-out"></span>' : '') +
        '<div class="zc-node-heading"><span class="zc-node-icon">' + kindIcon(n) + '</span><div class="zc-node-identity"><span class="zc-kind">' + kindLabel(n) + (n.kind === 'zone' ? ' · ' + n.subCount + ' areas' : n.kind === 'pop' ? ' · ' + n.subCount + ' zones' : '') + '</span><button type="button" class="zc-name" data-select="' + esc(n.key) + '" title="' + esc(n.name) + '" aria-label="Select ' + esc(n.name) + '">' + esc(n.name) + '</button></div>' +
        (n.kind === 'zone' ? '<button type="button" class="zc-collapse" data-collapse="' + esc(n.key) + '" aria-expanded="' + !closed + '" aria-label="' + (closed ? 'Expand ' : 'Collapse ') + esc(n.name) + '" title="' + (closed ? 'Expand' : 'Collapse') + '">' + icon(closed ? 'chevron-down' : 'chevron-up') + '</button>' : '') + '</div>' +
        '<div class="zc-node-metrics"><span><strong>' + fmt(s.total) + '</strong> <span class="zc-muted">' + (n.kind === 'pop' ? 'zone customers' : 'customers') + '</span></span>' + (s.online === null || n.kind === 'pop' ? '' : '<span class="zc-online"><span class="zc-live-dot"></span>' + fmt(s.online) + ' online</span>') + '</div>' +
        (n.kind === 'zone' ? '<div class="zc-node-footer"><span class="zc-muted">' + (closed ? 'Collapsed' : s.offline === null ? 'Offline —' : fmt(s.offline) + ' offline') + '</span><button type="button" data-addsub="' + esc(n.key) + '">' + icon('plus-lg') + ' Add Sub-Zone</button></div>' : n.kind === 'sub' ? subZoneActions(n.zone, n.data, canManage, true) : '') + '</article>';
    }
    function renderNodes() { nodesEl.innerHTML = graph.nodes.map(nodeCard).join(''); drawEdges(); }
    function inspect() {
      const n = nodeByKey(session.selected);
      const controls = customerControls(zones, n, canManage);
      mobileControls.innerHTML = controls;
      mobileControls.hidden = !controls;
      if (!n) { inspector.innerHTML = '<div class="zc-inspector-title">Node Details</div><div class="zc-desktop-customer-controls">' + controls + '</div><div class="zc-inspector-empty">Select a zone or sub-zone to view its details.</div>'; return; }
      const s = stats(n.data), zone = n.zone, active = n.data.is_active !== false;
      const percent = s.total > 0 && s.online !== null && s.online <= s.total ? s.online / s.total * 100 : null;
      const fact = (label, value) => '<div><dt>' + label + '</dt><dd>' + esc(value == null || value === '' ? 'Not set' : value) + '</dd></div>';
      const customerHref = zone ? '/admin/customers/all?zone_id=' + encodeURIComponent(zone.id) + (n.kind === 'sub' ? '&amp;sub_zone_id=' + encodeURIComponent(n.data.id) : '') : '';
      inspector.innerHTML = '<div class="zc-inspector-title">Node Details<button type="button" class="zc-icon-btn" data-clear aria-label="Clear selection">' + icon('x-lg') + '</button></div>' +
        '<div class="zc-entity"><span class="zc-entity-icon">' + kindIcon(n) + '</span><div><span class="zc-kind">' + kindLabel(n) + '</span><h2>' + esc(n.name) + '</h2></div></div>' +
        '<div class="zc-desktop-customer-controls">' + controls + '</div>' +
        '<div class="zc-status-row">' + (n.kind !== 'pop' ? '<span class="zc-status' + (!active ? ' is-archived' : '') + '"><span class="zc-live-dot"></span>' + (active ? 'Active' : 'Archived') + '</span>' : '') + (n.subCount != null ? '<span class="zc-muted">' + n.subCount + (n.kind === 'pop' ? ' zones' : ' sub-zones') + '</span>' : '') + '</div>' +
        '<div class="zc-info-title">Network information</div><dl class="zc-facts">' + fact('POP / Direct', n.popName) + (n.kind === 'sub' ? fact('Parent Zone', zone.name) : '') + (zone ? fact('Fiber TJ / Splitter Box', zone.fiber_box) : '') + '</dl>' +
        '<div class="zc-customer-panel"><div class="zc-muted">' + (n.kind === 'pop' ? 'Zone customers' : 'Total customers') + '</div><div class="zc-customer-total">' + fmt(s.total) + '</div>' +
        (percent === null ? '' : '<div class="zc-rate"><span class="zc-online">' + percent.toFixed(1) + '% online</span></div><div class="zc-progress" role="progressbar" aria-label="Online customers" aria-valuenow="' + percent.toFixed(1) + '" aria-valuemin="0" aria-valuemax="100"><span style="width:' + percent + '%"></span></div>') +
        '<div class="zc-two-stats"><div><span class="zc-muted">Online</span><strong class="zc-online">' + fmt(s.online) + '</strong></div><div><span class="zc-muted">Offline</span><strong class="zc-offline">' + fmt(s.offline) + '</strong></div></div>' + (s.online === null ? '<p class="zc-unavailable">Live status is not available for this area.</p>' : '') + '</div>' +
        (zone ? '<div class="zc-actions"><button type="button" class="' + (n.kind === 'sub' ? '' : 'zc-primary') + '" data-action="edit-zone" data-id="' + esc(zone.id) + '">' + icon('pencil') + ' Edit Zone</button>' +
          (n.kind === 'zone' ? '<button type="button" data-addsub="' + esc(n.key) + '">' + icon('plus-lg') + ' Add Sub-Zone</button><a class="zc-action-link" href="' + customerHref + '">' + icon('people') + ' View Customers ' + icon('arrow-up-right') + '</a>' : '') + '</div>' : '') +
        (activeForm === n.key ? '<form class="zc-add-form" data-zone-key="' + esc(n.key) + '"><label>Sub-zone name<input name="name" maxlength="150" required autocomplete="off" aria-label="Sub-zone name"></label><div class="zc-form-error" role="alert" hidden></div><div class="zc-form-actions"><button type="button" data-cancel-sub>Cancel</button><button type="submit" class="zc-primary">Add</button></div></form>' : '');
    }
    function render() {
      graph = layoutGraph(zones, session.collapsed, session.offsets);
      if (session.selected && !nodeByKey(session.selected)) session.selected = null;
      shell.querySelector('.zc-empty').hidden = graph.nodes.length > 0;
      renderNodes(); inspect(); transform();
    }
    function select(key, revealActions = false) {
      session.selected = key; activeForm = null; renderNodes(); inspect();
      // A mobile tap on a graph node should bring the unscaled controls into
      // reach. Never scroll on a drag, background pan, or data refresh.
      if (revealActions && nodeByKey(key)?.kind === 'sub' && mobileControls.getClientRects?.().length) {
        mobileControls.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      }
    }
    function focusNode(n) {
      if (n.kind === 'sub') session.collapsed.delete(n.parent);
      session.selected = n.key; activeForm = null; render();
      const current = nodeByKey(n.key); if (!current) return;
      zoom = Math.max(0.75, Math.min(zoom, 1.15));
      panX = canvas.clientWidth / 2 - (current.x + current.w / 2) * zoom;
      panY = canvas.clientHeight / 2 - (current.y + current.h / 2) * zoom;
      transform();
    }
    function onSubZoneChange(event) {
      const picker = event.target.closest('.zc-subzone-select');
      if (!picker || !shell.contains(picker)) return;
      if (!picker.value) {
        const current = nodeByKey(session.selected);
        select(current?.kind === 'sub' ? current.parent : current?.key || null);
        return;
      }
      const all = layoutGraph(zones, new Set(), session.offsets).nodes;
      const sub = all.find(item => item.kind === 'sub' && item.key === picker.value);
      if (sub) {
        const wasMobile = mobileControls.contains(picker);
        focusNode(sub);
        (wasMobile ? mobileControls : inspector).querySelector('.zc-subzone-select')?.focus({ preventScroll: true });
      }
    }
    function onClick(event) {
      const el = event.target.closest('button'); if (!el || !shell.contains(el)) return;
      const d = el.dataset;
      if (d.zc === 'out') zoomAt(1 / 1.2, canvas.clientWidth / 2, canvas.clientHeight / 2);
      if (d.zc === 'in') zoomAt(1.2, canvas.clientWidth / 2, canvas.clientHeight / 2);
      if (d.zc === 'fit') fit();
      if (d.zc === 'auto') { session.offsets = {}; if (storageKey) try { global.localStorage.removeItem(storageKey); } catch (_) {} render(); fit(); }
      if (d.select) select(d.select, true);
      if (d.collapse) {
        if (session.collapsed.has(d.collapse)) session.collapsed.delete(d.collapse);
        else { session.collapsed.add(d.collapse); if (nodeByKey(session.selected)?.parent === d.collapse) session.selected = d.collapse; }
        activeForm = null; render();
      }
      if (d.addsub) { const n = nodeByKey(d.addsub); if (!n || n.kind !== 'zone') return; select(n.key); activeForm = n.key; inspect(); inspector.querySelector('input[name="name"]')?.focus(); }
      if ('cancelSub' in d) { activeForm = null; inspect(); }
      if ('clear' in d) select(null);
    }
    async function onSubmit(event) {
      const form = event.target.closest('.zc-add-form'); if (!form || !shell.contains(form)) return;
      event.preventDefault();
      const n = nodeByKey(form.dataset.zoneKey), input = form.elements.name, name = String(input.value || '').trim();
      if (!n || n.kind !== 'zone' || !name || form.dataset.busy === '1' || typeof opts.onAddSubZone !== 'function') return;
      const submit = form.querySelector('button[type="submit"]'), error = form.querySelector('.zc-form-error');
      form.dataset.busy = '1'; submit.disabled = true; error.hidden = true;
      try {
        // Explicit form submission is the only backend mutation in the canvas.
        session.collapsed.delete(n.key);
        await opts.onAddSubZone(n.zone.id, name);
        activeForm = null;
        if (!disposed) inspect();
      } catch (err) { if (!disposed) { error.textContent = err.message || 'Unable to add sub-zone.'; error.hidden = false; } }
      finally { delete form.dataset.busy; submit.disabled = false; }
    }
    function onSearch() {
      const q = search.value.trim().toLowerCase(); if (!q) return;
      const all = layoutGraph(zones, new Set(), session.offsets).nodes;
      const n = all.find(item => String(item.name || '').toLowerCase() === q) || all.find(item => String(item.name || '').toLowerCase().includes(q));
      if (n) focusNode(n);
    }
    function onWheel(e) { e.preventDefault(); const r = canvas.getBoundingClientRect(); zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top); }
    function pointerDown(e) {
      if (e.button !== 0 || e.target.closest('button, input, a, form')) return;
      const el = e.target.closest('[data-node-key]'), n = el ? nodeByKey(el.dataset.nodeKey) : null;
      drag = { pointer: e.pointerId, n, el, sx: e.clientX, sy: e.clientY, x: n ? n.x : panX, y: n ? n.y : panY, moved: false };
      canvas.setPointerCapture(e.pointerId); canvas.classList.add('is-dragging');
    }
    function pointerMove(e) {
      if (!drag || drag.pointer !== e.pointerId) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (Math.abs(dx) + Math.abs(dy) > 5) drag.moved = true;
      if (!drag.moved) return;
      if (drag.n) {
        drag.n.x = drag.x + dx / zoom; drag.n.y = drag.y + dy / zoom;
        drag.el.style.left = drag.n.x + 'px'; drag.el.style.top = drag.n.y + 'px'; drawEdges();
      } else { panX = drag.x + dx; panY = drag.y + dy; transform(); }
    }
    function finishDrag(e, cancelled) {
      if (!drag || drag.pointer !== e.pointerId) return;
      const completed = drag; drag = null; canvas.classList.remove('is-dragging');
      if (completed.n && completed.moved && !cancelled) {
        // Visual offsets only. No hierarchy, customer or backend data changes.
        session.offsets[completed.n.key] = { dx: completed.n.x - completed.n.baseX, dy: completed.n.y - completed.n.baseY };
        persist();
      }
      if (completed.n && !completed.moved && !cancelled) select(completed.n.key, true);
      else if (cancelled && completed.n) render();
    }
    shell.addEventListener('click', onClick); shell.addEventListener('change', onSubZoneChange); shell.addEventListener('submit', onSubmit); search.addEventListener('input', onSearch);
    canvas.addEventListener('wheel', onWheel, { passive: false }); canvas.addEventListener('pointerdown', pointerDown); canvas.addEventListener('pointermove', pointerMove);
    canvas.addEventListener('pointerup', e => finishDrag(e, false)); canvas.addEventListener('pointercancel', e => finishDrag(e, true)); canvas.addEventListener('lostpointercapture', e => finishDrag(e, true));
    graph = layoutGraph(zones, session.collapsed, session.offsets);
    if (!nodeByKey(session.selected)) session.selected = initialSelection(graph.nodes);
    render(); frame = global.requestAnimationFrame(fit);
    if (typeof global.ResizeObserver === 'function') { let width = 0; observer = new global.ResizeObserver(() => { if (canvas.clientWidth > 0 && Math.abs(canvas.clientWidth - width) > 4) { width = canvas.clientWidth; fit(); } }); observer.observe(canvas); }
    host._disposeZoneCanvas = () => { disposed = true; if (observer) observer.disconnect(); if (frame != null) global.cancelAnimationFrame(frame); delete host._disposeZoneCanvas; };
  };
})(typeof window !== 'undefined' ? window : null);
