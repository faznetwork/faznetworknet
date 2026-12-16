"use strict";
/* PR2 GL Accounts UI. Dark-safe Bootstrap classes; labels via FazI18n/locales. */
(function () {
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  let dict = null;
  const t = (k, fb) => {
    if (window.FazI18n && window.FazI18n.t) { const v = window.FazI18n.t(k); if (v && v !== k) return v; }
    return (dict && dict[k]) || fb;
  };
  async function loadDict() {
    if (dict) return;
    try {
      const lang = localStorage.getItem("faz_preferred_lang") || localStorage.getItem("faz_lang") || "en";
      const r = await fetch("/locales/" + (lang === "bn" ? "bn" : "en") + ".json", { credentials: "same-origin" });
      if (r.ok) dict = await r.json();
    } catch (_) {}
  }
  const money = (cents) => "৳" + (Number(cents || 0) / 100).toLocaleString("en-BD", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const api = async (url, opts = {}) => {
    const r = await fetch(url, { credentials: "same-origin", ...opts,
      headers: { "Content-Type": "application/json", Accept: "application/json", ...(opts.headers || {}) } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) throw new Error(j.message || "Request failed");
    return j;
  };
  const content = document.getElementById("accContent");
  const metricsEl = document.getElementById("accMetrics");
  const filtersEl = document.getElementById("accFilters");
  const table = (head, rows) =>
    '<div class="table-responsive"><table class="table table-hover mb-0"><thead><tr>' +
    head.map((h) => "<th>" + esc(h) + "</th>").join("") + "</tr></thead><tbody>" +
    (rows.length ? rows.map((r) => "<tr>" + r.map((c) => "<td>" + c + "</td>").join("") + "</tr>").join("")
      : '<tr><td class="text-secondary text-center py-3" colspan="' + head.length + '">' + esc(t("accounts_no_data", "No accounting data yet. Entries post automatically from payments and expenses.")) + "</td></tr>") +
    "</tbody></table></div>";
  const metric = (label, cents) =>
    '<div class="col-6 col-md-3"><div class="card metric h-100"><div class="card-body"><small class="text-secondary">' +
    esc(label) + "</small><strong>" + esc(money(cents)) + "</strong></div></div></div>";
  const fail = (e) => { content.innerHTML = '<div class="card-body text-danger">' + esc(e.message) + "</div>"; };
  const dateInputs = () =>
    '<input type="date" class="form-control" style="max-width:170px" id="accFrom">' +
    '<input type="date" class="form-control" style="max-width:170px" id="accTo">' +
    '<button class="btn btn-primary" id="accApply">' + esc(t("accounts_apply", "Apply")) + "</button>";
  const range = () => {
    const f = document.getElementById("accFrom")?.value, to = document.getElementById("accTo")?.value;
    return (f ? "&from=" + f : "") + (to ? "&to=" + to : "");
  };

  async function dashboard() {
    filtersEl.innerHTML = '<button class="btn btn-outline-secondary" id="accBackfill">' +
      esc(t("accounts_backfill", "Backfill from payments & expenses")) + "</button>";
    document.getElementById("accBackfill").onclick = async (ev) => {
      ev.target.disabled = true;
      try { const r = await api("/api/accounts/backfill", { method: "POST", body: "{}" });
        alert(t("accounts_backfill_done", "Backfill done") + ": " + r.payments + " / " + r.expenses); dashboard();
      } catch (e) { alert(e.message); ev.target.disabled = false; }
    };
    const { dashboard: d } = await api("/api/accounts/dashboard");
    metricsEl.innerHTML =
      metric(t("accounts_cash", "Cash & MFS"), d.cashCents) +
      metric(t("accounts_receivable", "Receivable (due)"), d.receivableCents) +
      metric(t("accounts_payable", "Payable + VAT"), d.payableCents) +
      metric(t("accounts_month_profit", "This month net profit"), d.monthNetProfitCents);
    content.innerHTML = table(
      [t("accounts_item", "Item"), t("accounts_amount", "Amount")],
      [[esc(t("accounts_month_income", "Month income")), esc(money(d.monthIncomeCents))],
       [esc(t("accounts_month_expense", "Month expense")), esc(money(d.monthExpenseCents))],
       [esc(t("accounts_wallet_liability", "Customer wallet liability")), esc(money(d.walletLiabilityCents))],
       [esc(t("accounts_reseller_liability", "Reseller liability")), esc(money(d.resellerLiabilityCents))]]);
  }

  async function journal() {
    metricsEl.innerHTML = "";
    filtersEl.innerHTML = dateInputs() +
      '<input class="form-control" style="max-width:220px" id="accSearch" placeholder="' + esc(t("accounts_search", "Search memo / source")) + '">';
    const load = async () => {
      const s = document.getElementById("accSearch").value;
      const { entries } = await api("/api/accounts/journal?limit=100" + range() + (s ? "&search=" + encodeURIComponent(s) : ""));
      content.innerHTML = table(
        [t("accounts_date", "Date"), t("accounts_source", "Source"), t("accounts_memo", "Memo"),
         t("accounts_lines", "Lines"), t("accounts_amount", "Amount"), ""],
        entries.map((e) => [
          esc(String(e.entry_date).slice(0, 10)),
          esc(e.source_type + (e.source_id ? " · " + e.source_id : "")),
          esc(e.memo || ""),
          (e.lines || []).map((l) => esc(l.code + " " + l.name) + " " +
            (Number(l.debitCents) ? "Dr " + esc(money(l.debitCents)) : "Cr " + esc(money(l.creditCents)))).join("<br>"),
          esc(money(e.total_cents)),
          '<button class="btn btn-sm btn-outline-danger" data-reverse="' + e.id + '">' + esc(t("accounts_reverse", "Reverse")) + "</button>"
        ]));
      content.querySelectorAll("[data-reverse]").forEach((b) => b.onclick = async () => {
        if (!confirm(t("accounts_reverse_confirm", "Post a reversing entry for this journal entry?"))) return;
        try { await api("/api/accounts/journal/" + b.dataset.reverse + "/reverse", { method: "POST", body: "{}" }); load(); }
        catch (e) { alert(e.message); }
      });
    };
    document.getElementById("accApply").onclick = () => load().catch(fail);
    await load();
  }

  async function chart() {
    metricsEl.innerHTML = ""; filtersEl.innerHTML = "";
    const { accounts } = await api("/api/accounts/chart");
    const types = ["asset", "liability", "equity", "income", "expense"];
    content.innerHTML = types.map((type) => {
      const rows = accounts.filter((a) => a.type === type);
      if (!rows.length) return "";
      return '<h2 class="h6 p-3 mb-0 text-capitalize">' + esc(t("accounts_type_" + type, type)) + "</h2>" +
        table([t("accounts_code", "Code"), t("accounts_name", "Name"), t("accounts_balance", "Balance")],
          rows.map((a) => [esc(a.code), esc(a.name), esc(money(a.balanceCents))]));
    }).join("");
  }

  async function reports() {
    metricsEl.innerHTML = "";
    filtersEl.innerHTML = dateInputs() +
      '<select class="form-select" style="max-width:180px" id="accKind">' +
      ["trial-balance", "profit-loss", "balance-sheet", "aging"].map((k) =>
        '<option value="' + k + '">' + esc(t("accounts_report_" + k.replace(/-/g, "_"), k)) + "</option>").join("") + "</select>" +
      '<select class="form-select" style="max-width:150px" id="accBasis"><option value="cash">' +
      esc(t("accounts_basis_cash", "Cash basis")) + '</option><option value="accrual">' +
      esc(t("accounts_basis_accrual", "Accrual basis")) + "</option></select>";
    const load = async () => {
      const kind = document.getElementById("accKind").value;
      const basis = document.getElementById("accBasis").value;
      const { report: r } = await api("/api/accounts/reports/" + kind + "?basis=" + basis + range());
      if (kind === "aging") {
        content.innerHTML = table([t("accounts_bucket", "Due bucket"), t("accounts_customers", "Customers"), t("accounts_amount", "Amount")],
          r.ar.map((b) => [esc(b.bucket), esc(b.customers), esc(money(b.amountCents))])
            .concat([[esc(t("accounts_payable", "Payable")), "", esc(money(r.apTotalCents))]]));
      } else if (kind === "profit-loss") {
        const rows = r.income.concat(r.expense).map((a) => [esc(a.code), esc(a.name), esc(a.type), esc(money(a.balanceCents))]);
        rows.push(["", esc(t("accounts_net_profit", "Net profit")), "", "<strong>" + esc(money(r.netProfitCents)) + "</strong>"]);
        content.innerHTML = table([t("accounts_code", "Code"), t("accounts_name", "Name"), t("accounts_type", "Type"), t("accounts_amount", "Amount")], rows);
      } else if (kind === "balance-sheet") {
        const rows = r.assets.concat(r.liabilities, r.equity).map((a) => [esc(a.code), esc(a.name), esc(a.type), esc(money(a.balanceCents))]);
        rows.push(["", esc(t("accounts_retained", "Retained earnings (income − expense)")), "equity", esc(money(r.retainedCents))]);
        rows.push(["", esc(t("accounts_total_assets", "Total assets")), "", "<strong>" + esc(money(r.totalAssetsCents)) + "</strong>"]);
        rows.push(["", esc(t("accounts_total_le", "Total liabilities + equity")), "", "<strong>" + esc(money(r.totalLiabilitiesEquityCents)) + "</strong>"]);
        content.innerHTML = table([t("accounts_code", "Code"), t("accounts_name", "Name"), t("accounts_type", "Type"), t("accounts_amount", "Amount")], rows);
      } else {
        const rows = r.rows.map((a) => [esc(a.code), esc(a.name), esc(money(a.debitCents)), esc(money(a.creditCents))]);
        rows.push(["", esc(t("accounts_total", "Total")), "<strong>" + esc(money(r.totalDebitCents)) + "</strong>", "<strong>" + esc(money(r.totalCreditCents)) + "</strong>"]);
        content.innerHTML = table([t("accounts_code", "Code"), t("accounts_name", "Name"),
          t("accounts_debit", "Debit"), t("accounts_credit", "Credit")], rows);
      }
    };
    document.getElementById("accApply").onclick = () => load().catch(fail);
    document.getElementById("accKind").onchange = () => load().catch(fail);
    await load();
  }

  async function period() {
    metricsEl.innerHTML = "";
    filtersEl.innerHTML = '<input type="month" class="form-control" style="max-width:180px" id="accPeriod">' +
      '<button class="btn btn-danger" id="accClose">' + esc(t("accounts_close_period", "Close period")) + "</button>" +
      '<span class="text-secondary small align-self-center">' +
      esc(t("accounts_close_hint", "Closed periods cannot be edited. Fix mistakes with a reversing entry in an open period.")) + "</span>";
    const load = async () => {
      const { periods } = await api("/api/accounts/periods");
      content.innerHTML = table([t("accounts_period", "Period"), t("accounts_closed_by", "Closed by"), t("accounts_closed_at", "Closed at")],
        periods.map((p) => [esc(p.period_key), esc(p.closed_by || ""), esc(String(p.closed_at).slice(0, 19).replace("T", " "))]));
    };
    document.getElementById("accClose").onclick = async () => {
      const v = document.getElementById("accPeriod").value;
      if (!v || !confirm(t("accounts_close_confirm", "Close this period? It cannot be reopened."))) return;
      try { await api("/api/accounts/periods/close", { method: "POST", body: JSON.stringify({ periodKey: v }) }); load(); }
      catch (e) { alert(e.message); }
    };
    await load();
  }

  const views = { dashboard, journal, chart, reports, period };
  function showTab(tab, push) {
    const b = document.querySelector('#accTabs [data-tab="' + tab + '"]');
    if (!b || !views[tab]) return false;
    document.querySelectorAll("#accTabs .nav-link").forEach((x) => x.classList.toggle("active", x === b));
    if (push && location.hash !== "#" + tab) { history.pushState(null, "", "#" + tab); window.dispatchEvent(new HashChangeEvent("hashchange")); }
    content.innerHTML = '<div class="card-body text-secondary">Loading…</div>';
    views[tab]().catch(fail);
    return true;
  }
  document.querySelectorAll("#accTabs [data-tab]").forEach((b) => b.onclick = () => showTab(b.dataset.tab, true));
  window.addEventListener("hashchange", () => { if (!showTab(location.hash.replace("#", ""), false)) showTab("dashboard", false); });
  loadDict().then(() => { if (!showTab(location.hash.replace("#", ""), false)) dashboard().catch(fail); });
})();
