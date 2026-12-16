"use strict";
// Settings -> Tax + Reports -> VAT Return cards (dark-safe Bootstrap classes).
// Both cards mount only into explicit hosts inside the standard main content
// container. Never fall back to a broad first-match selector: the topbar
// .container-fluid appears earlier in document order than <main> and used to
// place VAT controls underneath the fixed sidebar.
(function () {
  const $ = (id) => document.getElementById(id);
  const t = (key, fallback) => {
    if (window.FazI18n && typeof window.FazI18n.t === "function") {
      const value = window.FazI18n.t(key);
      if (value && value !== key) return value;
    }
    if (typeof window.mt === "function") {
      const value = window.mt(key, fallback);
      if (value && value !== key) return value;
    }
    return fallback;
  };
  const applyI18n = () => {
    if (window.FazI18n && typeof window.FazI18n.apply === "function") window.FazI18n.apply();
  };
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const taka = (c) => "৳" + (Number(c || 0) / 100).toFixed(2);

  function hostFor(id) {
    const host = $(id);
    return host && typeof host.appendChild === "function" ? host : null;
  }

  function mountSettings() {
    if (!location.pathname.startsWith("/admin/settings") || $("taxSettingsCard")) return;
    const host = hostFor("taxSettingsMount");
    if (!host) return;
    const card = document.createElement("section");
    card.id = "taxSettingsCard";
    card.className = "card border-0 shadow-sm vat-section-card";
    card.setAttribute("aria-labelledby", "taxSettingsTitle");
    card.innerHTML = `<div class="card-body">
      <h5 class="mb-1" id="taxSettingsTitle" data-key="tax_settings">${esc(t("tax_settings", "Tax / VAT Settings"))}</h5>
      <p class="text-muted small mb-3" id="taxSettingsHint" data-key="tax_settings_hint">${esc(t("tax_settings_hint", "VAT rate used on every new invoice. 0 means no VAT."))}</p>
      <div class="row g-2 g-md-3">
        <div class="col-12 col-sm-6 col-xl-3"><label class="form-label" for="taxRatePercent" data-key="tax_rate_percent">${esc(t("tax_rate_percent", "VAT rate (%)"))}</label>
          <input id="taxRatePercent" type="number" min="0" max="50" step="0.01" class="form-control" value="0" aria-describedby="taxSettingsHint"></div>
        <div class="col-12 col-sm-6 col-xl-3"><label class="form-label" for="taxInclusive" data-key="tax_inclusive">${esc(t("tax_inclusive", "Price includes VAT"))}</label>
          <select id="taxInclusive" class="form-select"><option value="true" data-key="tax_inclusive_yes">${esc(t("tax_inclusive_yes", "Included in price"))}</option>
          <option value="false" data-key="tax_inclusive_no">${esc(t("tax_inclusive_no", "Added on top"))}</option></select></div>
        <div class="col-12 col-sm-6 col-xl-3"><label class="form-label" for="taxEffectiveFrom" data-key="tax_effective_from">${esc(t("tax_effective_from", "Effective from"))}</label>
          <input id="taxEffectiveFrom" type="date" class="form-control"></div>
        <div class="col-12 col-sm-6 col-xl-3"><label class="form-label" for="taxVatRegNo" data-key="tax_vat_reg_no">${esc(t("tax_vat_reg_no", "VAT registration no."))}</label>
          <input id="taxVatRegNo" class="form-control" maxlength="60"></div>
      </div>
      <div class="d-flex flex-wrap align-items-center gap-2 mt-3">
        <button id="taxSaveBtn" type="button" class="btn btn-primary" data-key="tax_save">${esc(t("tax_save", "Save tax settings"))}</button>
        <span id="taxSaveMsg" class="small" role="status" aria-live="polite"></span>
      </div></div>`;
    host.appendChild(card);
    applyI18n();
    fetch("/api/settings/tax", { credentials: "same-origin" })
      .then((r) => r.json())
      .then((d) => {
        const rateInput = $("taxRatePercent");
        if (!rateInput) return;
        const rate = (d.rates || []).find((row) => row.is_default);
        if (rate) {
          rateInput.value = Number(rate.rate_bp || 0) / 100;
          $("taxInclusive").value = String(rate.is_inclusive !== false);
          $("taxEffectiveFrom").value = String(rate.effective_from || "").slice(0, 10);
        } else {
          rateInput.value = 0;
        }
        $("taxVatRegNo").value = d.vatRegistrationNumber || "";
      })
      .catch(() => {});
    $("taxSaveBtn").addEventListener("click", async () => {
      const msg = $("taxSaveMsg");
      if (!msg) return;
      const body = {
        ratePercent: Number($("taxRatePercent")?.value || 0),
        isInclusive: $("taxInclusive")?.value === "true",
        effectiveFrom: $("taxEffectiveFrom")?.value || "",
        vatRegistrationNumber: $("taxVatRegNo")?.value || ""
      };
      try {
        const r = await fetch("/api/settings/tax", {
          method: "PUT",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        });
        const d = await r.json().catch(() => ({}));
        if (d.success) {
          msg.textContent = t("tax_saved", "Saved.");
          msg.setAttribute("data-key", "tax_saved");
          applyI18n();
        } else {
          msg.removeAttribute("data-key");
          msg.textContent = d.message || "Failed.";
        }
      } catch (_) {
        msg.removeAttribute("data-key");
        msg.textContent = "Failed.";
      }
    });
  }

  function mountVatReturn() {
    if (!/^\/admin\/reports\/vat-return\/?$/.test(location.pathname) || $("vatReturnCard")) return;
    const host = hostFor("vatReturnMount");
    if (!host) return;
    const month = (() => {
      try { return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit" }).format(new Date()); }
      catch (_) { return new Date().toISOString().slice(0, 7); }
    })();
    const card = document.createElement("section");
    card.id = "vatReturnCard";
    card.className = "card border-0 shadow-sm vat-section-card";
    card.setAttribute("aria-labelledby", "vatReturnTitle");
    card.innerHTML = `<div class="card-body">
      <h5 class="mb-3" id="vatReturnTitle" data-key="vat_return">${esc(t("vat_return", "VAT Return"))}</h5>
      <div class="row g-2 g-md-3 align-items-end">
        <div class="col-12 col-sm-6 col-lg-3"><label class="form-label" for="vatMonth" data-key="vat_month">${esc(t("vat_month", "Month"))}</label>
          <input id="vatMonth" type="month" class="form-control" value="${month}"></div>
        <div class="col-12 col-sm-6 col-lg-auto"><div class="d-flex flex-wrap gap-2">
          <button id="vatLoadBtn" type="button" class="btn btn-primary" data-key="vat_load">${esc(t("vat_load", "Load"))}</button>
          <a id="vatCsvBtn" class="btn btn-outline-secondary" href="/api/reports/vat-return?format=csv&month=${month}">CSV</a>
        </div></div>
      </div><div id="vatReturnBody" class="mt-3 text-muted" role="status" aria-live="polite">…</div></div>`;
    host.appendChild(card);
    applyI18n();
    const load = async () => {
      const monthInput = $("vatMonth"), csvBtn = $("vatCsvBtn"), body = $("vatReturnBody");
      if (!monthInput || !csvBtn || !body) return;
      const m = monthInput.value || month;
      csvBtn.href = `/api/reports/vat-return?format=csv&month=${encodeURIComponent(m)}`;
      body.removeAttribute("data-key");
      body.textContent = "…";
      const d = await fetch(`/api/reports/vat-return?month=${encodeURIComponent(m)}`, { credentials: "same-origin" })
        .then((r) => r.json())
        .catch(() => null);
      if (!d?.success || !d.report) {
        body.setAttribute("data-key", "vat_load_failed");
        body.textContent = t("vat_load_failed", "Could not load VAT return.");
        applyI18n();
        return;
      }
      const r = d.report;
      body.innerHTML = `<div class="table-responsive"><table class="table table-sm align-middle mb-0"><tbody>
        <tr><td data-key="vat_collected">${esc(t("vat_collected", "VAT collected"))}</td><td class="text-end">${taka(r.vatCollectedCents)}</td></tr>
        <tr><td data-key="vat_paid_expenses">${esc(t("vat_paid_expenses", "VAT paid on expenses"))}</td><td class="text-end">${taka(r.vatPaidCents)}</td></tr>
        <tr><th data-key="vat_net_payable">${esc(t("vat_net_payable", "Net VAT payable"))}</th><th class="text-end">${taka(r.netPayableCents)}</th></tr>
        </tbody></table></div>`;
      applyI18n();
    };
    $("vatLoadBtn").addEventListener("click", load);
    load();
  }

  const run = () => { mountSettings(); mountVatReturn(); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run); else run();
  if (typeof MutationObserver === "function" && document.body) {
    new MutationObserver(run).observe(document.body, { childList: true, subtree: true });
  }
})();
