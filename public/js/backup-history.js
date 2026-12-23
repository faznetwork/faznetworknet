"use strict";
/* P0-7: Backup status card (Settings > Router), tenant export, config history/diff viewer. */
(function () {
  const t = (k, fb) => { const v = window.FazI18n && window.FazI18n.t ? window.FazI18n.t(k) : null; return v && v !== k ? v : fb; };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmtBytes = (n) => { n = Number(n) || 0; return n > 1048576 ? (n / 1048576).toFixed(1) + " MB" : n > 1024 ? (n / 1024).toFixed(1) + " KB" : n + " B"; };

  async function loadStatusCard() {
    const panel = document.getElementById("general-settings-panel-brand") || document.getElementById("general-settings-panel-router");
    if (!panel || document.getElementById("fazBackupStatusCard")) return;
    const card = document.createElement("div");
    card.id = "fazBackupStatusCard";
    card.className = "card border-0 shadow-sm mt-3";
    card.innerHTML = '<div class="card-body p-3 p-md-4"><div class="fw-semibold mb-2"><i class="bi bi-shield-lock me-1"></i>' +
      esc(t("backup_status", "Backup Status")) + '</div><div id="fazBackupStatusBody" class="small text-muted">…</div>' +
      '<div class="mt-3 d-flex flex-wrap gap-2"><a class="btn btn-sm btn-outline-primary" href="/api/settings/tenant-export">' +
      '<i class="bi bi-download me-1"></i>' + esc(t("tenant_export", "Export Tenant Data")) + "</a></div>" +
      '<div class="small text-muted mt-2">' + esc(t("restore_unavailable", "One-click restore is not available.")) + "</div></div>";
    panel.appendChild(card);
    try {
      const r = await fetch("/api/settings/backup-status", { cache: "no-store" });
      const d = await r.json();
      const body = document.getElementById("fazBackupStatusBody");
      if (!body) return;
      if (!d.success) { body.textContent = d.message || "—"; return; }
      const line = (label, s) => s.noRunsRecorded
        ? "<div>" + esc(label) + ": " + esc(t("backup_no_runs", "No backup runs recorded yet")) + "</div>"
        : "<div>" + esc(label) + ": " + esc(t("backup_last_success", "Last successful backup")) + " " +
          esc(s.lastSuccess ? new Date(s.lastSuccess.created_at).toLocaleString() : "—") +
          " · " + fmtBytes(s.lastSuccess?.size_bytes) + " · " + esc(s.ageHours ?? "—") + "h" +
          (s.stale ? ' <span class="badge bg-danger">' + esc(t("backup_stale", "Stale")) + "</span>" : ' <span class="badge bg-success">OK</span>') + "</div>";
      body.innerHTML = line("Router", d.status.router) + line("Database", d.status.database) +
        (d.status.staleAlert ? '<div class="alert alert-warning py-2 mt-2 mb-0">' + esc(t("backup_stale", "Backup is stale (over 48 hours)")) + "</div>" : "");
    } catch (_) {}
  }

  // Config history inside the existing MikroTik backups panel.
  document.addEventListener("click", async (ev) => {
    const histBtn = ev.target.closest("[data-config-history]");
    const diffBtn = ev.target.closest("[data-config-diff]");
    if (diffBtn) {
      const box = document.getElementById("mkConfigDiffBox");
      if (!box) return;
      box.innerHTML = 'Loading diff...';
      box.scrollIntoView({block:'start'});
      const request = box.request = Symbol();
      try {
        const d = await (await fetch("/api/mikrotik/config-history/" + encodeURIComponent(diffBtn.dataset.configDiff) + "/diff", { cache: "no-store" })).json();
        if (box.request !== request) return;
        box.innerHTML = d.success
          ? '<pre class="small p-3 rounded" style="max-height:420px;overflow:auto;background:var(--faz-surface,#111827);color:var(--faz-text,#e5e7eb)">' + esc(d.entry.diff) + '</pre><button type="button" class="btn btn-sm btn-light" data-close-diff>Close diff</button>'
          : '<div class="alert alert-danger small">' + esc(d.message || "Failed") + "</div>";
        box.querySelector('[data-close-diff]')?.addEventListener('click', () => {
          box.replaceChildren();
          diffBtn.focus();
        });
        box.scrollIntoView({block:'start'});
      } catch (e) { if (box.request !== request) return; box.innerHTML = '<div class="alert alert-danger small">' + esc(e.message) + "</div>"; }
      return;
    }
    if (!histBtn) return;
    const panel = document.getElementById("mikrotikBackupsPanel");
    if (!panel) return;
    let box = document.getElementById("mkConfigHistoryBox");
    if (!box) { box = document.createElement("div"); box.id = "mkConfigHistoryBox"; box.className = "mt-3"; panel.appendChild(box); }
    box.innerHTML = "…";
    try {
      const d = await (await fetch("/api/mikrotik/devices/" + encodeURIComponent(histBtn.dataset.configHistory) + "/config-history", { cache: "no-store" })).json();
      if (!d.success) throw new Error(d.message || 'Unable to load history');
      const rows = d.history || [];
      box.innerHTML = '<div class="card border-0 shadow-sm"><div class="card-body p-3"><div class="fw-semibold mb-2">' +
        esc(t("config_history", "Config History")) + "</div>" +
        (rows.length ? '<div class="table-responsive"><table class="table table-sm align-middle mb-0"><thead><tr><th>Time</th><th>Hash</th><th>+/-</th><th>Size</th><th></th></tr></thead><tbody>' +
          rows.map((h) => "<tr><td>" + esc(new Date(h.created_at).toLocaleString()) + "</td><td><code>" + esc(String(h.hash).slice(0, 12)) +
            "</code></td><td>+" + esc(h.added_lines) + " / -" + esc(h.removed_lines) + "</td><td>" + fmtBytes(h.size_bytes) +
            '</td><td class="text-end"><button type="button" class="btn btn-sm btn-outline-secondary" data-config-diff="' + esc(h.id) + '">' +
            esc(t("config_diff", "Config Diff")) + "</button></td></tr>").join("") + "</tbody></table></div>"
          : '<div class="text-muted small">' + esc(t("backup_no_runs", "No runs recorded")) + "</div>") +
        '<div id="mkConfigDiffBox" class="mt-2"></div>' +
        '<div class="small text-muted mt-2">' + esc(t("restore_unavailable", "")) + "</div></div></div>";
      for (const cell of box.querySelectorAll('tbody td')) {
        cell.dataset.label = ['Time','Hash','Changes','Size','Action'][cell.cellIndex];
      }
      box.prepend(box.querySelector('#mkConfigDiffBox'));
    } catch (e) { box.innerHTML = '<div class="alert alert-danger small">' + esc(e.message) + "</div>"; }
  });

  new MutationObserver(loadStatusCard).observe(document.body, { childList: true, subtree: true });
  document.addEventListener("DOMContentLoaded", loadStatusCard);
})();
