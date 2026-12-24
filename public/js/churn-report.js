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
  /* Legacy reports-mobile-stack-table replaced on <=768px by .rep-mobile-cards */
  const desktopTable = (head, rows) =>
    '<div class="table-responsive rep-desktop-table-wrap"><table class="table table-hover mb-0"><thead><tr>' +
    head.map((h) => "<th>" + esc(h) + "</th>").join("") + "</tr></thead><tbody>" +
    (rows.length ? rows.map((r) => "<tr>" + r.map((c) => "<td>" + c + "</td>").join("") + "</tr>").join("")
      : '<tr><td class="text-secondary text-center py-3" colspan="' + head.length + '">' + esc(t("churn_no_data", "No records.")) + "</td></tr>") +
    "</tbody></table></div>";
  const mobileList = (cardsHtml) =>
    '<div class="rep-mobile-cards">' +
    (cardsHtml || '<div class="rep-mcard rep-mcard-state">' + esc(t("churn_no_data", "No records.")) + "</div>") +
    "</div>";
  const donutBox = (valA, valB, centerNum, centerUnit, lblA, txtA, lblB, txtB) => {
    const a = Math.max(0, Number(valA || 0)), b = Math.max(0, Number(valB || 0)), sum = a + b;
    let arcs = "";
    if (sum > 0) {
      const aP = Math.round((a / sum) * 10000) / 10;
      const bP = Math.max(0, Math.round((1000 - aP) * 10) / 10);
      if (a > 0 && aP > 0) arcs += '<circle class="rep-ring-a" cx="56" cy="56" r="45" pathLength="1000" fill="none" stroke-width="10" stroke-dasharray="' + aP + ' 1000" stroke-dashoffset="0" transform="rotate(-90 56 56)"></circle>';
      if (b > 0 && bP > 0) arcs += '<circle class="rep-ring-b" cx="56" cy="56" r="45" pathLength="1000" fill="none" stroke-width="10" stroke-dasharray="' + bP + ' 1000" stroke-dashoffset="-' + aP + '" transform="rotate(-90 56 56)"></circle>';
    }
    return '<div class="rep-inset-box rep-inset-donut">' +
      '<div class="rep-donut-wrap"><svg class="rep-donut-svg" viewBox="0 0 112 112" width="112" height="112" role="img" aria-label="' + esc(centerNum + " " + centerUnit) + '">' +
      '<circle class="rep-ring-track" cx="56" cy="56" r="45" fill="none" stroke-width="10"></circle>' + arcs +
      '</svg><div class="rep-donut-center"><div class="rep-donut-num">' + esc(centerNum) + '</div><div class="rep-donut-unit">' + esc(centerUnit) + "</div></div></div>" +
      '<div class="rep-donut-legend">' +
      '<div class="rep-legend-item"><div class="rep-legend-label"><span class="rep-dot rep-dot-a"></span><span>' + esc(lblA) + '</span></div><div class="rep-legend-val">' + esc(txtA) + "</div></div>" +
      '<div class="rep-legend-item"><div class="rep-legend-label"><span class="rep-dot rep-dot-b"></span><span>' + esc(lblB) + '</span></div><div class="rep-legend-val">' + esc(txtB) + "</div></div>" +
      "</div></div>";
  };
  const specRows = (pairs) =>
    '<div class="rep-spec-list">' +
    pairs.map(([k, v]) => '<div class="rep-spec-row"><span class="rep-spec-k">' + esc(k) + '</span><span class="rep-spec-v">' + esc(v == null || v === "" ? "Not set" : v) + "</span></div>").join("") +
    "</div>";
  const section = (title, body) => '<h2 class="h6 p-3 mb-0 border-top rep-section-head">' + esc(title) + "</h2>" + body;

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
    const monthsList = d.months || [];
    const monthlyCards = monthsList.map((m, idx) => {
      const net = Number(m.netAdds || 0);
      const netStr = (net >= 0 ? "+" : "") + net;
      const pill = '<span class="rep-pill ' + (net >= 0 ? "rep-pill-pos" : "rep-pill-neg") + '">Net ' + esc(netStr) + "</span>";
      const churnText = m.churnPercent == null ? "Not set" : (m.churnPercent + "%" + (m.denominatorSource === "approx" ? " ≈" : ""));
      const strip = '<div class="rep-inset-box rep-inset-strip">' +
        '<div><div class="rep-kpi-lbl">' + esc(t("churn_new_customers", "New")) + '</div><div class="rep-kpi-val is-pos">' + esc(m.newCustomers ?? 0) + "</div></div>" +
        '<div><div class="rep-kpi-lbl">' + esc(t("churn_left_customers", "Churned")) + '</div><div class="rep-kpi-val is-neg">' + esc(m.leftCustomers ?? 0) + "</div></div>" +
        '<div><div class="rep-kpi-lbl">' + esc(t("churn_net_adds", "Net")) + '</div><div class="rep-kpi-val is-accent">' + esc(netStr) + "</div></div>" +
        "</div>";
      return '<article class="rep-mcard"><div class="rep-mcard-head"><div class="rep-mcard-idwrap"><div class="rep-rank-badge">#' + (idx + 1) + '</div><div class="rep-mcard-titles"><span class="rep-mcard-title">' + esc(m.month || "Not set") + '</span><div class="rep-mcard-sub">Active base: ' + esc(m.activeAtStart ?? 0) + "</div></div></div>" + pill + "</div>" + strip + specRows([[t("churn_monthly", "Monthly churn"), churnText], ["Active at start", String(m.activeAtStart ?? 0)]]) + "</article>";
    }).join("");
    let html = section(t("churn_monthly", "Monthly churn"),
      desktopTable([t("churn_joined", "Joined"), t("churn_new_customers", "New customers"), t("churn_left_customers", "Left customers"), t("churn_net_adds", "Net adds"), t("churn_monthly", "Monthly churn")],
        monthsList.map((m) => [esc(m.month), esc(m.newCustomers), esc(m.leftCustomers),
          '<span class="badge ' + (m.netAdds >= 0 ? "text-bg-success" : "text-bg-danger") + '">' + esc(m.netAdds) + "</span>",
          esc(m.churnPercent == null ? "—" : m.churnPercent + "%" + (m.denominatorSource === "approx" ? " ≈" : ""))])) +
      mobileList(monthlyCards));

    const bd = d.breakdown90d || {};
    const bdSection = (title, rawRows, label, fmtLabel) => {
      const list = rawRows || [];
      const totalLeft = list.reduce((acc, r) => acc + Number(r.left_count || 0), 0);
      const cards = list.map((r, idx) => {
        const cnt = Number(r.left_count || 0);
        const share = totalLeft > 0 ? Math.round((cnt / totalLeft) * 1000) / 10 : 0;
        const nameText = fmtLabel ? fmtLabel(r.label) : (r.label || "Not set");
        return '<article class="rep-mcard"><div class="rep-mcard-head"><div class="rep-mcard-idwrap"><div class="rep-rank-badge">#' + (idx + 1) + '</div><div class="rep-mcard-titles"><span class="rep-mcard-title">' + esc(nameText) + '</span><div class="rep-mcard-sub">90-day churn share</div></div></div><span class="rep-pill rep-pill-neg">' + cnt + " Left</span></div>" +
          donutBox(cnt, Math.max(0, totalLeft - cnt), share + "%", "90d share", t("churn_left_customers", "Left customers"), String(cnt), "Other 90d churn", String(Math.max(0, totalLeft - cnt))) +
          specRows([[label, nameText], [t("churn_left_customers", "Left customers"), String(cnt)]]) + "</article>";
      }).join("");
      return section(title,
        desktopTable([label, t("churn_left_customers", "Left customers")],
          list.map((r) => [esc(fmtLabel ? fmtLabel(r.label) : r.label), esc(r.left_count)])) +
        mobileList(cards));
    };
    html += '<div class="row g-0"><div class="col-12 col-lg-6">' + bdSection(t("churn_by_pop", "By POP"), bd.byPop, "POP") + "</div>" +
      '<div class="col-12 col-lg-6">' + bdSection(t("churn_by_package", "By package"), bd.byPackage, t("churn_by_package", "By package")) + "</div>" +
      '<div class="col-12 col-lg-6">' + bdSection(t("churn_by_reseller", "By reseller"), bd.byReseller, t("churn_by_reseller", "By reseller")) + "</div>" +
      '<div class="col-12 col-lg-6">' + bdSection(t("churn_by_reason", "By reason"), bd.byReason, t("churn_by_reason", "By reason"), reasonLabel) + "</div></div>";

    const cohorts = d.cohort || [];
    const cohortCards = cohorts.map((c, idx) => {
      const joined = Number(c.joined || 0);
      const retained = Number(c.retained || 0);
      const churned = Math.max(0, joined - retained);
      const retPct = c.retentionPercent == null ? 0 : Number(c.retentionPercent);
      const retLabel = c.retentionPercent == null ? "—" : (c.retentionPercent + "%");
      const pillCls = retPct >= 50 ? "rep-pill-pos" : "rep-pill-neg";
      return '<article class="rep-mcard"><div class="rep-mcard-head"><div class="rep-mcard-idwrap"><div class="rep-rank-badge">#' + (idx + 1) + '</div><div class="rep-mcard-titles"><span class="rep-mcard-title">' + esc(c.cohort_month || "Not set") + '</span><div class="rep-mcard-sub">Cohort retention</div></div></div><span class="rep-pill ' + pillCls + '">' + esc(retLabel) + "</span></div>" +
        donutBox(churned, retained, retLabel, t("churn_retained", "Retained"), "Churned", String(churned), t("churn_retained", "Retained"), String(retained)) +
        specRows([[t("churn_joined", "Joined"), c.cohort_month || "Not set"], [t("churn_new_customers", "New customers"), String(joined)], [t("churn_retained", "Retained"), String(retained)], ["Still active", String(c.still_active ?? retained)]]) + "</article>";
    }).join("");
    html += section(t("churn_cohort", "Cohort retention"),
      desktopTable([t("churn_joined", "Joined"), t("churn_new_customers", "New customers"), t("churn_retained", "Retained"), "%"],
        cohorts.map((c) => [esc(c.cohort_month), esc(c.joined), esc(c.retained), esc(c.retentionPercent == null ? "—" : c.retentionPercent + "%")])) +
      mobileList(cohortCards));

    const ltvHeading = t("churn_ltv", "Estimated LTV") + " · " + t("churn_arpu", "ARPU / month") + " " + money(d.ltv?.arpu) +
      " · " + t("churn_avg_lifetime", "Avg lifetime (months)") + " " + esc(d.ltv?.avgLifetimeMonths ?? "—") +
      " · " + t("churn_winback", "Win-back (90 days)") + ": " + esc(d.winback90d?.messaged ?? 0) + " " + esc(t("churn_messaged", "Messaged")) +
      " / " + esc(d.winback90d?.reactivated ?? 0) + " " + esc(t("churn_reactivated", "Reactivated"));
    html += '<div class="rep-desktop-table-wrap"><h2 class="h6 p-3 mb-0 border-top">' + ltvHeading + "</h2></div>" +
      '<h2 class="h6 p-3 mb-0 border-top rep-section-head rep-mobile-only">' + esc(t("churn_ltv", "Estimated LTV")) + " &amp; " + esc(t("churn_winback", "Win-back (90 days)")) + "</h2>" +
      mobileList('<article class="rep-mcard"><div class="rep-inset-box rep-inset-strip">' +
        '<div><div class="rep-kpi-lbl">' + esc(t("churn_ltv", "Estimated LTV")) + '</div><div class="rep-kpi-val is-accent">' + esc(money(d.ltv?.estimatedLtv)) + "</div></div>" +
        '<div><div class="rep-kpi-lbl">' + esc(t("churn_arpu", "ARPU / month")) + '</div><div class="rep-kpi-val">' + esc(money(d.ltv?.arpu)) + "</div></div>" +
        '<div><div class="rep-kpi-lbl">' + esc(t("churn_avg_lifetime", "Avg lifetime")) + '</div><div class="rep-kpi-val">' + esc((d.ltv?.avgLifetimeMonths ?? "—") + "m") + "</div></div>" +
        "</div>" + specRows([[t("churn_messaged", "Messaged") + " (90d)", String(d.winback90d?.messaged ?? 0)], [t("churn_reactivated", "Reactivated") + " (90d)", String(d.winback90d?.reactivated ?? 0)]]) + "</article>");

    const atRiskList = d.atRisk || [];
    const atRiskCards = atRiskList.map((c, idx) => {
      const rawPhone = String(c.phone || "").trim();
      const telHref = rawPhone.replace(/[^+\d]/g, "");
      const callBtn = (rawPhone && telHref) ? '<a href="tel:' + esc(telHref) + '" class="rep-call-btn">Call ' + esc(rawPhone) + "</a>" : "";
      const digits = String(c.whatsapp_phone || c.phone || "").replace(/\D/g, "");
      const intl = digits.startsWith("880") ? digits : digits.startsWith("0") ? "88" + digits : digits;
      const waBtn = intl ? '<a class="rep-sec-btn" target="_blank" rel="noopener" href="https://wa.me/' + esc(intl) + '"><i class="bi bi-whatsapp me-2"></i>' + esc(t("churn_whatsapp", "WhatsApp")) + "</a>" : "";
      const score = Math.min(100, Math.max(0, Number(c.score || 0)));
      const pillCls = score >= 40 ? "rep-pill-neg" : "rep-pill-warn";
      const nameLink = c.id
        ? '<a href="/admin/customers/' + encodeURIComponent(c.id) + '" class="rep-mcard-title">' + esc(c.full_name || c.username || "Not set") + "</a>"
        : '<span class="rep-mcard-title">' + esc(c.full_name || c.username || "Not set") + "</span>";
      return '<article class="rep-mcard"><div class="rep-mcard-head"><div class="rep-mcard-idwrap"><div class="rep-rank-badge">#' + (idx + 1) + '</div><div class="rep-mcard-titles">' + nameLink + '<div class="rep-mcard-sub">ID ' + esc(c.username || "Not set") + "</div></div></div><span class=\"rep-pill " + pillCls + '">Risk ' + esc(score) + "</span></div>" +
        donutBox(score, Math.max(0, 100 - score), String(score), t("churn_risk_score", "Risk score"), "Risk points", score + " / 100", "Days overdue", Number(c.days_overdue || 0) + "d") +
        specRows([["Package", c.package_name || "Not set"], ["Expiry Date", c.expiration_date ? String(c.expiration_date).slice(0, 10) : "Not set"], [t("churn_risk_reasons", "Why at risk"), (c.reasons && c.reasons.length) ? c.reasons.join(", ") : "Not set"]]) +
        callBtn + waBtn + "</article>";
    }).join("");
    html += section(t("churn_at_risk", "At-risk customers"),
      desktopTable([t("churn_at_risk", "At-risk customers"), t("churn_risk_score", "Risk score"), t("churn_risk_reasons", "Why at risk"), t("churn_whatsapp", "WhatsApp")],
        atRiskList.map((c) => {
          const digits = String(c.phone || "").replace(/\D/g, "");
          const intl = digits.startsWith("880") ? digits : digits.startsWith("0") ? "88" + digits : digits;
          const wa = intl ? '<a class="btn btn-sm btn-outline-success" target="_blank" rel="noopener" href="https://wa.me/' + esc(intl) + '"><i class="bi bi-whatsapp me-1"></i>' + esc(t("churn_whatsapp", "WhatsApp")) + "</a>" : "—";
          return ["<b>" + esc(c.full_name || c.username) + "</b><br><small>" + esc(c.username) + " · " + esc(c.package_name || "") + "</small>",
            '<span class="badge text-bg-warning">' + esc(c.score) + "</span>",
            esc((c.reasons || []).join(", ")), wa];
        })) +
      mobileList(atRiskCards));
    content.innerHTML = html;
  }
  window.FazChurnReport = { render };
})();
