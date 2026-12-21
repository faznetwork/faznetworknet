        window.loadHRModule = async function(section = 'employees', editEmployeeId = null) {
            const valid = ['departments', 'employees', 'added'];
            section = valid.includes(String(section)) ? String(section) : 'employees';
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return false;
            if (typeof purgeStuckBackdrops === 'function') purgeStuckBackdrops();
            if (typeof trafficTimer !== 'undefined' && trafficTimer) { clearInterval(trafficTimer); trafficTimer = null; }
            let root = document.getElementById('fazDynamicModuleRoot');
            if (!root) { root = document.createElement('div'); root.id = 'fazDynamicModuleRoot'; root.className = 'admin-view'; dynamic.appendChild(root); }
            document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
            root.style.display = 'block';
            if (window.innerWidth < 768 && typeof window.closeSidebarMobile === 'function') window.closeSidebarMobile();
            const title = section === 'departments' ? 'Human Resource — Department' : section === 'added' ? 'Human Resource — Add Employee' : 'Human Resource — All Employees';
            setPageTitleSafe(title);
            root.innerHTML = '<section class="p-2 p-md-3"><div class="card border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4"><div class="d-flex flex-wrap align-items-center gap-3 mb-4"><div class="rounded-4 d-flex align-items-center justify-content-center" style="width:50px;height:50px;background:#ecfdf5;color:#065f46;font-size:23px"><i class="bi bi-person-badge"></i></div><div><div class="small text-success fw-bold text-uppercase">' + (document.body.dataset.voucherBrand || 'FAZ NETWORK') + ' · Human Resource</div><h2 class="h5 fw-bold mb-0">' + escapeHtml(title) + '</h2><div class="small text-muted">Manage HR records independently from customer billing and MikroTik accounts.</div></div></div><div id="hrModuleContent"><div class="text-center text-muted py-5"><span class="spinner-border spinner-border-sm me-2"></span>Loading HR records…</div></div></div></div></section>';
            const content = root.querySelector('#hrModuleContent');
            try {
                if (section === 'departments') {
                    const data = await window.jsonFetchStrict('/api/hr/departments');
                    const departments = Array.isArray(data.departments) ? data.departments : [];
                    content.innerHTML =
                        '<div class="card border rounded-4 mb-4"><div class="card-header bg-white fw-bold">Add / Edit Department</div><div class="card-body"><form id="hrDepartmentForm" class="row g-3"><input type="hidden" id="hrDepartmentId"><div class="col-12 col-lg-4"><label class="form-label" for="hrDepartmentName">Department name</label><input id="hrDepartmentName" class="form-control" maxlength="120" required></div><div class="col-12 col-lg-5"><label class="form-label" for="hrDepartmentDescription">Description</label><input id="hrDepartmentDescription" class="form-control" maxlength="500"></div><div class="col-12 col-sm-6 col-lg-1"><label class="form-label" for="hrDepartmentStatus">Status</label><select id="hrDepartmentStatus" class="form-select"><option value="active">Active</option><option value="inactive">Inactive</option></select></div><div class="col-12 col-sm-6 col-lg-2 d-flex align-items-end gap-2"><button id="hrDepartmentSave" class="btn btn-success flex-grow-1" type="submit">Save</button><button id="hrDepartmentCancel" class="btn btn-outline-secondary" type="button">Clear</button></div><div id="hrDepartmentResult" class="col-12 small" role="status"></div></form></div></div>' +
                        '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2"><h3 class="h6 fw-bold mb-0">Departments</h3><span class="badge text-bg-light border">' + departments.length + ' records</span></div><div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Department</th><th>Description</th><th>Status</th><th>Employees</th><th>Actions</th></tr></thead><tbody id="hrDepartmentsBody">' +
                        (departments.length ? departments.map(d => '<tr><td class="fw-semibold">' + escapeHtml(d.name) + '</td><td>' + escapeHtml(d.description || '—') + '</td><td><span class="badge ' + (d.status === 'active' ? 'text-bg-success' : 'text-bg-secondary') + '">' + escapeHtml(d.status) + '</span></td><td>' + Number(d.employee_count || 0) + '</td><td><div class="d-flex gap-1"><button type="button" class="btn btn-sm btn-outline-success" data-hr-dept-edit="' + Number(d.id) + '">Edit</button><button type="button" class="btn btn-sm btn-outline-danger" data-hr-dept-delete="' + Number(d.id) + '"' + (Number(d.employee_count || 0) ? ' disabled title="Move employees first"' : '') + '>Delete</button></div></td></tr>').join('') : '<tr><td colspan="5" class="text-center text-muted py-4">No departments yet. Add the first department above.</td></tr>') +
                        '</tbody></table></div>';
                    const form = document.getElementById('hrDepartmentForm');
                    const result = document.getElementById('hrDepartmentResult');
                    const deptSaveBtn = document.getElementById('hrDepartmentSave');
                    let deptDirtyApi = null;
                    const saveDept = async () => {
                        if (!form.reportValidity()) throw new Error('Enter department name.');
                        const id = document.getElementById('hrDepartmentId').value;
                        const payload = {name:document.getElementById('hrDepartmentName').value,description:document.getElementById('hrDepartmentDescription').value,status:document.getElementById('hrDepartmentStatus').value};
                        await window.jsonFetchStrict('/api/hr/departments' + (id ? '/' + id : ''), {method:id ? 'PUT' : 'POST',body:JSON.stringify(payload)});
                        await window.loadHRModule('departments');
                    };
                    if (window.FazDirtySave && deptSaveBtn) {
                        deptDirtyApi = window.FazDirtySave.attach({ container: form, button: deptSaveBtn, mode: 'create', createLabel: 'Save', errorElement: result, onSave: saveDept });
                    } else {
                        form.addEventListener('submit', async event => {
                            event.preventDefault();
                            deptSaveBtn.disabled = true;
                            try { await saveDept(); }
                            catch(error) { result.textContent = error.message || 'Unable to save department.'; result.className = 'col-12 small text-danger'; }
                            finally { deptSaveBtn.disabled = false; }
                        });
                    }
                    const clearForm = () => { form.reset(); document.getElementById('hrDepartmentId').value = ''; result.textContent = ''; result.className = 'col-12 small'; if (deptDirtyApi) { deptDirtyApi.setMode('create', 'Save'); deptDirtyApi.refreshBaseline(); } else deptSaveBtn.textContent = 'Save'; };
                    document.getElementById('hrDepartmentCancel').addEventListener('click', clearForm);
                    content.querySelectorAll('[data-hr-dept-edit]').forEach(button => button.addEventListener('click', () => {
                        const d = departments.find(item => Number(item.id) === Number(button.dataset.hrDeptEdit)); if (!d) return;
                        document.getElementById('hrDepartmentId').value = d.id; document.getElementById('hrDepartmentName').value = d.name || '';
                        document.getElementById('hrDepartmentDescription').value = d.description || ''; document.getElementById('hrDepartmentStatus').value = d.status || 'active';
                        if (deptDirtyApi) { deptDirtyApi.setMode('edit'); deptDirtyApi.refreshBaseline(); } else deptSaveBtn.textContent = 'Update';
                        document.getElementById('hrDepartmentName').focus();
                    }));
                    content.querySelectorAll('[data-hr-dept-delete]').forEach(button => button.addEventListener('click', () => {
                        if (!window.confirm('Delete this department?')) return;
                        const run = async () => {
                            try { await window.jsonFetchStrict('/api/hr/departments/' + button.dataset.hrDeptDelete, {method:'DELETE'}); await window.loadHRModule('departments'); }
                            catch(error) { window.alert(error.message || 'Unable to delete department.'); }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Deleting…' });
                        return run();
                    }));
                    return true;
                }

                const sort = section === 'added' ? 'added' : 'name';
                const data = await window.jsonFetchStrict('/api/hr/employees?sort=' + sort);
                const employees = Array.isArray(data.employees) ? data.employees : [];
                const departments = Array.isArray(data.departments) ? data.departments : [];
                let panelLoginByEmail = new Map(); let invitePendingByEmail = new Map();
                if (section === 'employees') {
                    const [panelUsers, panelInvites] = await Promise.all([window.jsonFetchStrict('/api/admin/users'), window.jsonFetchStrict('/api/admin/users/invitations')]);
                    (Array.isArray(panelUsers.users) ? panelUsers.users : []).forEach(u => { if (u.email) panelLoginByEmail.set(String(u.email).trim().toLowerCase(), u); });
                    (Array.isArray(panelInvites.invitations) ? panelInvites.invitations : []).filter(i => i.status === 'pending').forEach(i => { if (i.email) invitePendingByEmail.set(String(i.email).trim().toLowerCase(), i); });
                }
                const hrPanelLoginCell = (e) => {
                    const email = String(e.email || '').trim().toLowerCase();
                    if (!email) return '<span class="badge text-bg-light border">No email</span>';
                    if (panelLoginByEmail.has(email)) return '<span class="badge text-bg-success">Has Panel Login</span>';
                    if (invitePendingByEmail.has(email)) return '<span class="badge text-bg-warning">Invite Pending</span>';
                    return '<button type="button" class="btn btn-sm btn-outline-success" data-hr-invite-staff="' + escapeHtml(email) + '">Invite as Sub-Staff</button>';
                };
                const departmentOptions = '<option value="">No department</option>' + departments.map(d => '<option value="' + Number(d.id) + '">' + escapeHtml(d.name + (d.status === 'active' ? '' : ' (Inactive)')) + '</option>').join('');
                const formHtml =
                    '<div class="card border rounded-4 mb-4"><div class="card-header bg-white fw-bold">Add / Edit Employee</div><div class="card-body"><form id="hrEmployeeForm" class="row g-3"><input type="hidden" id="hrEmployeeId"><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeName">Full name</label><input id="hrEmployeeName" class="form-control" maxlength="160" required></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeCode">Employee code</label><input id="hrEmployeeCode" class="form-control" maxlength="40"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeDepartment">Department</label><select id="hrEmployeeDepartment" class="form-select">' + departmentOptions + '</select></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeDesignation">Designation</label><input id="hrEmployeeDesignation" class="form-control" maxlength="120"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeePhone">Phone</label><input id="hrEmployeePhone" class="form-control" maxlength="40" inputmode="tel"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeEmail">Email</label><input id="hrEmployeeEmail" class="form-control" maxlength="254" type="email"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeJoiningDate">Joining date</label><input id="hrEmployeeJoiningDate" class="form-control" type="date"></div><div class="col-12 col-md-6 col-xl-3"><label class="form-label" for="hrEmployeeStatus">Status</label><select id="hrEmployeeStatus" class="form-select"><option value="active">Active</option><option value="inactive">Inactive</option></select></div><div class="col-12"><label class="form-label" for="hrEmployeeNotes">Notes</label><textarea id="hrEmployeeNotes" class="form-control" rows="2" maxlength="2000"></textarea></div><div class="col-12 d-flex flex-wrap align-items-center gap-3"><div class="form-check mb-0"><input id="hrEmployeeTechnician" class="form-check-input" type="checkbox"><label class="form-check-label fw-semibold" for="hrEmployeeTechnician">Technician</label></div><div class="ms-auto d-flex gap-2"><button id="hrEmployeeSave" class="btn btn-success px-4" type="submit">Save</button><button id="hrEmployeeCancel" class="btn btn-outline-secondary" type="button">Clear</button></div></div><div id="hrEmployeeResult" class="col-12 small" role="status"></div></form></div></div>';
                const listHtml =
                    '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3"><h3 class="h6 fw-bold mb-0">' + escapeHtml(title) + ' <span class="badge text-bg-light border">' + employees.length + ' records</span></h3><button type="button" class="btn btn-success" id="hrAddEmployeeBtn">+ Add Employee</button></div>' +
                    '<div class="row g-2 mb-3"><div class="col-12 col-md-6"><input id="hrEmployeeSearch" class="form-control" placeholder="Search name, phone, code…"></div><div class="col-6 col-md-3"><select id="hrEmployeeTechFilter" class="form-select"><option value="">All</option><option value="tech">Technicians</option><option value="nontech">Non-technicians</option></select></div><div class="col-6 col-md-3"><select id="hrEmployeeStatusFilter" class="form-select"><option value="">All status</option><option value="active">Active</option><option value="inactive">Inactive</option></select></div></div>' + '<div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Employee</th><th>Department</th><th>Contact</th><th>Designation</th><th>Joining date</th><th>Status</th><th>Panel Login</th><th>Actions</th></tr></thead><tbody id="hrEmployeesBody">' +
                    (employees.length ? employees.map(e => '<tr data-hr-search="' + escapeHtml(((e.full_name||'')+' '+(e.phone||'')+' '+(e.employee_code||'')).toLowerCase()) + '" data-hr-tech="' + (e.is_technician?'tech':'nontech') + '" data-hr-status="' + escapeHtml(e.status||'') + '"><td><div class="fw-semibold">' + escapeHtml(e.full_name) + '</div><div class="small text-muted">' + escapeHtml(e.employee_code || 'No code') + '</div></td><td>' + escapeHtml(e.department_name || '—') + '</td><td>' + escapeHtml(e.phone || '—') + '<div class="small text-muted">' + escapeHtml(e.email || '') + '</div></td><td>' + escapeHtml(e.designation || '—') + (e.is_technician ? ' <span class="badge text-bg-success">Technician</span>' : '') + '</td><td class="text-nowrap">' + escapeHtml(e.joining_date ? String(e.joining_date).slice(0,10) : '—') + '</td><td><span class="badge ' + (e.status === 'active' ? 'text-bg-success' : 'text-bg-secondary') + '">' + escapeHtml(e.status) + '</span></td><td>' + hrPanelLoginCell(e) + '</td><td><div class="d-flex gap-1"><button type="button" class="btn btn-sm btn-outline-success" data-hr-employee-edit="' + Number(e.id) + '">Edit</button><button type="button" class="btn btn-sm btn-outline-danger" data-hr-employee-delete="' + Number(e.id) + '">Delete</button></div></td></tr>').join('') : '<tr><td colspan="8" class="text-center text-muted py-4">No employee records found.</td></tr>') +
                    '</tbody></table></div>';
                content.innerHTML = section === 'added' ? formHtml : listHtml;
                if (section !== 'added') {
                    document.getElementById('hrAddEmployeeBtn').addEventListener('click', () => window.loadHRModule('added'));
                    const applyFilter = () => {
                        const q = document.getElementById('hrEmployeeSearch').value.trim().toLowerCase();
                        const tech = document.getElementById('hrEmployeeTechFilter').value;
                        const st = document.getElementById('hrEmployeeStatusFilter').value;
                        content.querySelectorAll('#hrEmployeesBody tr[data-hr-search]').forEach(row => {
                            row.style.display = (!q || row.dataset.hrSearch.includes(q)) && (!tech || row.dataset.hrTech === tech) && (!st || row.dataset.hrStatus === st) ? '' : 'none';
                        });
                    };
                    ['hrEmployeeSearch','hrEmployeeTechFilter','hrEmployeeStatusFilter'].forEach(id => document.getElementById(id).addEventListener('input', applyFilter));
                    content.querySelectorAll('[data-hr-employee-edit]').forEach(button => button.addEventListener('click', () => window.loadHRModule('added', Number(button.dataset.hrEmployeeEdit))));
                    content.querySelectorAll('[data-hr-invite-staff]').forEach(button => button.addEventListener('click', () => {
                        const email = button.dataset.hrInviteStaff;
                        if (!window.confirm('Invite ' + email + ' as Sub-Staff? An invitation link will be emailed.')) return;
                        const run = async () => {
                            try { await window.jsonFetchStrict('/api/admin/users', {method:'POST',body:JSON.stringify({email, role:'staff'})}); await window.loadHRModule('employees'); }
                            catch(error) { window.alert(error.message || 'Unable to send Sub-Staff invitation.'); }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Sending…' });
                        return run();
                    }));
                    content.querySelectorAll('[data-hr-employee-delete]').forEach(button => button.addEventListener('click', () => {
                        if (!window.confirm('Delete this employee record?')) return;
                        const run = async () => {
                            try { await window.jsonFetchStrict('/api/hr/employees/' + button.dataset.hrEmployeeDelete, {method:'DELETE'}); await window.loadHRModule('employees'); }
                            catch(error) { window.alert(error.message || 'Unable to delete employee.'); }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Deleting…' });
                        return run();
                    }));
                    return true;
                }
                const form = document.getElementById('hrEmployeeForm');
                const result = document.getElementById('hrEmployeeResult');
                const empSaveBtn = document.getElementById('hrEmployeeSave');
                let empDirtyApi = null;
                const saveEmp = async () => {
                    if (!form.reportValidity()) throw new Error('Enter required employee fields.');
                    const id = document.getElementById('hrEmployeeId').value;
                    const payload = {
                        full_name:document.getElementById('hrEmployeeName').value,
                        employee_code:document.getElementById('hrEmployeeCode').value,
                        department_id:document.getElementById('hrEmployeeDepartment').value,
                        designation:document.getElementById('hrEmployeeDesignation').value,is_technician:document.getElementById('hrEmployeeTechnician').checked,
                        phone:document.getElementById('hrEmployeePhone').value,
                        email:document.getElementById('hrEmployeeEmail').value,
                        joining_date:document.getElementById('hrEmployeeJoiningDate').value,
                        status:document.getElementById('hrEmployeeStatus').value,
                        notes:document.getElementById('hrEmployeeNotes').value
                    };
                    await window.jsonFetchStrict('/api/hr/employees' + (id ? '/' + id : ''), {method:id ? 'PUT' : 'POST',body:JSON.stringify(payload)});
                    await window.loadHRModule('employees');
                };
                if (window.FazDirtySave && empSaveBtn) {
                    empDirtyApi = window.FazDirtySave.attach({ container: form, button: empSaveBtn, mode: 'create', createLabel: 'Save', errorElement: result, onSave: saveEmp });
                } else {
                    form.addEventListener('submit', async event => {
                        event.preventDefault();
                        empSaveBtn.disabled = true;
                        try { await saveEmp(); }
                        catch(error) { result.textContent = error.message || 'Unable to save employee.'; result.className = 'col-12 small text-danger'; }
                        finally { empSaveBtn.disabled = false; }
                    });
                }
                const clearForm = () => { form.reset(); document.getElementById('hrEmployeeId').value = ''; result.textContent = ''; result.className = 'col-12 small'; if (empDirtyApi) { empDirtyApi.setMode('create', 'Save'); empDirtyApi.refreshBaseline(); } else empSaveBtn.textContent = 'Save'; };
                document.getElementById('hrEmployeeCancel').addEventListener('click', clearForm);
                if (editEmployeeId) {
                    const e = employees.find(item => Number(item.id) === Number(editEmployeeId));
                    if (e) {
                    document.getElementById('hrEmployeeId').value = e.id; document.getElementById('hrEmployeeName').value = e.full_name || '';
                    document.getElementById('hrEmployeeCode').value = e.employee_code || ''; document.getElementById('hrEmployeeDepartment').value = e.department_id || '';
                    document.getElementById('hrEmployeeDesignation').value = e.designation || ''; document.getElementById('hrEmployeeTechnician').checked = Boolean(e.is_technician); document.getElementById('hrEmployeePhone').value = e.phone || '';
                    document.getElementById('hrEmployeeEmail').value = e.email || ''; document.getElementById('hrEmployeeJoiningDate').value = e.joining_date ? String(e.joining_date).slice(0,10) : '';
                    document.getElementById('hrEmployeeStatus').value = e.status || 'active'; document.getElementById('hrEmployeeNotes').value = e.notes || '';
                    if (empDirtyApi) { empDirtyApi.setMode('edit'); empDirtyApi.refreshBaseline(); } else empSaveBtn.textContent = 'Update';
                    document.getElementById('hrEmployeeName').focus();
                    }
                }
                return true;
            } catch(error) {
                content.innerHTML = '<div class="alert alert-danger mb-0" role="alert">' + escapeHtml(error.message || 'Unable to load HR records.') + '</div>';
                return false;
            }
        };


        window.loadNetworkDiagram = async function() {
            const dynamic = document.getElementById('dynamicPageContent');
            if (!dynamic) return false;
            if (typeof purgeStuckBackdrops === 'function') purgeStuckBackdrops();
            if (typeof trafficTimer !== 'undefined' && trafficTimer) { clearInterval(trafficTimer); trafficTimer = null; }
            let root = document.getElementById('fazDynamicModuleRoot');
            if (!root) { root = document.createElement('div'); root.id = 'fazDynamicModuleRoot'; root.className = 'admin-view'; dynamic.appendChild(root); }
            document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
            root.style.display = 'block';
            if (window.innerWidth < 768 && typeof window.closeSidebarMobile === 'function') window.closeSidebarMobile();
            setPageTitleSafe('Network Diagram');
            root.innerHTML = '<section class="p-2 p-md-3"><div class="card border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4"><div class="d-flex flex-wrap justify-content-between align-items-center gap-3 mb-4"><div><div class="small text-success fw-bold text-uppercase">' + (document.body.dataset.voucherBrand || 'FAZ NETWORK') + ' · Network Overview</div><h2 class="h5 fw-bold mb-1">Network Diagram</h2><p class="small text-muted mb-0">Shows recorded devices and explicit topology relationships; unknown links are not guessed.</p></div><button type="button" class="btn btn-outline-success" onclick="window.loadNetworkDiagram()"><i class="bi bi-arrow-clockwise me-2"></i>Refresh</button></div><div id="networkDiagramContent"><div class="text-center text-muted py-5"><span class="spinner-border spinner-border-sm me-2"></span>Loading network inventory…</div></div></div></div></section>';
            const content = root.querySelector('#networkDiagramContent');
            try {
                const data = await window.jsonFetch('/api/network-map/diagram');
                const devices = Array.isArray(data.devices) ? data.devices : [];
                const links = Array.isArray(data.links) ? data.links : [];
                const latest = data.latestRun || null;
                const labels = {mikrotik:'MikroTik',olt:'OLT',onu:'ONU',ont:'ONT',access_point:'Access Point',cpe:'CPE',other:'Other'};
                const icons = {mikrotik:'bi-router',olt:'bi-hdd-network',onu:'bi-hdd-stack',ont:'bi-hdd-stack',access_point:'bi-wifi',cpe:'bi-router-fill',other:'bi-diagram-3'};
                const runStatus = latest ? escapeHtml(latest.status) + ' · ' + Number(latest.discoveredCount || 0) + ' discovered' : 'No discovery runs recorded';
                const cards = devices.map(device => {
                    const kind = labels[device.deviceType] || 'Device';
                    const icon = icons[device.deviceType] || 'bi-diagram-3';
                    const ip = device.managementIp || 'No management IP';
                    const mac = device.macAddress || 'No MAC recorded';
                    const location = device.location || 'Location not recorded';
                    const lastSeen = device.lastSeenAt ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(device.lastSeenAt) : device.lastSeenAt) : 'Not observed yet';
                    return '<div class="col-12 col-md-6 col-xxl-4"><article class="card h-100 border rounded-4"><div class="card-body p-3"><div class="d-flex align-items-start gap-3"><div class="rounded-3 d-flex align-items-center justify-content-center flex-shrink-0" style="width:42px;height:42px;background:#ecfdf5;color:#065f46;font-size:20px"><i class="bi ' + icon + '"></i></div><div class="min-w-0 flex-grow-1"><div class="fw-bold text-break">' + escapeHtml(device.name) + '</div><span class="badge text-bg-light border">' + escapeHtml(kind) + '</span></div></div><dl class="row small mt-3 mb-0"><dt class="col-4 text-muted">IP</dt><dd class="col-8 text-break">' + escapeHtml(ip) + '</dd><dt class="col-4 text-muted">MAC</dt><dd class="col-8 text-break">' + escapeHtml(mac) + '</dd><dt class="col-4 text-muted">Vendor / Model</dt><dd class="col-8">' + escapeHtml([device.vendor,device.model].filter(Boolean).join(' · ') || 'Not recorded') + '</dd><dt class="col-4 text-muted">Location</dt><dd class="col-8">' + escapeHtml(location) + '</dd><dt class="col-4 text-muted">Last observed</dt><dd class="col-8">' + escapeHtml(lastSeen) + '</dd></dl></div></article></div>';
                }).join('');
                const linkRows = links.map(link => '<tr><td class="fw-semibold">' + escapeHtml(link.fromName) + ' <i class="bi bi-arrow-right mx-1 text-success"></i> ' + escapeHtml(link.toName) + '</td><td>' + escapeHtml(link.relationship) + '</td><td><span class="badge ' + (link.matchStatus === 'verified' ? 'text-bg-success' : link.matchStatus === 'disputed' ? 'text-bg-danger' : 'text-bg-secondary') + '">' + escapeHtml(link.matchStatus) + '</span></td><td class="text-nowrap">' + escapeHtml(link.lastSeenAt ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(link.lastSeenAt) : link.lastSeenAt) : '—') + '</td></tr>').join('');
                content.innerHTML =
                    '<div class="row g-3 mb-4"><div class="col-12 col-sm-4"><div class="border rounded-4 p-3 h-100"><div class="small text-muted">Devices loaded</div><div class="h3 fw-bold mb-0">' + Number(devices.length) + '</div></div></div><div class="col-12 col-sm-4"><div class="border rounded-4 p-3 h-100"><div class="small text-muted">Topology links</div><div class="h3 fw-bold mb-0">' + Number(links.length) + '</div></div></div><div class="col-12 col-sm-4"><div class="border rounded-4 p-3 h-100"><div class="small text-muted">Latest discovery</div><div class="fw-bold text-break">' + runStatus + '</div></div></div></div>' +
                    '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3"><h3 class="h6 fw-bold mb-0">Device inventory</h3><span class="small text-muted">Device details only · no credentials exposed</span></div>' +
                    (devices.length ? '<div class="row g-3 mb-4">' + cards + '</div>' : '<div class="alert alert-info">No network devices have been recorded yet. Configure a supported discovery source or add devices in MikroTik / OLT management first.</div>') +
                    '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2"><h3 class="h6 fw-bold mb-0">Recorded topology relationships</h3><span class="small text-muted">Verified and unverified links are labelled separately.</span></div>' +
                    '<div class="table-responsive border rounded-3"><table class="table table-hover align-middle mb-0"><thead class="table-light"><tr><th>Connection</th><th>Relationship</th><th>Evidence status</th><th>Last observed</th></tr></thead><tbody>' +
                    (links.length ? linkRows : '<tr><td colspan="4" class="text-center text-muted py-4">No topology relationships recorded yet. The diagram will not invent connections.</td></tr>') +
                    '</tbody></table></div>';
                return true;
            } catch (error) {
                content.innerHTML = '<div class="alert alert-danger mb-0" role="alert">' + escapeHtml(error.message || 'Unable to load network diagram.') + '</div>';
                return false;
            }
        };




        const currentAdminCanInvitePrivileged = (function(){var r=String(document.body.dataset.userRole||'');return r.toLowerCase().replace(/[\s_-]/g,'')==='superadmin'||r==='tenant_admin';})();
        let currentStaffMode = 'all';
        window.loadStaffInvitations = async function(mode = currentStaffMode) {
            const body = document.getElementById('rbacInvitationsBody');
            if (!body) return false;
            currentStaffMode = ['sub-staff','account-manage'].includes(mode) ? mode : 'all';
            window.__fazStaffMode = currentStaffMode;
            body.innerHTML = '<tr><td colspan="5" class="text-center text-muted py-3"><span class="spinner-border spinner-border-sm me-2"></span>Loading invitations…</td></tr>';
            try {
                const data = await window.jsonFetchStrict('/api/admin/users/invitations');
                let invitations = Array.isArray(data.invitations) ? data.invitations : [];
                if (currentStaffMode === 'sub-staff') invitations = invitations.filter(item => item.role === 'staff');
                body.innerHTML = invitations.length ? invitations.map(item => {
                    const created = item.created_at ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(item.created_at) : item.created_at) : '—';
                    const expires = item.expires_at ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(item.expires_at) : item.expires_at) : '—';
                    const action = item.status === 'pending' ? '<button type="button" class="btn btn-sm btn-outline-danger" data-invitation-cancel="' + Number(item.id) + '">Cancel</button>' : '<span class="badge text-bg-warning">Needs attention</span>';
                    return '<tr><td class="text-break fw-semibold">' + escapeHtml(item.email) + '</td><td>' + escapeHtml(item.role) + '</td><td class="text-nowrap">' + escapeHtml(created) + '</td><td class="text-nowrap">' + escapeHtml(expires) + '</td><td>' + action + '</td></tr>';
                }).join('') : '<tr><td colspan="5" class="text-center text-muted py-4">No pending invitations.</td></tr>';
                body.querySelectorAll('[data-invitation-cancel]').forEach(button => button.addEventListener('click', () => {
                    if (!window.confirm('Cancel this invitation? Its link will no longer work.')) return;
                    const run = async () => {
                        try { await window.jsonFetchStrict('/api/admin/users/invitations/' + button.dataset.invitationCancel, {method:'DELETE'}); await window.loadStaffInvitations(currentStaffMode); }
                        catch(error) { window.alert(error.message || 'Unable to cancel invitation.'); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Cancelling…' });
                    return run();
                }));
                return true;
            } catch(error) {
                body.innerHTML = '<tr><td colspan="5" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load invitations.') + '</td></tr>';
                return false;
            }
        };

        window.loadStaffManagement = async function(mode = 'all') {
            currentStaffMode = ['sub-staff','account-manage'].includes(mode) ? mode : 'all';
            window.__fazStaffMode = currentStaffMode;
            if (typeof window.switchView === 'function') window.switchView('staff-management');
            const title = currentStaffMode === 'sub-staff' ? 'Sub-Staff' : currentStaffMode === 'account-manage' ? 'Account Management' : 'Staff Management';
            setPageTitleSafe(title);
            const heading = document.getElementById('rbacStaffHeading');
            const createHeading = document.getElementById('rbacCreateAccountHeading');
            const accountsHeading = document.getElementById('rbacAccountsHeading');
            const invitesHeading = document.getElementById('rbacInvitationsHeading');
            if (heading) heading.textContent = title;
            if (createHeading) createHeading.textContent = currentStaffMode === 'sub-staff' ? 'Create Sub-Staff Account' : currentStaffMode === 'account-manage' ? 'Create Account' : 'Create Admin / Staff Account';
            if (accountsHeading) accountsHeading.textContent = currentStaffMode === 'sub-staff' ? 'Sub-Staff Accounts' : currentStaffMode === 'account-manage' ? 'Managed Accounts' : 'Accounts';
            const inviteFocusLabel = document.getElementById('rbacInviteFocusLabel'); if (inviteFocusLabel) inviteFocusLabel.textContent = currentStaffMode === 'sub-staff' ? 'Invite / Create Sub-Staff' : 'Invite / Create Account';
            if (invitesHeading) invitesHeading.textContent = currentStaffMode === 'sub-staff' ? 'Sub-Staff Invitations' : currentStaffMode === 'account-manage' ? 'Account Invitations' : 'Pending Invitations';
            const roleSelect = document.getElementById('rbacRole');
            if (roleSelect) {
                Array.from(roleSelect.options).forEach(option => {
                    const hidden = option.value !== 'staff' && (!currentAdminCanInvitePrivileged || currentStaffMode === 'sub-staff');
                    option.hidden = hidden; option.disabled = hidden;
                });
                if (!currentAdminCanInvitePrivileged || currentStaffMode === 'sub-staff') roleSelect.value = 'staff';
                roleSelect.disabled = !currentAdminCanInvitePrivileged || currentStaffMode === 'sub-staff';
            }
            const usersBody = document.getElementById('rbacUsersBody');
            if (!usersBody) return false;
            usersBody.innerHTML = '<tr><td colspan="7" class="text-center text-muted py-4"><span class="spinner-border spinner-border-sm me-2"></span>Loading accounts…</td></tr>';
            try {
                const data = await window.jsonFetchStrict('/api/admin/users');
                let users = Array.isArray(data.users) ? data.users : [];
                if (currentStaffMode === 'sub-staff') users = users.filter(user => user.role === 'staff');
                usersBody.innerHTML = users.length ? users.map(user => {
                    const created = user.created_at ? (typeof FazDate !== 'undefined' ? FazDate.formatDateTime(user.created_at) : user.created_at) : '—';
                    const firstLogin = user.is_first_login ? '<span class="badge text-bg-warning">Pending verification</span>' : '<span class="badge text-bg-success">Complete</span>';
                    const status = user.status === 'disabled' ? '<span class="badge text-bg-secondary">Disabled</span>' : '<span class="badge text-bg-success">Active</span>';
                    const nextStatus = user.status === 'disabled' ? 'active' : 'disabled';
                    const statusLabel = user.status === 'disabled' ? 'Activate' : 'Disable';
                    const resend = user.is_first_login ? '<button type="button" class="btn btn-sm btn-outline-primary" data-user-resend="' + Number(user.id) + '">Resend invite</button>' : '';
                    return '<tr><td class="fw-semibold">' + escapeHtml(user.username) + '</td><td class="text-break">' + escapeHtml(user.email) + '</td><td><span class="badge text-bg-light border">' + escapeHtml(user.role) + '</span></td><td>' + firstLogin + '</td><td>' + status + '</td><td class="text-nowrap">' + escapeHtml(created) + '</td><td><div class="d-flex flex-wrap gap-1">' + resend + '<button type="button" class="btn btn-sm btn-outline-success" data-user-status="' + Number(user.id) + '" data-next-status="' + nextStatus + '">' + statusLabel + '</button><button type="button" class="btn btn-sm btn-outline-danger" data-user-delete="' + Number(user.id) + '">Delete</button></div></td></tr>';
                }).join('') : '<tr><td colspan="7" class="text-center text-muted py-4">No accounts found for this view.</td></tr>';
                usersBody.querySelectorAll('[data-user-status]').forEach(button => button.addEventListener('click', () => {
                    const run = async () => {
                        try { await window.jsonFetchStrict('/api/admin/users/' + button.dataset.userStatus + '/status', {method:'PATCH',body:JSON.stringify({status:button.dataset.nextStatus})}); await window.loadStaffManagement(currentStaffMode); }
                        catch(error) { window.alert(error.message || 'Unable to update account status.'); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Updating…' });
                    return run();
                }));
                usersBody.querySelectorAll('[data-user-delete]').forEach(button => button.addEventListener('click', () => {
                    if (!window.confirm('Delete this account? This action cannot be undone.')) return;
                    const run = async () => {
                        try { await window.jsonFetchStrict('/api/admin/users/' + button.dataset.userDelete, {method:'DELETE'}); await window.loadStaffManagement(currentStaffMode); }
                        catch(error) { window.alert(error.message || 'Unable to delete account.'); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Deleting…' });
                    return run();
                }));
                usersBody.querySelectorAll('[data-user-resend]').forEach(button => button.addEventListener('click', () => {
                    const run = async () => {
                        try { await window.jsonFetchStrict('/api/admin/users/' + button.dataset.userResend + '/resend-invitation', {method:'POST',body:JSON.stringify({})}); window.alert('Invitation resent.'); await window.loadStaffInvitations(currentStaffMode); }
                        catch(error) { window.alert(error.message || 'Unable to resend invitation.'); }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Sending…' });
                    return run();
                }));
                await window.loadStaffInvitations(currentStaffMode);
                const form = document.getElementById('rbacCreateUserForm');
                if (form && !form.dataset.rbacSubmitBound) {
                    form.dataset.rbacSubmitBound = '1';
                    form.addEventListener('submit', event => {
                        event.preventDefault();
                        const result = document.getElementById('rbacCreateUserResult');
                        const button = document.getElementById('rbacCreateUserBtn');
                        const usernameInput = document.getElementById('rbacUsername');
                        const payload = {
                            ...(usernameInput && usernameInput.value ? { username: usernameInput.value } : {}),
                            email:document.getElementById('rbacEmail')?.value || '',
                            role:currentStaffMode === 'sub-staff' || !currentAdminCanInvitePrivileged ? 'staff' : (document.getElementById('rbacRole')?.value || 'staff')
                        };
                        const run = async () => {
                            if (result) { result.className = 'small'; result.textContent = ''; }
                            try {
                                await window.jsonFetchStrict('/api/admin/users', {method:'POST',body:JSON.stringify(payload)});
                                if (result) { result.className = 'small text-success'; result.textContent = 'Invitation sent successfully. The account activates after email verification.'; }
                                form.reset();
                                if (roleSelect) roleSelect.value = 'staff';
                                await window.loadStaffManagement(currentStaffMode);
                            } catch(error) {
                                if (result) { result.className = 'small text-danger'; result.textContent = error.message || 'Unable to send invitation.'; }
                            }
                        };
                        if (window.FazDirtySave && window.FazDirtySave.runAction && button) return window.FazDirtySave.runAction(button, run, { busyLabel: 'Sending…' });
                        return run();
                    });
                }
                return true;
            } catch(error) {
                usersBody.innerHTML = '<tr><td colspan="7" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load accounts.') + '</td></tr>';
                await window.loadStaffInvitations(currentStaffMode);
                return false;
            }
        };


