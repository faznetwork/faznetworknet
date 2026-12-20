// Zones Canvas View: vanilla JS + SVG cubic Bezier. Visual-only drag (localStorage).
(function () {
  function bezier(x1, y1, x2, y2) {
    var dx = Math.max(40, Math.abs(x2 - x1) / 2);
    return 'M ' + x1 + ' ' + y1 + ' C ' + (x1 + dx) + ' ' + y1 + ', ' + (x2 - dx) + ' ' + y2 + ', ' + x2 + ' ' + y2;
  }
  window.zoneCanvasBezier = bezier;
  var collapsed = {};
  window.renderZoneCanvas = function (host, zones, pops) {
    var tenantKey = 'zoneCanvasPos:' + (window.currentTenantId || 'root');
    var pos = {};
    try { pos = JSON.parse(localStorage.getItem(tenantKey) || '{}'); } catch (e) {}
    var scale = 1, panX = 0, panY = 0;
    host.innerHTML = '<div class="zc-toolbar"><button data-zc="out">-</button><span class="zc-zoom">100%</span><button data-zc="in">+</button>' +
      '<button data-zc="fit">Fit View</button><button data-zc="auto">Auto Layout</button>' +
      '<input class="zc-search" placeholder="Search / Focus"></div>' +
      '<div class="zc-canvas"><svg class="zc-svg"></svg><div class="zc-nodes"></div></div><div class="zc-inspector d-none"></div>';
    var canvas = host.querySelector('.zc-canvas'), svg = host.querySelector('.zc-svg'), nodesEl = host.querySelector('.zc-nodes');
    function layout() {
      var nodes = [], edges = [], y = 20;
      (zones || []).forEach(function (z) {
        var zy = y; nodes.push({ id: 'z' + z.id, x: 260, y: zy, label: z.name, kind: 'zone', data: z });
        var subs = collapsed[z.id] ? [] : (z.sub_zones || z.subZones || []);
        subs.forEach(function (s, i) {
          nodes.push({ id: 's' + s.id, x: 560, y: zy + i * 70, label: s.name, kind: 'sub', data: s, zone: z });
          edges.push(['z' + z.id, 's' + s.id]);
        });
        y += Math.max(90, subs.length * 70 + 20);
      });
      nodes.forEach(function (n) { if (pos[n.id]) { n.x = pos[n.id].x; n.y = pos[n.id].y; } });
      var byId = {}; nodes.forEach(function (n) { byId[n.id] = n; });
      svg.setAttribute('viewBox', '0 0 1000 ' + Math.max(400, y));
      svg.innerHTML = edges.map(function (e) {
        var a = byId[e[0]], b = byId[e[1]];
        return '<path d="' + bezier(a.x + 200, a.y + 25, b.x, b.y + 25) + '" class="zc-edge"/><circle cx="' + (a.x + 200) + '" cy="' + (a.y + 25) + '" r="4" class="zc-port"/>';
      }).join('');
      nodesEl.innerHTML = nodes.map(function (n) {
        return '<div class="zc-node" data-id="' + n.id + '" style="left:' + n.x + 'px;top:' + n.y + 'px"><strong>' + String(n.label || '').replace(/</g, '&lt;') + '</strong>' +
          (n.kind === 'zone' ? '<button data-collapse="' + n.data.id + '">' + (collapsed[n.data.id] ? 'Expand' : 'Collapse') + '</button><button data-addsub="' + n.data.id + '">+ Add Sub-Zone</button>' : '') + '</div>';
      }).join('');
      nodesEl.style.transform = 'translate(' + panX + 'px,' + panY + 'px) scale(' + scale + ')';
      svg.style.transform = nodesEl.style.transform;
      host.querySelector('.zc-zoom').textContent = Math.round(scale * 100) + '%';
      bind(nodes);
    }
    function bind(nodes) {
      nodesEl.querySelectorAll('.zc-node').forEach(function (el) {
        el.addEventListener('pointerdown', function (ev) {
          if (ev.target.tagName === 'BUTTON') return;
          var n = nodes.find(function (x) { return x.id === el.dataset.id; });
          var sx = ev.clientX, sy = ev.clientY, ox = n.x, oy = n.y;
          function move(e) { n.x = ox + (e.clientX - sx) / scale; n.y = oy + (e.clientY - sy) / scale; el.style.left = n.x + 'px'; el.style.top = n.y + 'px'; }
          function up() {
            document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up);
            pos[n.id] = { x: n.x, y: n.y }; // visual only, zero DB mutation
            try { localStorage.setItem(tenantKey, JSON.stringify(pos)); } catch (e) {}
            layout(); inspect(n);
          }
          document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
        });
      });
      nodesEl.querySelectorAll('[data-collapse]').forEach(function (b) {
        b.onclick = function () { collapsed[b.dataset.collapse] = !collapsed[b.dataset.collapse]; layout(); };
      });
      nodesEl.querySelectorAll('[data-addsub]').forEach(function (b) {
        b.onclick = async function () {
          var name = prompt('Sub-Zone name'); if (!name) return;
          await fetch('/api/zones/' + b.dataset.addsub + '/sub-zones', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: name }) });
          if (window.loadZonesAreas) window.loadZonesAreas();
        };
      });
    }
    function inspect(n) {
      var box = host.querySelector('.zc-inspector'); var d = n.data || {};
      box.classList.remove('d-none');
      box.innerHTML = '<strong>' + String(n.label || '').replace(/</g, '&lt;') + '</strong><div>Customers: ' + (d.customer_count || 0) +
        ' · Online: ' + (d.online_count || 0) + '</div><div>' + (d.fiber_box || '') + '</div>' +
        '<a href="/admin/customers?zone_id=' + (n.zone ? n.zone.id : d.id) + '">View Customers</a>';
    }
    host.querySelectorAll('[data-zc]').forEach(function (b) {
      b.onclick = function () {
        if (b.dataset.zc === 'in') scale = Math.min(2, scale + 0.1);
        if (b.dataset.zc === 'out') scale = Math.max(0.3, scale - 0.1);
        if (b.dataset.zc === 'fit') { scale = 1; panX = panY = 0; }
        if (b.dataset.zc === 'auto') { pos = {}; try { localStorage.removeItem(tenantKey); } catch (e) {} }
        layout();
      };
    });
    canvas.addEventListener('wheel', function (e) { e.preventDefault(); scale = Math.max(0.3, Math.min(2, scale - Math.sign(e.deltaY) * 0.05)); layout(); }, { passive: false });
    canvas.addEventListener('pointerdown', function (e) {
      if (e.target !== canvas && e.target !== svg) return;
      var sx = e.clientX, sy = e.clientY, ox = panX, oy = panY;
      function move(ev) { panX = ox + ev.clientX - sx; panY = oy + ev.clientY - sy; layout(); }
      function up() { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); }
      document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
    });
    host.querySelector('.zc-search').addEventListener('input', function (e) {
      var q = e.target.value.toLowerCase();
      nodesEl.querySelectorAll('.zc-node').forEach(function (el) { el.style.opacity = el.textContent.toLowerCase().includes(q) ? 1 : 0.25; });
    });
    layout();
  };
})();
