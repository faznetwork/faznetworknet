        window.loadTenantWorkspaceWidget = async function loadTenantWorkspaceWidget() {
            const host = document.getElementById('tenantWorkspaceWidgetHost');
            if (!host) return;
            try {
                const res = await fetch('/api/saas/workspace-status', { credentials: 'same-origin', headers: { Accept: 'application/json' }, cache: 'no-store' });
                const data = await res.json().catch(() => ({}));
                const ws = data?.workspace;
                if (!res.ok || !data.success || !ws || ws.isRoot) {
                    host.style.display = 'none';
                    return;
                }
                const esc = escapeHtml;
                const custUsed = Number(ws.quotas?.customers?.used || 0);
                const custMax = Math.max(1, Number(ws.quotas?.customers?.max || 500));
                const custPct = Math.min(100, Math.round((custUsed / custMax) * 100));
                const rtrUsed = Number(ws.quotas?.routers?.used || 0);
                const rtrMax = Math.max(1, Number(ws.quotas?.routers?.max || 5));
                const rtrPct = Math.min(100, Math.round((rtrUsed / rtrMax) * 100));
                const days = ws.daysRemaining == null ? '—' : ws.daysRemaining;
                const c = ws.checklist || {};
                const steps = [
                    { ok: Boolean(c.brandConfigured), label: 'Brand Identity', href: '/admin/settings/brand-identity' },
                    { ok: Boolean(c.routerConfigured), label: 'MikroTik Router', href: '/admin/network/mikrotik-devices' },
                    { ok: Boolean(c.packagesConfigured), label: 'Plans & Packages', href: '/admin/network/packages' },
                    { ok: Boolean(c.pgwConfigured), label: 'Payment Gateway', href: '/admin/api-webhooks/payment-webhooks' }
                ];
                const doneCount = steps.filter(s => s.ok).length;
                host.style.display = 'block';
                host.innerHTML =
                    '<div class="card border-0 shadow-sm"><div class="card-body p-3">' +
                    '<div class="row g-3 align-items-center">' +
                    '<div class="col-12 col-lg-5">' +
                    '<div class="d-flex align-items-center justify-content-between mb-2"><span class="fw-bold small text-dark"><i class="bi bi-building-check text-primary me-1"></i>' + esc(ws.name) + ' · ' + esc(ws.planName || 'Standard') + '</span><span class="badge ' + (Number(days) <= 5 ? 'text-bg-warning' : 'text-bg-primary') + '">Expires in ' + esc(days) + ' day(s)</span></div>' +
                    '<div class="small text-muted d-flex justify-content-between"><span>Customers</span><strong>' + custUsed + ' / ' + custMax + '</strong></div>' +
                    '<div class="progress mb-2" style="height:6px"><div class="progress-bar ' + (custPct >= 90 ? 'bg-danger' : 'bg-primary') + '" style="width:' + custPct + '%"></div></div>' +
                    '<div class="small text-muted d-flex justify-content-between"><span>MikroTik Routers</span><strong>' + rtrUsed + ' / ' + rtrMax + '</strong></div>' +
                    '<div class="progress" style="height:6px"><div class="progress-bar ' + (rtrPct >= 90 ? 'bg-danger' : 'bg-success') + '" style="width:' + rtrPct + '%"></div></div>' +
                    '</div>' +
                    '<div class="col-12 col-lg-7">' +
                    '<div class="d-flex align-items-center justify-content-between mb-2"><span class="fw-bold small text-dark"><i class="bi bi-list-check text-success me-1"></i>Setup Checklist (' + doneCount + '/4)</span><span class="small text-muted">Complete to launch your ISP</span></div>' +
                    '<div class="d-flex flex-wrap gap-2">' +
                    steps.map(s => '<a href="' + s.href + '" class="btn btn-sm ' + (s.ok ? 'btn-outline-success' : 'btn-outline-primary') + '"><i class="bi ' + (s.ok ? 'bi-check-circle-fill' : 'bi-circle') + ' me-1"></i>' + esc(s.label) + '</a>').join('') +
                    '</div></div></div></div></div>';
            } catch (_) {}
        };
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => { window.loadTenantWorkspaceWidget(); }, { once: true });
        } else {
            window.loadTenantWorkspaceWidget();
        }

        window.loadSaasTenantsModule = async function loadSaasTenantsModule() {
            purgeStuckBackdrops();
            setPageTitleSafe('SaaS Tenants & Plans');
            hideAdminViews();
            removeHotspotView();
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return;
            dynamic.style.display = 'block';
            const esc = escapeHtml;
            let baseDomain = '';
            let cachedPlans = [];
            let cachedTenants = [];
            let cachedRequests = [];
            let editingTenantId = null;
            let editingPlanId = null;
            let activeTab = 'tenants';

            dynamic.innerHTML =
                '<div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">' +
                '<div><h2 class="h4 fw-bold mb-1"><i class="bi bi-buildings text-primary me-2"></i>Commercial White-Label SaaS Platform</h2><p class="text-muted small mb-0">Manage ISP tenants, customer-based pricing tiers, and incoming workspace signup requests.</p></div>' +
                '<div class="d-flex flex-wrap gap-2">' +
                '<a id="saasPublicPricingLink" href="/saas-pricing" target="_blank" rel="noopener" class="btn btn-outline-primary btn-sm"><i class="bi bi-box-arrow-up-right me-1"></i>Public Pricing Page</a>' +
                '<button id="saasRefreshBtn" type="button" class="btn btn-outline-secondary btn-sm"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>' +
                '<button id="saasToggleCreateBtn" type="button" class="btn btn-primary btn-sm"><i class="bi bi-plus-circle me-1"></i>Create &amp; Invite Tenant</button>' +
                '</div></div>' +
                '<div id="saasFeedback" class="small mb-3"></div>' +
                '<ul class="nav nav-tabs mb-3" id="saasTabs">' +
                '<li class="nav-item"><button type="button" class="nav-link active fw-semibold" data-saas-tab="tenants"><i class="bi bi-buildings me-1"></i>Tenants</button></li>' +
                '<li class="nav-item"><button type="button" class="nav-link fw-semibold" data-saas-tab="plans"><i class="bi bi-tags me-1"></i>SaaS Plans</button></li>' +
                '<li class="nav-item"><button type="button" class="nav-link fw-semibold" data-saas-tab="requests"><i class="bi bi-inbox me-1"></i>Signup Requests <span id="saasPendingReqBadge" class="badge text-bg-warning ms-1 d-none">0</span></button></li>' +
                '</ul>' +

                /* TAB 1: TENANTS */
                '<div id="saasTabTenants">' +
                '<div id="saasCreateCard" class="card border-0 shadow-sm mb-3 d-none"><div class="card-body">' +
                '<h6 class="fw-bold mb-3" id="saasTenantFormTitle">Create &amp; Invite New ISP Tenant</h6>' +
                '<form id="saasCreateForm" class="row g-3" novalidate autocomplete="off">' +
                '<div class="col-md-4"><label class="form-label small fw-semibold" for="saasPlanSelect">Select SaaS Plan (Auto-fills Quotas)</label><select id="saasPlanSelect" class="form-select form-select-sm"><option value="">— Custom / Manual —</option></select></div>' +
                '<div class="col-md-4"><label class="form-label small fw-semibold" for="saasName">ISP / Company Name *</label><input id="saasName" class="form-control form-control-sm" maxlength="160" placeholder="SpeedNet ISP" required></div>' +
                '<div class="col-md-4"><label class="form-label small fw-semibold" for="saasEmail">Owner Email *</label><input id="saasEmail" type="email" class="form-control form-control-sm" maxlength="254" placeholder="owner@speednet.com" required></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="saasPlan">Plan Name</label><input id="saasPlan" class="form-control form-control-sm" maxlength="80" value="Standard"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="saasFee">Monthly Fee (৳)</label><input id="saasFee" type="number" min="0" step="1" class="form-control form-control-sm" value="500"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="saasMaxCustomers">Max Customers</label><input id="saasMaxCustomers" type="number" min="1" max="1000000" class="form-control form-control-sm" value="120"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="saasMaxRouters">Routers</label><input id="saasMaxRouters" type="number" min="1" max="500" class="form-control form-control-sm" value="5"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="saasValidityDays">Days</label><input id="saasValidityDays" type="number" min="1" max="3650" class="form-control form-control-sm" value="30"></div>' +
                '<div class="col-md-2 d-flex align-items-end justify-content-end gap-2"><button type="button" id="saasCancelCreateBtn" class="btn btn-sm btn-outline-secondary">Cancel</button><button type="submit" id="saasSubmitCreateBtn" class="btn btn-sm btn-primary"><i class="bi bi-envelope-paper me-1"></i>Create &amp; Send Invite</button></div>' +
                '</form></div></div>' +
                '<div class="card border-0 shadow-sm"><div class="card-body p-0 table-responsive">' +
                '<table class="table table-hover align-middle mb-0 small"><thead class="table-light"><tr><th>ISP / Workspace</th><th>Domain</th><th>Owner</th><th>Plan &amp; Fee</th><th>Quotas</th><th>Validity</th><th>Status</th><th class="text-end">Actions</th></tr></thead>' +
                '<tbody id="saasTenantsBody"><tr><td colspan="8" class="text-center text-muted py-4">Loading SaaS tenants…</td></tr></tbody></table></div></div></div>' +

                /* TAB 2: SAAS PLANS */
                '<div id="saasTabPlans" class="d-none">' +
                '<div class="d-flex justify-content-between align-items-center mb-2">' +
                '<div class="small text-muted">Configure customer-based SaaS pricing tiers shown on <code>/saas-pricing</code> and available when creating or upgrading tenants.</div>' +
                '<button id="saasNewPlanBtn" type="button" class="btn btn-success btn-sm"><i class="bi bi-plus-lg me-1"></i>Add SaaS Plan</button>' +
                '</div>' +
                '<div id="saasPlanFormCard" class="card border-0 shadow-sm mb-3 d-none"><div class="card-body">' +
                '<h6 class="fw-bold mb-3" id="saasPlanFormTitle">Create SaaS Plan</h6>' +
                '<form id="saasPlanForm" class="row g-2" novalidate>' +
                '<div class="col-md-3"><label class="form-label small fw-semibold" for="spName">Plan Name (EN) *</label><input id="spName" class="form-control form-control-sm" required placeholder="20–120 Customers"></div>' +
                '<div class="col-md-3"><label class="form-label small fw-semibold" for="spNameBn">Plan Name (বাংলা)</label><input id="spNameBn" class="form-control form-control-sm" placeholder="২০–১২০ গ্রাহক"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spSlug">Slug *</label><input id="spSlug" class="form-control form-control-sm font-monospace" required placeholder="tier-20-120"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spPrice">Monthly Price (৳)</label><input id="spPrice" type="number" min="0" step="1" class="form-control form-control-sm" value="500"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spValidity">Validity (Days)</label><input id="spValidity" type="number" min="1" max="3650" class="form-control form-control-sm" value="30"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spMinCust">Min Customers</label><input id="spMinCust" type="number" min="0" class="form-control form-control-sm" value="20"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spMaxCust">Max Customers</label><input id="spMaxCust" type="number" min="1" class="form-control form-control-sm" placeholder="Blank = Custom"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spMaxRouters">Max Routers</label><input id="spMaxRouters" type="number" min="1" class="form-control form-control-sm" value="5"></div>' +
                '<div class="col-md-2"><label class="form-label small fw-semibold" for="spSort">Sort Order</label><input id="spSort" type="number" class="form-control form-control-sm" value="10"></div>' +
                '<div class="col-md-4 d-flex align-items-end gap-3 pb-1">' +
                '<div class="form-check"><input class="form-check-input" type="checkbox" id="spIsCustom"><label class="form-check-label small" for="spIsCustom">Custom</label></div>' +
                '<div class="form-check"><input class="form-check-input" type="checkbox" id="spIsActive" checked><label class="form-check-label small" for="spIsActive">Active</label></div>' +
                '</div>' +
                '<div class="col-12"><label class="form-label small fw-semibold" for="spFeatures">Features (comma or newline separated)</label><textarea id="spFeatures" rows="2" class="form-control form-control-sm" placeholder="PPPoE & Hotspot Billing, OLT Management, Reseller Portal"></textarea></div>' +
                '<div class="col-12 d-flex justify-content-end gap-2 mt-2"><button type="button" id="spCancelBtn" class="btn btn-sm btn-outline-secondary">Cancel</button><button type="submit" id="spSubmitBtn" class="btn btn-sm btn-success">Save Plan</button></div>' +
                '</form></div></div>' +
                '<div class="card border-0 shadow-sm"><div class="card-body p-0 table-responsive">' +
                '<table class="table table-hover align-middle mb-0 small"><thead class="table-light"><tr><th>Order</th><th>Plan Name</th><th>Customer Range</th><th>Routers</th><th>Price / Validity</th><th>Flags</th><th>Status</th><th class="text-end">Actions</th></tr></thead>' +
                '<tbody id="saasPlansBody"><tr><td colspan="8" class="text-center text-muted py-4">Loading SaaS plans…</td></tr></tbody></table></div></div></div>' +

                /* TAB 3: PENDING SIGNUP REQUESTS */
                '<div id="saasTabRequests" class="d-none">' +
                '<div class="card border-0 shadow-sm"><div class="card-body p-0 table-responsive">' +
                '<table class="table table-hover align-middle mb-0 small"><thead class="table-light"><tr><th>ISP / Workspace</th><th>Owner &amp; Contact</th><th>Requested Plan</th><th>Notes</th><th>Status</th><th>Submitted</th><th class="text-end">Actions</th></tr></thead>' +
                '<tbody id="saasRequestsBody"><tr><td colspan="7" class="text-center text-muted py-4">Loading signup requests…</td></tr></tbody></table></div></div></div>';

            const fb = document.getElementById('saasFeedback');
            const setFb = (msg, ok = true) => {
                if (!fb) return;
                fb.className = 'alert py-2 px-3 small mb-3 ' + (ok ? 'alert-success' : 'alert-danger');
                fb.textContent = msg;
            };

            function switchTab(tab) {
                activeTab = tab;
                document.querySelectorAll('#saasTabs [data-saas-tab]').forEach((b) => {
                    b.classList.toggle('active', b.dataset.saasTab === tab);
                });
                document.getElementById('saasTabTenants')?.classList.toggle('d-none', tab !== 'tenants');
                document.getElementById('saasTabPlans')?.classList.toggle('d-none', tab !== 'plans');
                document.getElementById('saasTabRequests')?.classList.toggle('d-none', tab !== 'requests');
            }
            document.querySelectorAll('#saasTabs [data-saas-tab]').forEach((b) => {
                b.addEventListener('click', () => switchTab(b.dataset.saasTab));
            });

            function populatePlanDropdown(selectedId = '') {
                const sel = document.getElementById('saasPlanSelect');
                if (!sel) return;
                sel.innerHTML = '<option value="">— Custom / Manual —</option>' + cachedPlans.map((p) => {
                    const range = p.max_customers ? (p.min_customers + '–' + p.max_customers + ' cust') : 'Custom/Unlimited';
                    return '<option value="' + p.id + '"' + (String(selectedId) === String(p.id) ? ' selected' : '') + '>' +
                        esc(p.name) + ' (' + esc(range) + ' · ৳' + Number(p.monthly_price || 0) + ' / ' + Number(p.validity_days || 30) + 'd)</option>';
                }).join('');
            }

            let saasTenantDirtyApi = null;
            let saasPlanDirtyApi = null;

            function resetTenantForm() {
                editingTenantId = null;
                document.getElementById('saasCreateForm')?.reset();
                document.getElementById('saasTenantFormTitle').textContent = 'Create & Invite New ISP Tenant';
                document.getElementById('saasSubmitCreateBtn').innerHTML = '<i class="bi bi-envelope-paper me-1"></i>Create &amp; Send Invite';
                document.getElementById('saasEmail').disabled = false;
                document.getElementById('saasValidityDays').disabled = false;
                populatePlanDropdown('');
                if (saasTenantDirtyApi) saasTenantDirtyApi.setMode('create', '<i class="bi bi-envelope-paper me-1"></i>Create &amp; Send Invite');
            }

            async function loadPlans() {
                const body = document.getElementById('saasPlansBody');
                try {
                    const r = await jsonFetch('/api/saas/plans');
                    cachedPlans = Array.isArray(r.plans) ? r.plans : [];
                    populatePlanDropdown(document.getElementById('saasPlanSelect')?.value || '');
                    if (!cachedPlans.length) {
                        body.innerHTML = '<tr><td colspan="8" class="text-center text-muted py-4">No SaaS plans configured yet.</td></tr>';
                        return;
                    }
                    body.innerHTML = cachedPlans.map((p) => {
                        const range = p.max_customers ? (p.min_customers + ' – ' + p.max_customers) : (p.min_customers + '+ (Custom)');
                        const flags = [
                            p.is_trial ? '<span class="badge text-bg-info">Trial</span>' : '',
                            p.is_custom ? '<span class="badge text-bg-secondary">Custom</span>' : ''
                        ].filter(Boolean).join(' ') || '<span class="text-muted">Standard</span>';
                        return '<tr>' +
                            '<td class="font-monospace">' + Number(p.sort_order || 0) + '</td>' +
                            '<td><div class="fw-semibold">' + esc(p.name) + '</div><div class="text-muted">' + esc(p.name_bn || '') + ' <span class="font-monospace">(' + esc(p.slug) + ')</span></div></td>' +
                            '<td>' + esc(range) + '</td>' +
                            '<td>' + Number(p.max_routers || 5) + '</td>' +
                            '<td><strong>৳' + Number(p.monthly_price || 0).toLocaleString('en-BD') + '</strong> / ' + Number(p.validity_days || 30) + 'd</td>' +
                            '<td>' + flags + '</td>' +
                            '<td><span class="badge ' + (p.is_active ? 'text-bg-success' : 'text-bg-secondary') + '">' + (p.is_active ? 'Active' : 'Disabled') + '</span></td>' +
                            '<td class="text-end"><div class="btn-group btn-group-sm">' +
                            '<button type="button" class="btn btn-outline-primary sp-edit-btn" data-id="' + p.id + '">Edit</button>' +
                            '<button type="button" class="btn btn-outline-danger sp-del-btn" data-id="' + p.id + '">Delete</button>' +
                            '</div></td></tr>';
                    }).join('');
                } catch (err) {
                    if (body) body.innerHTML = '<tr><td colspan="8" class="text-center text-danger py-4">' + esc(err.message || 'Unable to load plans.') + '</td></tr>';
                }
            }

            async function loadSignupRequests() {
                const body = document.getElementById('saasRequestsBody');
                const badge = document.getElementById('saasPendingReqBadge');
                try {
                    const r = await jsonFetch('/api/saas/signup-requests');
                    cachedRequests = Array.isArray(r.requests) ? r.requests : [];
                    const pendingCount = cachedRequests.filter((x) => x.status === 'pending').length;
                    if (badge) {
                        badge.textContent = String(pendingCount);
                        badge.classList.toggle('d-none', pendingCount === 0);
                    }
                    if (!cachedRequests.length) {
                        body.innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4">No ISP signup requests yet.</td></tr>';
                        return;
                    }
                    body.innerHTML = cachedRequests.map((rq) => {
                        const badgeCls = rq.status === 'approved' ? 'text-bg-success' : rq.status === 'rejected' ? 'text-bg-danger' : 'text-bg-warning';
                        const actions = rq.status === 'pending'
                            ? '<div class="btn-group btn-group-sm"><button type="button" class="btn btn-success sr-approve-btn" data-id="' + rq.id + '"><i class="bi bi-check2-circle me-1"></i>Approve &amp; Send Invite</button><button type="button" class="btn btn-outline-danger sr-reject-btn" data-id="' + rq.id + '">Reject</button></div>'
                            : '<span class="text-muted small">' + esc(rq.status) + '</span>';
                        return '<tr>' +
                            '<td><div class="fw-semibold">' + esc(rq.isp_name) + '</div><div class="font-monospace text-muted">' + esc(rq.desired_slug) + '</div></td>' +
                            '<td><div>' + esc(rq.owner_name) + '</div><div class="text-muted">' + esc(rq.owner_email) + (rq.owner_phone ? (' · ' + esc(rq.owner_phone)) : '') + '</div></td>' +
                            '<td><div>' + esc(rq.plan_name || 'Standard') + '</div><div class="text-muted">৳' + Number(rq.plan_monthly_price || 0).toLocaleString('en-BD') + ' · ' + Number(rq.plan_validity_days || 30) + 'd</div></td>' +
                            '<td class="text-muted">' + esc(rq.notes || '—') + '</td>' +
                            '<td><span class="badge ' + badgeCls + '">' + esc(rq.status) + '</span></td>' +
                            '<td class="text-muted">' + esc(String(rq.created_at || '').slice(0, 10)) + '</td>' +
                            '<td class="text-end">' + actions + '</td></tr>';
                    }).join('');
                } catch (err) {
                    if (body) body.innerHTML = '<tr><td colspan="7" class="text-center text-danger py-4">' + esc(err.message || 'Unable to load signup requests.') + '</td></tr>';
                }
            }

            async function loadTenants() {
                const body = document.getElementById('saasTenantsBody');
                try {
                    const r = await jsonFetch('/api/saas/tenants');
                    baseDomain = r.baseDomain || '';
                    const sharedAppUrl = String(r.sharedAppUrl || '').trim();
                    const publicPricingLink = document.getElementById('saasPublicPricingLink');
                    if (publicPricingLink && sharedAppUrl) publicPricingLink.href = sharedAppUrl;
                    cachedTenants = Array.isArray(r.tenants) ? r.tenants : [];
                    if (!cachedTenants.length) {
                        body.innerHTML = '<tr><td colspan="8" class="text-center text-muted py-4">No tenants found.</td></tr>';
                        return;
                    }
                    body.innerHTML = cachedTenants.map(t => {
                        const isRoot = Boolean(t.is_root);
                        const sharedHost = sharedAppUrl ? sharedAppUrl.replace(/^https?:\/\//i, '').replace(/\/+$/, '') : 'Shared SaaS';
                        const domainText = isRoot ? (baseDomain || 'Root Domain') : sharedHost;
                        const badgeCls = t.status === 'active' ? 'text-bg-success' : t.status === 'pending_invite' ? 'text-bg-info' : t.status === 'trial' ? 'text-bg-primary' : 'text-bg-danger';
                        const expLabel = isRoot ? '<span class="text-muted">Never (Root)</span>' : ('<div>' + esc(String(t.expires_at || '').slice(0, 10)) + '</div><div class="text-muted">' + Number(t.days_remaining || 0) + ' day(s) left</div>');
                        const actions = isRoot
                            ? '<span class="badge text-bg-light border text-muted">Root Platform</span>'
                            : '<div class="btn-group btn-group-sm">' +
                              '<button type="button" class="btn btn-outline-secondary saas-edit-btn" data-id="' + t.id + '">Edit Plan</button>' +
                              (t.status === 'pending_invite' ? '<button type="button" class="btn btn-outline-primary saas-resend-btn" data-id="' + t.id + '">Resend Invite</button>' : '') +
                              '<button type="button" class="btn btn-outline-success saas-renew-btn" data-id="' + t.id + '" data-fee="' + Number(t.monthly_fee || 0) + '">+30d Renew</button>' +
                              '<button type="button" class="btn ' + (t.status === 'suspended' ? 'btn-outline-primary' : 'btn-outline-danger') + ' saas-status-btn" data-id="' + t.id + '" data-next="' + (t.status === 'suspended' ? 'active' : 'suspended') + '">' + (t.status === 'suspended' ? 'Activate' : 'Suspend') + '</button>' +
                              '<button type="button" class="btn btn-danger saas-delete-btn" data-id="' + t.id + '" data-slug="' + esc(t.slug) + '" data-name="' + esc(t.name) + '">Delete</button>' +
                              '</div>';
                        return '<tr>' +
                            '<td><div class="fw-semibold">' + esc(t.name) + '</div><div class="text-muted font-monospace">' + esc(t.slug) + '</div></td>' +
                            '<td class="font-monospace">' + esc(domainText) + '</td>' +
                            '<td>' + esc(t.owner_email) + '</td>' +
                            '<td><div>' + esc(t.plan_name || 'Standard') + '</div><div class="text-muted">৳' + Number(t.monthly_fee || 0).toLocaleString('en-BD') + '/mo</div></td>' +
                            '<td><div>Cust: <strong>' + Number(t.customer_count || 0) + '</strong>/' + Number(t.max_customers || 0) + '</div><div>Routers: <strong>' + Number(t.router_count || 0) + '</strong>/' + Number(t.max_routers || 0) + '</div></td>' +
                            '<td>' + expLabel + '</td>' +
                            '<td><span class="badge ' + badgeCls + '">' + esc(t.status) + '</span></td>' +
                            '<td class="text-end">' + actions + '</td></tr>';
                    }).join('');
                } catch (err) {
                    if (body) body.innerHTML = '<tr><td colspan="8" class="text-center text-danger py-4">' + esc(err.message || 'Unable to load tenants.') + '</td></tr>';
                }
            }

            async function refreshAll() {
                await Promise.all([loadPlans(), loadTenants()]);
                await loadSignupRequests();
            }

            document.getElementById('saasPlanSelect')?.addEventListener('change', (e) => {
                const pid = Number(e.target.value || 0);
                const plan = cachedPlans.find((p) => Number(p.id) === pid);
                if (!plan) return;
                document.getElementById('saasPlan').value = plan.name || 'Standard';
                document.getElementById('saasFee').value = Number(plan.monthly_price || 0);
                document.getElementById('saasMaxCustomers').value = Number(plan.max_customers || 1000);
                document.getElementById('saasMaxRouters').value = Number(plan.max_routers || 5);
                if (!editingTenantId) {
                    document.getElementById('saasValidityDays').value = Number(plan.validity_days || 30);
                }
            });

            document.getElementById('saasToggleCreateBtn')?.addEventListener('click', () => {
                switchTab('tenants');
                resetTenantForm();
                document.getElementById('saasCreateCard')?.classList.toggle('d-none');
            });
            document.getElementById('saasCancelCreateBtn')?.addEventListener('click', () => {
                resetTenantForm();
                document.getElementById('saasCreateCard')?.classList.add('d-none');
            });
            document.getElementById('saasRefreshBtn')?.addEventListener('click', refreshAll);

            const saveSaasTenant = async () => {
                const selectedPlanId = document.getElementById('saasPlanSelect').value;
                const payload = {
                    plan_id: selectedPlanId ? Number(selectedPlanId) : null,
                    name: document.getElementById('saasName').value.trim(),
                    owner_email: document.getElementById('saasEmail').value.trim(),
                    plan_name: document.getElementById('saasPlan').value.trim(),
                    monthly_fee: Number(document.getElementById('saasFee').value || 0),
                    max_customers: Number(document.getElementById('saasMaxCustomers').value || 500),
                    max_routers: Number(document.getElementById('saasMaxRouters').value || 5),
                    validity_days: Number(document.getElementById('saasValidityDays').value || 30)
                };
                const isEdit = Boolean(editingTenantId);
                const url = isEdit ? ('/api/saas/tenants/' + encodeURIComponent(editingTenantId)) : '/api/saas/tenants';
                const resp = await fetch(url, {
                    method: isEdit ? 'PUT' : 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(payload)
                });
                const d = await resp.json().catch(() => ({}));
                if (!resp.ok || !d.success) throw new Error(d.message || 'Failed to save tenant.');
                resetTenantForm();
                document.getElementById('saasCreateCard')?.classList.add('d-none');
                setFb((d.message || 'Tenant saved.') + (d.inviteUrl ? (' Activation link: ' + d.inviteUrl) : ''), true);
                await loadTenants();
            };

            if (window.FazDirtySave && window.FazDirtySave.attach && document.getElementById('saasCreateForm') && document.getElementById('saasSubmitCreateBtn')) {
                saasTenantDirtyApi = window.FazDirtySave.attach({
                    container: '#saasCreateForm',
                    button: '#saasSubmitCreateBtn',
                    mode: 'create',
                    createLabel: '<i class="bi bi-envelope-paper me-1"></i>Create &amp; Send Invite',
                    onSave: async () => {
                        try {
                            await saveSaasTenant();
                        } catch (err) {
                            setFb(err.message || 'Failed to save tenant.', false);
                            throw err;
                        }
                    }
                });
            } else {
                document.getElementById('saasCreateForm')?.addEventListener('submit', async (e) => {
                    e.preventDefault();
                    const btn = document.getElementById('saasSubmitCreateBtn');
                    if (btn) btn.disabled = true;
                    try {
                        await saveSaasTenant();
                    } catch (err) {
                        setFb(err.message || 'Failed to save tenant.', false);
                    } finally {
                        if (btn) btn.disabled = false;
                    }
                });
            }

            document.getElementById('saasTenantsBody')?.addEventListener('click', async (e) => {
                const editBtn = e.target.closest('.saas-edit-btn');
                if (editBtn) {
                    const t = cachedTenants.find((x) => String(x.id) === String(editBtn.dataset.id));
                    if (!t) return;
                    editingTenantId = t.id;
                    const matchedPlan = cachedPlans.find((p) => Number(p.id) === Number(t.plan_id));
                    const hydratedValidityDays = Number(t.validity_days ?? t.days_remaining ?? matchedPlan?.validity_days ?? 30);
                    document.getElementById('saasTenantFormTitle').textContent = 'Edit / Upgrade Tenant: ' + t.name;
                    document.getElementById('saasSubmitCreateBtn').innerHTML = '<i class="bi bi-check2 me-1"></i>Save Tenant Changes';
                    document.getElementById('saasName').value = t.name || '';
                    document.getElementById('saasEmail').value = t.owner_email || '';
                    document.getElementById('saasEmail').disabled = true;
                    document.getElementById('saasPlan').value = t.plan_name || 'Standard';
                    document.getElementById('saasFee').value = Number(t.monthly_fee || 0);
                    document.getElementById('saasMaxCustomers').value = Number(t.max_customers || 500);
                    document.getElementById('saasMaxRouters').value = Number(t.max_routers || 5);
                    document.getElementById('saasValidityDays').value = Number.isFinite(hydratedValidityDays) && hydratedValidityDays > 0 ? hydratedValidityDays : 30;
                    document.getElementById('saasValidityDays').disabled = true;
                    populatePlanDropdown(t.plan_id || '');
                    document.getElementById('saasCreateCard')?.classList.remove('d-none');
                    if (saasTenantDirtyApi) {
                        saasTenantDirtyApi.setMode('edit');
                        saasTenantDirtyApi.refreshBaseline();
                    }
                    return;
                }
                const resendBtn = e.target.closest('.saas-resend-btn');
                if (resendBtn) {
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/tenants/' + encodeURIComponent(resendBtn.dataset.id) + '/resend-invite', { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' } });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Resend failed.');
                            setFb((d.message || 'Invitation resent.') + (d.inviteUrl ? (' Link: ' + d.inviteUrl) : ''), true);
                        } catch (err) { setFb(err.message || 'Resend failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(resendBtn, run, { busyLabel: 'Sending…' });
                    else await run();
                    return;
                }
                const renewBtn = e.target.closest('.saas-renew-btn');
                if (renewBtn) {
                    if (!window.confirm('Extend this tenant subscription by +30 days?')) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/tenants/' + encodeURIComponent(renewBtn.dataset.id) + '/renew', {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({ days: 30, amount: Number(renewBtn.dataset.fee || 0), note: '30-day renewal' })
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Renewal failed.');
                            setFb(d.message || 'Tenant renewed by +30 days.', true);
                            await loadTenants();
                        } catch (err) { setFb(err.message || 'Renewal failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(renewBtn, run, { busyLabel: 'Renewing…' });
                    else await run();
                    return;
                }
                const statusBtn = e.target.closest('.saas-status-btn');
                if (statusBtn) {
                    const nextStatus = statusBtn.dataset.next;
                    if (!window.confirm('Set tenant status to "' + nextStatus + '"?')) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/tenants/' + encodeURIComponent(statusBtn.dataset.id) + '/status', {
                                method: 'PATCH',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({ status: nextStatus })
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Status update failed.');
                            setFb(d.message || 'Status updated.', true);
                            await loadTenants();
                        } catch (err) { setFb(err.message || 'Status update failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(statusBtn, run, { busyLabel: 'Updating…' });
                    else await run();
                    return;
                }
                const deleteBtn = e.target.closest('.saas-delete-btn');
                if (deleteBtn) {
                    const slug = deleteBtn.dataset.slug || '';
                    const typed = window.prompt('PERMANENTLY delete tenant "' + (deleteBtn.dataset.name || slug) + '" (' + slug + ')?\n\nThis deletes the subdomain, all tenant users, customers and ALL tenant data. This cannot be undone.\n\nType the tenant slug "' + slug + '" to confirm:');
                    if (typed === null) return;
                    if (typed.trim().toLowerCase() !== slug.toLowerCase()) { setFb('Slug did not match. Tenant was not deleted.', false); return; }
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/tenants/' + encodeURIComponent(deleteBtn.dataset.id), {
                                method: 'DELETE',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({ confirmSlug: typed.trim() })
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Tenant delete failed.');
                            setFb(d.message || 'Tenant deleted.', true);
                            await loadTenants();
                        } catch (err) { setFb(err.message || 'Tenant delete failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(deleteBtn, run, { busyLabel: 'Deleting…' });
                    else await run();
                }
            });

            /* SaaS Plans CRUD handlers */
            document.getElementById('saasNewPlanBtn')?.addEventListener('click', () => {
                editingPlanId = null;
                document.getElementById('saasPlanForm')?.reset();
                document.getElementById('spIsActive').checked = true;
                document.getElementById('saasPlanFormTitle').textContent = 'Create SaaS Plan';
                document.getElementById('saasPlanFormCard')?.classList.toggle('d-none');
                if (saasPlanDirtyApi) saasPlanDirtyApi.setMode('create');
            });
            document.getElementById('spCancelBtn')?.addEventListener('click', () => {
                editingPlanId = null;
                document.getElementById('saasPlanFormCard')?.classList.add('d-none');
                if (saasPlanDirtyApi) saasPlanDirtyApi.setMode('create');
            });
            const saveSaasPlan = async () => {
                const payload = {
                    name: document.getElementById('spName').value.trim(),
                    name_bn: document.getElementById('spNameBn').value.trim(),
                    slug: document.getElementById('spSlug').value.trim(),
                    monthly_price: Number(document.getElementById('spPrice').value || 0),
                    validity_days: Number(document.getElementById('spValidity').value || 30),
                    min_customers: Number(document.getElementById('spMinCust').value || 0),
                    max_customers: document.getElementById('spMaxCust').value === '' ? null : Number(document.getElementById('spMaxCust').value),
                    max_routers: Number(document.getElementById('spMaxRouters').value || 5),
                    sort_order: Number(document.getElementById('spSort').value || 0),
                    is_custom: document.getElementById('spIsCustom').checked,
                    is_active: document.getElementById('spIsActive').checked,
                    features_json: document.getElementById('spFeatures').value
                };
                const isEdit = Boolean(editingPlanId);
                const resp = await fetch(isEdit ? ('/api/saas/plans/' + encodeURIComponent(editingPlanId)) : '/api/saas/plans', {
                    method: isEdit ? 'PUT' : 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(payload)
                });
                const d = await resp.json().catch(() => ({}));
                if (!resp.ok || !d.success) throw new Error(d.message || 'Could not save SaaS plan.');
                editingPlanId = null;
                document.getElementById('saasPlanForm')?.reset();
                document.getElementById('saasPlanFormCard')?.classList.add('d-none');
                if (saasPlanDirtyApi) saasPlanDirtyApi.setMode('create');
                setFb(d.message || 'SaaS plan saved.', true);
                await loadPlans();
            };
            if (window.FazDirtySave && window.FazDirtySave.attach && document.getElementById('saasPlanForm') && document.getElementById('spSubmitBtn')) {
                saasPlanDirtyApi = window.FazDirtySave.attach({
                    container: '#saasPlanForm',
                    button: '#spSubmitBtn',
                    mode: 'create',
                    onSave: async () => {
                        try {
                            await saveSaasPlan();
                        } catch (err) {
                            setFb(err.message || 'Could not save SaaS plan.', false);
                            throw err;
                        }
                    }
                });
            } else {
                document.getElementById('saasPlanForm')?.addEventListener('submit', async (e) => {
                    e.preventDefault();
                    const btn = document.getElementById('spSubmitBtn');
                    if (btn) btn.disabled = true;
                    try {
                        await saveSaasPlan();
                    } catch (err) {
                        setFb(err.message || 'Could not save SaaS plan.', false);
                    } finally {
                        if (btn) btn.disabled = false;
                    }
                });
            }
            document.getElementById('saasPlansBody')?.addEventListener('click', async (e) => {
                const editBtn = e.target.closest('.sp-edit-btn');
                if (editBtn) {
                    const p = cachedPlans.find((x) => String(x.id) === String(editBtn.dataset.id));
                    if (!p) return;
                    editingPlanId = p.id;
                    document.getElementById('saasPlanFormTitle').textContent = 'Edit SaaS Plan: ' + p.name;
                    document.getElementById('spName').value = p.name || '';
                    document.getElementById('spNameBn').value = p.name_bn || '';
                    document.getElementById('spSlug').value = p.slug || '';
                    document.getElementById('spPrice').value = Number(p.monthly_price || 0);
                    document.getElementById('spValidity').value = Number(p.validity_days || 30);
                    document.getElementById('spMinCust').value = Number(p.min_customers || 0);
                    document.getElementById('spMaxCust').value = p.max_customers == null ? '' : Number(p.max_customers);
                    document.getElementById('spMaxRouters').value = Number(p.max_routers || 5);
                    document.getElementById('spSort').value = Number(p.sort_order || 0);
                    document.getElementById('spIsCustom').checked = Boolean(p.is_custom);
                    document.getElementById('spIsActive').checked = Boolean(p.is_active);
                    document.getElementById('spFeatures').value = Array.isArray(p.features_json) ? p.features_json.join('\n') : '';
                    document.getElementById('saasPlanFormCard')?.classList.remove('d-none');
                    if (saasPlanDirtyApi) {
                        saasPlanDirtyApi.setMode('edit');
                        saasPlanDirtyApi.refreshBaseline();
                    }
                    return;
                }
                const delBtn = e.target.closest('.sp-del-btn');
                if (delBtn) {
                    if (!window.confirm('Delete this SaaS plan? Existing tenants will keep their current quotas.')) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/plans/' + encodeURIComponent(delBtn.dataset.id), { method: 'DELETE', credentials: 'same-origin', headers: { Accept: 'application/json' } });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Delete failed.');
                            setFb(d.message || 'SaaS plan deleted.', true);
                            await loadPlans();
                        } catch (err) { setFb(err.message || 'Delete failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(delBtn, run, { busyLabel: 'Deleting…' });
                    else await run();
                }
            });

            /* Signup Request Approve / Reject handlers */
            document.getElementById('saasRequestsBody')?.addEventListener('click', async (e) => {
                const appBtn = e.target.closest('.sr-approve-btn');
                if (appBtn) {
                    if (!window.confirm('Approve this ISP request, create their workspace, and send the activation email?')) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/signup-requests/' + encodeURIComponent(appBtn.dataset.id) + '/approve', {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({})
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Approval failed.');
                            setFb((d.message || 'Approved!') + (d.inviteUrl ? (' Activation link: ' + d.inviteUrl) : ''), true);
                            await refreshAll();
                        } catch (err) { setFb(err.message || 'Approval failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(appBtn, run, { busyLabel: 'Approving…' });
                    else await run();
                    return;
                }
                const rejBtn = e.target.closest('.sr-reject-btn');
                if (rejBtn) {
                    const reason = window.prompt('Optional rejection note:', '');
                    if (reason === null) return;
                    const run = async () => {
                        try {
                            const r = await fetch('/api/saas/signup-requests/' + encodeURIComponent(rejBtn.dataset.id) + '/reject', {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                                body: JSON.stringify({ notes: reason })
                            });
                            const d = await r.json().catch(() => ({}));
                            if (!r.ok || !d.success) throw new Error(d.message || 'Reject failed.');
                            setFb(d.message || 'Request rejected.', true);
                            await loadSignupRequests();
                        } catch (err) { setFb(err.message || 'Reject failed.', false); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(rejBtn, run, { busyLabel: 'Rejecting…' });
                    else await run();
                }
            });

            await refreshAll();
            if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') closeSidebarMobile();
        };

