        function paymentTitle(key) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            return translations[lang]?.[key] || translations.en[key] || key;
        }

        function paymentGatewayClass(channel) {
            return channel === 'bkash' ? 'gateway-bkash' : channel === 'nagad' ? 'gateway-nagad' : channel === 'rocket' ? 'gateway-rocket' : 'bg-secondary';
        }

        function paymentStatusBadge(status, t) {
            const normalized = String(status || '').toUpperCase();
            if (normalized === 'PAID' || normalized === 'PROCESSED') return '<span class="badge bg-success">' + escapeHtml(t.processed || status || '-') + '</span>';
            if (normalized === 'DUPLICATE') return '<span class="badge bg-danger">' + escapeHtml(t.duplicate || status || '-') + '</span>';
            return '<span class="badge bg-secondary">' + escapeHtml(status || '-') + '</span>';
        }

        function filterPaymentRows(query) {
            const q = String(query || '').trim().toLowerCase();
            document.querySelectorAll('#paymentLedgerBody tr[data-payment-row]').forEach(row => {
                row.style.display = row.innerText.toLowerCase().includes(q) ? '' : 'none';
            });
        }

        function renderPaymentLedger(data) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const t = translations[lang] || translations.en;
            const rows = data.transactions || [];
            const summary = data.summary || {};
            currentPaymentRows = rows;
            const content = document.getElementById('dynamicPageContent');
            if (!content) return;

            const totalReceived = Number(summary.total_received || 0);
            const totalTransactions = Number(summary.total_transactions || data.total || 0);

            content.innerHTML = `
                <section id="view-payment-ledger" class="admin-view">
                    <div class="row g-3 mb-4">
                        <div class="col-md-6"><div class="card card-custom payment-kpi h-100"><div class="card-body"><div class="text-muted small" data-key="total_received">${escapeHtml(t.total_received)}</div><div class="fs-4 fw-bold text-success mt-1">৳${totalReceived.toFixed(2)}</div></div></div></div>
                        <div class="col-md-6"><div class="card card-custom payment-kpi h-100"><div class="card-body"><div class="text-muted small" data-key="total_transactions">${escapeHtml(t.total_transactions)}</div><div class="fs-4 fw-bold mt-1">${totalTransactions}</div></div></div></div>
                    </div>
                    <div class="card card-custom">
                        <div class="card-custom-header flex-wrap">
                            <div class="d-flex align-items-center gap-2"><i class="bi bi-journal-text text-success fs-5"></i><span data-key="payment_ledger">${escapeHtml(t.payment_ledger)}</span><span class="badge bg-success">${data.total || rows.length}</span></div>
                            <div class="payment-search-wrap ms-auto mt-2 mt-md-0"><div class="input-group input-group-sm"><span class="input-group-text bg-white"><i class="bi bi-search"></i></span><input id="paymentSearch" type="search" class="form-control" placeholder="${escapeHtml(t.search_payments)}" oninput="filterPaymentRows(this.value)"></div></div>
                            <button class="btn btn-outline-success btn-sm mt-2 mt-md-0" onclick="openManualMatchModal('')"><i class="bi bi-person-check me-1"></i>${escapeHtml(t.manual_match)}</button>
                            <button class="btn btn-outline-success btn-sm mt-2 mt-md-0" onclick="refreshPaymentsSection()"><i class="bi bi-arrow-clockwise"></i></button>
                        </div>
                        <div class="card-body p-0 table-responsive">
                            <table class="table table-hover mb-0 payment-ledger-table">
                                <thead class="table-light"><tr>
                                    <th>#</th><th data-key="trx_txnid">${escapeHtml(t.trx_txnid)}</th><th data-key="gateway">${escapeHtml(t.gateway)}</th><th data-key="amount">${escapeHtml(t.amount)}</th><th data-key="sender_phone">${escapeHtml(t.sender_phone)}</th><th data-key="matched_customer">${escapeHtml(t.matched_customer)}</th><th data-key="customer_type">${escapeHtml(t.customer_type)}</th><th data-key="status_badge">${escapeHtml(t.status_badge)}</th><th data-key="date_time">${escapeHtml(t.date_time)}</th><th data-key="actions">${escapeHtml(t.actions)}</th>
                                </tr></thead>
                                <tbody id="paymentLedgerBody">${rows.length ? rows.map((tx,i)=>paymentRowHtml(tx, ((data.page||1)-1)*(data.limit||50)+i+1, t)).join('') : '<tr><td colspan="10" class="text-center py-5 text-muted" data-key="no_payments">' + escapeHtml(t.no_payments) + '</td></tr>'}</tbody>
                            </table>
                        </div>
                        <div class="card-footer bg-white d-flex justify-content-between align-items-center">
                            <button class="btn btn-sm btn-outline-success" onclick="changePaymentsPage(-1)" ${(data.page||1)<=1?'disabled':''}><i class="bi bi-chevron-left"></i> <span data-key="previous">${escapeHtml(t.previous)}</span></button>
                            <span class="small text-muted"><span data-key="page">${escapeHtml(t.page)}</span> ${data.page||1} <span data-key="of">${escapeHtml(t.of)}</span> ${data.total_pages||1}</span>
                            <button class="btn btn-sm btn-outline-success" onclick="changePaymentsPage(1)" ${(data.page||1)>=(data.total_pages||1)?'disabled':''}><span data-key="next">${escapeHtml(t.next)}</span> <i class="bi bi-chevron-right"></i></button>
                        </div>
                    </div>`;
            content.style.display = 'block';
            content.hidden = false;
            updateLanguage(lang);
        }

        function paymentCustomerTypeBadge(value, t) {
            const requestedType = String(value || '').trim().toLowerCase();
            const type = ['pppoe', 'hotspot', 'unassigned'].includes(requestedType) ? requestedType : 'unassigned';
            const labels = { pppoe: t.type_pppoe || 'PPPoE', hotspot: t.type_hotspot || 'Hotspot', unassigned: t.type_unassigned || 'Unassigned' };
            const classes = { pppoe: 'bg-primary', hotspot: 'bg-success', unassigned: 'bg-secondary' };
            return '<span class="badge ' + classes[type] + '">' + escapeHtml(labels[type]) + '</span>';
        }

        function paymentRowHtml(tx, index, t) {
            const gateway = String(tx.channel || '').toLowerCase();
            const gatewayLabel = gateway === 'bkash' ? 'bKash' : gateway === 'nagad' ? 'Nagad' : gateway === 'rocket' ? 'Rocket' : gateway || '-';
            // The ledger lists verified payments only. Manual matching is
            // claim-by-TrxID against the raw-SMS inbox, via the toolbar
            // "Manual Match" button above — not a per-row action.
            const action = '<span class="text-muted">—</span>';
            return '<tr data-payment-row>' +
                '<td>' + index + '</td>' +
                '<td><strong>' + escapeHtml(tx.trx_id || '-') + '</strong></td>' +
                '<td><span class="badge payment-gateway-badge ' + paymentGatewayClass(gateway) + '">' + escapeHtml(gatewayLabel) + '</span></td>' +
                '<td class="fw-semibold">৳' + Number(tx.amount || 0).toFixed(2) + '</td>' +
                '<td>' + escapeHtml(tx.sender_phone || '-') + '</td>' +
                '<td>' + escapeHtml(tx.matched_username || '-') + '</td>' +
                '<td>' + paymentCustomerTypeBadge(tx.customer_type, t) + '</td>' +
                '<td>' + paymentStatusBadge(tx.status, t) + '</td>' +
                '<td>' + escapeHtml(tx.created_at ? FazDate.formatDateTime(tx.created_at) : '-') + '</td>' +
                '<td><div class="payment-action-group">' + action + '</div></td>' +
                '</tr>';
        }

        async function loadPaymentsSection(gatewayType, titleKey, serviceType = '') {
            purgeStuckBackdrops();
            currentPaymentGateway = gatewayType;
            currentPaymentServiceType = ['pppoe', 'hotspot'].includes(String(serviceType || '').toLowerCase()) ? String(serviceType).toLowerCase() : '';
            currentPaymentTitleKey = titleKey;
            currentPaymentPage = 1;
            currentCustomerTitleKey = '';
            document.querySelectorAll('.admin-view').forEach(view => view.style.display = 'none');
            setPageTitleSafe(paymentTitle(titleKey));
            document.getElementById('dynamicPageContent').innerHTML = '<div class="card card-custom"><div class="card-custom-header"><i class="bi bi-hourglass-split text-success me-2"></i>Loading financial ledger...</div><div class="card-body text-center py-5"><div class="spinner-border text-success"></div></div></div>';
            await fetchPaymentsSection();
            if (window.innerWidth <= 768) document.getElementById('sidebar').classList.remove('show');
        }

        async function fetchPaymentsSection() {
            try {
                const serviceQuery = currentPaymentServiceType ? '&service_type=' + encodeURIComponent(currentPaymentServiceType) : '';
                const data = await jsonFetch('/api/payments/transactions?gateway=' + encodeURIComponent(currentPaymentGateway) + serviceQuery + '&page=' + currentPaymentPage + '&limit=50');
                renderPaymentLedger(data);
            } catch (error) {
                document.getElementById('dynamicPageContent').innerHTML = '<div class="alert alert-danger"><i class="bi bi-exclamation-triangle me-2"></i>' + escapeHtml(error.message) + '</div>';
            }
        }

        async function refreshPaymentsSection() {
            await fetchPaymentsSection();
        }

        async function changePaymentsPage(delta) {
            currentPaymentPage = Math.max(1, currentPaymentPage + delta);
            await fetchPaymentsSection();
        }

        // Use delegated clicks and data attributes rather than inline onclick strings.
        // This safely handles TrxIDs without breaking HTML attribute quoting.
        if (!window.__fazManualMatchClickBound) {
            window.__fazManualMatchClickBound = true;
            document.addEventListener('click', function(event) {
                const button = event.target.closest('[data-manual-match-trx]');
                if (!button) return;
                event.preventDefault();
                const trxId = button.getAttribute('data-manual-match-trx') || '';
                if (trxId && typeof openManualMatchModal === 'function') {
                    void openManualMatchModal(trxId);
                }
            });
        }


        async function openManualMatchModal(trxId) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const t = translations[lang] || translations.en;
            const tx = (currentPaymentRows || []).find(row => String(row.trx_id || '').trim().toLowerCase() === String(trxId || '').trim().toLowerCase()) || {};
            const senderPhone = formatBdPhoneNumber(tx.sender_phone || '');
            const txAmount = Number(tx.amount || 0);
            const defaultType = String(tx.customer_type || '').toLowerCase() === 'hotspot' ? 'hotspot' : 'pppoe';
            const modal = document.createElement('div');
            modal.className = 'modal fade';
            modal.innerHTML = `
                <div class="modal-dialog modal-dialog-centered">
                    <div class="modal-content">
                        <div class="modal-header"><h5 class="modal-title"><i class="bi bi-person-check text-success me-2"></i>${escapeHtml(t.manual_match)}</h5><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>
                        <div class="modal-body">
                            <div class="mb-3"><label class="form-label" data-key="trx_txnid">${escapeHtml(t.trx_txnid)}</label><input class="form-control" id="manualMatchTrx" value="${escapeHtml(trxId || '')}"${trxId ? ' readonly' : ''} placeholder="Enter TrxID to claim"></div>
                            <div class="mb-3">
                                <label class="form-label">Service Type</label>
                                <div class="btn-group w-100" role="group" aria-label="Manual assignment service type">
                                    <input type="radio" class="btn-check" name="manualMatchServiceType" id="manualMatchTypePppoe" value="pppoe" ${defaultType === 'pppoe' ? 'checked' : ''}>
                                    <label class="btn btn-outline-success" for="manualMatchTypePppoe">PPPoE</label>
                                    <input type="radio" class="btn-check" name="manualMatchServiceType" id="manualMatchTypeHotspot" value="hotspot" ${defaultType === 'hotspot' ? 'checked' : ''}>
                                    <label class="btn btn-outline-success" for="manualMatchTypeHotspot">Hotspot</label>
                                </div>
                            </div>
                            <div class="mb-3" id="manualMatchPppoeFields">
                                <label class="form-label" data-key="username">${escapeHtml(t.username)}</label>
                                <input class="form-control" id="manualMatchUsername" placeholder="${escapeHtml(t.enter_username)}" autocomplete="off">
                            </div>
                            <div id="manualMatchHotspotFields" class="d-none">
                                <div class="mb-3">
                                    <label class="form-label">Customer Mobile Number / Voucher Phone</label>
                                    <input class="form-control" id="manualMatchPhone" inputmode="numeric" maxlength="11" placeholder="017XXXXXXXX" value="${escapeHtml(senderPhone === '—' ? '' : senderPhone)}" autocomplete="tel">
                                    <div class="form-text">Transaction sender: ${escapeHtml(senderPhone)}. Confirm the customer's number before assigning.</div>
                                </div>
                                <div class="mb-3">
                                    <label class="form-label">Hotspot Package</label>
                                    <select class="form-select" id="manualMatchPackage"><option value="">Loading active packages…</option></select>
                                    <div class="form-text">Transaction amount: ৳${txAmount.toFixed(2)}. Matching-price packages are listed first; you may select another package, but the backend requires an exact amount match.</div>
                                </div>
                                <div class="small text-muted">Voucher will be staged for activation on the customer's first Wi-Fi login; no RouterOS changes are made by manual assignment.</div>
                            </div>
                        </div>
                        <div class="modal-footer"><button class="btn btn-light border" data-bs-dismiss="modal" data-key="cancel">${escapeHtml(t.cancel)}</button><button class="btn btn-theme" id="manualMatchSubmit" onclick="submitManualMatch()" data-key="match_payment">${escapeHtml(t.match_payment)}</button></div>
                    </div>
                </div>`;
            document.body.appendChild(modal);
            const instance = getOrCreateModal(modal);
            modal.addEventListener('hidden.bs.modal', () => modal.remove());
            const typeInputs = modal.querySelectorAll('input[name="manualMatchServiceType"]');
            const updateType = () => {
                const selected = modal.querySelector('input[name="manualMatchServiceType"]:checked')?.value || 'pppoe';
                document.getElementById('manualMatchPppoeFields').classList.toggle('d-none', selected !== 'pppoe');
                document.getElementById('manualMatchHotspotFields').classList.toggle('d-none', selected !== 'hotspot');
                if (selected === 'hotspot') void loadManualMatchHotspotPackages(txAmount);
            };
            typeInputs.forEach(input => input.addEventListener('change', updateType));
            instance.show();
            updateType();
            setTimeout(() => document.getElementById(defaultType === 'hotspot' ? 'manualMatchPhone' : 'manualMatchUsername')?.focus(), 300);
        }

        let manualMatchPackagesPromise = null;
        async function loadManualMatchHotspotPackages(transactionAmount) {
            const select = document.getElementById('manualMatchPackage');
            if (!select) return;
            select.innerHTML = '<option value="">Loading active packages…</option>';
            try {
                if (!manualMatchPackagesPromise) {
                    manualMatchPackagesPromise = jsonFetch('/api/hotspot/profiles').then(data => (data.profiles || []).filter(profile => profile && profile.name && Number(profile.price) > 0).map(profile => ({
                            id: String(profile.profile_id || profile.profileId || profile.id || profile.name),
                            name: String(profile.name),
                            price: Number(profile.price),
                            validity: String(profile.validityLabel || profile.validity || '')
                        })));
                }
                const packages = await manualMatchPackagesPromise;
                if (!document.getElementById('manualMatchPackage')) return;
                const sorted = packages.slice().sort((a, b) => {
                    const aMatch = Math.round(a.price * 100) === Math.round(Number(transactionAmount) * 100) ? 0 : 1;
                    const bMatch = Math.round(b.price * 100) === Math.round(Number(transactionAmount) * 100) ? 0 : 1;
                    return aMatch - bMatch || a.price - b.price || a.name.localeCompare(b.name);
                });
                select.innerHTML = '<option value="">Select Hotspot package</option>' + sorted.map(profile => {
                    const matches = Math.round(profile.price * 100) === Math.round(Number(transactionAmount) * 100);
                    const label = profile.name + ' — ৳' + profile.price.toFixed(2) + (profile.validity ? ' (' + profile.validity + ')' : '') + (matches ? ' ✓ amount matches' : '');
                    return '<option value="' + escapeHtml(profile.id) + '">' + escapeHtml(label) + '</option>';
                }).join('');
                const exact = sorted.find(profile => Math.round(profile.price * 100) === Math.round(Number(transactionAmount) * 100));
                if (exact) select.value = exact.id;
            } catch (error) {
                manualMatchPackagesPromise = null;
                if (document.getElementById('manualMatchPackage')) select.innerHTML = '<option value="">Could not load packages — retry by switching service type</option>';
                console.error('[Manual Match] Hotspot package load failed:', error);
            }
        }

        async function submitManualMatch() {
            const trxId = document.getElementById('manualMatchTrx')?.value.trim();
            const serviceType = document.querySelector('input[name="manualMatchServiceType"]:checked')?.value || 'pppoe';
            const payload = { trxId, service_type: serviceType };
            if (serviceType === 'hotspot') {
                payload.phone = document.getElementById('manualMatchPhone')?.value.trim();
                payload.package_id = document.getElementById('manualMatchPackage')?.value;
                if (!trxId || !payload.phone || !payload.package_id) return alert('Transaction ID, customer phone and Hotspot package are required.');
            } else {
                payload.username = document.getElementById('manualMatchUsername')?.value.trim();
                if (!trxId || !payload.username) return alert('Transaction ID and PPPoE username are required.');
            }
            const submit = document.getElementById('manualMatchSubmit');
            if (submit) { submit.disabled = true; submit.textContent = 'Matching…'; }
            try {
                const result = await jsonFetch('/api/payments/manual-match', {
                    method:'POST',
                    timeout:120000,
                    headers:{'Content-Type':'application/json'},
                    body:JSON.stringify(payload)
                });
                if (!result || result.success !== true) {
                    const reason = result?.message || result?.error || 'The server did not confirm that this payment was matched.';
                    throw new Error(reason);
                }
                const successMessage = result.message || 'Payment matched and customer renewal completed.';
                document.querySelector('.modal.show .btn-close')?.click();
                alert(successMessage);
                try {
                    await fetchPaymentsSection();
                } catch (refreshError) {
                    console.error('[Manual Match] Payment succeeded, but the transaction list refresh failed:', refreshError);
                    alert('Payment was matched successfully, but the payment list could not refresh. Please refresh the page.');
                }
            } catch (error) {
                console.error('[Manual Match] Request did not complete successfully:', error);
                alert(error?.message || 'Manual payment matching failed. Please check the transaction and try again.');
                if (submit) { submit.disabled = false; submit.textContent = tSafeManualMatchLabel(); }
            }
        }

        function tSafeManualMatchLabel() {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const t = translations[lang] || translations.en;
            return t.match_payment || 'Match Payment';
        }

        emergencyUiUnfreeze();
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', emergencyUiUnfreeze, { once: true });
        } else {
            emergencyUiUnfreeze();
        }

