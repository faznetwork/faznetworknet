"use strict";
/* Shared Remote App Code modal: Customer 360 (per-customer) and the global
   admin entry ([data-remote-router-code] in the sidebar / Customers header).
   The code is created when the modal opens; if creation fails the error is
   shown in the modal with a Retry button (never a silent "------"), and
   polling restores the code from code_6digit so it cannot be overwritten
   or lost by a status refresh. */
(function () {
  function t(key, fallback) {
    if (window.FazI18n && window.FazI18n.t) {
      var v = window.FazI18n.t(key);
      if (v && v !== key) return v;
    }
    return fallback;
  }
  async function api(url, options) {
    var res = await fetch(url, Object.assign(
      { credentials: "same-origin", headers: { Accept: "application/json", "Content-Type": "application/json" } },
      options || {}));
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || data.success === false) throw new Error(data.message || ("Request failed (HTTP " + res.status + ")"));
    return data;
  }
  var modal = null, bsModal = null, cfg = null, sessionId = null, code = "", poll = null, openPath = null;
  function build() {
    if (modal) return;
    modal = document.createElement("div");
    modal.className = "modal fade"; modal.id = "remoteAppCodeModal"; modal.tabIndex = -1;
    modal.setAttribute("aria-hidden", "true");
    modal.innerHTML = '<div class="modal-dialog modal-dialog-centered"><div class="modal-content bg-body text-body border">'
      + '<div class="modal-header"><h5 class="modal-title"></h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
      + '<div class="modal-body">'
      + '<div class="d-flex align-items-center justify-content-center gap-3 flex-wrap mb-2">'
      + '<div class="fw-bold font-monospace text-center" id="remoteCodeValue" style="font-size:clamp(2.6rem,10vw,3.6rem);letter-spacing:.3em;line-height:1.1">------</div>'
      + '<button type="button" class="btn btn-outline-primary" id="remoteCopyBtn"><i class="bi bi-clipboard me-1"></i><span></span></button>'
      + '</div>'
      + '<div class="alert alert-danger d-none" role="alert" id="remoteCodeError"><span id="remoteCodeErrorText"></span> '
      + '<button type="button" class="btn btn-sm btn-danger ms-2" id="remoteRetryBtn"></button></div>'
      + '<div class="small text-body-secondary text-center mb-3" id="remoteCodeHint"></div>'
      + '<div class="alert alert-info mb-0" role="status" aria-live="polite" id="remoteCodeStatus"></div></div>'
      + '<div class="modal-footer"><button type="button" class="btn btn-outline-danger me-auto" id="remoteStopBtn"></button>'
      + '<button type="button" class="btn btn-success" id="remoteOpenBtn" disabled></button></div></div></div>';
    document.body.appendChild(modal);
    modal.querySelector(".modal-title").textContent = t("remote_app_code", "Remote App Code");
    modal.querySelector("#remoteCodeHint").textContent = t("remote_app_code_hint", "Ask the customer to enter this code in the app and tap Allow. Session lasts 30 minutes.");
    modal.querySelector("#remoteStopBtn").textContent = t("remote_stop_session", "Stop Session");
    modal.querySelector("#remoteOpenBtn").textContent = t("remote_open_router", "Open Router");
    modal.querySelector("#remoteCopyBtn span").textContent = t("remote_copy_code", "Copy");
    modal.querySelector("#remoteRetryBtn").textContent = t("remote_retry", "Retry");
    bsModal = window.bootstrap && window.bootstrap.Modal ? new window.bootstrap.Modal(modal) : null;
    modal.addEventListener("hidden.bs.modal", function () { clearInterval(poll); poll = null; });
    modal.querySelector("#remoteOpenBtn").addEventListener("click", function () { if (openPath) window.open(openPath, "_blank"); });
    modal.querySelector("#remoteRetryBtn").addEventListener("click", create);
    modal.querySelector("#remoteStopBtn").addEventListener("click", async function () {
      try { await api(urlOf(cfg.stopUrl), { method: "POST", body: "{}" }); } catch (e) { showError(e); }
      pollOnce();
    });
    modal.querySelector("#remoteCopyBtn").addEventListener("click", async function () {
      if (!code) return;
      var btn = modal.querySelector("#remoteCopyBtn span");
      try { await navigator.clipboard.writeText(code); }
      catch (e) {
        var ta = document.createElement("textarea");
        ta.value = code; document.body.appendChild(ta); ta.select();
        try { document.execCommand("copy"); } catch (_) {}
        ta.remove();
      }
      btn.textContent = t("remote_copied", "Copied");
      setTimeout(function () { btn.textContent = t("remote_copy_code", "Copy"); }, 2000);
    });
  }
  function urlOf(u) { return typeof u === "function" ? u(sessionId) : u; }
  function setCode(next) {
    if (!next) return;
    code = String(next);
    modal.querySelector("#remoteCodeValue").textContent = code;
    modal.querySelector("#remoteCopyBtn").disabled = false;
  }
  function showError(e) {
    var box = modal.querySelector("#remoteCodeError");
    modal.querySelector("#remoteCodeErrorText").textContent =
      t("remote_code_create_failed", "Could not create the code") + ": " + (e && e.message ? e.message : e);
    box.classList.remove("d-none");
    // Only error + Retry: the blue waiting banner would claim a session
    // exists when creation just failed.
    modal.querySelector("#remoteCodeStatus").classList.add("d-none");
  }
  async function create() {
    modal.querySelector("#remoteCodeError").classList.add("d-none");
    var status = modal.querySelector("#remoteCodeStatus");
    status.classList.remove("d-none");
    status.textContent = t("remote_creating_code", "Creating code…");
    try {
      var d = await api(cfg.createUrl, { method: "POST", body: "{}" });
      sessionId = d.sessionId || (d.session && d.session.id) || null;
      setCode(d.code || d.code_6digit);
      if (!code) throw new Error("Server returned no code");
      modal.querySelector("#remoteCodeStatus").textContent = t("remote_waiting", "Waiting for customer...");
      pollOnce();
    } catch (e) {
      showError(e);
    }
  }
  async function pollOnce() {
    if (!cfg || (typeof cfg.statusUrl === "function" && !sessionId)) return;
    // A create error stays until Retry succeeds; polling must not bring
    // back the waiting banner or an older session's state.
    if (!modal.querySelector("#remoteCodeError").classList.contains("d-none")) return;
    try {
      var d = await api(urlOf(cfg.statusUrl));
      var s = d.session, box = modal.querySelector("#remoteCodeStatus");
      openPath = d.openPath;
      // Poll restores the code (status returns code_6digit); it never blanks it.
      if (s && (s.status === "pending" || s.status === "active")) setCode(s.code_6digit || d.code_6digit || d.code);
      modal.querySelector("#remoteOpenBtn").disabled = !(s && s.status === "active" && d.connected);
      if (!s) box.textContent = t("remote_waiting", "Waiting for customer...");
      else if (s.status === "active") {
        var left = Math.max(0, Math.floor((new Date(s.expires_at) - Date.now()) / 1000));
        box.textContent = t("remote_connected", "Connected") + " · " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0")
          + " " + t("remote_left", "left") + (s.wifi_ssid ? " · " + s.wifi_ssid : "") + (s.gateway_ip ? " · " + s.gateway_ip : "");
      } else box.textContent = s.status === "pending" ? t("remote_waiting", "Waiting for customer...") : s.status;
    } catch (e) { /* keep polling; a create error stays visible above */ }
  }
  function open(nextCfg) {
    build();
    cfg = nextCfg; sessionId = null; code = ""; openPath = null;
    modal.querySelector("#remoteCodeValue").textContent = "------";
    modal.querySelector("#remoteCopyBtn").disabled = true;
    modal.querySelector("#remoteOpenBtn").disabled = true;
    if (bsModal) bsModal.show(); else modal.classList.add("show");
    create();
    clearInterval(poll); poll = setInterval(pollOnce, 3000);
  }
  window.FazRemoteCode = { open: open };
  // Global entry: sidebar Settings item + Customers header button.
  document.addEventListener("click", function (ev) {
    var trigger = ev.target.closest ? ev.target.closest("[data-remote-router-code]") : null;
    if (!trigger) return;
    ev.preventDefault();
    open({
      createUrl: "/api/remote-router/admin/code",
      statusUrl: function (id) { return "/api/remote-router/admin/code/" + encodeURIComponent(id) + "/status"; },
      stopUrl: function (id) { return "/api/remote-router/admin/code/" + encodeURIComponent(id) + "/stop"; }
    });
  });
})();

