/* Manage Customer Router: ?mode=remote (direct online access) or
   ?mode=app (FAZ Care 6-digit sessions). One clean card per mode. */
(function () {
  var input = document.getElementById("mcrSearch");
  if (!input) return;
  function t(k, f) { if (window.FazI18n && window.FazI18n.t) { var v = window.FazI18n.t(k); if (v && v !== k) return v; } return f; }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  async function api(url, opts) {
    var r = await fetch(url, Object.assign({ credentials: "same-origin",
      headers: { Accept: "application/json", "Content-Type": "application/json" } }, opts || {}));
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok || d.success === false) throw new Error(d.message || "Request failed");
    return d;
  }
  var mode = new URLSearchParams(location.search).get("mode") === "app" ? "app" : "remote";
  var results = document.getElementById("mcrResults");
  var selected = document.getElementById("mcrSelected");
  document.getElementById("mcrTitle").textContent = mode === "app" ? t("faz_care_app", "FAZ Care App") : t("remote_management", "Remote Management");
  document.getElementById("mcrSubtitle").textContent = mode === "app"
    ? t("mcr_app_subtitle", "Customer-assisted access with a 6-digit code — works offline or after reset.")
    : t("mcr_remote_subtitle", "Direct access to online customer routers via live IP.");
  document.getElementById("mcrIcon").className = "bi " + (mode === "app" ? "bi-phone" : "bi-router");
  document.getElementById("mcrCareRow").classList.toggle("d-none", mode !== "app");
  document.getElementById("mcrOnlineSection").classList.toggle("d-none", mode !== "remote");
  input.focus();

  function pill(c) {
    return el("span", "badge rounded-pill " + (c.online ? "text-bg-success" : "text-bg-secondary"),
      c.online ? t("mcr_online", "Online") : t("mcr_offline", "Offline"));
  }
  function meta(c) {
    return [c.phone, c.package, c.mac, c.liveIp,
      c.port ? (c.protocol || "http") + ":" + c.port : null].filter(Boolean).join(" · ");
  }
  async function openRemote(c, btn) {
    var run = async function () {
      var win = window.open("about:blank", "_blank"); if (win) win.opener = null;
      try {
        var target = await api("/api/customers/" + encodeURIComponent(c.username) + "/router-remote/access",
          { method: "POST", body: "{}" });
        if (target.directUrl && win) win.location.href = target.directUrl;
        else if (win) win.close();
      } catch (e) { if (win) win.close(); alert(e.message); }
    };
    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(btn, run, { busyLabel: t("opening", "Opening…") });
    if (btn) btn.disabled = true;
    try { await run(); } finally { if (btn) btn.disabled = false; }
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
    var createFn = async function () {
      try {
        var d = await api(createUrl, { method: "POST", body: "{}" });
        sessionId = d.sessionId || (d.session && d.session.id) || null;
        if (d.code || d.code_6digit) codeEl.textContent = d.code || d.code_6digit;
        status.textContent = t("remote_waiting", "Waiting for customer...");
        loadSessions();
      } catch (e) { status.textContent = e.message; }
    };
    if (triggerBtn && window.FazDirtySave && window.FazDirtySave.runAction) {
      window.FazDirtySave.runAction(triggerBtn, createFn, { busyLabel: t("remote_creating_code", "Creating…") });
    } else {
      createFn();
    }
    poll = setInterval(async function () {
      if (typeof statusUrl === "function" && !sessionId) return;
      try {
        var d = await api(urlOf(statusUrl));
        var s = d.session; openPath = d.openPath;
        if (s && (s.code_6digit || d.code_6digit)) codeEl.textContent = s.code_6digit || d.code_6digit;
        openBtn.disabled = !(s && s.status === "active" && d.connected);
        if (s && s.status === "active") {
          var left = Math.max(0, Math.floor((new Date(s.expires_at) - Date.now()) / 1000));
          status.textContent = t("remote_connected", "Connected") + " · " +
            Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") + " " + t("remote_left", "left") +
            (s.gateway_ip ? " · " + s.gateway_ip : "");
        } else if (s && s.status !== "pending") { status.textContent = s.status; clearInterval(poll); loadSessions(); }
      } catch (e) { /* keep polling */ }
    }, 3000);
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
        startCode((c.name || "") + " · " + c.username,
          "/api/customers/" + encodeURIComponent(c.username) + "/remote-app-code",
          "/api/customers/" + encodeURIComponent(c.username) + "/remote-app-code/status",
          "/api/customers/" + encodeURIComponent(c.username) + "/remote-app-code/stop",
          gen);
      });
      card.appendChild(gen);
    } else {
      var open = el("button", "btn btn-success rounded-pill px-4");
      open.type = "button"; open.disabled = !c.online;
      open.appendChild(el("i", "bi bi-router me-1"));
      open.appendChild(el("span", null, t("mcr_open_router", "Open Router")));
      if (!c.online) open.title = t("router_remote_offline", "Customer is offline. No live IP to open.");
      open.addEventListener("click", function () { openRemote(c, open); });
      card.appendChild(open);
    }
    selected.appendChild(card);
  }

  var timer = null, seq = 0;
  input.addEventListener("input", function () {
    clearTimeout(timer);
    var q = input.value.trim();
    if (q.length < 2) { results.classList.add("d-none"); return; }
    timer = setTimeout(async function () {
      var my = ++seq;
      try {
        var d = await api("/api/remote-router/admin/search?q=" + encodeURIComponent(q));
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
        results.classList.remove("d-none");
      } catch (e) { /* keep typing */ }
    }, 250);
  });
  document.addEventListener("click", function (e) {
    if (!results.contains(e.target) && e.target !== input) results.classList.add("d-none");
  });

  async function loadSessions() {
    if (mode !== "app") return;
    var box = document.getElementById("mcrSessions");
    try {
      var d = await api("/api/remote-router/admin/sessions");
      box.replaceChildren();
      if (!d.sessions.length) { box.textContent = "—"; return; }
      d.sessions.forEach(function (s) {
        var row = el("div", "d-flex justify-content-between align-items-center gap-2 py-2 border-bottom");
        row.appendChild(el("span", null, "#" + s.id + " · " + (s.full_name || s.username || "New / Reset") +
          " · " + s.status + (s.gateway_ip ? " · " + s.gateway_ip : "")));
        var actions = el("span", "d-flex gap-1");
        if (s.openPath) {
          var open = el("a", "btn btn-sm btn-success rounded-pill", t("mcr_open_router", "Open Router"));
          open.href = s.openPath; open.target = "_blank"; open.rel = "noopener";
          actions.appendChild(open);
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
    } catch (e) { box.textContent = e.message; }
  }

  if (mode === "app") {
    document.getElementById("mcrGuestCode").addEventListener("click", function (ev) {
      selected.replaceChildren();
      startCode(t("mcr_guest_code", "New / Reset Router Code"),
        "/api/remote-router/admin/code",
        function (id) { return "/api/remote-router/admin/code/" + encodeURIComponent(id) + "/status"; },
        function (id) { return "/api/remote-router/admin/code/" + encodeURIComponent(id) + "/stop"; },
        ev.currentTarget);
    });
    loadSessions(); setInterval(loadSessions, 10000);
  } else {
    (async function loadOnline() {
      var box = document.getElementById("mcrOnline");
      try {
        var d = await api("/api/remote-router/admin/online");
        box.replaceChildren();
        if (!d.routers.length) { box.textContent = "—"; return; }
        d.routers.forEach(function (c) {
          var row = el("div", "d-flex justify-content-between align-items-center gap-2 py-2 border-bottom");
          var left = el("span");
          var head = el("span", "d-flex align-items-center gap-2 flex-wrap");
          head.appendChild(el("strong", null, (c.name || "") + " · " + c.username));
          head.appendChild(pill(c));
          left.appendChild(head);
          left.appendChild(el("span", "text-body-secondary small d-block", meta(c)));
          var open = el("button", "btn btn-sm btn-success rounded-pill px-3", t("mcr_open_router", "Open Router"));
          open.type = "button";
          open.addEventListener("click", function () { openRemote(c, open); });
          row.appendChild(left); row.appendChild(open); box.appendChild(row);
        });
      } catch (e) { box.textContent = e.message; }
    })();
  }
})();
