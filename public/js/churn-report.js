"use strict";
/* Area #4 PR1: Growth / Churn report (Reports page). Dark-safe Bootstrap
   classes only; labels from en/bn locale files (FazI18n when present). */
(function () {
  let dict = null;
  const esc = (s) => String(s ?? "").replace(/[&<>\"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const t = (k, fb) => {
    if (window.FazI18n && window.FazI18n.t) { const v = window.FazI18n.t(k); if (v && v !== k) return v; }
    return (dict && dict[k]) || fb;
  };
  async function loadDict() {
    if (dict || (window.FazI18n && window.FazI18n.t)) return;
    try {
      const lang = localStorage.getItem("faz_lang") || localStorage.getItem("faz_preferred_lang") || "en";
      const r = await fetch("/locales/" + (lang === "bn" ? "bn" : "en") + ".json", { credentials: "same-origin" });
      if (r.ok) dict = await r.json();
    } catch (_) { /* English fallbacks below */ }
  }
  const money = (n) => "৳" + Number(n || 0).toLocaleString("en-BD", { maximumFractionDigits: 0 });
  const table = (head, rows) =>
    '<div class="table-responsive"><table class="table table-hover mb-0 reports-mobile-stack-table"><thead><tr>' +
    head.map((h) => "<th>" + esc(h) + "</th>").join("") + "</tr></thead><tbody>" +
    (rows.length ? rows.map((r) => "<tr>" + r.map((c, idx) => '<td data-label="' + esc(head[idx] || "") + '">' + c + "</td>").join("") + "</tr>").join("")
      : '<tr><td class="text-secondary text-center py-3" colspan="' + head.length + '">' + esc(t("churn_no_data", "No records.")) + "</td></tr>") +
    "</tbody></table></div>";
  const section = (title, body) => '<h2 class="h6 p-3 mb-0 border-top">' + esc(title) + "</h2>" + body;

  async function render(opts) {
    const content = opts.content, metricsEl = opts.metrics, filtersEl = opts.filters;
    await loadDict();
    if (filtersEl) filtersEl.innerHTML = "";
    content.innerHTML = '<div class="empty">' + esc(t("churn_loading", "Loading growth / churn report…")) + "</div>";
    let d;
    try {
      const r = await fetch("/api/reports/growth-churn", { credentials: "same-origin", headers: { Accept: "application/json" } });
      d = await r.json();
      if (!r.ok || d.success === false) throw new Error(d.message || "failed");
    } catch (e) {
      content.innerHTML = '<div class="empty text-danger">' + esc(t("churn_load_failed", "Unable to load growth / churn report.")) + "</div>";
      return;
    }
    const bdCheck = d.breakdown90d || {};
    const hasAnyData = Boolean(
      (d.months && d.months.length) ||
      (d.cohort && d.cohort.length) ||
      (d.atRisk && d.atRisk.length) ||
      (bdCheck.byPop && bdCheck.byPop.length) ||
      (bdCheck.byPackage && bdCheck.byPackage.length) ||
      (bdCheck.byReseller && bdCheck.byReseller.length) ||
      (bdCheck.byReason && bdCheck.byReason.length)
    );
    if (filtersEl) {
      filtersEl.innerHTML = hasAnyData
        ? ""
        : '<span class="text-secondary small">' + esc(t("churn_no_data", "No data yet. History starts recording from now.")) + "</span>";
    }
    const cur = d.currentMonth || (d.months || [])[(d.months || []).length - 1] || {};
    if (metricsEl) {
      const items = [
        [t("churn_monthly", "Monthly churn"), (cur.churnPercent == null ? "—" : cur.churnPercent + "%"), "bi-graph-down-arrow"],
        [t("churn_net_adds", "Net adds"), String(cur.netAdds ?? 0), "bi-person-plus"],
        [t("churn_ltv", "Estimated LTV"), money(d.ltv?.estimatedLtv), "bi-cash-coin"]
      ];
      metricsEl.innerHTML = items.map(([l, v, i]) =>
        '<div class="col-12 col-md-4"><div class="card metric h-100"><div class="card-body"><small><i class="bi ' + i + ' me-1"></i>' +
        esc(l) + "</small><strong>" + esc(v) + "</strong></div></div></div>").join("");
    }
    const reasonLabel = (r) => t("left_reason_" + r, r || "—");
    let html = section(t("churn_monthly", "Monthly churn"),
      table([t("churn_joined", "Joined"), t("churn_new_customers", "New customers"), t("churn_left_customers", "Left customers"), t("churn_net_adds", "Net adds"), t("churn_monthly", "Monthly churn")],
        (d.months || []).map((m) => [esc(m.month), esc(m.newCustomers), esc(m.leftCustomers),
          '<span class="badge ' + (m.netAdds >= 0 ? "text-bg-success" : "text-bg-danger") + '">' + esc(m.netAdds) + "</span>",
          esc(m.churnPercent == null ? "—" : m.churnPercent + "%" + (m.denominatorSource === "approx" ? " ≈" : ""))])));
    const bd = d.breakdown90d || {};
    const bdTable = (title, rows, label) => section(title, table([label, t("churn_left_customers", "Left customers")],
      (rows || []).map((r) => [esc(r.label), esc(r.left_count)])));
    html += '<div class="row g-0"><div class="col-12 col-lg-6">' + bdTable(t("churn_by_pop", "By POP"), bd.byPop, "POP") + "</div>" +
      '<div class="col-12 col-lg-6">' + bdTable(t("churn_by_package", "By package"), bd.byPackage, t("churn_by_package", "By package")) + "</div>" +
      '<div class="col-12 col-lg-6">' + bdTable(t("churn_by_reseller", "By reseller"), bd.byReseller, t("churn_by_reseller", "By reseller")) + "</div>" +
      '<div class="col-12 col-lg-6">' + section(t("churn_by_reason", "By reason"),
        table([t("churn_by_reason", "By reason"), t("churn_left_customers", "Left customers")],
          (bd.byReason || []).map((r) => [esc(reasonLabel(r.label)), esc(r.left_count)]))) + "</div></div>";
    html += section(t("churn_cohort", "Cohort retention"),
      table([t("churn_joined", "Joined"), t("churn_new_customers", "New customers"), t("churn_retained", "Retained"), "%"],
        (d.cohort || []).map((c) => [esc(c.cohort_month), esc(c.joined), esc(c.retained), esc(c.retentionPercent == null ? "—" : c.retentionPercent + "%")])));
    html += section(t("churn_ltv", "Estimated LTV") + " · " + t("churn_arpu", "ARPU / month") + " " + money(d.ltv?.arpu) +
      " · " + t("churn_avg_lifetime", "Avg lifetime (months)") + " " + esc(d.ltv?.avgLifetimeMonths ?? "—") +
      " · " + t("churn_winback", "Win-back (90 days)") + ": " + esc(d.winback90d?.messaged ?? 0) + " " + esc(t("churn_messaged", "Messaged")) +
      " / " + esc(d.winback90d?.reactivated ?? 0) + " " + esc(t("churn_reactivated", "Reactivated")), "");
    html += section(t("churn_at_risk", "At-risk customers"),
      table([t("churn_at_risk", "At-risk customers"), t("churn_risk_score", "Risk score"), t("churn_risk_reasons", "Why at risk"), t("churn_whatsapp", "WhatsApp")],
        (d.atRisk || []).map((c) => {
          const digits = String(c.phone || "").replace(/\D/g, "");
          const intl = digits.startsWith("880") ? digits : digits.startsWith("0") ? "88" + digits : digits;
          const wa = intl ? '<a class="btn btn-sm btn-outline-success" target="_blank" rel="noopener" href="https://wa.me/' + esc(intl) + '"><i class="bi bi-whatsapp me-1"></i>' + esc(t("churn_whatsapp", "WhatsApp")) + "</a>" : "—";
          return ["<b>" + esc(c.full_name || c.username) + "</b><br><small>" + esc(c.username) + " · " + esc(c.package_name || "") + "</small>",
            '<span class="badge text-bg-warning">' + esc(c.score) + "</span>",
            esc((c.reasons || []).join(", ")), wa];
        })));
    content.innerHTML = html;
  }
  window.FazChurnReport = { render };
})();