/* Customer 360 top action bar: Access Router + Manage Router buttons.
   No separate card section. Remote port/protocol are edited in Edit Info.
   Labels from en/bn locale files via FazI18n when present. */
(function () {
  var root = document.getElementById("app");
  if (!root || !root.dataset.id) return;
  var customerId = root.dataset.id;
  var role = String(root.dataset.userRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["admin", "super_admin", "tenant_admin"].indexOf(role) === -1) return;
  var dock = document.querySelector(".customer360-action-dock");
  if (!dock || document.getElementById("accessRouterBtn")) return;

  function t(key, fallback) {
    if (window.FazI18n && window.FazI18n.t) {
      var v = window.FazI18n.t(key);
      if (v && v !== key) return v;
    }
    return fallback;
  }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  async function api(url, options) {
    var res = await fetch(url, Object.assign(
      { credentials: "same-origin", headers: { Accept: "application/json", "Content-Type": "application/json" } },
      options || {}));
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok || data.success === false) {
      var err = new Error(data.message || "Request failed");
      err.code = data.code || null;
      err.liveIp = data.liveIp || null;
      throw err;
    }
    return data;
  }
  var base = "/api/customers/" + encodeURIComponent(customerId) + "/router-remote";

  var accessBtn = el("button", "dropdown-item");
  accessBtn.type = "button";
  accessBtn.id = "accessRouterBtn";
  accessBtn.disabled = true;
  accessBtn.title = t("router_remote_offline", "Customer is offline. No live IP to open.");
  var accessIcon = el("i", "bi bi-router me-1");
  accessBtn.appendChild(accessIcon);
  accessBtn.appendChild(el("span", null, t("access_via_remote_management", "Access via Remote Management")));

  var tempBtn = el("button", "btn btn-outline-warning");
  tempBtn.type = "button";
  tempBtn.disabled = true;
  tempBtn.title = t("router_remote_offline", "Customer is offline. No live IP to open.");
  tempBtn.id = "tempLinkBtn";
  tempBtn.appendChild(el("i", "bi bi-link-45deg me-1"));
  tempBtn.appendChild(el("span", null, "Manage Router"));

  // Sit beside Edit Info in the top action bar.
  var manageWrap = el("div", "dropdown d-inline-block");
  var manageBtn = el("button", "btn btn-outline-success dropdown-toggle");
  manageBtn.type = "button"; manageBtn.id = "manageCustomerRouterBtn";
  manageBtn.setAttribute("data-bs-toggle", "dropdown");
  manageBtn.setAttribute("aria-expanded", "false");
  manageBtn.appendChild(el("i", "bi bi-router me-1"));
  manageBtn.appendChild(el("span", null, t("manage_customer_router", "Manage Customer Router")));
  var manageMenu = el("ul", "dropdown-menu");
  var liAccess = el("li"); liAccess.appendChild(accessBtn); manageMenu.appendChild(liAccess);
  var liCare = el("li");
  var careBtn = el("button", "dropdown-item");
  careBtn.type = "button"; careBtn.id = "remoteAppCodeBtn";
  careBtn.appendChild(el("i", "bi bi-phone me-1"));
  careBtn.appendChild(el("span", null, t("access_via_faz_care", "Access via FAZ Care App")));
  liCare.appendChild(careBtn); manageMenu.appendChild(liCare);
  manageWrap.appendChild(manageBtn); manageWrap.appendChild(manageMenu);
  var editBtn = document.getElementById("edit");
  if (editBtn && editBtn.parentNode === dock) dock.insertBefore(manageWrap, editBtn.nextSibling);
  else dock.appendChild(manageWrap);
  var sipCard=el("div","card mt-3"); sipCard.id="staticIpCard";
  sipCard.innerHTML='<div class="card-body"><h6>Static IP (Remote Address) <span class="badge bg-secondary" id="sipStatus">Dynamic</span></h6><div class="d-flex flex-wrap gap-2"><input id="staticIpInput" class="form-control" style="min-width:180px;flex:1" placeholder="e.g. 10.20.0.245"><button type="button" id="pinLiveIpBtn" class="btn btn-outline-primary" style="white-space:nowrap">Pin Current Live IP</button><button type="button" id="saveStaticIpBtn" class="btn btn-success" style="white-space:nowrap">Save Static IP</button><button type="button" id="clearStaticIpBtn" class="btn btn-outline-secondary" style="white-space:nowrap">Clear (Dynamic)</button></div></div>';
  dock.parentNode.insertBefore(sipCard,dock.nextSibling);
  async function sipSave(ip,btn){var o=btn.textContent;btn.disabled=true;btn.textContent="Saving…";try{var r=await fetch("/api/customers/"+encodeURIComponent(customerId)+"/static-ip",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({ip:ip})});var d=await r.json();if(!r.ok)throw new Error(d.message||"Failed");document.getElementById("staticIpInput").value=d.ip||"";document.getElementById("sipStatus").textContent=d.ip?("Static: "+d.ip):"Dynamic";btn.textContent="Saved ✓";}catch(e){alert(e.message);btn.textContent=o;}btn.disabled=false;setTimeout(function(){btn.textContent=o;},1200);}
  document.getElementById("pinLiveIpBtn").onclick=function(){sipSave((state&&state.liveIp)||document.getElementById("staticIpInput").value.trim(),this);};
  document.getElementById("saveStaticIpBtn").onclick=function(){sipSave(document.getElementById("staticIpInput").value.trim(),this);};
  document.getElementById("clearStaticIpBtn").onclick=function(){sipSave("",this);};


  // Manage Router modal (dark-safe: Bootstrap body tokens, no hard-coded colours).
  var modal = el("div", "modal fade");
  modal.id = "tempLinkModal";
  modal.tabIndex = -1;
  modal.setAttribute("aria-hidden", "true");
  var dialog = el("div", "modal-dialog modal-dialog-centered");
  var content = el("div", "modal-content bg-body text-body border");
  var header = el("div", "modal-header");
  header.appendChild(el("h5", "modal-title", "Manage Router"));
  var closeX = el("button", "btn-close");
  closeX.type = "button";
  closeX.setAttribute("data-bs-dismiss", "modal");
  closeX.setAttribute("aria-label", "Close");
  header.appendChild(closeX);
  var modalBody = el("div", "modal-body");
  var modalMsg = el("div", "small mb-3", "…");
  modalMsg.setAttribute("role", "status");
  modalMsg.setAttribute("aria-live", "polite");
  var tempBox = el("div", "alert alert-warning d-none mb-3");
  var ttlWrap = el("div", "d-flex gap-2 align-items-center flex-wrap");
  var ttlInput = el("input", "form-control");
  ttlInput.type = "number"; ttlInput.min = "15"; ttlInput.max = "30"; ttlInput.step = "1"; ttlInput.value = "30";
  ttlInput.style.width = "90px";
  ttlInput.title = t("router_remote_temp_minutes", "Minutes (15-30)");
  ttlInput.setAttribute("aria-label", ttlInput.title);
  var createBtn = el("button", "btn btn-warning", t("router_remote_temp_link", "Create Temp Public Link"));
  createBtn.type = "button";
  ttlWrap.appendChild(ttlInput);
  ttlWrap.appendChild(createBtn);
  var hintMsg = el("div", "small text-body-secondary mb-3",
    t("router_remote_lan_hint", "Manage Router"));
  modalBody.appendChild(hintMsg);
  modalBody.appendChild(modalMsg);
  modalBody.appendChild(tempBox);
  modalBody.appendChild(ttlWrap);
  content.appendChild(header);
  content.appendChild(modalBody);
  dialog.appendChild(content);
  modal.appendChild(dialog);
  document.body.appendChild(modal);
  var bsModal = window.bootstrap && window.bootstrap.Modal ? new window.bootstrap.Modal(modal) : null;

  var state = null;
  var countdownTimer = null;

  function render(next) {
    state = next;
    var online = Boolean(state && state.online && state.liveIp);
    // Both buttons need a live IP. Access Router stays enabled online even
    // without a known port: the port is auto-detected on click.
    accessBtn.disabled = !online;
    tempBtn.disabled = !online;
    if (online) {
      accessBtn.title = (state.directUrl || state.liveIp) + " · " +
        t("router_remote_lan_hint", "Manage Router");
      tempBtn.title = t("router_remote_lan_hint", "Manage Router");
    } else {
      accessBtn.title = t("router_remote_offline", "Customer is offline. No live IP to open.");
      tempBtn.title = accessBtn.title;
    }
    renderModal();
  }

  function showToast(message, type) {
    var toastEl = document.getElementById("toast");
    if (toastEl && window.bootstrap && window.bootstrap.Toast) {
      toastEl.className = "toast text-bg-" + (type || "danger");
      var body = toastEl.querySelector(".toast-body");
      if (body) body.textContent = message;
      window.bootstrap.Toast.getOrCreateInstance(toastEl, { delay: 6000 }).show();
    } else {
      modalMsg.textContent = message;
    }
  }

  function renderModal() {
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    tempBox.replaceChildren();
    tempBox.classList.add("d-none");
    if (!state) { modalMsg.textContent = "…"; createBtn.disabled = true; ttlInput.disabled = true; return; }
    var configured = Boolean(state.router && state.router.tempLinkConfigured);
    if (state.tempForward && state.tempForward.url) {
      modalMsg.textContent = t("router_remote_direct_hint", "Direct Open works over office LAN/VPN when the customer is online.");
      tempBox.classList.remove("d-none");
      var link = el("a", "fw-bold text-break", state.tempForward.url);
      link.href = state.tempForward.url;
      link.target = "_blank";
      link.rel = "noopener";
      var countdown = el("span", "ms-2 small");
      var closeBtn = el("button", "btn btn-sm btn-danger ms-3", t("router_remote_close_now", "Close Access Now"));
      closeBtn.type = "button";
      closeBtn.addEventListener("click", async function () {
        closeBtn.disabled = true;
        try {
          await api(base + "/temp-link/" + encodeURIComponent(state.tempForward.id), { method: "DELETE" });
          await load();
        } catch (e) { modalMsg.textContent = e.message; closeBtn.disabled = false; }
      });
      tempBox.appendChild(link);
      tempBox.appendChild(countdown);
      tempBox.appendChild(closeBtn);
      var expiresAt = Date.parse(state.tempForward.expiresAt);
      var tick = function () {
        var left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
        countdown.textContent = t("router_remote_expires_in", "Expires in") + " " +
          Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0");
        if (left <= 0) { clearInterval(countdownTimer); countdownTimer = null; load(); }
      };
      tick();
      countdownTimer = setInterval(tick, 1000);
      createBtn.disabled = true;
      ttlInput.disabled = true;
    } else if (!configured) {
      modalMsg.textContent = t("router_remote_not_configured",
        "Temp public link needs the router public host and temp port range in Router settings. Direct Open still works over LAN/VPN.");
      createBtn.disabled = true;
      ttlInput.disabled = true;
    } else if (!state.online) {
      modalMsg.textContent = t("router_remote_offline", "Customer is offline. No live IP to open.");
      createBtn.disabled = true;
      ttlInput.disabled = true;
    } else {
      modalMsg.textContent = t("router_remote_direct_hint", "Direct Open works over office LAN/VPN when the customer is online.");
      createBtn.disabled = false;
      ttlInput.disabled = false;
    }
  }

  async function load() {
    try {
      render(await api(base));
    } catch (e) {
      accessBtn.disabled = true;
      tempBtn.disabled = true;
      accessBtn.title = e.message;
      modalMsg.textContent = e.message;
    }
  }

  accessBtn.addEventListener("click", async function () {
    if (accessBtn.disabled) return;
    // Open the tab synchronously (popup blockers), then resolve live IP +
    // manual/cached/auto-detected port on the server.
    var win = window.open("about:blank", "_blank");
    if (win) win.opener = null;
    accessBtn.disabled = true;
    accessBtn.title = t("router_remote_detecting", "Detecting router port…");
    try {
      var target = await api(base + "/access", { method: "POST", body: "{}" });
      if (target.directUrl) {
        if (win) win.location.href = target.directUrl;
        else window.open(target.directUrl, "_blank", "noopener");
      } else if (win) win.close();
      await load();
    } catch (e) {
      // No dead tab: close it and explain clearly (en/bn, with live IP).
      if (win) win.close();
      var message = e.message;
      if (e.code === "ROUTER_REMOTE_NO_PORT") {
        message = t("router_remote_no_port", message).replace("{{ip}}", e.liveIp || "");
      } else if (e.code === "CUSTOMER_OFFLINE") {
        message = t("router_remote_offline", message);
      }
      showToast(message, "danger");
      accessBtn.title = message;
      load();
    }
  });

  tempBtn.addEventListener("click", function () {
    renderModal();
    if (bsModal) bsModal.show();
    load();
  });

  createBtn.addEventListener("click", async function () {
    createBtn.disabled = true;
    try {
      await api(base + "/temp-link", {
        method: "POST",
        body: JSON.stringify({ ttlMinutes: Number(ttlInput.value) || 30 })
      });
      await load();
    } catch (e) {
      modalMsg.textContent = e.code === "ROUTER_REMOTE_NO_PORT"
        ? t("router_remote_no_port", e.message).replace("{{ip}}", e.liveIp || "")
        : e.message;
      createBtn.disabled = false;
    }
  });


  careBtn.addEventListener("click", function () {
    window.FazRemoteCode.open({
      createUrl: "/api/customers/" + encodeURIComponent(customerId) + "/remote-app-code",
      statusUrl: "/api/customers/" + encodeURIComponent(customerId) + "/remote-app-code/status",
      stopUrl: "/api/customers/" + encodeURIComponent(customerId) + "/remote-app-code/stop"
    });
  });

  if (window.FazI18n && window.FazI18n.ready) window.FazI18n.ready.then(load);
  else load();
})();
