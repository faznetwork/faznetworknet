/* Manage Customer Router: ?mode=remote (direct online access) or
   ?mode=app (FAZ Care 6-digit sessions). One clean card per mode. */
(function () {
  var input = document.getElementById("mcrSearch");
  if (!input) return;
  function t(k, f) { if (window.FazI18n && window.FazI18n.t) { var v = window.FazI18n.t(k); if (v && v !== k) return v; } return f; }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  async function api(url, opts) {
    var r = await fetch(url, Object.assign({ signal: !opts && window.AbortSignal?.timeout?.(12000) || undefined, credentials: "same-origin",
      headers: { Accept: "application/json", "Content-Type": "application/json" } }, opts || {}));
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok || d.success !== true) throw new Error(d.message || "Request failed");
    return d;
  }
  var mode = new URLSearchParams(location.search).get("mode") === "app" ? "app" : "remote";
  var results = document.getElementById("mcrResults");
  var selected = document.getElementById("mcrSelected");
  function renderMode() {
    var app = mode === "app";
    document.getElementById("mcrRefreshGroup").classList.toggle("d-none", app);
    document.getElementById("mcrFilters").classList.toggle("d-none", app);
    document.querySelectorAll("[data-mcr-mode]").forEach(function (b) {
      b.setAttribute("aria-pressed", String(b.dataset.mcrMode === mode));
    });
    document.getElementById("mcrTitle").textContent = app ? t("faz_care_app", "FAZ Care App") : t("remote_management", "Remote Management");
    document.getElementById("mcrSubtitle").textContent = app
      ? t("mcr_app_subtitle", "Customer-assisted access with a 6-digit code — works offline or after reset.") : "";
    document.getElementById("mcrIcon").className = "bi " + (app ? "bi-phone" : "bi-router");
    document.getElementById("mcrCareRow").classList.toggle("d-none", !app);
    document.getElementById("mcrOnlineSection").classList.toggle("d-none", app);
  }
  input.focus();

  function pill(c) {
    return el("span", "badge rounded-pill " + (c.online ? "text-bg-success" : "text-bg-secondary"),
      c.online ? t("mcr_online", "Online") : t("mcr_offline", "Offline"));
  }
  function meta(c) {
    return [c.phone, c.package, c.mac, c.liveIp,
      c.port ? (c.protocol || "http") + ":" + c.port : null].filter(Boolean).join(" · ");
  }

  /* Inline FAZ Care code panel: one flow for customer or guest code. */
  var codePanel = document.getElementById("mcrCodePanel");
  var poll = null;
  function startCode(label, createUrl, statusUrl, stopUrl, triggerBtn) {
    clearInterval(poll);
    codePanel.classList.remove("d-none");
    codePanel.replaceChildren();
    var box = el("div", "border rounded-4 p-3 p-md-4 text-center");
    box.appendChild(el("div", "small text-body-secondary mb-1", label));
    var codeEl = el("div", "fw-bold font-monospace", "------");
    codeEl.style.cssText = "font-size:clamp(2.4rem,9vw,3.4rem);letter-spacing:.3em;line-height:1.1";
    box.appendChild(codeEl);
    var status = el("div", "small text-body-secondary mt-2", t("remote_creating_code", "Creating code…"));
    box.appendChild(status);
    var row = el("div", "d-flex justify-content-center gap-2 mt-3 flex-wrap");
    var openBtn = el("button", "btn btn-success rounded-pill px-4", t("mcr_open_router", "Open Router"));
    openBtn.type = "button"; openBtn.disabled = true;
    var stopBtn = el("button", "btn btn-outline-danger rounded-pill px-4", t("mcr_stop", "Stop"));
    stopBtn.type = "button";
    row.appendChild(openBtn); row.appendChild(stopBtn); box.appendChild(row);
    codePanel.appendChild(box);
    var sessionId = null, openPath = null;
    var urlOf = function (u) { return typeof u === "function" ? u(sessionId) : u; };
    openBtn.addEventListener("click", function () { if (openPath) window.open(openPath, "_blank"); });
    stopBtn.addEventListener("click", function () {
      var run = async function () {
        try { await api(urlOf(stopUrl), { method: "POST", body: "{}" }); } catch (e) { alert(e.message); }
        clearInterval(poll); codePanel.classList.add("d-none"); loadSessions();
      };
      if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(stopBtn, run, { busyLabel: t("stopping", "Stopping…") });
      return run();
    });
    var ready = false, pending = false, failures = 0, retryAt = 0;
    var createFn = async function () {
      try {
        var d = await api(createUrl, { method: "POST", body: "{}" });
        ready = true;
        sessionId = d.sessionId || (d.session && d.session.id) || null;
        if (d.code || d.code_6digit) codeEl.textContent = d.code || d.code_6digit;
        status.textContent = t("remote_waiting", "Waiting for customer...");
        loadSessions();
      } catch (e) { status.textContent = e.message; if (box.parentNode === codePanel) clearInterval(poll); }
    };
    if (triggerBtn && window.FazDirtySave && window.FazDirtySave.runAction) {
      window.FazDirtySave.runAction(triggerBtn, createFn, { busyLabel: t("remote_creating_code", "Creating…") });
    } else {
      createFn();
    }
    poll = setInterval(async function () {
      if (!ready || pending || Date.now() < retryAt) return;
      if (typeof statusUrl === "function" && !sessionId) return;
      try {
        pending = true;
        var d = await api(urlOf(statusUrl));
        if (box.parentNode !== codePanel) return;
        failures = 0;
        status.textContent = t("remote_waiting", "Waiting for customer...");
        var s = d.session; openPath = d.openPath;
        if (s && (s.code_6digit || d.code_6digit)) codeEl.textContent = s.code_6digit || d.code_6digit;
        openBtn.disabled = !(s && s.status === "active" && d.connected);
        if (s && s.status === "active") {
          var left = Math.max(0, Math.floor((new Date(s.expires_at) - Date.now()) / 1000));
          status.textContent = (d.connected ? t("remote_connected", "Connected") : "Reconnecting") + " · " +
            Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") + " " + t("remote_left", "left") +
            (s.gateway_ip ? " · " + s.gateway_ip : "");
        } else if (s && s.status !== "pending") { status.textContent = s.status; clearInterval(poll); loadSessions(); }
      } catch (e) {
        openBtn.disabled = true;
        retryAt = Date.now() + Math.min(30000, 3000 * 2 ** Math.min(++failures, 4));
        status.textContent = "Connection interrupted. Retrying… " + e.message;
      } finally { pending = false; }
    }, 3000);
  }

  function buildDirectIpUrl(c) {
    if (!c || !c.liveIp) return null;
    var port = Number(c.detectedPort || c.customPort || c.port || 80);
    if (!Number.isInteger(port) || port < 1 || port > 65535) port = 80;
    var proto = (port === 443 || port === 8443 || c.protocol === "https") ? "https" : "http";
    var portSuffix = ((proto === "http" && port === 80) || (proto === "https" && port === 443)) ? "" : (":" + port);
    return proto + "://" + c.liveIp + portSuffix + "/";
  }
  function openDirectIp(c) {
    var direct = buildDirectIpUrl(c);
    if (direct) window.open(direct, "_blank", "noopener,noreferrer");
  }

  function select(c) {
    selected.replaceChildren();
    var card = el("div", "border rounded-4 p-3 d-flex flex-wrap align-items-center gap-3");
    var info = el("div", "me-auto");
    var head = el("div", "d-flex align-items-center gap-2 flex-wrap");
    head.appendChild(el("strong", null, (c.name || "") + " · " + c.username));
    head.appendChild(pill(c));
    info.appendChild(head);
    info.appendChild(el("div", "small text-body-secondary", meta(c)));
    card.appendChild(info);
    if (mode === "app") {
      var gen = el("button", "btn btn-primary rounded-pill px-4");
      gen.type = "button";
      gen.appendChild(el("i", "bi bi-phone me-1"));
      gen.appendChild(el("span", null, t("mcr_generate_code", "Generate Code")));
      gen.addEventListener("click", function () {
        var custKey = c.id != null ? c.id : c.username;
        startCode((c.name || "") + " · " + c.username,
          "/api/customers/" + encodeURIComponent(custKey) + "/remote-app-code",
          "/api/customers/" + encodeURIComponent(custKey) + "/remote-app-code/status",
          "/api/customers/" + encodeURIComponent(custKey) + "/remote-app-code/stop",
          gen);
      });
      card.appendChild(gen);
    } else {
      var directBtn = el("button", "btn btn-success rounded-pill px-4");
      directBtn.type = "button";
      directBtn.disabled = !c.online || !c.liveIp;
      directBtn.appendChild(el("i", "bi bi-router me-1"));
      directBtn.appendChild(el("span", null, "Direct IP"));
      if (c.liveIp) {
        directBtn.title = "Open " + buildDirectIpUrl(c) + " directly (Office WiFi / WireGuard)";
        directBtn.addEventListener("click", function () { openDirectIp(c); });
      } else {
        directBtn.title = t("router_remote_offline", "Customer is offline. No live IP to open.");
      }
      card.appendChild(directBtn);
    }
    selected.appendChild(card);
  }

  var timer = null, seq = 0;
  function pager(box, data, load) {
    if (!data.hasMore && !(data.page > 1)) return;
    var nav = el("div", "d-flex justify-content-between align-items-center gap-2 p-2 small");
    function button(label, delta, disabled) {
      var b = el("button", "btn btn-sm btn-outline-secondary rounded-pill", label);
      b.type = "button";
      b.disabled = disabled;
      b.addEventListener("click", function (event) {
        event.stopPropagation();
        load(data.page + delta);
      });
      return b;
    }
    nav.appendChild(button("Previous", -1, data.page <= 1));
    nav.appendChild(el("span", null, data.page + " / " + Math.max(1, Math.ceil(data.total / data.limit))));
    nav.appendChild(button("Next", 1, !data.hasMore));
    box.appendChild(nav);
  }

  input.addEventListener("input", function () { search(1); });
  function search(page) {
    var my = ++seq;
    clearTimeout(timer);
    if (page === 1) results.classList.add("d-none");
    var q = input.value.trim();
    if (q.length < 2) { results.classList.add("d-none"); return; }
    timer = setTimeout(async function () {

      try {
        var d = await api("/api/remote-router/admin/search?q=" + encodeURIComponent(q) + "&page=" + page);
        if (my !== seq) return;
        results.replaceChildren();
        if (!d.customers.length)
          results.appendChild(el("div", "list-group-item text-body-secondary", t("mcr_no_results", "No customer found")));
        d.customers.forEach(function (c) {
          var b = el("button", "list-group-item list-group-item-action d-flex justify-content-between align-items-center gap-2 py-2");
          b.type = "button";
          var left = el("span");
          left.appendChild(el("strong", null, c.name || c.username));
          left.appendChild(el("span", "text-body-secondary small d-block", [c.username, meta(c)].filter(Boolean).join(" · ")));
          b.appendChild(left); b.appendChild(pill(c));
          b.addEventListener("click", function () { results.classList.add("d-none"); select(c); });
          results.appendChild(b);
        });
        pager(results, d, search);
        results.scrollTop = 0;
        results.classList.remove("d-none");
      } catch (e) {
        if (my !== seq) return;
        results.replaceChildren(el("div", "list-group-item text-danger", "Search failed. " + e.message));
        results.classList.remove("d-none");
      }
    }, page === 1 ? 250 : 0);
  }
  document.addEventListener("click", function (e) {
    if (!results.contains(e.target) && e.target !== input) { seq++; results.classList.add("d-none"); }
  });

  var sessionPage = 1, onlinePage = 1;
  var connection = document.getElementById("mcrConnection");
  var updated = document.getElementById("mcrUpdated");
  var refresh = document.getElementById("mcrRefresh");
  var retries = 0, nextPoll = 0, loading = false;
  async function loadSessions(page) {
    if (mode !== "app" || loading) return;
    loading = true;
    var box = document.getElementById("mcrSessions");
    try {
      var d = await api("/api/remote-router/admin/sessions?page=" + (page || sessionPage));
      sessionPage = d.page || 1;
      success(connection, "Connected");
      box.replaceChildren();
      if (!d.sessions.length) box.textContent = "—";
      d.sessions.forEach(function (s) {
        var row = el("div", "d-flex justify-content-between align-items-center gap-2 py-2 border-bottom");
        row.appendChild(el("span", null, "#" + s.id + " · " + (s.full_name || s.username || "New / Reset") +
          " · " + s.status + (s.gateway_ip ? " · " + s.gateway_ip : "")));
        var actions = el("span", "d-flex gap-1");
        if (s.openPath) {
          var open = el("a", "btn btn-sm btn-success rounded-pill", t("mcr_open_router", "Open Router"));
          open.href = s.openPath; open.target = "_blank"; open.rel = "noopener";
          actions.appendChild(open);
    if (c.liveIp) {
      var directRowBtn = action("Direct IP", "btn btn-outline-secondary", function () { openDirectIp(c); });
      directRowBtn.title = "Open " + buildDirectIpUrl(c) + " directly (Office WiFi / WireGuard)";
      actions.appendChild(directRowBtn);
    }
        }
        var stop = el("button", "btn btn-sm btn-outline-danger rounded-pill", t("mcr_stop", "Stop"));
        stop.type = "button";
        stop.addEventListener("click", function () {
          var run = async function () {
            try { await api("/api/remote-router/admin/code/" + s.id + "/stop", { method: "POST", body: "{}" }); }
            catch (e) { alert(e.message); }
            loadSessions();
          };
          if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(stop, run, { busyLabel: t("stopping", "Stopping…") });
          stop.disabled = true;
          run();
        });
        actions.appendChild(stop); row.appendChild(actions); box.appendChild(row);
      });
      pager(box, d, loadSessions);
    } catch (e) { failure(connection, e); }
    finally { loading = false; if (mode !== "app") refreshMode(); }
  }

  function success(label, text) {
    retries = 0;
    nextPoll = Date.now() + (mode === "app" ? 10000 : 30000);
    label.className = "small text-body-secondary";
    label.textContent = text;
  }
  function failure(label, error) {
    nextPoll = Date.now() + Math.min(60000, 5000 * 2 ** Math.min(++retries, 4));
    label.className = "small text-danger";
    label.textContent = "Stale · Retrying… " + error.message;
  }

    document.getElementById("mcrGuestCode").addEventListener("click", function (ev) {
      selected.replaceChildren();
      startCode(t("mcr_guest_code", "New / Reset Router Code"),
        "/api/remote-router/admin/code",
        function (id) { return "/api/remote-router/admin/code/" + encodeURIComponent(id) + "/status"; },
        function (id) { return "/api/remote-router/admin/code/" + encodeURIComponent(id) + "/stop"; },
        ev.currentTarget);
    });

  var currentList, activeFilter = "all", feedbackTimer, pollTimer, attempts = 0, checkGen = 0;
  var labels = { all: "All", open: "Open", closed: "Port Closed", checking: "Checking", unknown: "Unknown" };
  var order = ["open", "checking", "closed", "unknown"];

  function feedback(text) {
    var note = document.getElementById("mcrFeedback");
    note.textContent = text;
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(function () { note.textContent = ""; }, 1800);
  }
  function action(label, css, onClick) {
    var b = el("button", css, label);
    b.type = "button";
    if (onClick) b.addEventListener("click", onClick);
    return b;
  }
  function addressLine(cell, label, value) {
    if (!value) return;
    var line = el("div", "mcr-address");
    line.appendChild(el("span", "", value));
    var copy = action("", "mcr-copy", async function () {
      try {
        await navigator.clipboard.writeText(String(value));
        feedback("Copied " + label);
      } catch (err) { feedback("Copy unavailable. Select the address manually."); }
    });
    copy.title = "Copy " + label;
    copy.setAttribute("aria-label", copy.title);
    copy.appendChild(el("i", "bi bi-copy"));
    line.appendChild(copy);
    cell.appendChild(line);
  }
  async function setPort(c, button) {
    var value = window.prompt("Management port for " + c.username + " (1–65535). Leave blank to clear.", c.customPort || "");
    if (value === null) return;
    var port = value.trim() ? Number(value) : null;
    if (port !== null && (!/^[0-9]+$/.test(value.trim()) || port < 1 || port > 65535)) {
      feedback("Enter a port between 1 and 65535.");
      return;
    }
    button.disabled = true;
    try {
      await api("/api/remote-router/admin/customers/" + encodeURIComponent(c.id) + "/mgmt-port",
        { method: "PUT", body: JSON.stringify({ port: port }) });
      feedback(port ? "Port saved" : "Port cleared");
      await loadOnline();
    } catch (err) { document.getElementById("mcrDirect").textContent = err.message; }
    finally { button.disabled = false; }
  }
  function statusOf(c) {
    return order.includes(c.portStatus) ? c.portStatus : "unknown";
  }
  function routerRow(c, index) {
    var row = el("tr");
    var status = statusOf(c);
    row.appendChild(el("td", "text-body-secondary", index));
    var customer = el("td");
    customer.appendChild(el("strong", "", c.name || c.username));
    customer.appendChild(el("small", "", [c.name && c.username, c.phone].filter(Boolean).join(" · ")));
    row.appendChild(customer);
    var plan = el("td");
    plan.appendChild(el("span", "mcr-package", c.package || "—"));
    row.appendChild(plan);
    var address = el("td");
    addressLine(address, "IP", c.liveIp);
    addressLine(address, "MAC", c.mac);
    row.appendChild(address);
    var state = el("td");
    var badge = el("span", "mcr-chip " + status, status === "open" ? ":" + c.detectedPort :
      status === "checking" ? "Checking…" : labels[status]);
    state.appendChild(badge);
    if (status === "unknown" && c.customPort) state.appendChild(el("small", "", "Saved :" + c.customPort));
    row.appendChild(state);
    var actions = el("div", "mcr-actions");
    var disabled = !c.liveIp;
    var directRowBtn = action("Direct IP ↗",
      "btn " + (status === "open" ? "mcr-open" : "btn-outline-secondary"),
      disabled ? null : function () { openDirectIp(c); });
    directRowBtn.disabled = disabled;
    directRowBtn.setAttribute("aria-disabled", String(disabled));
    directRowBtn.title = c.liveIp ? ("Open " + buildDirectIpUrl(c) + " directly (Office WiFi / WireGuard)") : "Customer is offline";
    actions.appendChild(directRowBtn);
    if (status !== "checking") {
      var edit = action(status === "open" ? "" : "Set Port", "btn btn-outline-secondary", function () { setPort(c, edit); });
      if (status === "open") {
        edit.title = "Edit port";
        edit.setAttribute("aria-label", edit.title);
        edit.appendChild(el("i", "bi bi-pencil"));
      }
      actions.appendChild(edit);
    }
    var last = el("td");
    last.appendChild(actions);
    row.appendChild(last);
    return row;
  }
  var expiryTimer;
  function expireObservations() {
    clearTimeout(expiryTimer);
    var remaining = Infinity;
    currentList.routers.forEach(function (c) {
      if (!c.checkedAt || !["open", "closed"].includes(c.portStatus)) return;
      var ms = c.checkedAt + 180000 - Date.now();
      if (ms <= 0) c.portStatus = "unknown";
      else remaining = Math.min(remaining, ms);
    });
    if (Number.isFinite(remaining)) expiryTimer = setTimeout(drawList, remaining + 10);
  }
  function drawList() {
    expireObservations();
    var box = document.getElementById("mcrOnline");
    var filters = document.getElementById("mcrFilters");
    var rows = currentList.routers;
    var counts = { all: rows.length, open: 0, closed: 0, checking: 0, unknown: 0 };
    rows.forEach(function (c) { counts[statusOf(c)]++; });
    filters.replaceChildren();
    Object.keys(labels).forEach(function (key) {
      if (key === "unknown" && !counts.unknown && activeFilter !== key) return;
      var b = action(labels[key] + " (" + counts[key] + ")", "", function () {
        activeFilter = key;
        drawList();
        filters.querySelector('[aria-pressed="true"]').focus({preventScroll:true});
      });
      b.setAttribute("aria-pressed", String(activeFilter === key));
      filters.appendChild(b);
    });
    var visible = rows.filter(function (c) { return activeFilter === "all" || statusOf(c) === activeFilter; });
    visible.sort(function (a,b) { return order.indexOf(statusOf(a)) - order.indexOf(statusOf(b)); });
    var table = el("table", "mcr-table");
    table.setAttribute("aria-label", "Online Routers");
    var head = el("thead"), tr = el("tr"), body = el("tbody");
    ["#", "Customer", "Package", "IP & MAC", "Port Status", "Action"].forEach(function (label) {
      tr.appendChild(el("th", "", label));
    });
    head.appendChild(tr);
    table.appendChild(head);
    visible.forEach(function (c, i) { body.appendChild(routerRow(c, (onlinePage - 1) * currentList.limit + i + 1)); });
    table.appendChild(body);
    box.replaceChildren(visible.length ? table : el("div", "text-center py-4", rows.length ?
      "No routers match this filter on this page." : "No online routers reported."));
    pager(box, currentList, loadOnline);
  }


  async function autoCheck(force) {
    var gen = ++checkGen;
    var pending = currentList.routers.filter(function (c) { return force || statusOf(c) === "unknown"; });
    for (var i = 0; i < pending.length; i += 5) {
      if (gen !== checkGen || mode !== "remote") return;
      var batch = pending.slice(i, i + 5);
      batch.forEach(function (c) { c.portStatus = "checking"; });
      drawList();
      try {
        var d = await api("/api/remote-router/admin/check-ports", { method: "POST",
          signal: window.AbortSignal?.timeout?.(8000),
          body: JSON.stringify({ ids: batch.map(function (c) { return c.id; }), force: !!force }) });
        if (gen !== checkGen || mode !== "remote") return;
        var byId = {}; (d.results || []).forEach(function (r) { byId[r.id] = r; });
        batch.forEach(function (c) { var r = byId[c.id]; if (r) Object.assign(c, r); else c.portStatus = "unknown"; });
      } catch (e) {
        batch.forEach(function (c) { if (c.portStatus === "checking") c.portStatus = "unknown"; });
      } finally {
        batch.forEach(function (c) { if (c.portStatus === "checking") c.portStatus = "unknown"; });
        if (gen === checkGen && mode === "remote") drawList();
      }
    }
  }
  async function loadOnline(page, repeat, force) {
    if (mode !== "remote" || loading) return;
    clearTimeout(pollTimer);
    if (!repeat) attempts = 0;
    loading = true;
    refresh.disabled = true;
    try {
      var d = await api("/api/remote-router/admin/online?page=" + (page || onlinePage));
      if (mode !== "remote") return;
      onlinePage = d.page || 1;
      currentList = d;
      drawList();
      success(updated, "Updated " + new Date().toLocaleTimeString());
      autoCheck(force);
    } catch (e) {
      updated.className = "small text-danger";
      updated.textContent = "Update failed. " + e.message;
    } finally {
      loading = false;
      refresh.disabled = false;
      if (mode !== "remote") refreshMode();
    }
  }

  function refreshMode() {
    if (mode === "app") loadSessions();
    else loadOnline();
  }
  function switchMode() {
    mode = new URLSearchParams(location.search).get("mode") === "app" ? "app" : "remote";
    seq++; checkGen++;
    clearTimeout(timer);
    clearTimeout(pollTimer);
    input.value = "";
    results.classList.add("d-none");
    selected.replaceChildren();
    document.getElementById("mcrDirect").textContent = "";
    codePanel.hidden = mode !== "app";
    renderMode();
    document.querySelectorAll('#sidebar a[href^="/admin/manage-customer-router?"]').forEach(function (link) {
      var active = link.search === "?mode=" + mode;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    });
    retries = nextPoll = 0;
    refreshMode();
  }
  document.addEventListener("click", function (event) {
    if (event.defaultPrevented || event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    var link = event.target.closest('#sidebar a[href^="/admin/manage-customer-router?mode="]');
    if (!link) return;
    event.preventDefault();
    if (location.search !== link.search) {
      history.pushState(null, "", link.href);
      switchMode();
    }
    if (window.innerWidth <= 768 && document.getElementById("sidebar").classList.contains("show")) window.toggleSidebar();
  });
  document.querySelectorAll("[data-mcr-mode]").forEach(function (button) {
    button.addEventListener("click", function () {
      if (mode === button.dataset.mcrMode) return;
      history.pushState(null, "", "?mode=" + button.dataset.mcrMode);
      switchMode();
    });
  });
  window.addEventListener?.("popstate", switchMode);
  refresh.addEventListener("click", function () { loadOnline(null, false, true); });

  /* Setup & Guide: 1-Click Rescue DHCP + Mobile Direct IP Guide */
  var guideToggle = document.getElementById("mcrGuideToggle");
  var guideCard = document.getElementById("mcrSetupGuideCard");
  var guideClose = document.getElementById("mcrGuideClose");
  var rescueRouter = document.getElementById("mcrRescueRouter");
  var rescueIface = document.getElementById("mcrRescueIface");
  var rescueBadge = document.getElementById("mcrRescueBadge");
  var rescueFeedback = document.getElementById("mcrRescueFeedback");
  var rescueApplyBtn = document.getElementById("mcrRescueApplyBtn");
  var rescueRemoveBtn = document.getElementById("mcrRescueRemoveBtn");
  var rescueCopyBtn = document.getElementById("mcrRescueCopyBtn");
  var rescueScript = document.getElementById("mcrRescueScript");
  var rescueLoadedOnce = false;

  function setRescueFeedback(msg, kind) {
    if (!rescueFeedback) return;
    if (!msg) {
      rescueFeedback.textContent = "";
      rescueFeedback.className = "small mb-2 d-none";
      return;
    }
    rescueFeedback.textContent = msg;
    rescueFeedback.className = "small mb-2 fw-semibold " + (kind === "error" ? "text-danger" : "text-success");
  }

  function renderRescueStatus(d) {
    if (!rescueRouter || !rescueIface) return;
    var routers = Array.isArray(d.routers) ? d.routers : [];
    rescueRouter.replaceChildren();
    if (!routers.length) {
      var opt0 = document.createElement("option");
      opt0.value = "";
      opt0.textContent = "No active MikroTik routers";
      rescueRouter.appendChild(opt0);
    } else {
      routers.forEach(function (r) {
        var opt = document.createElement("option");
        opt.value = String(r.id);
        opt.textContent = (r.router_name || ("Router #" + r.id)) + " (" + r.host + ")";
        if (String(r.id) === String(d.selectedRouterId)) opt.selected = true;
        rescueRouter.appendChild(opt);
      });
    }

    var ifaces = Array.isArray(d.pppoeInterfaces) ? d.pppoeInterfaces : [];
    rescueIface.replaceChildren();
    if (!ifaces.length) {
      var i0 = document.createElement("option");
      i0.value = "";
      i0.textContent = "No PPPoE server interface";
      rescueIface.appendChild(i0);
    } else {
      ifaces.forEach(function (name) {
        var opt = document.createElement("option");
        opt.value = name;
        opt.textContent = name;
        if (d.activeInterface && name === d.activeInterface) opt.selected = true;
        rescueIface.appendChild(opt);
      });
    }

    if (rescueBadge) {
      if (d.subnetConflict) {
        rescueBadge.className = "mcr-rescue-badge is-conflict";
        rescueBadge.textContent = "Subnet Conflict";
      } else if (d.active) {
        rescueBadge.className = "mcr-rescue-badge is-active";
        rescueBadge.textContent = "Active" + (d.activeInterface ? " · " + d.activeInterface : "");
      } else {
        rescueBadge.className = "mcr-rescue-badge";
        rescueBadge.textContent = "Not Configured";
      }
    }

    if (rescueApplyBtn) {
      rescueApplyBtn.disabled = !d.selectedRouterId || !ifaces.length || Boolean(d.subnetConflict);
      rescueApplyBtn.textContent = d.active ? "Verify / Repair Rescue DHCP" : "Enable Rescue DHCP";
    }
    if (rescueRemoveBtn) {
      rescueRemoveBtn.classList.toggle("d-none", !d.active);
      rescueRemoveBtn.disabled = !d.selectedRouterId;
    }
    if (rescueScript) {
      rescueScript.textContent = d.cliScript || "";
    }
    if (d.subnetConflict && Array.isArray(d.conflictDetails) && d.conflictDetails.length) {
      setRescueFeedback(d.conflictDetails.join("; "), "error");
    }
  }

  async function loadRescueStatus(routerId) {
    if (!rescueBadge) return;
    rescueBadge.className = "mcr-rescue-badge";
    rescueBadge.textContent = "Checking…";
    setRescueFeedback("", "");
    try {
      var q = routerId ? ("?routerId=" + encodeURIComponent(routerId)) : "";
      var d = await api("/api/remote-router/admin/rescue-dhcp/status" + q);
      rescueLoadedOnce = true;
      renderRescueStatus(d);
    } catch (e) {
      rescueBadge.className = "mcr-rescue-badge is-conflict";
      rescueBadge.textContent = "Unavailable";
      setRescueFeedback(e.message, "error");
    }
  }

  function setGuideOpen(isOpen) {
    if (!guideCard || !guideToggle) return;
    guideCard.hidden = !isOpen;
    guideCard.classList.toggle("d-none", !isOpen);
    guideToggle.setAttribute("aria-expanded", String(isOpen));
    guideToggle.classList.toggle("mcr-btn-dark", isOpen);
    guideToggle.classList.toggle("btn-outline-secondary", !isOpen);
    if (isOpen && !rescueLoadedOnce) loadRescueStatus();
  }

  if (guideToggle && guideCard) {
    guideToggle.addEventListener("click", function () {
      var isCurrentlyOpen = !guideCard.hidden && !guideCard.classList.contains("d-none");
      setGuideOpen(!isCurrentlyOpen);
    });
  }
  if (guideClose && guideCard && guideToggle) {
    guideClose.addEventListener("click", function () {
      setGuideOpen(false);
    });
  }
  if (rescueRouter) {
    rescueRouter.addEventListener("change", function () {
      if (rescueRouter.value) loadRescueStatus(rescueRouter.value);
    });
  }
  if (rescueApplyBtn) {
    rescueApplyBtn.addEventListener("click", function () {
      var run = async function () {
        setRescueFeedback("", "");
        try {
          var d = await api("/api/remote-router/admin/rescue-dhcp/apply", {
            method: "POST",
            body: JSON.stringify({
              routerId: rescueRouter ? rescueRouter.value : null,
              interfaceName: rescueIface ? rescueIface.value : ""
            })
          });
          renderRescueStatus(d);
          setRescueFeedback("Rescue DHCP is active on " + (d.activeInterface || rescueIface.value) + ".", "success");
        } catch (e) {
          setRescueFeedback(e.message, "error");
        }
      };
      if (window.FazDirtySave && window.FazDirtySave.runAction) {
        return window.FazDirtySave.runAction(rescueApplyBtn, run, { busyLabel: "Applying…" });
      }
      return run();
    });
  }
  if (rescueRemoveBtn) {
    rescueRemoveBtn.addEventListener("click", function () {
      if (!window.confirm("Remove Rescue DHCP (172.30.0.0/22) rules from this MikroTik router? PPPoE and Hotspot rules will not be touched.")) return;
      var run = async function () {
        setRescueFeedback("", "");
        try {
          var d = await api("/api/remote-router/admin/rescue-dhcp/remove", {
            method: "POST",
            body: JSON.stringify({ routerId: rescueRouter ? rescueRouter.value : null })
          });
          renderRescueStatus(d);
          setRescueFeedback("Rescue DHCP removed cleanly.", "success");
        } catch (e) {
          setRescueFeedback(e.message, "error");
        }
      };
      if (window.FazDirtySave && window.FazDirtySave.runAction) {
        return window.FazDirtySave.runAction(rescueRemoveBtn, run, { busyLabel: "Removing…" });
      }
      return run();
    });
  }
  if (rescueCopyBtn) {
    rescueCopyBtn.addEventListener("click", async function () {
      var text = rescueScript ? rescueScript.textContent : "";
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        feedback("Copied MikroTik Rescue DHCP script");
      } catch (_) {
        feedback("Copy unavailable. Expand Preview and copy manually.");
      }
    });
  }

  renderMode();
  refreshMode();
  setInterval(function () {
    if (mode === "app" && !document.hidden && Date.now() >= nextPoll) refreshMode();
  }, 1000);
})();
