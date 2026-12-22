window.withSaveButtonState=async function(btn,fn){if(!btn)return fn();const orig=btn.innerHTML;btn.disabled=true;btn.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>Saving…';try{const r=await fn();btn.innerHTML='Saved ✓';setTimeout(()=>{btn.innerHTML=orig;btn.disabled=false;},1200);return r;}catch(e){btn.innerHTML=orig;btn.disabled=false;alert(e.message||'Save failed');throw e;}};
"use strict";
/* Unified 5-item Accounts & Expenses UI.
   Sections: #dashboard, #revenue, #expenses, #handover, #ledger
   (with 4 accounting sub-tabs inside #ledger: journal, chart, reports, period). */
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
  const moneyTk = (amount) => "৳" + Number(amount || 0).toLocaleString("en-BD", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dhakaToday = () => {
    try {
      return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    } catch (_) {
      return new Date().toISOString().slice(0, 10);
    }
  };
  const fmtDt = (v) => {
    if (!v) return "—";
    if (window.FazDate && typeof window.FazDate.formatDateTime === "function") return window.FazDate.formatDateTime(v);
    return String(v).slice(0, 19).replace("T", " ");
  };
  const api = async (url, opts = {}) => {
    const r = await fetch(url, {
      credentials: "same-origin",
      ...opts,
      headers: { "Content-Type": "application/json", Accept: "application/json", ...(opts.headers || {}) }
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.success === false) throw new Error(j.message || "Request failed");
    return j;
  };

  const titleEl = document.getElementById("accSectionTitle");
  const tabsEl = document.getElementById("accTabs");
  const content = document.getElementById("accContent");
  const metricsEl = document.getElementById("accMetrics");
  const filtersEl = document.getElementById("accFilters");

  const table = (head, rows, emptyMsg) =>
    '<div class="table-responsive"><table class="table table-hover align-middle mb-0"><thead><tr>' +
    head.map((h) => "<th>" + esc(h) + "</th>").join("") + "</tr></thead><tbody>" +
    (rows.length ? rows.map((r) => "<tr>" + r.map((c,i) => '<td data-label="' + esc(head[i] || "") + '">' + c + '</td>').join("") + "</tr>").join("")
      : '<tr><td class="text-secondary text-center py-3" colspan="' + head.length + '">' +
        esc(emptyMsg || t("accounts_no_data", "No accounting data yet. Entries post automatically from payments and expenses.")) + "</td></tr>") +
    "</tbody></table></div>";
  const metric = (label, valueText, subText) =>
    '<div class="col-6 col-md-3"><div class="card metric h-100"><div class="card-body"><small class="text-secondary">' +
    esc(label) + "</small><strong>" + esc(valueText) + "</strong>" +
    (subText ? '<div class="small text-secondary mt-1">' + esc(subText) + "</div>" : "") +
    "</div></div></div>";
  const fail = (e) => { content.innerHTML = '<div class="card-body text-danger">' + esc(e.message) + "</div>"; };
  const dateInputs = () =>
    '<input type="date" class="form-control" style="max-width:170px" id="accFrom">' +
    '<input type="date" class="form-control" style="max-width:170px" id="accTo">' +
    '<button type="button" class="btn btn-primary" id="accApply">' + esc(t("accounts_apply", "Apply")) + "</button>";
  const range = () => {
    const f = document.getElementById("accFrom")?.value, to = document.getElementById("accTo")?.value;
    return (f ? "&from=" + encodeURIComponent(f) : "") + (to ? "&to=" + encodeURIComponent(to) : "");
  };
  function csvCell(value) {
    let text = String(value ?? "");
    if (/^[=+\-@\t\r]/.test(text) && !/^-\d+(\.\d+)?$/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  }

  function exportCsv(filename, tableEl) {
    const el = tableEl || content.querySelector("table");
    if (!el) return;
    const csv = [...el.rows].map((r) => [...r.cells].map((c) => csvCell(c.innerText)).join(",")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }));
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  let renderSeq = 0;

  /* 1. Unified Dashboard */
  const rings = [];
  function clearRings() {
    while (rings.length) rings.pop().destroy();
    metricsEl.classList.remove("acc-charts");
  }

  function drawAccounts(d) {
    clearRings();
    metricsEl.classList.add("acc-charts");
    const green = "#10b981", blue = "#3b82f6", purple = "#8b5cf6", red = "#ef4444", amber = "#f59e0b";
    const cards = [
      [t("accounts_month_income","Month income"), "graph-up-arrow", [
        ["PPPoE", d.monthPppoeIncomeCents, green], ["Hotspot", d.monthHotspotIncomeCents, purple]
      ], d.monthIncomeCents, d.periodMonth, ["PPPoE","Hotspot"]],
      [t("accounts_month_profit","This month net profit"), "cash-stack", [
        [t("accounts_month_income","Month income"), d.monthIncomeCents, blue],
        [t("accounts_month_expense","Month expense"), d.monthExpenseCents, red]
      ], d.monthNetProfitCents, t("accounts_all_time_net","All-time net") + " " + money(d.allTimeNetProfitCents) + " · This month", ["Income","Expense"]],
      [t("accounts_cash_bank_mfs","GL Cash / MFS / Bank Total"), "bank", [
        ["Cash", d.cashOnlyCents, green], ["MFS", d.mfsCents, blue], ["Bank", d.bankCents, purple]
      ], d.cashCents, "GL", ["Cash","MFS","Bank"]],
      ["Receivable & payable", "journal-text", [
        [t("accounts_receivable","Receivable (due)"), d.receivableCents, amber],
        [t("accounts_payable","Payable + VAT"), d.payableCents, red]
      ], Number(d.receivableCents) - Number(d.payableCents), "Net position", ["Due","Payable"]]
    ];
    metricsEl.replaceChildren();
    for (const [title, icon, rows, value, caption, shortLabels] of cards) {
      // Size by magnitude so a negative balance keeps its sign in the displayed amount.
      const weights = rows.map(row => Math.abs(Number(row[1]) || 0));
      const total = weights.reduce((a,b) => a+b,0);
      const pct = i => (total ? 100*weights[i]/total : 0).toFixed(1)+"%";
      const colors = total ? rows.map(row => row[2]) : ["#e7e5e4"];
      const card = document.createElement("section");
      card.className = "summary-card";
      card.style.setProperty("--tone",rows[0][2]);
      const leading = weights.indexOf(Math.max(...weights));
      card.innerHTML = '<h2 class="summary-title"><i class="summary-icon bi bi-'+icon+'"></i>'+esc(title)+'</h2>'+
        '<div class="overview-chart"><div class="overview-ring"><canvas width="120" height="120" aria-label="'+esc(title)+'"></canvas>'+
        '<strong>'+pct(leading)+'</strong><span>'+esc(total ? shortLabels[leading] : "Total")+'</span>'+
        '<div class="ring-tip" hidden></div></div><div>'+
        rows.map(([label,cents,color],i) => '<div class="metric-line"><span><i style="--dot:'+color+'"></i>'+esc(label)+'</span>'+
          '<b>'+esc(money(cents))+' <small>('+pct(i)+')</small></b></div>').join("")+
        '</div></div><footer>'+esc(caption)+'<b>'+esc(money(value))+'</b></footer>';
      metricsEl.append(card);
      if (!window.Chart) continue;
      const tip = card.querySelector(".ring-tip");
      rings.push(new Chart(card.querySelector("canvas"), {
        type:"doughnut",
        data:{labels:rows.map(r=>r[0]),datasets:[{data:total?weights:[1],backgroundColor:colors,hoverBackgroundColor:colors,borderWidth:0}]},
        options:{responsive:false,animation:false,cutout:"68%",
          events:["mousemove","mouseout","click","touchstart","touchmove"],
          plugins:{legend:{display:false},tooltip:{enabled:false,external({tooltip}) {
            const i = tooltip.dataPoints?.[0]?.dataIndex;
            tip.hidden = !total || !tooltip.opacity || i == null;
            if (!tip.hidden) tip.textContent = rows[i][0]+": "+money(rows[i][1])+" ("+pct(i)+")";
          }}}
        }
      }));
    }
  }

  async function dashboard(seq) {
    filtersEl.innerHTML =
      '<button type="button" class="btn btn-outline-secondary btn-sm ms-auto" id="accBackfill">' +
      esc(t("accounts_backfill", "Backfill from payments & expenses")) + "</button>";
    document.getElementById("accBackfill").onclick = (ev) => {
      const btn = ev.currentTarget || ev.target;
      const run = async () => {
        try {
          const r = await api("/api/accounts/backfill", { method: "POST", body: "{}" });
          alert(t("accounts_backfill_done", "Backfill done") + ": " + r.payments + " / " + r.expenses);
          dashboard(renderSeq).catch(fail);
        } catch (e) { alert(e.message); }
      };
      return window.FazDirtySave && window.FazDirtySave.runAction
        ? window.FazDirtySave.runAction(btn, run, { busyLabel: t("saving", "Working…") })
        : run();
    };
    const { dashboard: d } = await api("/api/accounts/dashboard");
    if (seq !== renderSeq) return;
    drawAccounts(d);
    content.innerHTML =
      '<h2 class="h6 p-3 mb-0 border-bottom">' + esc(t("accounts_balances_summary", "Cash, Bank & MFS Balances & Ledger Summary")) + "</h2>" +
      table(
        [t("accounts_item", "Item"), t("accounts_amount", "Amount")],
        [
          [esc(t("accounts_cash_bank_mfs", "GL Cash / MFS / Bank Total")), "<strong>" + esc(money(d.cashCents)) + "</strong>"],
          [esc(t("accounts_cash_only", "Cash (1000)")), esc(money(d.cashOnlyCents))],
          [esc(t("accounts_mfs_clearing", "MFS Clearing (1010)")), esc(money(d.mfsCents))],
          [esc(t("accounts_bank", "Bank (1020)")), esc(money(d.bankCents))],
          [esc(t("accounts_all_time_income", "All-Time Verified Revenue")), esc(money(d.allTimeIncomeCents))],
          [esc(t("accounts_all_time_expense", "All-Time Expenses")), esc(money(d.allTimeExpenseCents))],
          [esc(t("accounts_wallet_liability", "Customer wallet liability")), esc(money(d.walletLiabilityCents))],
          [esc(t("accounts_reseller_liability", "Reseller liability")), esc(money(d.resellerLiabilityCents))]
        ]
      );
  }

  /* 2. Income / Revenue (Combined PPPoE + Hotspot with clean Package Breakdown) */
  async function revenue(seq) {
    filtersEl.innerHTML =
      '<input type="date" class="form-control" style="max-width:165px" id="revFrom" aria-label="From date">' +
      '<input type="date" class="form-control" style="max-width:165px" id="revTo" aria-label="To date">' +
      '<select class="form-select" style="max-width:155px" id="revService">' +
        '<option value="all">' + esc(t("accounts_all_services", "All services")) + "</option>" +
        '<option value="pppoe">PPPoE</option>' +
        '<option value="hotspot">Hotspot</option>' +
      "</select>" +
      '<select class="form-select" style="max-width:155px" id="revMethod">' +
        '<option value="all">' + esc(t("accounts_all_methods", "All methods")) + "</option>" +
        '<option value="cash">Cash</option><option value="bkash">bKash</option><option value="nagad">Nagad</option>' +
        '<option value="rocket">Rocket</option><option value="upay">Upay</option><option value="bank">Bank</option>' +
      "</select>" +
      '<select class="form-select" style="max-width:165px" id="revCategory">' +
        '<option value="all">' + esc(t("accounts_all_origins", "All origins")) + "</option>" +
        '<option value="mfs">Online MFS</option><option value="scratch_voucher">Scratch Card</option><option value="admin_voucher">Admin Manual</option>' +
      "</select>" +
      '<button type="button" class="btn btn-primary" id="revApply">' + esc(t("accounts_apply", "Apply")) + "</button>" +
      '<button type="button" class="btn btn-outline-secondary" id="revPrint" title="Print"><i class="bi bi-printer"></i></button>' +
      '<button type="button" class="btn btn-outline-secondary" id="revCsv"><i class="bi bi-download me-1"></i>CSV</button>';

    const load = async (mySeq) => {
      const q = new URLSearchParams();
      [["from", "revFrom"], ["to", "revTo"], ["service", "revService"], ["method", "revMethod"], ["category", "revCategory"]].forEach(([k, id]) => {
        const v = document.getElementById(id)?.value;
        if (v && v !== "all") q.set(k, v);
      });
      const d = await api("/api/reports/collection?" + q.toString());
      if (mySeq !== renderSeq) return;
      const s = d.summary || {};
      const pb = Array.isArray(d.packageBreakdown) ? d.packageBreakdown : [];
      metricsEl.innerHTML =
        metric(t("accounts_total_revenue", "Total Revenue"), moneyTk(s.total), Number(s.count || 0).toLocaleString() + " " + t("accounts_transactions", "transactions")) +
        metric(t("accounts_pppoe_revenue", "PPPoE Revenue"), moneyTk(s.pppoe_total), Number(s.pppoe_count || 0).toLocaleString() + " " + t("accounts_transactions", "transactions")) +
        metric(t("accounts_hotspot_revenue", "Hotspot Revenue"), moneyTk(s.hotspot_total), Number(s.hotspot_count || 0).toLocaleString() + " " + t("accounts_transactions", "transactions")) +
        metric(t("accounts_cash_vs_mfs", "Cash / MFS / Bank"), moneyTk(s.cash), "MFS " + moneyTk(s.mfs) + " · Bank " + moneyTk(s.bank));

      const originLabel = { mfs: "Online MFS", scratch_voucher: "Scratch Card", admin_voucher: "Admin Manual" };
      const pbHtml =
        '<h2 class="h6 p-3 mb-0 border-bottom">' + esc(t("accounts_package_breakdown", "Package Breakdown (PPPoE & Hotspot)")) + "</h2>" +
        table(
          [t("accounts_service", "Service"), t("accounts_package", "Package"), t("accounts_transactions", "Transactions"), t("accounts_amount", "Amount")],
          pb.map((p) => [
            '<span class="badge ' + (p.service_group === "hotspot" ? "text-bg-info" : "text-bg-success") + '">' + esc(p.service_group === "hotspot" ? "Hotspot" : "PPPoE") + "</span>",
            esc(p.package_name),
            Number(p.count || 0).toLocaleString(),
            "<strong>" + esc(moneyTk(p.total)) + "</strong>"
          ]),
          t("accounts_no_revenue", "No verified collections for the selected filters.")
        );
      const ledgerHtml =
        '<h2 class="h6 p-3 mb-0 border-top border-bottom">' + esc(t("accounts_revenue_ledger", "Verified Collection Ledger")) + "</h2>" +
        table(
          [t("accounts_date", "Date & Time"), t("accounts_customer", "Customer / Username"), t("accounts_package", "Package"), t("accounts_amount", "Amount"), t("accounts_method", "Method"), t("accounts_origin", "Origin"), "TrxID"],
          (d.rows || []).map((r) => [
            esc(fmtDt(r.created_at)),
            "<strong>" + esc(r.customer_name) + '</strong><br><small class="text-secondary">' + esc(r.matched_username || r.sender_phone || "") + "</small>",
            esc(r.purpose),
            "<strong>" + esc(moneyTk(r.amount)) + "</strong>",
            '<span class="badge text-bg-secondary">' + esc(r.channel) + "</span>",
            esc(originLabel[r.subscriber_type] || "Standard"),
            esc(r.trx_id || "—")
          ]),
          t("accounts_no_revenue", "No verified collections for the selected filters.")
        );
      content.innerHTML = pbHtml + ledgerHtml;
    };
    document.getElementById("revApply").onclick = () => load(renderSeq).catch(fail);
    document.getElementById("revService").onchange = () => load(renderSeq).catch(fail);
    document.getElementById("revMethod").onchange = () => load(renderSeq).catch(fail);
    document.getElementById("revCategory").onchange = () => load(renderSeq).catch(fail);
    document.getElementById("revPrint").onclick = () => window.print();
    document.getElementById("revCsv").onclick = () => {
      const tables = content.querySelectorAll("table");
      exportCsv("income-revenue.csv", tables[1] || tables[0]);
    };
    await load(seq);
  }

  /* 3. Expenses (Standalone Expense Sheet with VAT preservation + CSV) */
  let reloadExpenses = null;
  let expenseDirtyApi = null;
  function openExpenseModal(row) {
    const form = document.getElementById("accExpenseForm");
    if (!form) return;
    form.reset();
    document.getElementById("accExpId").value = row?.id || "";
    document.getElementById("accExpTitle").value = row?.title || "";
    const catEl = document.getElementById("accExpCategory");
    const catVal = row?.category || "Other";
    if (![...catEl.options].some((o) => o.value === catVal)) {
      const opt = document.createElement("option");
      opt.value = catVal; opt.textContent = catVal;
      catEl.appendChild(opt);
    }
    catEl.value = catVal;
    const chEl = document.getElementById("accExpChannel");
    const savedChannel = String(row?.channel || row?.paid_from || "cash").trim().toLowerCase() || "cash";
    if (chEl) {
      if (![...chEl.options].some((o) => o.value.toLowerCase() === savedChannel)) {
        const opt = document.createElement("option");
        opt.value = savedChannel;
        opt.textContent = savedChannel.charAt(0).toUpperCase() + savedChannel.slice(1);
        chEl.appendChild(opt);
      }
      chEl.value = [...chEl.options].find((o) => o.value.toLowerCase() === savedChannel)?.value || "cash";
    }
    document.getElementById("accExpAmount").value = row?.amount || "";
    document.getElementById("accExpVat").value = row && row.vat_amount_cents ? (Number(row.vat_amount_cents) / 100).toFixed(2) : "0";
    document.getElementById("accExpDate").value = row?.date ? String(row.date).slice(0, 10) : dhakaToday();
    document.getElementById("accExpNotes").value = row?.notes || "";
    document.getElementById("accExpenseModalTitle").textContent = row ? t("edit_expense", "Edit Expense") : t("add_expenses", "Add Expense");
    if (expenseDirtyApi) {
      expenseDirtyApi.setMode(row ? "edit" : "create", esc(t("save_expense", "Save Expense")));
      expenseDirtyApi.refreshBaseline();
    }
    if (window.bootstrap && window.bootstrap.Modal) {
      window.bootstrap.Modal.getOrCreateInstance(document.getElementById("accExpenseModal")).show();
    }
  }
  const expForm = document.getElementById("accExpenseForm");
  if (expForm) {
    const submitExpense = async () => {
      if (!expForm.reportValidity()) throw new Error("Please complete all required expense fields.");
      const id = document.getElementById("accExpId").value;
      const body = {
        title: document.getElementById("accExpTitle").value,
        category: document.getElementById("accExpCategory").value,
        channel: document.getElementById("accExpChannel").value,
        amount: document.getElementById("accExpAmount").value,
        vatAmount: document.getElementById("accExpVat").value || 0,
        date: document.getElementById("accExpDate").value,
        notes: document.getElementById("accExpNotes").value
      };
      await api("/api/reports/expenses" + (id ? "/" + encodeURIComponent(id) : ""), {
        method: id ? "PUT" : "POST",
        body: JSON.stringify(body)
      });
      if (window.bootstrap && window.bootstrap.Modal) {
        window.bootstrap.Modal.getInstance(document.getElementById("accExpenseModal"))?.hide();
      }
      if (typeof reloadExpenses === "function") await reloadExpenses(renderSeq);
    };
    const expSaveBtn = document.getElementById("accExpSaveBtn");
    if (window.FazDirtySave && expSaveBtn) {
      expenseDirtyApi = window.FazDirtySave.attach({
        container: expForm,
        button: expSaveBtn,
        mode: "create",
        onSave: submitExpense
      });
    } else {
      expForm.addEventListener("submit", async (ev) => {
        ev.preventDefault();
        if (expSaveBtn) expSaveBtn.disabled = true;
        try { await submitExpense(); }
        catch (e) { alert(e.message); }
        finally { if (expSaveBtn) expSaveBtn.disabled = false; }
      });
    }
  }

  async function expenses(seq) {
    filtersEl.innerHTML =
      '<input type="date" class="form-control" style="max-width:165px" id="expFrom" aria-label="From date">' +
      '<input type="date" class="form-control" style="max-width:165px" id="expTo" aria-label="To date">' +
      '<select class="form-select" style="max-width:210px" id="expCat">' +
        '<option value="all">' + esc(t("accounts_all_categories", "All categories")) + "</option>" +
        '<option value="Upstream bandwidth">Upstream bandwidth</option>' +
        '<option value="Staff salary">Staff salary</option>' +
        '<option value="Office rent">Office rent</option>' +
        '<option value="Electricity">Electricity</option>' +
        '<option value="Transport">Transport</option>' +
        '<option value="Fiber / Hardware maintenance">Fiber / Hardware maintenance</option>' +
        '<option value="Other">Other</option>' +
      "</select>" +
      '<button type="button" class="btn btn-primary" id="expApply">' + esc(t("accounts_apply", "Apply")) + "</button>" +
      '<button type="button" class="btn btn-success ms-auto" id="expAddBtn"><i class="bi bi-plus-lg me-1"></i>' + esc(t("add_expenses", "Add Expense")) + "</button>" +
      '<button type="button" class="btn btn-outline-secondary" id="expCsv"><i class="bi bi-download me-1"></i>CSV</button>';

    const load = async (mySeq) => {
      const q = new URLSearchParams();
      const f = document.getElementById("expFrom")?.value;
      const to = document.getElementById("expTo")?.value;
      const cat = document.getElementById("expCat")?.value;
      if (f) q.set("from", f);
      if (to) q.set("to", to);
      if (cat && cat !== "all") q.set("category", cat);
      const d = await api("/api/reports/expenses" + (q.toString() ? "?" + q.toString() : ""));
      if (mySeq !== renderSeq) return;
      const s = d.summary || {};
      metricsEl.innerHTML =
        metric(t("accounts_month_expense", "Expense This Month"), moneyTk(s.month_expense)) +
        metric(t("accounts_month_income", "Collection This Month"), moneyTk(s.month_collection)) +
        metric(t("accounts_month_profit", "Net Profit This Month"), moneyTk(s.net_profit)) +
        metric(t("accounts_all_time_expense", "All-Time Expenses"), moneyTk(s.all_expenses));
      content.innerHTML = table(
        [t("accounts_date", "Date"), t("accounts_category", "Category"), t("accounts_description", "Description"), t("accounts_amount", "Amount"), t("accounts_vat_bdt", "Input VAT"), t("accounts_added_by", "Added By"), t("accounts_actions", "Actions")],
        (d.rows || []).map((r) => [
          esc(String(r.date).slice(0, 10)),
          esc(r.category),
          "<strong>" + esc(r.title) + "</strong>" + (r.notes ? '<br><small class="text-secondary">' + esc(r.notes) + "</small>" : ""),
          "<strong>" + esc(moneyTk(r.amount)) + "</strong>",
          esc(money(r.vat_amount_cents || 0)),
          esc(r.created_by || "admin"),
          '<div class="btn-group btn-group-sm">' +
            '<button type="button" class="btn btn-outline-secondary" data-exp-edit="' + Number(r.id) + '" title="Edit"><i class="bi bi-pencil"></i></button>' +
            '<button type="button" class="btn btn-outline-danger" data-exp-del="' + Number(r.id) + '" title="Delete"><i class="bi bi-trash"></i></button>' +
          "</div>"
        ]),
        t("accounts_no_expenses", "No expense records yet.")
      );
      content.querySelectorAll("[data-exp-edit]").forEach((b) => {
        b.onclick = () => openExpenseModal((d.rows || []).find((x) => Number(x.id) === Number(b.dataset.expEdit)));
      });
      content.querySelectorAll("[data-exp-del]").forEach((b) => {
        b.onclick = () => {
          if (!confirm(t("accounts_delete_expense_confirm", "Delete this expense record?"))) return;
          const run = async () => {
            try { await api("/api/reports/expenses/" + encodeURIComponent(b.dataset.expDel), { method: "DELETE" }); await load(renderSeq); }
            catch (e) { alert(e.message); }
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? window.FazDirtySave.runAction(b, run, { busyLabel: "" })
            : run();
        };
      });
    };
    reloadExpenses = load;
    document.getElementById("expApply").onclick = () => load(renderSeq).catch(fail);
    document.getElementById("expCat").onchange = () => load(renderSeq).catch(fail);
    document.getElementById("expAddBtn").onclick = () => openExpenseModal(null);
    document.getElementById("expCsv").onclick = () => exportCsv("expense-sheet.csv");
    await load(seq);
    const qs = new URLSearchParams(location.search);
    if (qs.get("action") === "add") {
      openExpenseModal(null);
      try { history.replaceState(null, "", location.pathname + "#expenses"); } catch (_) {}
    }
  }

  /* 4. Staff Cash Handover */
  async function handover(seq) {
    filtersEl.innerHTML =
      '<button type="button" class="btn btn-outline-secondary btn-sm ms-auto" id="hoRefresh"><i class="bi bi-arrow-clockwise me-1"></i>' + esc(t("refresh", "Refresh")) + "</button>";
    const load = async (mySeq) => {
      const d = await api("/api/reports/cash-handovers");
      if (mySeq !== renderSeq) return;
      const tot = d.totals || {};
      metricsEl.innerHTML =
        metric(t("accounts_cash_collected", "Cash Collected"), moneyTk(tot.total_collected),
          Number(tot.unattributed_cash || 0) > 0 ? "Unattributed: " + moneyTk(tot.unattributed_cash) : "") +
        metric(t("accounts_verified_handover", "Verified Handed Over"), moneyTk(tot.total_verified)) +
        metric(t("accounts_pending_verification", "Pending Verification"), moneyTk(tot.total_pending)) +
        metric(t("accounts_cash_in_hand", "Net Cash in Hand"), moneyTk(tot.total_cash_in_hand));
      const staffOpts = (d.staffOptions || []).map((u) => '<option value="' + Number(u.id) + '">' + esc(u.name) + " (" + esc(u.role) + ")</option>").join("");
      const formHtml =
        '<div class="p-3 border-bottom">' +
          '<form id="hoForm" class="row g-2 align-items-end">' +
            '<div class="col-12 col-md-3"><label class="form-label small mb-1">' + esc(t("accounts_staff", "Staff / Collector")) + '</label><select class="form-select form-select-sm" id="hoStaff">' + staffOpts + "</select></div>" +
            '<div class="col-6 col-md-2"><label class="form-label small mb-1">' + esc(t("accounts_amount_bdt", "Amount (৳)")) + '</label><input type="number" min=".01" step=".01" class="form-control form-control-sm" id="hoAmount" required></div>' +
            '<div class="col-6 col-md-2"><label class="form-label small mb-1">' + esc(t("accounts_date", "Date")) + '</label><input type="date" class="form-control form-control-sm" id="hoDate" value="' + esc(dhakaToday()) + '" required></div>' +
            '<div class="col-6 col-md-2"><label class="form-label small mb-1">' + esc(t("accounts_method", "Method")) + '</label><select class="form-select form-select-sm" id="hoMethod"><option value="cash">Cash</option><option value="bank">Bank</option><option value="mfs">MFS</option></select></div>' +
            '<div class="col-6 col-md-2"><label class="form-label small mb-1">' + esc(t("accounts_notes", "Reference")) + '</label><input type="text" class="form-control form-control-sm" id="hoNote" maxlength="200"></div>' +
            '<div class="col-12 col-md-1 d-grid"><button type="submit" class="btn btn-success btn-sm" id="hoSubmit">' + esc(t("save", "Save")) + "</button></div>" +
          "</form>" +
        "</div>";
      const staffTable =
        '<h2 class="h6 p-3 mb-0 border-bottom">' + esc(t("accounts_staff_cash_summary", "Staff Cash Summary")) + "</h2>" +
        table(
          [t("accounts_staff", "Staff"), t("accounts_cash_collected", "Collected"), t("accounts_verified_handover", "Verified"), t("accounts_pending_verification", "Pending"), t("accounts_cash_in_hand", "Net in Hand")],
          (d.staffSummary || []).map((s) => [
            "<strong>" + esc(s.staff_name) + '</strong> <small class="text-secondary">(' + esc(s.role) + ")</small>",
            esc(moneyTk(s.cash_collected)),
            esc(moneyTk(s.verified_handed_over)),
            esc(moneyTk(s.pending_verification)),
            "<strong>" + esc(moneyTk(s.net_cash_in_hand)) + "</strong>"
          ]),
          t("accounts_no_handovers", "No staff cash activity yet.")
        );
      const ledgerTable =
        '<h2 class="h6 p-3 mb-0 border-top border-bottom">' + esc(t("accounts_handover_ledger", "Handover Ledger")) + "</h2>" +
        table(
          [t("accounts_date", "Date"), t("accounts_staff", "Staff"), t("accounts_amount", "Amount"), t("accounts_method", "Method"), t("accounts_notes", "Reference"), t("accounts_status", "Status"), t("accounts_actions", "Actions")],
          (d.handovers || []).map((h) => [
            esc(String(h.handover_date || h.created_at || "").slice(0, 10)),
            esc(h.staff_name),
            "<strong>" + esc(moneyTk(h.amount)) + "</strong>",
            esc(h.payment_method || "cash"),
            esc(h.reference_note || "—"),
            h.status === "verified"
              ? '<span class="badge text-bg-success">Verified</span>'
              : '<span class="badge text-bg-warning">Pending</span>',
            h.status === "pending"
              ? '<button type="button" class="btn btn-sm btn-outline-success" data-ho-verify="' + Number(h.id) + '">' + esc(t("accounts_verify", "Verify")) + "</button>"
              : '<small class="text-secondary">' + esc(h.verified_by || "") + "</small>"
          ]),
          t("accounts_no_handovers", "No cash handovers recorded yet.")
        );
      content.innerHTML = formHtml + staffTable + ledgerTable;
      const form = document.getElementById("hoForm");
      if (form) {
        form.onsubmit = (ev) => {
          ev.preventDefault();
          const btn = document.getElementById("hoSubmit");
          const run = async () => {
            try {
              await api("/api/reports/cash-handovers", {
                method: "POST",
                body: JSON.stringify({
                  staffUserId: document.getElementById("hoStaff").value,
                  amount: document.getElementById("hoAmount").value,
                  handoverDate: document.getElementById("hoDate").value,
                  paymentMethod: document.getElementById("hoMethod").value,
                  referenceNote: document.getElementById("hoNote").value
                })
              });
              await load(renderSeq);
            } catch (e) { alert(e.message); }
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? window.FazDirtySave.runAction(btn, run, { busyLabel: t("saving", "Saving…") })
            : run();
        };
      }
      content.querySelectorAll("[data-ho-verify]").forEach((b) => {
        b.onclick = () => {
          if (!confirm(t("accounts_verify_confirm", "Verify and settle this cash handover?"))) return;
          const run = async () => {
            try { await api("/api/reports/cash-handovers/" + encodeURIComponent(b.dataset.hoVerify) + "/verify", { method: "POST", body: "{}" }); await load(renderSeq); }
            catch (e) { alert(e.message); }
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? window.FazDirtySave.runAction(b, run, { busyLabel: "Verifying…" })
            : run();
        };
      });
    };
    document.getElementById("hoRefresh").onclick = () => load(renderSeq).catch(fail);
    await load(seq);
  }

  /* 4b. VAT Return & Manual VAT Rate Configuration */
  async function vatReturn(seq) {
    const defaultMonth = dhakaToday().slice(0, 7);
    filtersEl.innerHTML =
      '<input type="month" class="form-control" style="max-width:175px" id="accVatMonth" value="' + esc(defaultMonth) + '" aria-label="VAT month">' +
      '<button type="button" class="btn btn-primary" id="accVatLoad">' + esc(t("vat_load", "Load")) + "</button>" +
      '<a class="btn btn-outline-secondary" id="accVatCsv" href="/api/reports/vat-return?format=csv&month=' + encodeURIComponent(defaultMonth) + '"><i class="bi bi-download me-1"></i>CSV</a>';

    let taxSettingsCache = null;
    async function loadTaxConfig() {
      try {
        const r = await fetch("/api/settings/tax", { credentials: "same-origin", headers: { Accept: "application/json" } });
        const d = await r.json().catch(() => ({}));
        if (r.ok && d.success) taxSettingsCache = { allowed: true, data: d };
        else taxSettingsCache = { allowed: false, message: d.message || "Super Admin / Tenant Admin access required to edit VAT settings." };
      } catch (_) {
        taxSettingsCache = { allowed: false, message: "Unable to load tax settings." };
      }
    }

    const load = async (mySeq) => {
      const m = document.getElementById("accVatMonth")?.value || defaultMonth;
      const csvEl = document.getElementById("accVatCsv");
      if (csvEl) csvEl.href = "/api/reports/vat-return?format=csv&month=" + encodeURIComponent(m);
      const [vatRes] = await Promise.all([
        api("/api/reports/vat-return?month=" + encodeURIComponent(m)),
        taxSettingsCache ? Promise.resolve() : loadTaxConfig()
      ]);
      if (mySeq !== renderSeq) return;
      const r = vatRes.report || {};
      const gl2100 = r.gl2100NetPayableCents;
      const reconciled = gl2100 !== null && gl2100 !== undefined && Number(gl2100) === Number(r.netPayableCents);
      metricsEl.innerHTML =
        metric(t("vat_collected", "VAT collected"), money(r.vatCollectedCents),
          Number(r.invoices || 0).toLocaleString() + " " + t("accounts_invoices", "invoices") + (r.includeHotspotVat ? " · PPPoE + Hotspot" : " · PPPoE only")) +
        metric(t("vat_paid_expenses", "VAT paid on expenses"), money(r.vatPaidCents)) +
        metric(t("vat_net_payable", "NET VAT PAYABLE"), money(r.netPayableCents)) +
        metric(t("accounts_gl_2100", "GL 2100 (VAT Payable)"),
          gl2100 !== null && gl2100 !== undefined ? money(gl2100) : "—",
          reconciled ? t("accounts_reconciled", "Reconciled ✓") : t("accounts_gl_period_balance", "Period GL 2100 balance"));

      const summaryHtml =
        '<h2 class="h6 p-3 mb-0 border-bottom">' + esc(t("vat_return_summary", "Monthly VAT Return & GL 2100 Reconciliation")) + " (" + esc(r.month || m) + ")</h2>" +
        table(
          [t("accounts_item", "Item"), t("accounts_amount", "Amount")],
          [
            [esc(t("accounts_invoices", "Paid / Partially Paid Invoices")), esc(String(r.invoices || 0))],
            [esc(t("accounts_subtotal", "Taxable Subtotal")), esc(money(r.subtotalCents))],
            [esc(t("accounts_total_billed", "Total Billed")), esc(money(r.totalCents))],
            [esc(t("accounts_total_paid", "Total Paid")), esc(money(r.paidCents))],
            [esc("PPPoE VAT (" + (r.pppoe?.count||0) + ")"), esc(money(r.pppoe?.vatCents))],[esc("Hotspot VAT (" + (r.hotspot?.count||0) + ")"), esc(money(r.hotspot?.vatCents))],[esc(t("vat_collected", "Output VAT Collected")), "<strong>" + esc(money(r.vatCollectedCents)) + "</strong>"],
            [esc(t("vat_paid_expenses", "Input VAT Paid on Expenses")), esc(money(r.vatPaidCents))],
            [esc(t("vat_net_payable", "Net VAT Payable (Output − Input)")), "<strong>" + esc(money(r.netPayableCents)) + "</strong>"],
            [esc(t("accounts_gl_2100", "GL 2100 (VAT Payable)")),
              "<strong>" + esc(gl2100 !== null && gl2100 !== undefined ? money(gl2100) : "—") + "</strong> " +
              (reconciled ? '<span class="badge text-bg-success ms-1">' + esc(t("accounts_reconciled", "Reconciled ✓")) + "</span>" : "")]
          ]
        );

      let configHtml = "";
      if (taxSettingsCache && taxSettingsCache.allowed) {
        const d = taxSettingsCache.data || {};
        const activeRate = (d.rates || []).find((row) => row.is_default);
        const rateVal = activeRate ? Number(activeRate.rate_bp || 0) / 100 : 0;
        const isInc = activeRate ? activeRate.is_inclusive !== false : true;
        const effFrom = activeRate && activeRate.effective_from ? String(activeRate.effective_from).slice(0, 10) : dhakaToday();
        const vatReg = d.vatRegistrationNumber || "";
        const incHs = Boolean(d.includeHotspotVat);
        configHtml =
          '<div class="p-3 border-top">' +
            '<h2 class="h6 mb-1">' + esc(t("tax_settings", "Manual VAT Rate Configuration")) + "</h2>" +
            '<form id="accTaxForm" class="row g-3 align-items-end">' +
              '<div class="col-6 col-md-2"><label class="form-label small mb-1" for="accTaxRate">' + esc(t("tax_rate_percent", "VAT rate (%)")) + '</label><input id="accTaxRate" type="number" min="0" max="50" step="0.01" class="form-control form-control-sm" value="' + esc(String(rateVal)) + '" required></div>' +
              '<div class="col-6 col-md-3"><label class="form-label small mb-1" for="accTaxMode">' + esc(t("tax_inclusive", "Calculation Mode")) + '</label><select id="accTaxMode" class="form-select form-select-sm"><option value="true"' + (isInc ? " selected" : "") + ">" + esc(t("tax_inclusive_yes", "Inclusive (Included in price)")) + '</option><option value="false"' + (!isInc ? " selected" : "") + ">" + esc(t("tax_inclusive_no", "Exclusive (Added on top)")) + "</option></select></div>" +
              '<div class="col-6 col-md-2"><label class="form-label small mb-1" for="accTaxEff">' + esc(t("tax_effective_from", "Effective from")) + '</label><input id="accTaxEff" type="date" class="form-control form-control-sm" value="' + esc(effFrom) + '"></div>' +
              '<div class="col-6 col-md-2"><label class="form-label small mb-1" for="accTaxReg">' + esc(t("tax_vat_reg_no", "VAT Reg. No.")) + '</label><input id="accTaxReg" class="form-control form-control-sm" maxlength="60" value="' + esc(vatReg) + '"></div>' +
              '<div class="col-12 col-md-3"><div class="form-check form-switch mb-1"><input class="form-check-input" type="checkbox" role="switch" id="accTaxHotspot"' + (incHs ? " checked" : "") + '><label class="form-check-label small" for="accTaxHotspot">' + esc(t("accounts_include_hotspot_vat", "Include Hotspot in VAT")) + "</label></div></div>" +
              '<div class="col-12 d-flex flex-wrap align-items-center gap-2"><button type="submit" class="btn btn-success btn-sm" id="accTaxSave"><i class="bi bi-check2-circle me-1"></i>' + esc(t("tax_save", "Save VAT Settings")) + '</button><button type="button" class="btn btn-outline-primary btn-sm" id="accVatRecalc"><i class="bi bi-arrow-repeat me-1"></i>' + esc(t("vat_recalculate", "Recalculate from Effective Date")) + '</button><span id="accTaxMsg" class="small" role="status" aria-live="polite"></span></div>' +
            "</form>" +
          "</div>";
      } else {
        configHtml = '<div class="p-3 border-top small text-secondary">' + esc(taxSettingsCache?.message || "") + "</div>";
      }
      content.innerHTML = summaryHtml + configHtml;
      const taxForm = document.getElementById("accTaxForm");
      if (taxForm) {
        const recalcBtn = document.getElementById("accVatRecalc");
        if (recalcBtn) recalcBtn.onclick = () => {
          const run = async () => {
            const msg = document.getElementById("accTaxMsg");
            if (msg) { msg.className = "small text-secondary"; msg.textContent = "Recalculating…"; }
            try {
              const res = await api("/api/reports/vat-return/recalculate", { method: "POST", body: "{}" });
              taxSettingsCache = null;
              await load(renderSeq);
              const msgAfter = document.getElementById("accTaxMsg");
              if (msgAfter) {
                msgAfter.className = "small text-success fw-semibold";
                msgAfter.textContent = "Recalculated " + Number(res.invoicesUpdated ?? res.updated ?? 0) + " invoice(s) & " + Number(res.glUpdated ?? res.glAdjusted ?? 0) + " GL entry(s).";
              }
            } catch (e) {
              if (msg) { msg.className = "small text-danger"; msg.textContent = e.message || "Recalculate failed."; }
            }
          };
          return window.FazDirtySave && window.FazDirtySave.runAction
            ? window.FazDirtySave.runAction(recalcBtn, run, { busyLabel: "Recalculating…" })
            : run();
        };
        const saveTaxSettings = async () => {
          const saved = await api("/api/settings/tax", {
            method: "PUT",
            body: JSON.stringify({
              ratePercent: Number(document.getElementById("accTaxRate").value || 0),
              isInclusive: document.getElementById("accTaxMode").value === "true",
              effectiveFrom: document.getElementById("accTaxEff").value || "",
              vatRegistrationNumber: document.getElementById("accTaxReg").value || "",
              includeHotspotVat: Boolean(document.getElementById("accTaxHotspot").checked)
            })
          });
          taxSettingsCache = { allowed: true, data: saved };
          await load(renderSeq); // re-renders form clean (Saved) with stored values
        };
        if (window.FazDirtySave) {
          window.FazDirtySave.attach({ container: taxForm, button: document.getElementById("accTaxSave"), onSave: saveTaxSettings });
        } else {
          taxForm.onsubmit = async (ev) => {
            ev.preventDefault();
            const msg = document.getElementById("accTaxMsg");
            try { await saveTaxSettings(); }
            catch (e) { if (msg) { msg.className = "small text-danger"; msg.textContent = e.message || "Save failed."; } }
          };
        }
      }
    };
    document.getElementById("accVatLoad").onclick = () => load(renderSeq).catch(fail);
    document.getElementById("accVatMonth").onchange = () => load(renderSeq).catch(fail);
    await load(seq);
  }

  /* 5. Accounting Ledger sub-views (Journal / Chart / Financial Reports / Period Close) */
  async function journal(seq) {
    clearRings();
    metricsEl.innerHTML = "";
    filtersEl.innerHTML = dateInputs() +
      '<input class="form-control" style="max-width:220px" id="accSearch" placeholder="' + esc(t("accounts_search", "Search memo / source")) + '">';
    const load = async (mySeq) => {
      const s = document.getElementById("accSearch").value;
      const { entries } = await api("/api/accounts/journal?limit=100" + range() + (s ? "&search=" + encodeURIComponent(s) : ""));
      if (mySeq !== renderSeq) return;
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
          '<button type="button" class="btn btn-sm btn-outline-danger" data-reverse="' + e.id + '">' + esc(t("accounts_reverse", "Reverse")) + "</button>"
        ]));
      content.querySelectorAll("[data-reverse]").forEach((b) => b.onclick = () => {
        if (!confirm(t("accounts_reverse_confirm", "Post a reversing entry for this journal entry?"))) return;
        const run = async () => {
          try { await api("/api/accounts/journal/" + b.dataset.reverse + "/reverse", { method: "POST", body: "{}" }); await load(renderSeq); }
          catch (e) { alert(e.message); }
        };
        return window.FazDirtySave && window.FazDirtySave.runAction
          ? window.FazDirtySave.runAction(b, run, { busyLabel: "Reversing…" })
          : run();
      });
    };
    document.getElementById("accApply").onclick = () => load(renderSeq).catch(fail);
    await load(seq);
  }

  async function chart(seq) {
    metricsEl.innerHTML = ""; filtersEl.innerHTML = "";
    const { accounts } = await api("/api/accounts/chart");
    if (seq !== renderSeq) return;
    const types = ["asset", "liability", "equity", "income", "expense"];
    content.innerHTML = types.map((type) => {
      const rows = accounts.filter((a) => a.type === type);
      if (!rows.length) return "";
      return '<h2 class="h6 p-3 mb-0 text-capitalize border-bottom">' + esc(t("accounts_type_" + type, type)) + "</h2>" +
        table([t("accounts_code", "Code"), t("accounts_name", "Name"), t("accounts_balance", "Balance")],
          rows.map((a) => [esc(a.code), esc(a.name), esc(money(a.balanceCents))]));
    }).join("");
  }

  async function reports(seq) {
    clearRings();
    metricsEl.innerHTML = "";
    filtersEl.innerHTML = dateInputs() +
      '<select class="form-select" style="max-width:180px" id="accKind">' +
      ["trial-balance", "profit-loss", "balance-sheet", "aging"].map((k) =>
        '<option value="' + k + '">' + esc(t("accounts_report_" + k.replace(/-/g, "_"), k)) + "</option>").join("") + "</select>" +
      '<select class="form-select" style="max-width:150px" id="accBasis"><option value="cash">' +
      esc(t("accounts_basis_cash", "Cash basis")) + '</option><option value="accrual">' +
      esc(t("accounts_basis_accrual", "Accrual basis")) + "</option></select>";
    const load = async (mySeq) => {
      const kind = document.getElementById("accKind").value;
      const basis = document.getElementById("accBasis").value;
      const { report: r } = await api("/api/accounts/reports/" + kind + "?basis=" + basis + range());
      if (mySeq !== renderSeq) return;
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
    document.getElementById("accApply").onclick = () => load(renderSeq).catch(fail);
    document.getElementById("accKind").onchange = () => load(renderSeq).catch(fail);
    document.getElementById("accBasis").onchange = () => load(renderSeq).catch(fail);
    await load(seq);
  }

  async function period(seq) {
    clearRings();
    metricsEl.innerHTML = "";
    filtersEl.innerHTML = '<input type="month" class="form-control" style="max-width:180px" id="accPeriod">' +
      '<button type="button" class="btn btn-danger" id="accClose">' + esc(t("accounts_close_period", "Close period")) + "</button>" +
      '<span class="text-secondary small align-self-center">' +
      esc(t("accounts_close_hint", "Closed periods cannot be edited. Fix mistakes with a reversing entry in an open period.")) + "</span>";
    const load = async (mySeq) => {
      const { periods } = await api("/api/accounts/periods");
      if (mySeq !== renderSeq) return;
      content.innerHTML = table([t("accounts_period", "Period"), t("accounts_closed_by", "Closed by"), t("accounts_closed_at", "Closed at")],
        periods.map((p) => [esc(p.period_key), esc(p.closed_by || ""), esc(String(p.closed_at).slice(0, 19).replace("T", " "))]));
    };
    document.getElementById("accClose").onclick = (ev) => {
      const btn = ev.currentTarget || document.getElementById("accClose");
      const v = document.getElementById("accPeriod").value;
      if (!v || !confirm(t("accounts_close_confirm", "Close this period? It cannot be reopened."))) return;
      const run = async () => {
        try { await api("/api/accounts/periods/close", { method: "POST", body: JSON.stringify({ periodKey: v }) }); await load(renderSeq); }
        catch (e) { alert(e.message); }
      };
      return window.FazDirtySave && window.FazDirtySave.runAction
        ? window.FazDirtySave.runAction(btn, run, { busyLabel: "Closing…" })
        : run();
    };
    await load(seq);
  }

  const ledgerViews = { journal, chart, reports, period };
  const topViews = { dashboard, revenue, expenses, handover, "vat-return": vatReturn };
  const sectionMeta = {
    dashboard: ["accounts_dashboard", "Dashboard"],
    revenue: ["accounts_revenue", "Income / Revenue"],
    expenses: ["accounts_expenses", "Expenses"],
    handover: ["cash_handover", "Staff Cash Handover"],
    "vat-return": ["vat_return", "VAT Return"],
    ledger: ["accounts_ledger", "Accounting Ledger"]
  };

  let activeLedgerSub = "journal";

  function parseRoute(rawHash) {
    const h = String(rawHash || "").replace(/^#/, "").trim().toLowerCase();
    if (h === "revenue") return { section: "revenue" };
    if (h === "expenses") return { section: "expenses" };
    if (h === "handover" || h === "handovers") return { section: "handover" };
    if (h === "vat-return" || h === "vat") return { section: "vat-return" };
    if (h === "ledger") return { section: "ledger", sub: activeLedgerSub || "journal" };
    if (h === "close") return { section: "ledger", sub: "period" };
    if (ledgerViews[h]) return { section: "ledger", sub: h };
    return { section: "dashboard" };
  }

  function showTab(tab, push) {
    const route = parseRoute(tab);
    const seq = ++renderSeq;
    const isLedger = route.section === "ledger";
    if (isLedger) activeLedgerSub = route.sub || "journal";

    const [titleKey, titleFallback] = sectionMeta[route.section] || sectionMeta.dashboard;
    const heading = t(titleKey, titleFallback);
    if (titleEl) {
      titleEl.setAttribute("data-key", titleKey);
      titleEl.textContent = heading;
    }
    if (tabsEl) {
      tabsEl.classList.toggle("d-none", !isLedger);
      if (isLedger) {
        tabsEl.querySelectorAll(".nav-link").forEach((x) => x.classList.toggle("active", x.dataset.tab === activeLedgerSub));
      }
    }

    if (push && location.hash !== "#" + tab) {
      history.pushState(null, "", "#" + tab);
      return window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
    if (typeof window.fazRestoreActiveSidebarMenu === "function") {
      window.fazRestoreActiveSidebarMenu();
    }

    clearRings();
    metricsEl.innerHTML = "";
    filtersEl.innerHTML = "";
    content.innerHTML = '<div class="card-body text-secondary">Loading…</div>';

    if (isLedger) {
      ledgerViews[activeLedgerSub](seq).catch(fail);
    } else {
      topViews[route.section](seq).catch(fail);
    }
    return true;
  }

  /* Accounting Ledger 4 sub-tabs */
  document.querySelectorAll("#accTabs [data-tab]").forEach((b) => {
    b.onclick = () => showTab(b.dataset.tab, true);
  });

  /* Direct click interception for sidebar /admin/accounts#... links so switching is instant and never gets stuck */
  document.addEventListener("click", (ev) => {
    const a = ev.target && ev.target.closest ? ev.target.closest('#sidebar a[href^="/admin/accounts"]') : null;
    if (!a) return;
    let url;
    try { url = new URL(a.getAttribute("href"), location.origin); } catch (_) { return; }
    if (url.pathname.replace(/\/+$/, "") !== location.pathname.replace(/\/+$/, "")) return;
    ev.preventDefault();
    const targetHash = (url.hash || "#dashboard").replace(/^#/, "");
    showTab(targetHash, true);
  });

  window.addEventListener("hashchange", () => { showTab(location.hash, false); });
  window.addEventListener("popstate", () => { showTab(location.hash, false); });
  loadDict().then(() => { showTab(location.hash, false); });
})();
