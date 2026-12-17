"use strict";
// P0-5 Daily Owner Digest settings card (Settings > SMS & Alerts panel).
(function () {
  function el(html) { const d = document.createElement("div"); d.innerHTML = html; return d.firstElementChild; }
  // Inline save-button states (spinner/check live inside the button itself,
  // never as a separate status checkmark elsewhere on the card).
  function ensureSaveButtonStyle() {
    if (document.getElementById("dailyDigestSaveStyle")) return;
    const style = document.createElement("style");
    style.id = "dailyDigestSaveStyle";
    style.textContent =
      ".digest-save-btn{min-width:200px;display:inline-flex;align-items:center;justify-content:center;gap:.5rem;transition:opacity .2s ease,box-shadow .2s ease,border-color .2s ease}" +
      ".digest-save-btn:disabled{opacity:.75}" +
      ".digest-save-icon{display:inline-flex;align-items:center;justify-content:center;width:1rem;height:1rem;line-height:1}" +
      ".digest-save-spinner{width:1rem;height:1rem;border:.16em solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:digestSaveSpin .7s linear infinite}" +
      "@keyframes digestSaveSpin{to{transform:rotate(360deg)}}" +
      ".digest-save-btn.is-saved{animation:digestSavePulse .65s ease-out}" +
      "@keyframes digestSavePulse{0%{box-shadow:0 0 0 0 rgba(25,135,84,.45)}100%{box-shadow:0 0 0 14px rgba(25,135,84,0)}}" +
      ".digest-save-btn.is-error{border-color:#dc3545!important;box-shadow:0 0 0 .2rem rgba(220,53,69,.18)}";
    document.head.appendChild(style);
  }
  function setSaveButton(iconHtml, label) {
    const icon = document.getElementById("dailyDigestSaveIcon");
    const text = document.getElementById("dailyDigestSaveLabel");
    if (icon) icon.innerHTML = iconHtml;
    if (text) text.textContent = label;
  }
  function idleSaveLabel(fallback) {
    if (window.FazI18n && typeof window.FazI18n.t === "function") {
      const v = window.FazI18n.t("daily_digest_save");
      if (v && v !== "daily_digest_save") return v;
    }
    return fallback || "Save digest settings";
  }
  function build() {
    const panel = document.getElementById("general-settings-panel-sms");
    if (!panel || document.getElementById("dailyDigestCard")) return;
    const card = el(
      '<div class="card card-custom border-0 shadow-sm mt-3" id="dailyDigestCard">' +
      '<div class="card-custom-header"><i class="bi bi-calendar-check text-success fs-5"></i><div>' +
      '<div class="fw-semibold" data-key="daily_digest">Daily Owner Digest</div>' +
      '<small class="text-muted fw-normal" data-key="daily_digest_desc">Get a daily summary on WhatsApp and/or email.</small></div></div>' +
      '<div class="card-body p-4"><form id="dailyDigestForm" novalidate>' +
      '<div class="form-check form-switch mb-3"><input class="form-check-input" id="digestEnabled" type="checkbox">' +
      '<label class="form-check-label fw-semibold" for="digestEnabled" data-key="daily_digest_enable">Enable daily digest</label></div>' +
      '<div class="row g-3">' +
      '<div class="col-md-4"><label class="form-label" data-key="daily_digest_channel">Channel</label>' +
      '<select id="digestChannel" class="form-select"><option value="both" data-key="daily_digest_both">WhatsApp + Email</option>' +
      '<option value="whatsapp">WhatsApp</option><option value="email">Email</option></select></div>' +
      '<div class="col-md-4"><label class="form-label" data-key="daily_digest_time">Send time (Asia/Dhaka)</label>' +
      '<input id="digestTime" type="time" class="form-control" value="08:00"></div>' +
      '<div class="col-md-4"><label class="form-label" data-key="daily_digest_language">Language</label>' +
      '<select id="digestLanguage" class="form-select"><option value="bn">বাংলা</option><option value="en">English</option></select></div>' +
      '<div class="col-md-6" id="digestWhatsappWrap"><label class="form-label" data-key="daily_digest_whatsapp">WhatsApp number</label>' +
      '<input id="digestWhatsapp" class="form-control" inputmode="tel" placeholder="01XXXXXXXXX"></div>' +
      '<div class="col-md-6" id="digestEmailWrap"><label class="form-label" data-key="daily_digest_email">Email</label>' +
      '<input id="digestEmail" type="email" class="form-control"></div>' +
      "</div>" +
      '<div class="row g-2 mt-2">' +
      [["collection", "daily_digest_collection", "Yesterday's collection"],
       ["expiriesDue", "daily_digest_expiries", "Today's expiries & due"],
       ["offlineOnus", "daily_digest_offline_onus", "Offline ONUs"],
       ["lowStock", "daily_digest_low_stock", "Low stock"]].map(function (s) {
        return '<div class="col-md-6"><div class="form-check form-switch">' +
          '<input class="form-check-input" type="checkbox" id="digestSection-' + s[0] + '" checked>' +
          '<label class="form-check-label" for="digestSection-' + s[0] + '" data-key="' + s[1] + '">' + s[2] + "</label></div></div>";
      }).join("") +
      "</div>" +
      '<div id="dailyDigestStatus" class="small mt-3" role="status"></div>' +
      '<div id="dailyDigestPreview" class="mt-3 d-none"><pre id="dailyDigestPreviewText" class="border rounded p-3 mb-1" style="white-space:pre-wrap"></pre>' +
      '<small class="text-muted" data-key="daily_digest_preview_note">Preview only — nothing was sent.</small></div>' +
      '<div class="text-end mt-3"><button type="button" id="dailyDigestPreviewBtn" class="btn btn-outline-secondary me-2" data-key="daily_digest_preview">Preview</button>' +
      '<button type="submit" id="dailyDigestSaveBtn" class="btn btn-success digest-save-btn">' +
      '<span class="digest-save-icon" id="dailyDigestSaveIcon" aria-hidden="true"><i class="bi bi-save"></i></span>' +
      '<span id="dailyDigestSaveLabel" data-key="daily_digest_save">Save digest settings</span></button>' +
      '<div id="dailyDigestSaveError" class="small text-danger mt-2 d-none" role="alert"></div></div>' +
      "</form></div></div>"
    );
    ensureSaveButtonStyle();
    panel.appendChild(card);
    if (window.FazI18n && typeof window.FazI18n.apply === "function") window.FazI18n.apply(card);
    applyChannelVisibility();
    load();
    document.getElementById("digestChannel").addEventListener("change", applyChannelVisibility);
    document.getElementById("dailyDigestForm").addEventListener("submit", save);
    document.getElementById("dailyDigestPreviewBtn").addEventListener("click", preview);
  }
  // WhatsApp -> number only, Email -> email only, Both -> both fields.
  function applyChannelVisibility() {
    const channel = document.getElementById("digestChannel")?.value || "both";
    const whatsappWrap = document.getElementById("digestWhatsappWrap");
    const emailWrap = document.getElementById("digestEmailWrap");
    if (whatsappWrap) whatsappWrap.classList.toggle("d-none", channel === "email");
    if (emailWrap) emailWrap.classList.toggle("d-none", channel === "whatsapp");
  }
  function hydrate(s) {
    document.getElementById("digestEnabled").checked = Boolean(s.enabled);
    document.getElementById("digestChannel").value = s.channel || "both";
    document.getElementById("digestTime").value = s.sendTime || "08:00";
    document.getElementById("digestLanguage").value = s.language || "bn";
    document.getElementById("digestWhatsapp").value = s.whatsappNumber || "";
    document.getElementById("digestEmail").value = s.email || "";
    ["collection", "expiriesDue", "offlineOnus", "lowStock"].forEach(function (k) {
      document.getElementById("digestSection-" + k).checked = s.sections?.[k] !== false;
    });
    applyChannelVisibility();
  }
  async function load() {
    try {
      const res = await fetch("/api/reports/digest-subscription", { credentials: "same-origin" });
      const data = await res.json();
      if (!data.success) { applyChannelVisibility(); return; }
      hydrate(data.subscription);
    } catch (_) { applyChannelVisibility(); /* panel still usable */ }
  }
  async function save(event) {
    event.preventDefault();
    const status = document.getElementById("dailyDigestStatus");
    const body = {
      enabled: document.getElementById("digestEnabled").checked,
      channel: document.getElementById("digestChannel").value,
      sendTime: document.getElementById("digestTime").value,
      language: document.getElementById("digestLanguage").value,
      whatsappNumber: document.getElementById("digestWhatsapp").value,
      email: document.getElementById("digestEmail").value,
      sections: {}
    };
    ["collection", "expiriesDue", "offlineOnus", "lowStock"].forEach(function (k) {
      body.sections[k] = document.getElementById("digestSection-" + k).checked;
    });
    const btn = document.getElementById("dailyDigestSaveBtn");
    const errorBox = document.getElementById("dailyDigestSaveError");
    const originalLabel = document.getElementById("dailyDigestSaveLabel")?.textContent || "";
    if (errorBox) { errorBox.textContent = ""; errorBox.classList.add("d-none"); }
    status.textContent = "";
    if (btn) {
      btn.disabled = true;
      btn.classList.remove("is-saved", "is-error");
      setSaveButton('<span class="digest-save-spinner"></span>', "Saving…");
    }
    try {
      const res = await fetch("/api/reports/digest-subscription", {
        method: "PUT", credentials: "same-origin",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
      });
      const data = await res.json().catch(function () { return {}; });
      if (!res.ok || !data.success) throw new Error(data.message || "Save failed");
      // Re-hydrate from what the server actually stored (cleared fields and
      // unchecked toggles included) so the screen matches the database.
      if (data.subscription) hydrate(data.subscription);
      if (btn) {
        btn.classList.add("is-saved");
        setSaveButton('<i class="bi bi-check-lg"></i>', "Saved");
        setTimeout(function () {
          btn.classList.remove("is-saved");
          btn.disabled = false;
          setSaveButton('<i class="bi bi-save"></i>', idleSaveLabel(originalLabel));
        }, 2000);
      }
    } catch (e) {
      if (btn) {
        btn.disabled = false;
        btn.classList.add("is-error");
        setSaveButton('<i class="bi bi-save"></i>', idleSaveLabel(originalLabel));
      }
      if (errorBox) {
        errorBox.textContent = e.message || "Save failed";
        errorBox.classList.remove("d-none");
      }
    }
  }
  async function preview() {
    const box = document.getElementById("dailyDigestPreview");
    const text = document.getElementById("dailyDigestPreviewText");
    const status = document.getElementById("dailyDigestStatus");
    try {
      const res = await fetch("/api/reports/digest-preview", { credentials: "same-origin" });
      const data = await res.json();
      if (!data.success) throw new Error(data.message || "Preview failed");
      text.textContent = data.preview.message;
      box.classList.remove("d-none");
    } catch (e) {
      status.textContent = e.message || "Preview failed";
      status.className = "small mt-3 text-danger";
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", build);
  else build();
})();
