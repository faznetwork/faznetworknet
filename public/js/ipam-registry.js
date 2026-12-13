"use strict";
/* Area #4 IPAM registry section inside the existing IP Pools/IPAM page. */
(function () {
  const t = (k, fb) => { const v = window.FazI18n && window.FazI18n.t ? window.FazI18n.t(k) : null; return v && v !== k ? v : fb; };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  async function api(path, opts) {
    const r = await fetch(path, { credentials: "same-origin", headers: { "Content-Type": "application/json", Accept: "application/json" }, ...opts });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || d.success === false) throw new Error(d.message || "IPAM request failed");
    return d;
  }
  function mount() {
    const shell = document.querySelector(".ipam-shell");
    if (!shell || shell.querySelector(".ipam-loading") || document.getElementById("ipamRegistrySection")) return; // wait for pools render; mounting into loading shell gets wiped
    const sec = document.createElement("section");
    sec.id = "ipamRegistrySection";
    sec.className = "card border-0 shadow-sm mt-3";
    sec.innerHTML = '<div class="card-body p-3 p-md-4">' +
      '<div class="fw-semibold mb-2"><i class="bi bi-diagram-3 me-1"></i>' + esc(t("ipam_registry", "IPAM Subnet Registry")) + "</div>" +
      '<form id="ipamSubnetForm" class="row g-2 mb-3">' +
      '<div class="col-md-3"><input name="cidr" class="form-control font-monospace" required placeholder="10.10.0.0/24" aria-label="CIDR"></div>' +
      '<div class="col-md-2"><input name="vlanId" type="number" min="1" max="4094" class="form-control" placeholder="VLAN" aria-label="VLAN"></div>' +
      '<div class="col-md-2"><input name="vrf" class="form-control" placeholder="VRF" aria-label="VRF"></div>' +
      '<div class="col-md-3"><input name="purpose" class="form-control" placeholder="' + esc(t("ipam_purpose", "Purpose")) + '" aria-label="Purpose"></div>' +
      '<div class="col-md-2"><button class="btn btn-primary w-100" type="submit">' + esc(t("ipam_add_subnet", "Add subnet")) + "</button></div></form>" +
      '<div id="ipamRegistryMsg" class="small mb-2" role="status"></div>' +
      '<div class="table-responsive mb-3"><table class="table table-sm align-middle mb-0"><thead><tr><th>CIDR</th><th>VLAN</th><th>VRF</th><th>' +
      esc(t("ipam_purpose", "Purpose")) + '</th><th></th></tr></thead><tbody id="ipamSubnetRows"></tbody></table></div>' +
      '<div class="fw-semibold mb-2">' + esc(t("ipam_free_finder", "Find free subnet")) + "</div>" +
      '<form id="ipamFreeForm" class="row g-2 mb-2">' +
      '<div class="col-md-4"><input name="parent" class="form-control font-monospace" required placeholder="10.10.0.0/22" aria-label="Parent CIDR"></div>' +
      '<div class="col-md-3"><select name="prefix" class="form-select" aria-label="Prefix"><option>24</option><option selected>26</option><option>28</option><option>30</option></select></div>' +
      '<div class="col-md-3"><button class="btn btn-outline-primary w-100" type="submit">' + esc(t("ipam_find_free", "Find free")) + "</button></div></form>" +
      '<div id="ipamFreeResult" class="small font-monospace mb-3"></div>' +
      '<div class="fw-semibold mb-2">' + esc(t("ipam_vlan_registry", "VLAN Registry")) + '</div><div id="ipamVlanRows" class="small text-muted">…</div></div>';
    shell.appendChild(sec);
    const msg = sec.querySelector("#ipamRegistryMsg");
    async function load() {
      try {
        const [subs, vlans] = await Promise.all([api("/api/ip-pools/ipam/subnets"), api("/api/ip-pools/ipam/vlans")]);
        sec.querySelector("#ipamSubnetRows").innerHTML = (subs.subnets || []).map((s) =>
          "<tr><td><code>" + esc(s.cidr) + "</code></td><td>" + esc(s.vlan_id ?? "—") + "</td><td>" + esc(s.vrf || "—") +
          "</td><td>" + esc(s.purpose || "—") + '</td><td class="text-end"><button type="button" class="btn btn-sm btn-outline-danger" data-ipam-del="' + esc(s.id) + '">' +
          esc(t("mikrotik_delete", "Delete")) + "</button></td></tr>").join("") ||
          '<tr><td colspan="5" class="text-muted">' + esc(t("ipam_no_subnets", "No subnets registered yet.")) + "</td></tr>";
        sec.querySelector("#ipamVlanRows").innerHTML = (vlans.vlans || []).map((v) =>
          "<div>VLAN <strong>" + esc(v.vlanId) + "</strong> · POP: " + esc(v.pops.map((p) => p.name).join(", ") || "—") +
          " · " + esc(t("ipam_subnets", "Subnets")) + ": " + esc(v.subnets.map((s) => s.cidr).join(", ") || "—") +
          " · " + esc(t("ipam_observed", "Observed")) + ": " + esc(v.observed.length) + "</div>").join("") ||
          esc(t("ipam_no_vlans", "No VLANs found."));
      } catch (e) { msg.className = "small mb-2 text-danger"; msg.textContent = e.message; const vr = sec.querySelector("#ipamVlanRows"); if (vr) vr.textContent = e.message; }
    }
    sec.querySelector("#ipamSubnetForm").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const body = Object.fromEntries(new FormData(ev.target).entries());
      try { await api("/api/ip-pools/ipam/subnets", { method: "POST", body: JSON.stringify(body) }); ev.target.reset(); msg.className = "small mb-2 text-success"; msg.textContent = t("ipam_subnet_saved", "Subnet saved."); load(); }
      catch (e) { msg.className = "small mb-2 text-danger"; msg.textContent = e.message; }
    });
    sec.querySelector("#ipamFreeForm").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const f = Object.fromEntries(new FormData(ev.target).entries());
      try {
        const d = await api("/api/ip-pools/ipam/free?parent=" + encodeURIComponent(f.parent) + "&prefix=" + encodeURIComponent(f.prefix));
        sec.querySelector("#ipamFreeResult").textContent = (d.freeSubnets || []).join("  ") || t("ipam_no_free", "No free subnet of that size.");
      } catch (e) { sec.querySelector("#ipamFreeResult").textContent = e.message; }
    });
    sec.addEventListener("click", async (ev) => {
      const btn = ev.target.closest("[data-ipam-del]");
      if (!btn) return;
      try { await api("/api/ip-pools/ipam/subnets/" + encodeURIComponent(btn.dataset.ipamDel), { method: "DELETE" }); load(); }
      catch (e) { msg.className = "small mb-2 text-danger"; msg.textContent = e.message; }
    });
    load();
  }
  new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
  document.addEventListener("DOMContentLoaded", mount);
})();
