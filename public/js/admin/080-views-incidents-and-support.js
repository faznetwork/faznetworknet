        function switchView(viewName, channel = '') {
            purgeStuckBackdrops();
            currentCustomerTitleKey = '';
            currentPaymentTitleKey = '';
            const target = viewName === 'dashboard' ? 'view-main-dashboard' :
                (viewName === 'hotspot-dashboard' ? 'view-hotspot-dashboard' :
                (document.getElementById('view-' + viewName) ? 'view-' + viewName : 'view-main-dashboard'));
            document.querySelectorAll('.admin-view').forEach(view => {
                view.classList.add('hidden');
                view.style.display = 'none';
            });
            if (typeof window.switchDashboardView === 'function') {
                window.switchDashboardView(target);
            }
            if (target === 'view-main-dashboard') {
                document.documentElement.classList.remove('admin-route-initial');
            }
            const targetElement = document.getElementById(target);
            if (targetElement) {
                targetElement.classList.remove('hidden');
                targetElement.style.display = 'block';
            }
            document.querySelectorAll('.sidebar-menu [data-view-target]').forEach(link => {
                link.classList.toggle('active', link.dataset.viewTarget === target);
            });

            const titleKey = target === 'view-main-dashboard' ? 'dashboard' :
                (target === 'view-hotspot-dashboard' ? 'hotspot-dashboard' : target.replace(/^view-/, ''));
            setPageTitleSafe(viewTitles[titleKey] || 'Dashboard');
            currentPaymentChannel = channel || '';
            if (target === 'view-main-dashboard') {
                void refreshDashboard();

            } else {
                if (trafficTimer) {
                    clearInterval(trafficTimer);
                    trafficTimer = null;
                }
                if (target === 'view-general-settings') {
                    loadGeneralSettings();
                }
            }
            if (window.innerWidth < 768) closeSidebarMobile();
        }

        window.switchView = switchView;

        function incidentDuration(incident) {
            const start = new Date(incident.detected_at).getTime();
            const end = incident.status === 'resolved' ? new Date(incident.resolved_at).getTime() : Date.now();
            if (!incident.detected_at || (incident.status === 'resolved' && !incident.resolved_at) ||
                !Number.isFinite(start) || !Number.isFinite(end) || end < start) return 'Unavailable';
            const minutes = Math.floor((end - start) / 60000);
            const days = Math.floor(minutes / 1440);
            const hours = Math.floor(minutes % 1440 / 60);
            return (days ? days + 'd ' : '') + (hours ? hours + 'h ' : '') + (minutes % 60) + 'm';
        }
        function renderNetworkIncident(incident) {
            const esc = escapeHtml;
            const active = incident.status === 'active';
            const date = value => value ? esc(typeof FazDate !== 'undefined' ? FazDate.formatDateTime(value) : new Date(value).toLocaleString()) : '—';
            const tickets = incident.linked_tickets || [];
            const ticketRows = tickets.map(ticket =>
                '<li class="list-group-item d-flex flex-wrap align-items-center justify-content-between gap-2">' +
                '<div class="text-break"><strong>#' + esc(ticket.id) + ' · ' + esc(ticket.title) + '</strong><div class="small text-muted">' +
                esc(ticket.customer_username || 'Customer') + ' · ' + esc(ticket.priority) + ' · ' +
                esc(ticket.status === 'in_progress' ? 'In progress' : 'Open') + '</div></div>' +
                '<a class="btn btn-sm btn-outline-success" href="/admin/customers/' + encodeURIComponent(ticket.customer_id) + '">Customer 360</a></li>'
            ).join('');
            return '<article class="card card-custom h-100"><div class="card-body">' +
                '<div class="d-flex align-items-start justify-content-between gap-2 mb-3"><div class="text-break"><h3 class="h6 fw-bold mb-1">' +
                esc(incident.olt_name) + '</h3><span class="small text-muted">PON: ' +
                esc((incident.pon_ports || []).join(', ') || 'Unavailable') + ' · Splitter: ' +
                esc((incident.splitter_labels || []).join(', ') || '—') + '</span></div><span class="badge ' +
                (active ? 'text-bg-danger' : 'text-bg-success') + '">' + (active ? 'Active' : 'Resolved') + '</span></div>' +
                '<div class="row g-2 mb-3"><div class="col-6"><div class="small text-muted">Affected ONUs' +
                (active ? '' : ' at resolution') + '</div><strong>' + esc(incident.affected_onus) + '</strong></div>' +
                '<div class="col-6"><div class="small text-muted">Duration</div><strong>' + esc(incidentDuration(incident)) + '</strong></div>' +
                '<div class="col-6"><div class="small text-muted">Detected</div>' + date(incident.detected_at) + '</div>' +
                '<div class="col-6"><div class="small text-muted">Resolved</div>' + date(incident.resolved_at) + '</div></div>' +
                '<div class="d-flex justify-content-between align-items-center gap-2 mb-2"><strong>Linked open tickets (' +
                esc(incident.linked_open_ticket_count) + ')</strong><a class="small" href="/admin/support/tickets">Support Desk</a></div>' +
                (ticketRows ? '<ul class="list-group list-group-flush">' + ticketRows + '</ul>' : '<p class="small text-muted mb-0">No linked open tickets.</p>') +
                '</div></article>';
        }
        window.loadNetworkIncidents = async function() {
            const content = document.getElementById('networkIncidentsContent');
            const summary = document.getElementById('networkIncidentsSummary');
            const refresh = document.getElementById('networkIncidentsRefresh');
            if (!content || !summary) return false;
            window.switchView('network-incidents');
            restoreActiveSidebarMenu();
            if (refresh?.disabled) return true;
            if (refresh) refresh.disabled = true;
            summary.innerHTML = '';
            content.innerHTML = '<p class="text-muted" role="status">Loading incidents…</p>';
            try {
                const data = await window.jsonFetchStrict('/api/admin/security/incidents');
                const metrics = [
                    ['Active Outages', data.summary.active_outages],
                    ['Affected ONUs', data.summary.affected_onus],
                    ['Linked Open Tickets', data.summary.linked_open_tickets],
                    ['Resolved (7d)', data.summary.resolved_7d]
                ];
                summary.innerHTML = metrics.map(([label, value]) => '<div class="col"><div class="card card-custom h-100"><div class="card-body"><div class="small text-muted">' +
                    escapeHtml(label) + '</div><div class="h3 fw-bold mb-0">' + escapeHtml(value) + '</div></div></div></div>').join('');
                const group = (label, incidents, empty) => '<h3 class="h6 fw-bold mt-4 mb-3">' + label + '</h3>' +
                    (incidents.length ? '<div class="row row-cols-1 row-cols-xl-2 g-3">' + incidents.map(incident =>
                        '<div class="col">' + renderNetworkIncident(incident) + '</div>').join('') + '</div>' : '<p class="text-muted">' + empty + '</p>');
                content.innerHTML = '<p class="small text-muted">Affected ONUs are stored outage-scope counts; overlapping PON and splitter incidents may count the same ONU twice. Linked tickets reflect saved customer/ONU mappings.</p>' +
                    group('Active incidents', data.active, 'No active incidents.') +
                    group('Recently resolved', data.recent, 'No incidents resolved in the last 7 days.');
                return true;
            } catch (error) {
                content.innerHTML = '<div class="alert alert-danger" role="alert">' + escapeHtml(error.message || 'Unable to load network incidents.') + '</div>';
                return false;
            } finally {
                if (refresh) refresh.disabled = false;
            }
        };

        let currentSupportCategory = 'all';
        window.loadSupportTickets = async function(category = currentSupportCategory) {
            const validCategories = ['all', 'general', 'software', 'website', 'customer'];
            currentSupportCategory = validCategories.includes(String(category || '').toLowerCase())
                ? String(category || 'all').toLowerCase() : 'all';
            window.__fazSupportCategory = currentSupportCategory;
            const section = document.getElementById('view-support-tickets');
            const body = document.getElementById('rbacTicketsBody');
            const form = document.getElementById('rbacTicketForm');
            const createCard = document.getElementById('rbacTicketCreateCard');
            if (!section || !body) return false;
            if (typeof window.switchView === 'function') window.switchView('support-tickets');
            const titles = {all:'Support Tickets',general:'General Support Tickets',software:'Software Support Tickets',website:'Website Support Tickets',customer:'Customer Support Tickets'};
            setPageTitleSafe(titles[currentSupportCategory] || titles.all);
            const filterSelect = document.getElementById('supportTicketCategoryFilter');
            if (filterSelect) filterSelect.value = currentSupportCategory;
            const canManageTickets = ['super_admin','tenant_admin','admin'].includes(document.body.dataset.userRole || 'super_admin');
            if (createCard) createCard.classList.toggle('d-none', !canManageTickets);
            const categorySelect = document.getElementById('ticketCategory');
            if (categorySelect) {
                categorySelect.value = currentSupportCategory === 'software' || currentSupportCategory === 'website' ? currentSupportCategory : 'general';
                categorySelect.disabled = currentSupportCategory === 'software' || currentSupportCategory === 'website';
            }
            body.innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Loading tickets…</td></tr>';
            try {
                const results = await Promise.all([
                    window.jsonFetch('/api/admin/security/tickets?category=' + encodeURIComponent(currentSupportCategory)),
                    canManageTickets ? window.jsonFetch('/api/admin/security/staff').catch(() => ({staff:[]})) : Promise.resolve({staff:[]})
                ]);
                const tickets = Array.isArray(results[0].tickets) ? results[0].tickets : [];
                const staff = Array.isArray(results[1].staff) ? results[1].staff : [];
                if (categorySelect && canManageTickets) {
                    const selected = categorySelect.value || 'general';
                    categorySelect.innerHTML = '<option value="general">General</option><option value="software">Software</option><option value="website">Website</option>';
                    categorySelect.value = currentSupportCategory === 'software' || currentSupportCategory === 'website' ? currentSupportCategory : selected;
                    categorySelect.disabled = currentSupportCategory === 'software' || currentSupportCategory === 'website';
                }
                body.innerHTML = tickets.length ? tickets.map(ticket => {
                    const id = Number(ticket.id);
                    const categoryBadge = '<span class="badge text-bg-light border">' + escapeHtml(ticket.category || 'general') + '</span>';
                    const statusOptions = ['open','in_progress','resolved','closed'].map(status =>
                        '<option value="' + status + '"' + (ticket.status === status ? ' selected' : '') + '>' +
                        ({open:'Open',in_progress:'In progress',resolved:'Resolved',closed:'Closed'}[status]) + '</option>'
                    ).join('');
                    const staffOptions = '<option value="">Unassigned</option>' + staff.map(user =>
                        '<option value="' + Number(user.id) + '"' + (Number(ticket.assigned_to_user_id) === Number(user.id) ? ' selected' : '') + '>' +
                        escapeHtml(user.username) + '</option>'
                    ).join('');
                    const statusCell = canManageTickets
                        ? '<select class="form-select form-select-sm" aria-label="Ticket status" data-ticket-status="' + id + '">' + statusOptions + '</select>'
                        : '<span class="badge ' + (ticket.status === 'resolved' || ticket.status === 'closed' ? 'text-bg-success' : 'text-bg-warning') + '">' + escapeHtml(ticket.status || 'open') + '</span>';
                    const dStatus = ticket.dispatch_status || 'pending';
                    const dLabels = {pending:'Pending',assigned:'Assigned',on_the_way:'On the Way',completed:'Completed'};
                    const dispatchOptions = ['pending','assigned','on_the_way','completed'].map(s => '<option value="' + s + '"' + (dStatus === s ? ' selected' : '') + '>' + dLabels[s] + '</option>').join('');
                    const assigneeCell = canManageTickets
                        ? '<select class="form-select form-select-sm mb-1" aria-label="Assigned staff" data-ticket-assignee="' + id + '">' + staffOptions + '</select><select class="form-select form-select-sm" aria-label="Dispatch status" data-ticket-dispatch="' + id + '">' + dispatchOptions + '</select>'
                        : escapeHtml(ticket.assigned_to_username || ticket.assigned_staff_name || 'Assigned staff') + ' <span class="badge text-bg-light border">' + escapeHtml(dLabels[dStatus] || dStatus) + '</span>';
                    const noteCell = canManageTickets
                        ? '<textarea class="form-control form-control-sm mt-2" rows="2" maxlength="2000" placeholder="Admin note (shown to the customer)" aria-label="Admin note" data-ticket-note="' + id + '">' + escapeHtml(ticket.admin_note || '') + '</textarea>'
                        : (ticket.admin_note ? '<div class="small mt-1"><strong>Admin note:</strong> ' + escapeHtml(ticket.admin_note) + '</div>' : '');
                    const actionCell = canManageTickets
                        ? '<button type="button" class="btn btn-sm btn-outline-success text-nowrap" data-ticket-save="' + id + '"><i class="bi bi-check2 me-1"></i>Save</button>'
                        : '<span class="small text-muted">View only</span>';
                    return '<tr><td><strong>#' + id + ' · ' + escapeHtml(ticket.title) + '</strong><div class="small text-muted mt-1">' + escapeHtml(ticket.description || '') + '</div><div class="mt-1">' + categoryBadge + '</div>' + noteCell + '</td>' +
                        '<td>' + escapeHtml(ticket.customer_username || '—') + '</td>' +
                        '<td><span class="badge ' + (ticket.priority === 'urgent' || ticket.priority === 'high' ? 'text-bg-danger' : 'text-bg-secondary') + '">' + escapeHtml(ticket.priority || 'normal') + '</span></td>' +
                        '<td>' + statusCell + '</td><td>' + assigneeCell + '</td>' +
                        '<td class="text-nowrap">' + escapeHtml(typeof FazDate !== 'undefined' ? FazDate.formatDateTime(ticket.created_at) : ticket.created_at || '—') + '</td>' +
                        '<td>' + actionCell + '</td></tr>';
                }).join('') : '<tr><td colspan="7" class="text-center text-muted py-4">No tickets in this category.</td></tr>';
                body.querySelectorAll('[data-ticket-dispatch]').forEach(sel => {
                    sel.addEventListener('change', async () => {
                        const id = Number(sel.dataset.ticketDispatch);
                        const assignee = body.querySelector('[data-ticket-assignee="' + id + '"]')?.value || null;
                        sel.disabled = true;
                        try {
                            await window.jsonFetchStrict('/api/admin/security/tickets/' + id + '/dispatch', {
                                method: 'PATCH', body: JSON.stringify({ assignedToUserId: assignee, dispatchStatus: sel.value })
                            });
                            await window.loadSupportTickets(currentSupportCategory);
                        } catch (error) {
                            window.alert(error.message || 'Unable to update ticket dispatch.');
                            sel.disabled = false;
                        }
                    });
                });
                body.querySelectorAll('[data-ticket-save]').forEach(button => {
                    button.addEventListener('click', () => {
                        const id = Number(button.dataset.ticketSave);
                        const status = body.querySelector('[data-ticket-status="' + id + '"]')?.value || 'open';
                        const assignee = body.querySelector('[data-ticket-assignee="' + id + '"]')?.value || null;
                        const adminNote = body.querySelector('[data-ticket-note="' + id + '"]')?.value || '';
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/admin/security/tickets/' + id, {
                                    method: 'PATCH', body: JSON.stringify({status, assigned_to_user_id: assignee, admin_note: adminNote})
                                });
                                await window.loadSupportTickets(currentSupportCategory);
                            } catch (error) {
                                window.alert(error.message || 'Unable to update ticket.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Saving…' });
                        return run();
                    });
                });
                if (form && !form.dataset.supportSubmitBound) {
                    form.dataset.supportSubmitBound = '1';
                    form.addEventListener('submit', event => {
                        event.preventDefault();
                        const submit = document.getElementById('rbacTicketSubmit');
                        const result = document.getElementById('rbacTicketResult');
                        const payload = {
                            title: document.getElementById('ticketTitle')?.value || '',
                            description: document.getElementById('ticketDescription')?.value || '',
                            priority: document.getElementById('ticketPriority')?.value || 'normal',
                            customer_username: document.getElementById('ticketCustomer')?.value || '',
                            category: currentSupportCategory === 'software' || currentSupportCategory === 'website'
                                ? currentSupportCategory : (document.getElementById('ticketCategory')?.value || 'general'),
                            assigned_to_user_id: document.getElementById('ticketAssignee')?.value || null
                        };
                        const run = async () => {
                            if (result) { result.className = 'small text-muted'; result.textContent = ''; }
                            try {
                                window.assertJsonOk(await window.jsonFetch('/api/admin/security/tickets', {method:'POST',body:JSON.stringify(payload)}));
                                form.reset();
                                if (result) { result.className = 'small text-success'; result.textContent = 'Ticket created successfully.'; }
                                await window.loadSupportTickets(currentSupportCategory);
                            } catch (error) {
                                if (result) { result.className = 'small text-danger'; result.textContent = error.message || 'Unable to create ticket.'; }
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction && submit) return window.FazDirtySave.runAction(submit, run, { busyLabel: 'Saving…' });
                        return run();
                    });
                }
                return true;
            } catch (error) {
                body.innerHTML = '<tr><td colspan="7" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load support tickets.') + '</td></tr>';
                return false;
            }
        };


        // Package change requests: pending list with Approve / Reject.
        // Approve applies the requested package (profile, monthly bill and
        // MikroTik) via the shared package-change sequence; reject only
        // records the reason. Both send a WhatsApp notice (best-effort).
        let currentPackageChangeStatus = 'pending';
        window.loadPackageChangeRequests = async function(status = currentPackageChangeStatus) {
            const validStatuses = ['pending', 'approved', 'rejected', 'all'];
            currentPackageChangeStatus = validStatuses.includes(String(status || '').toLowerCase())
                ? String(status || 'pending').toLowerCase() : 'pending';
            const section = document.getElementById('view-package-change-requests');
            const body = document.getElementById('packageChangeRequestsBody');
            if (!section || !body) return false;
            if (typeof window.switchView === 'function') window.switchView('package-change-requests');
            setPageTitleSafe('Package Change Requests');
            const filterSelect = document.getElementById('packageChangeStatusFilter');
            if (filterSelect) filterSelect.value = currentPackageChangeStatus;
            body.innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Loading requests…</td></tr>';
            try {
                const data = await window.jsonFetch('/api/customers/package-change-requests?status=' + encodeURIComponent(currentPackageChangeStatus));
                const requests = Array.isArray(data.requests) ? data.requests : [];
                body.innerHTML = requests.length ? requests.map(request => {
                    const id = Number(request.id);
                    const statusBadge = '<span class="badge ' + (request.status === 'approved' ? 'text-bg-success' : request.status === 'rejected' ? 'text-bg-danger' : 'text-bg-warning') + '">' + escapeHtml(request.status || 'pending') + '</span>';
                    const actionCell = request.status === 'pending'
                        ? '<div class="d-flex flex-wrap gap-1"><button type="button" class="btn btn-sm btn-success text-nowrap" data-package-change-approve="' + id + '"><i class="bi bi-check2 me-1"></i>Approve</button><button type="button" class="btn btn-sm btn-outline-danger text-nowrap" data-package-change-reject="' + id + '"><i class="bi bi-x-lg me-1"></i>Reject</button></div>'
                        : '<span class="small text-muted">Reviewed' + (request.reviewed_by ? ' by ' + escapeHtml(request.reviewed_by) : '') + '</span>';
                    return '<tr><td><strong>' + escapeHtml(request.customer_username || '—') + '</strong><div class="small text-muted">ID ' + escapeHtml(String(request.customer_id || '—')) + '</div></td>' +
                        '<td>' + escapeHtml(request.current_plan_name || '—') + (request.current_price ? '<div class="small text-muted">' + escapeHtml('৳' + Number(request.current_price || 0).toLocaleString('en-BD', {maximumFractionDigits: 2})) + '</div>' : '') + '</td>' +
                        '<td><strong>' + escapeHtml(request.requested_plan_name || '—') + '</strong>' + (request.requested_price ? '<div class="small text-muted">' + escapeHtml('৳' + Number(request.requested_price || 0).toLocaleString('en-BD', {maximumFractionDigits: 2})) + (request.requested_rate_limit ? ' · ' + escapeHtml(request.requested_rate_limit) : '') + '</div>' : '') + '</td>' +
                        '<td class="small">' + escapeHtml(request.note || '—') + '</td>' +
                        '<td class="text-nowrap">' + escapeHtml(typeof FazDate !== 'undefined' ? FazDate.formatDateTime(request.created_at) : request.created_at || '—') + '</td>' +
                        '<td>' + statusBadge + (request.admin_note ? '<div class="small mt-1"><strong>Admin note:</strong> ' + escapeHtml(request.admin_note) + '</div>' : '') + '</td>' +
                        '<td>' + actionCell + '</td></tr>';
                }).join('') : '<tr><td colspan="7" class="text-center text-muted py-4">No package change requests with this status.</td></tr>';
                body.querySelectorAll('[data-package-change-approve]').forEach(button => {
                    button.addEventListener('click', () => {
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/customers/package-change-requests/' + Number(button.dataset.packageChangeApprove) + '/approve', {method:'POST', body: JSON.stringify({})});
                                await window.loadPackageChangeRequests(currentPackageChangeStatus);
                            } catch (error) {
                                window.alert(error.message || 'Unable to approve the request.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Approving…' });
                        return run();
                    });
                });
                body.querySelectorAll('[data-package-change-reject]').forEach(button => {
                    button.addEventListener('click', () => {
                        const reason = window.prompt('Reason for rejecting this package change request (shown to the customer):');
                        if (reason === null) return;
                        if (!String(reason).trim()) { window.alert('A reason is required to reject a request.'); return; }
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/customers/package-change-requests/' + Number(button.dataset.packageChangeReject) + '/reject', {method:'POST', body: JSON.stringify({reason})});
                                await window.loadPackageChangeRequests(currentPackageChangeStatus);
                            } catch (error) {
                                window.alert(error.message || 'Unable to reject the request.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Rejecting…' });
                        return run();
                    });
                });
                return true;
            } catch (error) {
                body.innerHTML = '<tr><td colspan="7" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load package change requests.') + '</td></tr>';
                return false;
            }
        };

        // MAC reset requests: pending list with Approve & Unlock MAC / Reject.
        // Approve runs the shared MAC-unlock sequence (clears the router
        // caller-id, then the panel MAC); reject only records the reason.
        // Both send a WhatsApp notice (best-effort).
        let currentMacResetStatus = 'pending';
        window.loadMacResetRequests = async function(status = currentMacResetStatus) {
            const validStatuses = ['pending', 'approved', 'rejected', 'all'];
            currentMacResetStatus = validStatuses.includes(String(status || '').toLowerCase())
                ? String(status || 'pending').toLowerCase() : 'pending';
            const section = document.getElementById('view-mac-reset-requests');
            const body = document.getElementById('macResetRequestsBody');
            if (!section || !body) return false;
            if (typeof window.switchView === 'function') window.switchView('mac-reset-requests');
            setPageTitleSafe('MAC Reset Requests');
            const filterSelect = document.getElementById('macResetStatusFilter');
            if (filterSelect) filterSelect.value = currentMacResetStatus;
            body.innerHTML = '<tr><td colspan="5" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Loading requests…</td></tr>';
            try {
                const data = await window.jsonFetch('/api/customers/mac-reset-requests?status=' + encodeURIComponent(currentMacResetStatus));
                const requests = Array.isArray(data.requests) ? data.requests : [];
                body.innerHTML = requests.length ? requests.map(request => {
                    const id = Number(request.id);
                    const statusBadge = '<span class="badge ' + (request.status === 'approved' ? 'text-bg-success' : request.status === 'rejected' ? 'text-bg-danger' : 'text-bg-warning') + '">' + escapeHtml(request.status || 'pending') + '</span>';
                    const actionCell = request.status === 'pending'
                        ? '<div class="d-flex flex-wrap gap-1"><button type="button" class="btn btn-sm btn-success text-nowrap" data-mac-reset-approve="' + id + '"><i class="bi bi-unlock me-1"></i>Approve &amp; Unlock MAC</button><button type="button" class="btn btn-sm btn-outline-danger text-nowrap" data-mac-reset-reject="' + id + '"><i class="bi bi-x-lg me-1"></i>Reject</button></div>'
                        : '<span class="small text-muted">Reviewed' + (request.reviewed_by ? ' by ' + escapeHtml(request.reviewed_by) : '') + '</span>';
                    return '<tr><td><strong>' + escapeHtml(request.customer_username || '—') + '</strong><div class="small text-muted">ID ' + escapeHtml(String(request.customer_id || '—')) + '</div></td>' +
                        '<td class="small">' + escapeHtml(request.note || '—') + '</td>' +
                        '<td class="text-nowrap">' + escapeHtml(typeof FazDate !== 'undefined' ? FazDate.formatDateTime(request.created_at) : request.created_at || '—') + '</td>' +
                        '<td>' + statusBadge + (request.admin_note ? '<div class="small mt-1"><strong>Admin note:</strong> ' + escapeHtml(request.admin_note) + '</div>' : '') + '</td>' +
                        '<td>' + actionCell + '</td></tr>';
                }).join('') : '<tr><td colspan="5" class="text-center text-muted py-4">No MAC reset requests with this status.</td></tr>';
                body.querySelectorAll('[data-mac-reset-approve]').forEach(button => {
                    button.addEventListener('click', () => {
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/customers/mac-reset-requests/' + Number(button.dataset.macResetApprove) + '/approve', {method:'POST', body: JSON.stringify({})});
                                await window.loadMacResetRequests(currentMacResetStatus);
                            } catch (error) {
                                window.alert(error.message || 'Unable to approve the request.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Approving…' });
                        return run();
                    });
                });
                body.querySelectorAll('[data-mac-reset-reject]').forEach(button => {
                    button.addEventListener('click', () => {
                        const reason = window.prompt('Reason for rejecting this MAC reset request (shown to the customer):');
                        if (reason === null) return;
                        if (!String(reason).trim()) { window.alert('A reason is required to reject a request.'); return; }
                        const run = async () => {
                            try {
                                await window.jsonFetchStrict('/api/customers/mac-reset-requests/' + Number(button.dataset.macResetReject) + '/reject', {method:'POST', body: JSON.stringify({reason})});
                                await window.loadMacResetRequests(currentMacResetStatus);
                            } catch (error) {
                                window.alert(error.message || 'Unable to reject the request.');
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Rejecting…' });
                        return run();
                    });
                });
                return true;
            } catch (error) {
                body.innerHTML = '<tr><td colspan="5" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load MAC reset requests.') + '</td></tr>';
                return false;
            }
        };

        window.loadConnectionRequests = async function(status = 'all') {
            const validStatuses = ['all', 'pending', 'contacted', 'installed', 'cancelled'];
            const filter = validStatuses.includes(String(status || '').toLowerCase()) ? String(status || 'all').toLowerCase() : 'all';
            const section = document.getElementById('view-connection-requests');
            const body = document.getElementById('connectionRequestsBody');
            const filterSelect = document.getElementById('connectionRequestStatusFilter');
            if (!section || !body) return false;
            if (typeof window.switchView === 'function') window.switchView('connection-requests');
            setPageTitleSafe('Connection Requests');
            if (filterSelect) {
                filterSelect.value = filter;
                if (!filterSelect.dataset.connectionRequestsBound) {
                    filterSelect.dataset.connectionRequestsBound = '1';
                    filterSelect.addEventListener('change', () => { window.loadConnectionRequests(filterSelect.value || 'all'); });
                }
            }
            body.innerHTML = '<tr><td colspan="8" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>Loading requests…</td></tr>';
            try {
                const [data, techRes] = await Promise.all([
                    window.jsonFetch('/api/admin/connection-requests?status=' + encodeURIComponent(filter)),
                    window.jsonFetch('/api/admin/security/technicians').catch(() => ({ technicians: [] }))
                ]);
                const requests = Array.isArray(data.requests) ? data.requests : [];
                const technicians = Array.isArray(techRes?.technicians) ? techRes.technicians : [];
                const statusLabels = {pending:'Pending',contacted:'Contacted',installed:'Installed',cancelled:'Cancelled'};
                const dispatchLabels = {pending:'Pending',assigned:'Assigned',on_the_way:'On the Way',completed:'Completed'};
                body.innerHTML = requests.length ? requests.map(request => {
                    const id = Number(request.id);
                    const statusOptions = ['pending','contacted','installed','cancelled'].map(s =>
                        '<option value="' + s + '"' + (request.status === s ? ' selected' : '') + '>' + statusLabels[s] + '</option>'
                    ).join('');
                    const dStatus = request.dispatch_status || 'pending';
                    const dispatchOptions = ['pending','assigned','on_the_way','completed'].map(s =>
                        '<option value="' + s + '"' + (dStatus === s ? ' selected' : '') + '>' + dispatchLabels[s] + '</option>'
                    ).join('');
                    const techOptions = '<option value="">Assign technician…</option>' + technicians.map(t => {
                        const val = t.userId ? ('u:' + t.userId + ':' + t.name) : ('n:' + t.name);
                        const sel = (request.assigned_to_user_id && String(request.assigned_to_user_id) === String(t.userId)) || (request.assigned_staff_name && request.assigned_staff_name === t.name);
                        return '<option value="' + escapeHtml(val) + '"' + (sel ? ' selected' : '') + '>' + escapeHtml(t.name + (t.phone ? ' · ' + t.phone : '')) + '</option>';
                    }).join('');
                    const badgeClass = request.status === 'installed' ? 'text-bg-success' : request.status === 'cancelled' ? 'text-bg-secondary' : request.status === 'contacted' ? 'text-bg-info' : 'text-bg-warning';
                    const dBadgeClass = dStatus === 'completed' ? 'text-bg-success' : dStatus === 'on_the_way' ? 'text-bg-primary' : dStatus === 'assigned' ? 'text-bg-info' : 'text-bg-light border text-dark';
                    return '<tr><td><strong>' + escapeHtml(request.name || '—') + '</strong><div class="small mt-1"><span class="badge ' + dBadgeClass + '">Dispatch: ' + escapeHtml(dispatchLabels[dStatus] || dStatus) + '</span>' + (request.assigned_staff_name ? ' <span class="text-muted">· ' + escapeHtml(request.assigned_staff_name) + '</span>' : '') + '</div></td>' +
                        '<td class="text-nowrap">' + escapeHtml(request.phone || '—') + '</td>' +
                        '<td>' + escapeHtml(request.address || '—') + '</td>' +
                        '<td>' + escapeHtml(request.area || '—') + ([request.union_name,request.upazila,request.district].filter(Boolean).length ? '<div class="small text-muted">' + escapeHtml([request.union_name,request.upazila,request.district].filter(Boolean).join(', ')) + '</div>' : '') + '<div class="small"><a target="_blank" rel="noopener" href="https://www.google.com/maps?q=' + ((request.latitude != null && request.longitude != null) ? (request.latitude + ',' + request.longitude) : encodeURIComponent([request.address,request.area,request.upazila,request.district].filter(Boolean).join(', '))) + '">Open in Google Maps</a></div></td>' +
                        '<td>' + escapeHtml(request.package_name || '—') + (request.package_price != null ? '<div class="small text-muted">৳' + escapeHtml(String(request.package_price)) + '</div>' : '') + '</td>' +
                        '<td><span class="badge ' + badgeClass + '">' + escapeHtml(statusLabels[request.status] || request.status || 'pending') + '</span><select class="form-select form-select-sm mt-1" aria-label="Request status" data-request-status="' + id + '">' + statusOptions + '</select></td>' +
                        '<td class="text-nowrap"><select class="form-select form-select-sm mb-1" aria-label="Technician" data-request-tech="' + id + '">' + techOptions + '</select><select class="form-select form-select-sm" aria-label="Dispatch status" data-request-dispatch="' + id + '">' + dispatchOptions + '</select></td>' +
                        '<td><button type="button" class="btn btn-sm btn-outline-success text-nowrap" data-request-view="' + id + '">View</button></td></tr>';
                }).join('') : '<tr><td colspan="8" class="text-center text-muted py-4">No connection requests in this status.</td></tr>';
                const saveDispatch = async (id, techEl, statusEl) => {
                    const rawTech = String(techEl?.value || '');
                    let assignedToUserId = null, assignedStaffName = null;
                    if (rawTech.startsWith('u:')) { const parts = rawTech.split(':'); assignedToUserId = Number(parts[1]); assignedStaffName = parts.slice(2).join(':'); }
                    else if (rawTech.startsWith('n:')) { assignedStaffName = rawTech.slice(2); }
                    const dispatchStatus = statusEl?.value || (assignedStaffName ? 'assigned' : 'pending');
                    if (techEl) techEl.disabled = true;
                    if (statusEl) statusEl.disabled = true;
                    try {
                        await window.jsonFetchStrict('/api/admin/connection-requests/' + id + '/dispatch', { method: 'PATCH', body: JSON.stringify({ assignedToUserId, assignedStaffName, dispatchStatus }) });
                        await window.loadConnectionRequests(filter);
                    } catch (err) {
                        window.alert(err.message || 'Unable to update technician dispatch.');
                        if (techEl) techEl.disabled = false;
                        if (statusEl) statusEl.disabled = false;
                    }
                };
                body.querySelectorAll('[data-request-tech]').forEach(sel => {
                    sel.addEventListener('change', () => {
                        const id = Number(sel.dataset.requestTech);
                        const statusEl = body.querySelector('[data-request-dispatch="' + id + '"]');
                        if (statusEl && statusEl.value === 'pending' && sel.value) statusEl.value = 'assigned';
                        void saveDispatch(id, sel, statusEl);
                    });
                });
                body.querySelectorAll('[data-request-dispatch]').forEach(sel => {
                    sel.addEventListener('change', () => {
                        const id = Number(sel.dataset.requestDispatch);
                        const techEl = body.querySelector('[data-request-tech="' + id + '"]');
                        void saveDispatch(id, techEl, sel);
                    });
                });
                body.querySelectorAll('[data-request-status]').forEach(select => {
                    select.addEventListener('change', async () => {
                        const id = Number(select.dataset.requestStatus);
                        const nextStatus = select.value;
                        select.disabled = true;
                        try {
                            await window.jsonFetchStrict('/api/admin/connection-requests/' + id, {method: 'PATCH', body: JSON.stringify({status: nextStatus})});
                            await window.loadConnectionRequests(filter);
                        } catch (error) {
                            window.alert(error.message || 'Unable to update request.');
                            select.disabled = false;
                        }
                    });
                });
                body.querySelectorAll('[data-request-view]').forEach(button => {
                    button.addEventListener('click', async () => {
                        const id = Number(button.dataset.requestView);
                        try {
                            const data = await window.jsonFetchStrict('/api/admin/connection-requests/' + id);
                            const request = data.request || {};
                            const card = document.getElementById('connectionRequestDetailsCard');
                            const details = document.getElementById('connectionRequestDetails');
                            if (!card || !details) return;
                            details.innerHTML = '<dl class="row mb-0">'
                                + '<dt class="col-sm-3">Name</dt><dd class="col-sm-9">' + escapeHtml(request.name || '—') + '</dd>'
                                + '<dt class="col-sm-3">Phone</dt><dd class="col-sm-9">' + escapeHtml(request.phone || '—') + '</dd>'
                                + '<dt class="col-sm-3">Address</dt><dd class="col-sm-9">' + escapeHtml(request.address || '—') + '</dd>'
                                + '<dt class="col-sm-3">Area</dt><dd class="col-sm-9">' + escapeHtml(request.area || '—') + '</dd>'
                                + '<dt class="col-sm-3">Location</dt><dd class="col-sm-9">' + escapeHtml([request.union_name,request.upazila,request.district,request.division].filter(Boolean).join(', ') || '—') + ' · <a target="_blank" rel="noopener" href="https://www.google.com/maps?q=' + ((request.latitude != null && request.longitude != null) ? (request.latitude + ',' + request.longitude) : encodeURIComponent([request.address,request.area,request.upazila,request.district].filter(Boolean).join(', '))) + '">Open in Google Maps</a></dd>'
                                + '<dt class="col-sm-3">Package</dt><dd class="col-sm-9">' + escapeHtml(request.package_name || '—') + (request.package_speed ? ' · ' + escapeHtml(request.package_speed) : '') + (request.package_price != null ? ' · ৳' + escapeHtml(String(request.package_price)) : '') + '</dd>'
                                + '<dt class="col-sm-3">Status</dt><dd class="col-sm-9">' + escapeHtml(request.status || 'pending') + '</dd>'
                                + '<dt class="col-sm-3">Submitted</dt><dd class="col-sm-9">' + escapeHtml(typeof FazDate !== 'undefined' ? FazDate.formatDateTime(request.created_at) : request.created_at || '—') + '</dd>'
                                + '<dt class="col-sm-3">Notes</dt><dd class="col-sm-9">' + escapeHtml(request.notes || '—') + '</dd></dl>'
                                + '<div class="mt-3"><label class="form-label" for="connectionRequestNotes">Notes</label><textarea id="connectionRequestNotes" class="form-control" rows="2" maxlength="2000">' + escapeHtml(request.notes || '') + '</textarea></div>'
                                + '<div class="mt-3 d-flex gap-2"><button type="button" class="btn btn-success btn-sm" id="connectionRequestSaveNotes">Save notes</button><span class="small align-self-center" id="connectionRequestNotesResult" role="status"></span></div>';
                            card.style.display = 'block';
                            document.getElementById('connectionRequestSaveNotes').addEventListener('click', (event) => {
                                const saveButton = event.currentTarget;
                                const result = document.getElementById('connectionRequestNotesResult');
                                const run = async () => {
                                    try {
                                        await window.jsonFetchStrict('/api/admin/connection-requests/' + id, {method: 'PATCH', body: JSON.stringify({notes: document.getElementById('connectionRequestNotes').value})});
                                        if (result) { result.className = 'small text-success align-self-center'; result.textContent = 'Notes saved.'; }
                                    } catch (error) {
                                        if (result) { result.className = 'small text-danger align-self-center'; result.textContent = error.message || 'Unable to save notes.'; }
                                    }
                                };
                                if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(saveButton, run, { busyLabel: 'Saving…' });
                                return run();
                            });
                            card.scrollIntoView({behavior: 'smooth', block: 'nearest'});
                        } catch (error) {
                            window.alert(error.message || 'Unable to load request details.');
                        }
                    });
                });
                return true;
            } catch (error) {
                body.innerHTML = '<tr><td colspan="8" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load connection requests.') + '</td></tr>';
                return false;
            }
        };


