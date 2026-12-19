"use strict";
// PR3 Billing & Plan page (tenant self-serve + root overview). Dark-safe
// Bootstrap classes; labels via window.mt locale helper when present.
(function () {
  const t = (k, f) => (window.mt ? window.mt(k, f) : f);
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const taka = (n) => "৳" + Number(n || 0).toLocaleString("en-BD", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cents = (c) => taka(Number(c || 0) / 100);
  const msg = (text, ok) => {
    document.getElementById("billMsg").innerHTML =
      `<div class="alert alert-${ok ? "success" : "danger"}">${esc(text)}</div>`;
  };
  const api = async (url, opts = {}) => {
    const r = await fetch(url, { ...opts, headers: { "Content-Type": "application/json", ...(opts.headers || {}) } });
    const raw = await r.text();
    if (!r.ok && window.isCloudflareChallenge && window.isCloudflareChallenge(r.status, raw)) {
      if (window.handleCloudflareChallenge) window.handleCloudflareChallenge();
      throw new Error(window.cfChallengeMessage || "Connection check in progress. Reloading…");
    }
    const ct = r.headers.get("content-type") || "";
    if (!ct.includes("application/json")) {
      throw Object.assign(new Error(`Unexpected non-JSON response from server (HTTP ${r.status}).`), { data: { code: "INVALID_RESPONSE", status: r.status } });
    }
    const j = JSON.parse(raw);
    if (!r.ok || j.success === false) throw Object.assign(new Error(j.message || "Request failed"), { data: j });
    return j;
  };
  const bar = (used, max) => {
    const pct = max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0;
    return `<div class="progress" style="height:10px"><div class="progress-bar ${pct >= 90 ? "bg-danger" : pct >= 70 ? "bg-warning" : "bg-success"}" style="width:${pct}%"></div></div>
      <small class="text-secondary">${used} / ${max} (${pct}%)</small>`;
  };

  async function load() {
    const content = document.getElementById("billContent");
    const metrics = document.getElementById("billMetrics");
    let d;
    try {
      d = await api("/api/saas/billing/me");
    } catch (e) {
      content.innerHTML = `<div class="alert alert-danger">${esc(e.message)}</div>`;
      return;
    }
    const qs = new URLSearchParams(location.search);
    if (qs.get("pgw_status") === "success") msg(t("billing_payment_success", "Payment received. Your subscription has been renewed."), true);
    else if (qs.get("pgw_status")) msg(t("billing_payment_failed", "Payment was not completed. You can try again."), false);

    if (d.isRoot && d.overview) {
      const o = d.overview;
      metrics.innerHTML = [
        [t("billing_mrr", "Monthly recurring revenue"), taka(o.mrr)],
        [t("billing_active_tenants", "Active tenants"), o.activeTenants],
        [t("billing_trial_tenants", "Trial tenants"), o.trialTenants],
        [t("billing_trial_conversion", "Paid conversion"), o.trialConversionPct + "%"]
      ].map(([l, v]) => `<div class="col-6 col-md-3"><div class="card metric h-100"><div class="card-body"><small class="text-secondary">${esc(l)}</small><strong>${esc(v)}</strong></div></div></div>`).join("");
      const rows = (o.dunningQueue || []).map((x) =>
        `<tr><td>${esc(x.name)} (${esc(x.slug)})</td><td>${esc(x.plan_name)}</td><td>${esc(x.status)}</td><td>${taka(x.monthly_fee)}</td><td>${esc(String(x.expires_at || "").slice(0, 10))}</td></tr>`).join("");
      content.innerHTML = `<div class="card"><div class="card-body">
        <h5>${esc(t("billing_dunning_queue", "Dunning queue (expiring within 7 days / in grace)"))}</h5>
        <p class="text-secondary small">${esc(t("billing_overdue_invoices", "Overdue tenant invoices"))}: ${o.overdueInvoices} (${cents(o.overdueCents)})</p>
        <div class="table-responsive"><table class="table table-sm"><thead><tr><th>Tenant</th><th>Plan</th><th>Status</th><th>Fee</th><th>Expires</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="5" class="text-secondary">${esc(t("billing_no_dunning", "No tenants in dunning."))}</td></tr>`}</tbody></table></div>
      </div></div>`;
      return;
    }

    const w = d.workspace || {};
    const q = w.quotas || { customers: {}, routers: {} };
    metrics.innerHTML = [
      [t("billing_current_plan", "Current plan"), w.planName || "-"],
      [t("billing_monthly_fee", "Monthly fee"), taka(d.tenant.monthlyFee)],
      [t("billing_expires", "Expires"), String(d.tenant.expiresAt || "").slice(0, 10) || "-"],
      [t("billing_days_left", "Days left"), w.daysRemaining ?? "-"]
    ].map(([l, v]) => `<div class="col-6 col-md-3"><div class="card metric h-100"><div class="card-body"><small class="text-secondary">${esc(l)}</small><strong>${esc(v)}</strong></div></div></div>`).join("");

    const usedCustomers = Number(q.customers.used || 0);
    const usedRouters = Number(q.routers.used || 0);
    const eligiblePlans = (d.plans || []).filter((p) => !p.is_custom && !p.is_trial && Number(p.monthly_price || 0) > 0);
    const fitsUsage = (p) => (p.max_customers == null || usedCustomers <= Number(p.max_customers)) && usedRouters <= Number(p.max_routers || 0);
    const recommendedPlan = eligiblePlans
      .filter(fitsUsage)
      .sort((a, b) => Number(a.monthly_price || 0) - Number(b.monthly_price || 0))[0] || null;

    const planCards = eligiblePlans.map((p) => {
      const current = Number(d.tenant.planId || 0) === Number(p.id);
      const tooSmall = !fitsUsage(p);
      const isRecommended = !current && recommendedPlan && Number(recommendedPlan.id) === Number(p.id);
      return `<div class="col-md-4"><div class="card h-100 ${current ? "border-success" : isRecommended ? "border-primary" : ""}"><div class="card-body">
        <h6>${esc(p.name)} ${current ? `<span class="badge bg-success">${esc(t("billing_current", "Current"))}</span>` : isRecommended ? `<span class="badge bg-primary">${esc(t("billing_recommended", "Recommended"))}</span>` : ""}</h6>
        ${tooSmall ? `<div class="mb-2"><span class="badge bg-warning text-dark">${esc(t("billing_too_small", "Too small for your current usage"))}</span></div>` : ""}
        <div class="fs-5 fw-bold">${taka(p.monthly_price)}<small class="text-secondary"> / ${p.validity_days}d</small></div>
        <small class="text-secondary d-block mb-2">${esc(t("billing_up_to", "Up to"))} ${p.max_customers ?? "∞"} ${esc(t("billing_customers", "customers"))}, ${p.max_routers} ${esc(t("billing_routers", "routers"))}</small>
        <button class="btn btn-sm ${current ? "btn-success" : "btn-primary"}" data-pay-plan="${p.id}"${tooSmall ? " disabled" : ""}>
          ${current ? esc(t("billing_renew_now", "Renew now")) : esc(t("billing_switch_plan", "Switch to this plan"))}</button>
        <button class="btn btn-sm btn-outline-secondary" data-mfs-plan="${p.id}"${tooSmall ? " disabled" : ""}>${esc(t("billing_pay_mfs", "Pay by MFS"))}</button>
      </div></div></div>`;
    }).join("");

    const mfs = d.checkout.mfsNumbers || {};
    const mfsList = Object.entries(mfs).filter(([, n]) => n)
      .map(([k, n]) => `<li>${esc(k)}: <strong>${esc(n)}</strong></li>`).join("");
    const hasMfs = Boolean(mfsList);
    const invRows = (d.invoices || []).map((i) =>
      `<tr><td>${esc(i.invoice_number || i.id)}</td><td>${esc(i.plan_name || "-")}</td><td>${esc(i.kind)}</td>
       <td>${cents(i.total_cents)}${Number(i.proration_credit_cents) > 0 ? `<br><small class="text-success">-${cents(i.proration_credit_cents)} ${esc(t("billing_credit", "credit"))}</small>` : ""}</td>
       <td><span class="badge ${i.status === "paid" ? "bg-success" : i.status === "void" ? "bg-secondary" : "bg-warning text-dark"}">${esc(i.status)}</span></td>
       <td>${esc(String(i.created_at || "").slice(0, 10))}</td>
       <td><a class="btn btn-sm btn-outline-secondary" href="/api/saas/billing/invoices/${i.id}/pdf">PDF</a></td></tr>`).join("");

    content.innerHTML = `
      <div class="card mb-3"><div class="card-body">
        <h5>${esc(t("billing_usage", "Usage vs quota"))}</h5>
        <div class="row g-3">
          <div class="col-md-6"><label class="form-label">${esc(t("billing_customers", "Customers"))}</label>${bar(q.customers.used || 0, q.customers.max || 0)}</div>
          <div class="col-md-6"><label class="form-label">${esc(t("billing_routers", "Routers"))}</label>${bar(q.routers.used || 0, q.routers.max || 0)}</div>
        </div>
        ${d.checkout.pgwEnabled ? "" : `<div class="alert alert-warning mt-3 mb-0">${esc(t("billing_pgw_off", "Online gateway payment is not configured on the platform yet. Use MFS Send Money below."))}</div>`}
      </div></div>
      <div class="row g-3 mb-3">${planCards}</div>
      <div class="card mb-3" id="mfsCard" style="display:none"><div class="card-body">
        <h5>${esc(t("billing_mfs_title", "Pay by MFS Send Money"))}</h5>
        <div id="mfsAmountBox" class="alert alert-info py-2 small mb-2" style="display:none"></div>
        ${hasMfs ? `
        <p class="small text-secondary">${esc(t("billing_mfs_hint", "Send the exact invoice amount, use your workspace slug as the reference, then enter the TrxID."))}
          ${esc(t("billing_mfs_reference", "Reference"))}: <strong>${esc(d.checkout.mfsReference)}</strong></p>
        <ul class="small">${mfsList}</ul>
        <div class="row g-2 align-items-end">
          <div class="col-md-4"><label class="form-label">TrxID</label><input id="mfsTrx" class="form-control" maxlength="40"></div>
          <div class="col-md-3"><button id="mfsClaimBtn" class="btn btn-primary">${esc(t("billing_verify_trx", "Verify TrxID"))}</button></div>
        </div>` : `
        <div id="mfsUnavailableMsg" class="alert alert-secondary mb-0 small">${esc(t("billing_mfs_none", "No MFS receiving number is configured yet. Please contact the platform team to renew your subscription."))}</div>`}
      </div></div>
      <div class="card"><div class="card-body">
        <h5>${esc(t("billing_invoices", "Invoices"))}</h5>
        <div class="table-responsive"><table class="table table-sm"><thead><tr>
          <th>#</th><th>Plan</th><th>Type</th><th>Total</th><th>Status</th><th>Date</th><th></th></tr></thead>
          <tbody>${invRows || `<tr><td colspan="7" class="text-secondary">${esc(t("billing_no_invoices", "No invoices yet."))}</td></tr>`}</tbody></table></div>
      </div></div>`;

    let mfsPlanId = null;
    let mfsInvoiceId = null;
    let mfsQuoteSeq = 0;
    function showMfsAmount(invoiceObj, planName) {
      const box = document.getElementById("mfsAmountBox");
      if (!box) return;
      if (!invoiceObj) { box.style.display = "none"; return; }
      const creditNote = Number(invoiceObj.proration_credit_cents || 0) > 0
        ? ` (${esc(t("billing_credit", "credit"))}: -${cents(invoiceObj.proration_credit_cents)})`
        : "";
      box.innerHTML = `${esc(t("billing_payable_amount", "Payable amount"))}: <strong>${cents(invoiceObj.total_cents)}</strong>${planName ? ` — ${esc(planName)}` : ""}${creditNote}`;
      box.style.display = "";
    }
    async function openMfsForPlan(planId, preloadedInvoice) {
      const seq = ++mfsQuoteSeq;
      mfsPlanId = Number(planId) || null;
      mfsInvoiceId = null;
      const card = document.getElementById("mfsCard");
      if (card) card.style.display = "";
      if (!hasMfs) return;
      const box = document.getElementById("mfsAmountBox");
      const claimBtn = document.getElementById("mfsClaimBtn");
      if (claimBtn) claimBtn.disabled = true;
      if (preloadedInvoice && preloadedInvoice.id) {
        mfsInvoiceId = Number(preloadedInvoice.id);
        showMfsAmount(preloadedInvoice, preloadedInvoice.plan_name);
        if (claimBtn) claimBtn.disabled = false;
      } else if (mfsPlanId && box) {
        box.textContent = t("billing_calculating_amount", "Calculating payable amount...");
        box.style.display = "";
        try {
          const invRes = await api("/api/saas/billing/invoice", { method: "POST", body: JSON.stringify({ planId: mfsPlanId }) });
          if (seq !== mfsQuoteSeq) return;
          mfsInvoiceId = Number(invRes.invoice?.id) || null;
          showMfsAmount(invRes.invoice, invRes.invoice?.plan_name);
          if (claimBtn) claimBtn.disabled = !mfsInvoiceId;
        } catch (err) {
          if (seq !== mfsQuoteSeq) return;
          box.style.display = "none";
          msg(err.message, false);
        }
      }
      document.getElementById("mfsTrx")?.focus();
    }
    content.querySelectorAll("[data-pay-plan]").forEach((btn) => btn.addEventListener("click", async () => {
      const chosenPlanId = Number(btn.dataset.payPlan);
      if (!d.checkout.pgwEnabled) {
        await openMfsForPlan(chosenPlanId);
        return;
      }
      btn.disabled = true;
      try {
        const r = await api("/api/saas/billing/checkout", { method: "POST", body: JSON.stringify({ planId: chosenPlanId }) });
        if (r.checkout_url) { location.href = r.checkout_url; return; }
        msg(r.message || t("billing_payment_success", "Payment received."), true);
        load();
      } catch (e) {
        msg(e.message, false);
        if (e.data?.code === "ROOT_PGW_DISABLED") await openMfsForPlan(chosenPlanId, e.data?.invoice);
        btn.disabled = false;
      }
    }));
    content.querySelectorAll("[data-mfs-plan]").forEach((btn) => btn.addEventListener("click", async () => {
      await openMfsForPlan(Number(btn.dataset.mfsPlan));
    }));
    document.getElementById("mfsClaimBtn")?.addEventListener("click", async (ev) => {
      if (!mfsInvoiceId) {
        msg(t("billing_quote_required", "Please select a plan to generate a payable invoice first."), false);
        return;
      }
      ev.target.disabled = true;
      try {
        const r = await api("/api/saas/billing/claim-mfs", {
          method: "POST",
          body: JSON.stringify({ invoiceId: mfsInvoiceId, planId: mfsPlanId, trxId: document.getElementById("mfsTrx").value })
        });
        msg(r.message || t("billing_payment_success", "Payment received."), true);
        load();
      } catch (e) {
        msg(e.message, false);
        ev.target.disabled = false;
      }
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load);
  else load();
})();
