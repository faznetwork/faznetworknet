"use strict";
/* Customer 360: Router Remote Access card (direct open + temp public link).
   Standalone so it never conflicts with the profile page's own script.
   Labels from en/bn locale files via FazI18n when present. */
(function () {
  var root = document.getElementById("app");
  if (!root || !root.dataset.id) return;
  var customerId = root.dataset.id;
  var role = String(root.dataset.userRole || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["admin", "super_admin", "tenant_admin"].indexOf(role) === -1) return;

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
    if (!res.ok || data.success === false) throw new Error(data.message || "Request failed");
    return data;
  }

  var section = el("section", "card border-0 rounded-3 mb-3");
  section.id = "routerRemoteCard";
  var body = el("div", "card-body");
  section.appendChild(body);

  var title = el("h5", "mb-1");
  var icon = el("i", "bi bi-router me-2");
  title.appendChild(icon);
  title.appendChild(el("span", null, t("router_remote_access", "Router Remote Access")));
  body.appendChild(title);
  var status = el("div", "small text-muted mb-3", "…");
  body.appendChild(status);

  var form = el("div", "row g-2 align-items-end");
  function field(labelKey, fallback, input) {
    var wrap = el("div", "col-6 col-md-3");
    var label = el("label", "form-label small fw-semibold", t(labelKey, fallback));
    wrap.appendChild(label);
    wrap.appendChild(input);
    return wrap;
  }
  var brandInput = el("input", "form-control");
  brandInput.maxLength = 80;
  brandInput.placeholder = "TP-Link / Tenda / …";
  var portInput = el("input", "form-control");
  portInput.type = "number"; portInput.min = "1"; portInput.max = "65535"; portInput.step = "1";
  portInput.placeholder = "80 / 8080 / 8888 / 8443";
  var protocolSelect = el("select", "form-select");
  ["http", "https"].forEach(function (p) {
    var opt = el("option", null, p);
    opt.value = p;
    protocolSelect.appendChild(opt);
  });
  var saveBtn = el("button", "btn btn-outline-primary w-100", t("router_remote_save", "Save remote settings"));
  saveBtn.type = "button";
  var saveWrap = el("div", "col-6 col-md-3");
  saveWrap.appendChild(saveBtn);
  form.appendChild(field("router_remote_brand", "Router brand (optional)", brandInput));
  form.appendChild(field("router_remote_port", "Remote port", portInput));
  form.appendChild(field("router_remote_protocol", "Protocol", protocolSelect));
  form.appendChild(saveWrap);
  body.appendChild(form);

  var actions = el("div", "d-flex gap-2 flex-wrap align-items-center mt-3");
  var directBtn = el("a", "btn btn-success", t("router_remote_direct_open", "Direct Open"));
  directBtn.target = "_blank";
  directBtn.rel = "noopener";
  var ttlInput = el("input", "form-control");
  ttlInput.type = "number"; ttlInput.min = "15"; ttlInput.max = "30"; ttlInput.step = "1"; ttlInput.value = "30";
  ttlInput.style.width = "90px";
  ttlInput.title = t("router_remote_temp_minutes", "Minutes (15-30)");
  ttlInput.setAttribute("aria-label", ttlInput.title);
  var tempBtn = el("button", "btn btn-outline-warning", t("router_remote_temp_link", "Create Temp Public Link"));
  tempBtn.type = "button";
  actions.appendChild(directBtn);
  actions.appendChild(ttlInput);
  actions.appendChild(tempBtn);
  body.appendChild(actions);

  var hint = el("div", "small text-muted mt-2", t("router_remote_direct_hint", "Direct Open works over office LAN/VPN when the customer is online."));
  body.appendChild(hint);
  var tempBox = el("div", "alert alert-warning mt-3 mb-0 d-none");
  body.appendChild(tempBox);
  var message = el("div", "small mt-2");
  message.setAttribute("role", "status");
  message.setAttribute("aria-live", "polite");
  body.appendChild(message);

  // Mount before the OLT telemetry card when present, else at the end.
  var oltCard = null;
  document.querySelectorAll("main#app > section.card").forEach(function (card) {
    if (!oltCard && /OLT/.test(card.textContent || "")) oltCard = card;
  });
  if (oltCard && oltCard.parentNode) oltCard.parentNode.insertBefore(section, oltCard);
  else root.appendChild(section);

  var countdownTimer = null;
  function showMessage(text, isError) {
    message.className = "small mt-2 " + (isError ? "text-danger fw-semibold" : "text-success fw-semibold");
    message.textContent = text || "";
  }

  function render(state) {
    var customer = state.customer || {};
    brandInput.value = customer.routerBrand || "";
    portInput.value = customer.routerRemotePort || "";
    protocolSelect.value = customer.routerRemoteProtocol || "http";
    status.textContent = state.online
      ? (customer.username || "") + " · " + (state.liveIp || "")
      : t("router_remote_offline", "Customer is offline. No live IP to open.");
    if (state.directUrl) {
      directBtn.href = state.directUrl;
      directBtn.classList.remove("disabled");
      directBtn.removeAttribute("aria-disabled");
    } else {
      directBtn.removeAttribute("href");
      directBtn.classList.add("disabled");
      directBtn.setAttribute("aria-disabled", "true");
    }
    var configured = Boolean(state.router && state.router.tempLinkConfigured);
    tempBtn.disabled = !configured || !state.online || !customer.routerRemotePort || Boolean(state.tempForward);
    ttlInput.disabled = tempBtn.disabled;
    if (!customer.routerRemotePort) {
      hint.textContent = t("router_remote_port_required", "Set the remote port first (for example 80, 8080, 8888 or 8443).");
    } else if (!configured) {
      hint.textContent = t("router_remote_not_configured", "Temp public link needs the router public host and temp port range in Router settings. Direct Open still works over LAN/VPN.");
    } else {
      hint.textContent = t("router_remote_direct_hint", "Direct Open works over office LAN/VPN when the customer is online.");
    }
    if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
    tempBox.replaceChildren();
    if (state.tempForward && state.tempForward.url) {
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
          await api("/api/customers/" + encodeURIComponent(customerId) + "/router-remote/temp-link/" +
            encodeURIComponent(state.tempForward.id), { method: "DELETE" });
          showMessage("", false);
          await load();
        } catch (e) { showMessage(e.message, true); closeBtn.disabled = false; }
      });
      tempBox.appendChild(link);
      tempBox.appendChild(countdown);
      tempBox.appendChild(closeBtn);
      var expiresAt = Date.parse(state.tempForward.expiresAt);
      var tick = function () {
        var left = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
        var mins = Math.floor(left / 60);
        var secs = String(left % 60).padStart(2, "0");
        countdown.textContent = t("router_remote_expires_in", "Expires in") + " " + mins + ":" + secs;
        if (left <= 0) { clearInterval(countdownTimer); countdownTimer = null; load(); }
      };
      tick();
      countdownTimer = setInterval(tick, 1000);
    } else {
      tempBox.classList.add("d-none");
    }
  }

  async function load() {
    try {
      var state = await api("/api/customers/" + encodeURIComponent(customerId) + "/router-remote");
      render(state);
    } catch (e) {
      status.textContent = e.message;
    }
  }

  saveBtn.addEventListener("click", async function () {
    saveBtn.disabled = true;
    try {
      var state = await api("/api/customers/" + encodeURIComponent(customerId) + "/router-remote", {
        method: "PUT",
        body: JSON.stringify({
          router_brand: brandInput.value.trim(),
          router_remote_port: portInput.value === "" ? null : Number(portInput.value),
          router_remote_protocol: protocolSelect.value
        })
      });
      render(state);
      showMessage("✓", false);
    } catch (e) { showMessage(e.message, true); }
    finally { saveBtn.disabled = false; }
  });

  tempBtn.addEventListener("click", async function () {
    tempBtn.disabled = true;
    try {
      await api("/api/customers/" + encodeURIComponent(customerId) + "/router-remote/temp-link", {
        method: "POST",
        body: JSON.stringify({ ttlMinutes: Number(ttlInput.value) || 30 })
      });
      showMessage("", false);
      await load();
    } catch (e) { showMessage(e.message, true); tempBtn.disabled = false; }
  });

  if (window.FazI18n && window.FazI18n.ready) window.FazI18n.ready.then(load);
  else load();
})();
