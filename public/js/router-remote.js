"use strict";
/* Customer 360 top action bar: Access Router + Temp Link buttons.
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

  var accessBtn = el("button", "btn btn-outline-success");
  accessBtn.type = "button";
  accessBtn.id = "accessRouterBtn";
  accessBtn.disabled = true;
  accessBtn.title = t("router_remote_offline", "Customer is offline. No live IP to open.");
  var accessIcon = el("i", "bi bi-router me-1");
  accessBtn.appendChild(accessIcon);
  accessBtn.appendChild(el("span", null, t("router_remote_access_router", "Access Router")));

  var tempBtn = el("button", "btn btn-outline-warning");
  tempBtn.type = "button";
  tempBtn.disabled = true;
  tempBtn.title = t("router_remote_offline", "Customer is offline. No live IP to open.");
  tempBtn.id = "tempLinkBtn";
  tempBtn.appendChild(el("i", "bi bi-link-45deg me-1"));
  tempBtn.appendChild(el("span", null, t("router_remote_temp_link_short", "Temp Link")));

  // Sit beside Edit Info in the top action bar.
  var editBtn = document.getElementById("edit");
  if (editBtn && editBtn.parentNode === dock) {
    dock.insertBefore(accessBtn, editBtn.nextSibling);
    dock.insertBefore(tempBtn, accessBtn.nextSibling);
  } else {
    dock.appendChild(accessBtn);
    dock.appendChild(tempBtn);
  }

  // Temp Link modal (dark-safe: Bootstrap body tokens, no hard-coded colours).
  var modal = el("div", "modal fade");
  modal.id = "tempLinkModal";
  modal.tabIndex = -1;
  modal.setAttribute("aria-hidden", "true");
  var dialog = el("div", "modal-dialog modal-dialog-centered");
  var content = el("div", "modal-content bg-body text-body border");
  var header = el("div", "modal-header");
  header.appendChild(el("h5", "modal-title", t("router_remote_temp_link_short", "Temp Link")));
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
    t("router_remote_lan_hint", "Access Router works from the office LAN/VPN. Temp Link works from anywhere."));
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
        t("router_remote_lan_hint", "Access Router works from the office LAN/VPN. Temp Link works from anywhere.");
      tempBtn.title = t("router_remote_lan_hint", "Access Router works from the office LAN/VPN. Temp Link works from anywhere.");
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


  // Remote App Code (customer-assisted tunnel)
  var codeBtn = el("button", "btn btn-outline-primary");
  codeBtn.type = "button"; codeBtn.id = "remoteAppCodeBtn";
  codeBtn.appendChild(el("i", "bi bi-phone me-1"));
  codeBtn.appendChild(el("span", null, t("remote_app_code", "Remote App Code")));
  dock.insertBefore(codeBtn, tempBtn.nextSibling);
  var codeModal = el("div", "modal fade"); codeModal.id = "remoteAppCodeModal"; codeModal.tabIndex = -1;
  codeModal.innerHTML = '<div class="modal-dialog modal-dialog-centered"><div class="modal-content bg-body text-body border">'
    + '<div class="modal-header"><h5 class="modal-title"></h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
    + '<div class="modal-body"><div class="display-6 fw-bold text-center letter-spacing" id="remoteCodeValue">------</div>'
    + '<div class="small text-body-secondary text-center mb-3" id="remoteCodeHint"></div>'
    + '<div class="alert alert-info" role="status" id="remoteCodeStatus"></div></div>'
    + '<div class="modal-footer"><button type="button" class="btn btn-outline-danger me-auto" id="remoteStopBtn"></button>'
    + '<button type="button" class="btn btn-success" id="remoteOpenBtn" disabled></button></div></div></div>';
  document.body.appendChild(codeModal);
  codeModal.querySelector(".modal-title").textContent = t("remote_app_code", "Remote App Code");
  codeModal.querySelector("#remoteCodeHint").textContent = t("remote_app_code_hint", "Ask the customer to enter this code in the app and tap Allow. Session lasts 30 minutes.");
  codeModal.querySelector("#remoteStopBtn").textContent = t("remote_stop_session", "Stop Session");
  codeModal.querySelector("#remoteOpenBtn").textContent = t("remote_open_router", "Open Router");
  var bsCodeModal = window.bootstrap && window.bootstrap.Modal ? new window.bootstrap.Modal(codeModal) : null;
  var codePoll = null, openPath = null;
  async function pollCode() {
    try {
      var d = await api("/api/customers/" + encodeURIComponent(customerId) + "/remote-app-code/status");
      var s = d.session, box = codeModal.querySelector("#remoteCodeStatus");
      openPath = d.openPath;
      codeModal.querySelector("#remoteOpenBtn").disabled = !(s && s.status === "active" && d.connected);
      if (!s) box.textContent = t("remote_waiting", "Waiting for customer...");
      else if (s.status === "active") {
        var left = Math.max(0, Math.floor((new Date(s.expires_at) - Date.now()) / 1000));
        box.textContent = t("remote_connected", "Connected") + " · " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0")
          + " " + t("remote_left", "left") + (s.wifi_ssid ? " · " + s.wifi_ssid : "") + (s.gateway_ip ? " · " + s.gateway_ip : "");
      } else box.textContent = s.status === "pending" ? t("remote_waiting", "Waiting for customer...") : s.status;
    } catch (e) { /* keep polling */ }
  }
  codeBtn.addEventListener("click", async function () {
    if (bsCodeModal) bsCodeModal.show();
    try {
      var d = await api("/api/customers/" + encodeURIComponent(customerId) + "/remote-app-code", { method: "POST", body: "{}" });
      codeModal.querySelector("#remoteCodeValue").textContent = d.code;
    } catch (e) { codeModal.querySelector("#remoteCodeStatus").textContent = e.message; }
    pollCode(); clearInterval(codePoll); codePoll = setInterval(pollCode, 3000);
  });
  codeModal.addEventListener("hidden.bs.modal", function () { clearInterval(codePoll); });
  codeModal.querySelector("#remoteOpenBtn").addEventListener("click", function () { if (openPath) window.open(openPath, "_blank"); });
  codeModal.querySelector("#remoteStopBtn").addEventListener("click", async function () {
    await api("/api/customers/" + encodeURIComponent(customerId) + "/remote-app-code/stop", { method: "POST", body: "{}" }).catch(function(){});
    pollCode();
  });

  if (window.FazI18n && window.FazI18n.ready) window.FazI18n.ready.then(load);
  else load();
})();
