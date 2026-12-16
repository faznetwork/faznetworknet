/* Manage Customer Router hub: search-first, two access options. */
(function () {
  var input = document.getElementById("mcrSearch");
  var results = document.getElementById("mcrResults");
  var selected = document.getElementById("mcrSelected");
  var sessionsBox = document.getElementById("mcrSessions");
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
  var title = document.getElementById("mcrTitle");
  if (title) title.textContent = mode === "app"
    ? t("faz_care_app", "FAZ Care App") : t("remote_management", "Remote Management");
  document.getElementById("mcrCareRow").classList.toggle("d-none", mode !== "app");
  document.getElementById("mcrOnlineSection").classList.toggle("d-none", mode !== "remote");
  if (mode === "remote") input.focus();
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
        if (!d.customers.length) {
          results.appendChild(el("div", "list-group-item text-body-secondary", t("mcr_no_results", "No customer found")));
        }
        d.customers.forEach(function (c) {
          var b = el("button", "list-group-item list-group-item-action d-flex justify-content-between align-items-center gap-2");
          b.type = "button";
          var left = el("span");
          left.appendChild(el("strong", null, c.name || c.username));
          left.appendChild(el("span", "text-body-secondary small d-block",
            [c.username, c.phone, c.package, c.mac, c.liveIp].filter(Boolean).join(" · ")));
          var pill = el("span", "badge " + (c.online ? "text-bg-success" : "text-bg-secondary"),
            c.online ? t("mcr_online", "Online") : t("mcr_offline", "Offline"));
          b.appendChild(left); b.appendChild(pill);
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

  function select(c) {
    selected.replaceChildren();
    var card = el("div", "border rounded-3 p-3");
    var head = el("div", "d-flex justify-content-between align-items-center flex-wrap gap-2 mb-2");
    head.appendChild(el("strong", null, (c.name || "") + " · " + c.username));
    head.appendChild(el("span", "badge " + (c.online ? "text-bg-success" : "text-bg-secondary"),
      (c.online ? t("mcr_online", "Online") : t("mcr_offline", "Offline")) + (c.liveIp ? " · " + c.liveIp : "")));
    card.appendChild(head);
    card.appendChild(el("div", "small text-body-secondary mb-3",
      [c.phone, c.package, c.mac].filter(Boolean).join(" · ")));
    var row = el("div", "d-flex flex-wrap gap-2");
    var remoteBtn = el("button", "btn btn-success btn-sm");
    remoteBtn.type = "button"; remoteBtn.disabled = !c.online;
    remoteBtn.appendChild(el("i", "bi bi-router me-1"));
    remoteBtn.appendChild(el("span", null, t("access_via_remote_management", "Access via Remote Management")));
    if (!c.online) remoteBtn.title = t("router_remote_offline", "Customer is offline. No live IP to open.");
    remoteBtn.addEventListener("click", async function () {
      var win = window.open("about:blank", "_blank"); if (win) win.opener = null;
      try {
        var target = await api("/api/customers/" + encodeURIComponent(c.username) + "/router-remote/access",
          { method: "POST", body: "{}" });
        if (target.directUrl && win) win.location.href = target.directUrl;
        else if (win) win.close();
      } catch (e) { if (win) win.close(); alert(e.message); }
    });
    var careBtn = el("button", "btn btn-outline-primary btn-sm");
    careBtn.type = "button";
    careBtn.appendChild(el("i", "bi bi-phone me-1"));
    careBtn.appendChild(el("span", null, t("access_via_faz_care", "Access via FAZ Care App")));
    careBtn.addEventListener("click", function () {
      window.FazRemoteCode.open({
        createUrl: "/api/customers/" + encodeURIComponent(c.username) + "/remote-app-code",
        statusUrl: "/api/customers/" + encodeURIComponent(c.username) + "/remote-app-code/status",
        stopUrl: "/api/customers/" + encodeURIComponent(c.username) + "/remote-app-code/stop"
      });
    });
    if (mode === "app") row.appendChild(careBtn);
    else {
      row.appendChild(remoteBtn);
      var portInfo = el("span", "small text-body-secondary align-self-center",
        c.liveIp ? c.liveIp + (c.port ? " · " + (c.protocol || "http") + "://" + c.liveIp + ":" + c.port : "") : "");
      row.appendChild(portInfo);
      var settings = el("a", "btn btn-outline-secondary btn-sm", t("mcr_port_settings", "Port Settings"));
      settings.href = "/admin/customers/" + encodeURIComponent(c.username);
      row.appendChild(settings);
    }
    card.appendChild(row);
    selected.appendChild(card);
  }

  document.getElementById("mcrQuickCode").addEventListener("click", function () {
    window.FazRemoteCode.open({
      createUrl: "/api/remote-router/admin/code",
      statusUrl: function (id) { return "/api/remote-router/admin/code/" + encodeURIComponent(id) + "/status"; },
      stopUrl: function (id) { return "/api/remote-router/admin/code/" + encodeURIComponent(id) + "/stop"; }
    });
  });

  async function loadSessions() {
    try {
      var d = await api("/api/remote-router/admin/sessions");
      sessionsBox.replaceChildren();
      if (!d.sessions.length) { sessionsBox.textContent = "—"; return; }
      d.sessions.forEach(function (s) {
        var row = el("div", "d-flex justify-content-between align-items-center gap-2 py-1 border-bottom");
        row.appendChild(el("span", null,
          "#" + s.id + " · " + (s.full_name || s.username || "New / Reset") + " · " + s.status +
          (s.gateway_ip ? " · " + s.gateway_ip : "")));
        var actions = el("span", "d-flex gap-1");
        if (s.openPath) {
          var open = el("a", "btn btn-sm btn-success", t("mcr_open_router", "Open Router"));
          open.href = s.openPath; open.target = "_blank"; open.rel = "noopener";
          actions.appendChild(open);
        }
        var stop = el("button", "btn btn-sm btn-outline-danger", t("mcr_stop", "Stop"));
        stop.type = "button";
        stop.addEventListener("click", async function () {
          stop.disabled = true;
          try { await api("/api/remote-router/admin/code/" + s.id + "/stop", { method: "POST", body: "{}" }); }
          catch (e) { alert(e.message); }
          loadSessions();
        });
        actions.appendChild(stop);
        row.appendChild(actions);
        sessionsBox.appendChild(row);
      });
    } catch (e) { sessionsBox.textContent = e.message; }
  }
  if (mode === "app") { loadSessions(); setInterval(loadSessions, 10000); }
  if (mode === "remote") {
    (async function loadOnline() {
      var box = document.getElementById("mcrOnline");
      try {
        var d = await api("/api/remote-router/admin/online");
        box.replaceChildren();
        if (!d.routers.length) { box.textContent = "—"; return; }
        d.routers.forEach(function (c) {
          var row = el("div", "d-flex justify-content-between align-items-center gap-2 py-1 border-bottom");
          var left = el("span");
          left.appendChild(el("strong", null, (c.name || "") + " · " + c.username + " "));
          left.appendChild(el("span", "badge text-bg-success", t("mcr_online", "Online")));
          left.appendChild(el("span", "text-body-secondary small d-block",
            [c.liveIp, c.port ? (c.protocol || "http") + ":" + c.port : null, c.package, c.mac].filter(Boolean).join(" · ")));
          var open = el("button", "btn btn-sm btn-success", t("mcr_open_router", "Open Router"));
          open.type = "button";
          open.addEventListener("click", function () { select(c); window.scrollTo({ top: 0, behavior: "smooth" }); });
          row.appendChild(left); row.appendChild(open); box.appendChild(row);
        });
      } catch (e) { box.textContent = e.message; }
    })();
  }
})();
