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
    modal.querySelector("#remoteRetryBtn").addEventListener("click", function () {
      var btn = modal.querySelector("#remoteRetryBtn");
      if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(btn, create, { busyLabel: t("remote_creating_code", "Creating…") });
      return create();
    });
    modal.querySelector("#remoteStopBtn").addEventListener("click", function () {
      var btn = modal.querySelector("#remoteStopBtn");
      var run = async function () {
        try { await api(urlOf(cfg.stopUrl), { method: "POST", body: "{}" }); } catch (e) { showError(e); }
        pollOnce();
      };
      if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(btn, run, { busyLabel: t("stopping", "Stopping…") });
      return run();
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
  if (["admin", "super_admin", "tenant_admin"].indexOf(role) === -1) {
    var nonAdminSipCol = document.getElementById("staticIpCol");
    var nonAdminFupCol = document.getElementById("fup360Col");
    if (nonAdminSipCol) nonAdminSipCol.classList.add("d-none");
    if (nonAdminFupCol) { nonAdminFupCol.classList.remove("col-lg-6"); nonAdminFupCol.classList.add("col-lg-12"); }
    return;
  }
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

  // Sit beside Edit Info in the top action bar.
  var manageWrap = el("div", "dropdown d-inline-block");
  var manageBtn = el("button", "btn btn-outline-success dropdown-toggle");
  manageBtn.type = "button"; manageBtn.id = "manageCustomerRouterBtn";
  manageBtn.setAttribute("data-bs-toggle", "dropdown");
  manageBtn.setAttribute("aria-expanded", "false");
  manageBtn.appendChild(el("i", "bi bi-router me-1"));
  manageBtn.appendChild(el("span", null, t("manage_customer_router", "Manage Router")));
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
  // State-driven Static IP card rendered inside the 2-column row below KPIs (never cramped into top header).
  var sipCard = document.getElementById("staticIpCard");
  var sipStatusBadge = document.getElementById("sipStatus");
  var sipStateBody = document.getElementById("sipStateBody");
  var sipInlineForm = document.getElementById("sipInlineForm");
  var sipInput = document.getElementById("staticIpInput");
  var saveSipBtn = document.getElementById("saveStaticIpBtn");
  var cancelSipBtn = document.getElementById("cancelStaticIpBtn");
  var sipFeedback = document.getElementById("sipFeedback");
  var IPV4_RE = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

  var state = null;
  var assignedStaticIp = "";
  var sipEditing = false;

  function setSipFeedback(msg, isError) {
    if (!sipFeedback) return;
    if (!msg) { sipFeedback.textContent = ""; sipFeedback.className = "small mt-2 d-none"; return; }
    sipFeedback.textContent = msg;
    sipFeedback.className = "small mt-2 " + (isError ? "text-danger fw-semibold" : "text-success fw-semibold");
  }

  function openInlineEditor(initialValue) {
    sipEditing = true;
    setSipFeedback("", false);
    if (sipInput) sipInput.value = initialValue || "";
    if (sipInlineForm) sipInlineForm.classList.remove("d-none");
    if (sipInput) { sipInput.focus(); sipInput.select(); }
  }

  function closeInlineEditor() {
    sipEditing = false;
    if (sipInlineForm) sipInlineForm.classList.add("d-none");
  }

  function renderStaticIpCard() {
    if (!sipCard || !sipStateBody) return;
    var liveIp = (state && state.online && state.liveIp) ? String(state.liveIp).trim() : "";
    var isStatic = Boolean(assignedStaticIp);
    if (sipStatusBadge) {
      sipStatusBadge.textContent = isStatic ? "Static" : "Dynamic";
      sipStatusBadge.className = "badge " + (isStatic ? "text-bg-success" : "text-bg-secondary");
    }
    sipStateBody.innerHTML = "";
    if (!isStatic) {
      // Dynamic state: show live IP + Make Static (1-click) + Custom IP (inline toggle).
      var info = el("div", "small mb-3");
      if (liveIp) {
        info.appendChild(document.createTextNode("Live: "));
        var code = el("code", "fw-semibold", liveIp);
        code.id = "sipLiveIpText";
        info.appendChild(code);
      } else {
        info.className = "small text-muted mb-3";
        info.id = "sipLiveIpText";
        info.textContent = "Customer is offline — no live IP available to pin. Use Custom IP to assign one manually.";
      }
      sipStateBody.appendChild(info);

      var actions = el("div", "d-flex flex-wrap gap-2");
      var makeStaticBtn = el("button", "btn btn-sm btn-primary");
      makeStaticBtn.type = "button";
      makeStaticBtn.id = "makeStaticIpBtn";
      makeStaticBtn.disabled = !liveIp;
      makeStaticBtn.title = liveIp ? ("Pin " + liveIp + " as static remote-address") : "Customer is offline — no live IP to pin.";
      makeStaticBtn.appendChild(el("i", "bi bi-pin-angle me-1"));
      makeStaticBtn.appendChild(el("span", null, "Make Static"));
      makeStaticBtn.onclick = function () {
        if (!liveIp) {
          setSipFeedback("Customer is offline and no live IP is available. Use Custom IP instead.", true);
          return;
        }
        sipAction(liveIp, makeStaticBtn, "Pinning…");
      };

      var customBtn = el("button", "btn btn-sm btn-outline-secondary");
      customBtn.type = "button";
      customBtn.id = "customStaticIpBtn";
      customBtn.appendChild(el("i", "bi bi-pencil-square me-1"));
      customBtn.appendChild(el("span", null, "Custom IP"));
      customBtn.onclick = function () { openInlineEditor(liveIp || ""); };

      actions.appendChild(makeStaticBtn);
      actions.appendChild(customBtn);
      sipStateBody.appendChild(actions);
    } else {
      // Static state: prominent assigned static IP + Change IP + Remove Static.
      var ipBox = el("div", "d-flex align-items-baseline gap-2 flex-wrap mb-3");
      var assignedCode = el("code", "fs-6 fw-bold text-dark", assignedStaticIp);
      assignedCode.id = "sipAssignedIpText";
      ipBox.appendChild(assignedCode);
      if (liveIp) {
        var liveMeta = el("span", "small text-muted", liveIp === assignedStaticIp ? "(Live match)" : ("Live: " + liveIp));
        ipBox.appendChild(liveMeta);
      }
      sipStateBody.appendChild(ipBox);

      var staticActions = el("div", "d-flex flex-wrap gap-2");
      var changeBtn = el("button", "btn btn-sm btn-outline-primary");
      changeBtn.type = "button";
      changeBtn.id = "changeStaticIpBtn";
      changeBtn.appendChild(el("i", "bi bi-pencil-square me-1"));
      changeBtn.appendChild(el("span", null, "Change IP"));
      changeBtn.onclick = function () { openInlineEditor(assignedStaticIp); };

      var removeBtn = el("button", "btn btn-sm btn-outline-danger");
      removeBtn.type = "button";
      removeBtn.id = "removeStaticIpBtn";
      removeBtn.appendChild(el("i", "bi bi-x-circle me-1"));
      removeBtn.appendChild(el("span", null, "Remove Static"));
      removeBtn.onclick = function () {
        if (!window.confirm("Remove static IP " + assignedStaticIp + " and return this customer to Dynamic pool assignment?")) return;
        sipAction("", removeBtn, "Removing…");
      };

      staticActions.appendChild(changeBtn);
      staticActions.appendChild(removeBtn);
      sipStateBody.appendChild(staticActions);
    }
    if (!sipEditing && sipInlineForm) sipInlineForm.classList.add("d-none");
  }

  async function persistStaticIp(ip) {
    setSipFeedback("", false);
    var r = await fetch("/api/customers/" + encodeURIComponent(customerId) + "/static-ip", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ ip: ip })
    });
    var d = await r.json().catch(function () { return {}; });
    if (!r.ok || d.success === false) throw new Error(d.message || d.error || "Failed to update Static IP");
    assignedStaticIp = d.ip ? String(d.ip).trim() : "";
    var remoteEl = document.getElementById("remote");
    if (remoteEl) remoteEl.textContent = assignedStaticIp || "—";
    closeInlineEditor();
    renderStaticIpCard();
    return d;
  }

  async function sipAction(ip, btn, busyLabel) {
    var run = async function () {
      try {
        var d = await persistStaticIp(ip);
        setSipFeedback(d.message || (ip ? ("Static IP " + ip + " verified on MikroTik.") : "Static IP removed and verified Dynamic on MikroTik."), false);
      } catch (e) {
        setSipFeedback(e.message || "Failed to update Static IP on MikroTik.", true);
      }
    };
    if (window.FazDirtySave && window.FazDirtySave.runAction && btn) {
      return window.FazDirtySave.runAction(btn, run, { busyLabel: busyLabel || "Saving…" });
    }
    return run();
  }

  if (saveSipBtn) {
    saveSipBtn.onclick = function () {
      var ip = sipInput ? sipInput.value.trim() : "";
      if (!ip) {
        setSipFeedback("Enter an IPv4 address (e.g. 10.20.0.245), or use Remove Static to switch to Dynamic.", true);
        if (sipInput) sipInput.focus();
        return;
      }
      if (!IPV4_RE.test(ip)) {
        setSipFeedback("Enter a valid IPv4 address (e.g. 10.20.0.245).", true);
        if (sipInput) sipInput.focus();
        return;
      }
      sipAction(ip, saveSipBtn, "Saving…");
    };
  }
  if (cancelSipBtn) {
    cancelSipBtn.onclick = function () {
      closeInlineEditor();
      setSipFeedback("", false);
    };
  }
  if (sipInput) {
    sipInput.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" && saveSipBtn) { ev.preventDefault(); saveSipBtn.click(); }
      else if (ev.key === "Escape") { closeInlineEditor(); setSipFeedback("", false); }
    });
  }

  function hydrateStaticIpFromDom() {
    var remoteEl = document.getElementById("remote");
    var raw = remoteEl ? String(remoteEl.textContent || "").trim() : "";
    var nextStatic = IPV4_RE.test(raw) ? raw : "";
    if (nextStatic !== assignedStaticIp) {
      assignedStaticIp = nextStatic;
    }
    renderStaticIpCard();
  }

  var remoteNode = document.getElementById("remote");
  if (remoteNode && typeof MutationObserver === "function") {
    new MutationObserver(function () { hydrateStaticIpFromDom(); }).observe(remoteNode, { childList: true, characterData: true, subtree: true });
  }
  renderStaticIpCard();

  function render(next) {
    state = next;
    var online = Boolean(state && state.online && state.liveIp);
    // Access Router needs a live IP; port is auto-detected on click.
    accessBtn.disabled = !online;
    if (online) {
      accessBtn.title = (state.directUrl || state.liveIp) + " · " +
        t("router_remote_lan_hint", "Manage Router");
    } else {
      accessBtn.title = t("router_remote_offline", "Customer is offline. No live IP to open.");
    }
    hydrateStaticIpFromDom();
  }

  function showToast(message, type) {
    var toastEl = document.getElementById("toast");
    if (toastEl && window.bootstrap && window.bootstrap.Toast) {
      toastEl.className = "toast text-bg-" + (type || "danger");
      var body = toastEl.querySelector(".toast-body");
      if (body) body.textContent = message;
      window.bootstrap.Toast.getOrCreateInstance(toastEl, { delay: 6000 }).show();
    }
  }

  async function load() {
    try {
      render(await api(base));
    } catch (e) {
      accessBtn.disabled = true;
      accessBtn.title = e.message;
    }
  }

  function openRouterUrlNoReferrer(url, preOpenedWin) {
    var safeUrl = String(url || "");
    if (!/^(?:https?:\/\/|\/)/i.test(safeUrl)) return;
    if (preOpenedWin && !preOpenedWin.closed) {
      try {
        var doc = preOpenedWin.document;
        doc.open();
        doc.write('<!doctype html><html><head><meta name="referrer" content="no-referrer"></head><body><script>location.replace(' + JSON.stringify(safeUrl) + ');</script></body></html>');
        doc.close();
        return;
      } catch (_) {}
      preOpenedWin.location.href = safeUrl;
      return;
    }
    window.open(safeUrl, "_blank", "noopener,noreferrer");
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
      var openUrl = target.dnatUrl || target.proxyUrl;
      if (openUrl) {
        openRouterUrlNoReferrer(openUrl, win);
      } else {
        if (win) win.close();
        var proxyMsg = target.proxyError || "Secure router proxy is unavailable for this router.";
        showToast(proxyMsg, "danger");
        accessBtn.title = proxyMsg;
      }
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
