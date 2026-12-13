"use strict";
// Settings -> Tax + Reports -> VAT Return cards (dark-safe Bootstrap classes).
(function () {
  const t = (k, f) => (window.mt ? window.mt(k, f) : f);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const taka = (c) => "৳" + (Number(c || 0) / 100).toFixed(2);

  function mountSettings() {
    if (!location.pathname.startsWith("/admin/settings") || document.getElementById("taxSettingsCard")) return;
    const host = document.querySelector(".admin-view, main, .container-fluid, body");
    if (!host) return;
    const card = document.createElement("section");
    card.id = "taxSettingsCard";
    card.className = "card border-0 shadow-sm mt-3";
    card.innerHTML = `<div class="card-body">
      <h5>${esc(t("tax_settings", "Tax / VAT Settings"))}</h5>
      <p class="text-muted small">${esc(t("tax_settings_hint", "VAT rate used on every new invoice. 0 means no VAT."))}</p>
      <div class="row g-2">
        <div class="col-md-3"><label class="form-label">${esc(t("tax_rate_percent", "VAT rate (%)"))}</label>
          <input id="taxRatePercent" type="number" min="0" max="50" step="0.01" class="form-control" value="0"></div>
        <div class="col-md-3"><label class="form-label">${esc(t("tax_inclusive", "Price includes VAT"))}</label>
          <select id="taxInclusive" class="form-select"><option value="true">${esc(t("tax_inclusive_yes", "Included in price"))}</option>
          <option value="false">${esc(t("tax_inclusive_no", "Added on top"))}</option></select></div>
        <div class="col-md-3"><label class="form-label">${esc(t("tax_effective_from", "Effective from"))}</label>
          <input id="taxEffectiveFrom" type="date" class="form-control"></div>
        <div class="col-md-3"><label class="form-label">${esc(t("tax_vat_reg_no", "VAT registration no."))}</label>
          <input id="taxVatRegNo" class="form-control" maxlength="60"></div>
      </div>
      <button id="taxSaveBtn" class="btn btn-primary mt-3">${esc(t("tax_save", "Save tax settings"))}</button>
      <span id="taxSaveMsg" class="ms-2 small"></span></div>`;
    host.appendChild(card);
    fetch("/api/settings/tax").then((r) => r.json()).then((d) => {
      const rate = (d.rates || []).find((r) => r.is_default) || (d.rates || [])[0];
      if (rate) {
        document.getElementById("taxRatePercent").value = Number(rate.rate_bp || 0) / 100;
        document.getElementById("taxInclusive").value = String(rate.is_inclusive !== false);
        document.getElementById("taxEffectiveFrom").value = String(rate.effective_from || "").slice(0, 10);
      }
      document.getElementById("taxVatRegNo").value = d.vatRegistrationNumber || "";
    }).catch(() => {});
    document.getElementById("taxSaveBtn").addEventListener("click", async () => {
      const msg = document.getElementById("taxSaveMsg");
      const body = {
        ratePercent: Number(document.getElementById("taxRatePercent").value || 0),
        isInclusive: document.getElementById("taxInclusive").value === "true",
        effectiveFrom: document.getElementById("taxEffectiveFrom").value,
        vatRegistrationNumber: document.getElementById("taxVatRegNo").value
      };
      const r = await fetch("/api/settings/tax", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      msg.textContent = d.success ? t("tax_saved", "Saved.") : (d.message || "Failed.");
    });
  }

  function mountVatReturn() {
    if (!location.pathname.startsWith("/admin/reports") || document.getElementById("vatReturnCard")) return;
    const host = document.querySelector(".admin-view, main, .container-fluid, body");
    if (!host) return;
    const month = new Date().toISOString().slice(0, 7);
    const card = document.createElement("section");
    card.id = "vatReturnCard";
    card.className = "card border-0 shadow-sm mt-3";
    card.innerHTML = `<div class="card-body">
      <h5>${esc(t("vat_return", "VAT Return"))}</h5>
      <div class="row g-2 align-items-end">
        <div class="col-md-3"><label class="form-label">${esc(t("vat_month", "Month"))}</label>
          <input id="vatMonth" type="month" class="form-control" value="${month}"></div>
        <div class="col-md-3"><button id="vatLoadBtn" class="btn btn-primary">${esc(t("vat_load", "Load"))}</button>
          <a id="vatCsvBtn" class="btn btn-outline-secondary" href="/api/reports/vat-return?format=csv&month=${month}">CSV</a></div>
      </div><div id="vatReturnBody" class="mt-3 text-muted">…</div></div>`;
    host.appendChild(card);
    const load = async () => {
      const m = document.getElementById("vatMonth").value || month;
      document.getElementById("vatCsvBtn").href = `/api/reports/vat-return?format=csv&month=${m}`;
      const d = await fetch(`/api/reports/vat-return?month=${m}`).then((r) => r.json()).catch(() => null);
      const el = document.getElementById("vatReturnBody");
      if (!d?.success) { el.textContent = t("vat_load_failed", "Could not load VAT return."); return; }
      const r = d.report;
      el.innerHTML = `<table class="table table-sm"><tbody>
        <tr><td>${esc(t("vat_collected", "VAT collected"))}</td><td class="text-end">${taka(r.vatCollectedCents)}</td></tr>
        <tr><td>${esc(t("vat_paid_expenses", "VAT paid on expenses"))}</td><td class="text-end">${taka(r.vatPaidCents)}</td></tr>
        <tr><th>${esc(t("vat_net_payable", "Net VAT payable"))}</th><th class="text-end">${taka(r.netPayableCents)}</th></tr>
        </tbody></table>`;
    };
    document.getElementById("vatLoadBtn").addEventListener("click", load);
    load();
  }

  const run = () => { mountSettings(); mountVatReturn(); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", run); else run();
  new MutationObserver(run).observe(document.body, { childList: true, subtree: true });
})();
