        // ---- Customer contact verification: WhatsApp OTP for phone, email OTP for email ----
        // Verification is mandatory: the phone must be verified before a customer can be
        // created, and an email (when entered) must be verified too. A changed phone/email
        // needs a fresh code; an unchanged value keeps the stored stamp (legacy NULL included).
        function makeVerificationController(channel, ids) {
            const state = { verified: false, codeSent: false, token: '', target: '', original: '', originalVerified: false, cooldownUntil: 0, timer: null };
            const els = {};
            ['verifyBtn', 'badge', 'unverifiedBadge', 'box', 'codeInput', 'confirmBtn', 'resendBtn', 'status'].forEach(k => { els[k] = document.getElementById(ids[k]); });
            const input = () => document.getElementById(ids.input);
            function targetFromRaw(rawValue) {
                if (channel === 'phone') {
                    const digits = String(rawValue || '').replace(/[^0-9]/g, '');
                    if (/^8801[3-9]\d{8}$/.test(digits)) return digits;
                    if (/^01[3-9]\d{8}$/.test(digits)) return '88' + digits;
                    return '';
                }
                return String(rawValue || '').trim().toLowerCase();
            }
            function target() { return targetFromRaw(input()?.value || ''); }
            function render() {
                const t = target();
                const showVerified = (state.verified && state.target && state.target === t) || (state.original && state.original === t && state.originalVerified);
                const showCodeBox = !showVerified && state.codeSent && Boolean(state.target) && state.target === t;
                if (els.badge) els.badge.classList.toggle('d-none', !showVerified);
                if (els.unverifiedBadge) els.unverifiedBadge.classList.toggle('d-none', showVerified || (channel === 'email' && !t));
                if (els.verifyBtn) els.verifyBtn.classList.toggle('d-none', showVerified);
                if (els.box) els.box.classList.toggle('d-none', !showCodeBox);
                if (els.status && showVerified) els.status.textContent = 'Verified.';
            }
            function clear() {
                state.verified = false; state.codeSent = false; state.token = ''; state.target = '';
                if (state.timer) { clearInterval(state.timer); state.timer = null; }
                if (els.codeInput) els.codeInput.value = '';
                if (els.resendBtn) { els.resendBtn.disabled = false; els.resendBtn.textContent = 'Resend code'; }
                render();
            }
            function startCooldown(seconds) {
                state.cooldownUntil = Date.now() + seconds * 1000;
                if (state.timer) clearInterval(state.timer);
                const tick = () => {
                    const left = Math.ceil((state.cooldownUntil - Date.now()) / 1000);
                    if (left <= 0) { clearInterval(state.timer); state.timer = null; if (els.resendBtn) { els.resendBtn.disabled = false; els.resendBtn.textContent = 'Resend code'; } return; }
                    if (els.resendBtn) { els.resendBtn.disabled = true; els.resendBtn.textContent = 'Resend in ' + left + 's'; }
                };
                tick();
                state.timer = setInterval(tick, 1000);
            }
            async function send(triggerBtn) {
                const t = target();
                if (!t) {
                    if (els.box) els.box.classList.add('d-none');
                    alert(channel === 'phone' ? 'Enter a valid Bangladesh mobile number first.' : 'Enter a valid email address first.');
                    return;
                }
                const run = async () => {
                    state.verified = false; state.codeSent = false; state.token = ''; state.target = t;
                    try {
                        const res = await fetch('/api/customers/verify/send', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, credentials: 'include', body: JSON.stringify({ channel: channel === 'phone' ? 'whatsapp' : 'email', target: t }) });
                        const data = await res.json().catch(() => ({}));
                        if (!res.ok || data.success === false) throw new Error(data.message || 'Could not send the code.');
                        state.codeSent = true;
                        render();
                        if (els.status) els.status.textContent = 'Code sent. Enter the 6-digit code.';
                        startCooldown(Number(data.retryAfterSeconds) || 60);
                        els.codeInput?.focus();
                    } catch (error) {
                        state.codeSent = false;
                        render();
                        alert(error.message || 'Could not send the code.');
                    }
                };
                const btn = triggerBtn || els.verifyBtn;
                if (btn && window.FazDirtySave && window.FazDirtySave.runAction) {
                    await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Sending…', restoreDisabled: () => btn === els.resendBtn && state.cooldownUntil > Date.now() });
                } else {
                    await run();
                }
            }
            async function confirm(triggerBtn) {
                const code = String(els.codeInput?.value || '').trim();
                if (!/^\d{6}$/.test(code)) { if (els.status) els.status.textContent = 'Enter the 6-digit code.'; return; }
                const run = async () => {
                    if (els.status) els.status.textContent = 'Checking code...';
                    try {
                        const res = await fetch('/api/customers/verify/check', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' }, credentials: 'include', body: JSON.stringify({ channel: channel === 'phone' ? 'whatsapp' : 'email', target: state.target || target(), code }) });
                        const data = await res.json().catch(() => ({}));
                        if (!res.ok || data.success === false) throw new Error(data.message || 'Invalid code.');
                        state.verified = true; state.token = data.verificationToken || '';
                        render();
                    } catch (error) {
                        if (els.status) els.status.textContent = error.message || 'Invalid code.';
                    }
                };
                const btn = triggerBtn || els.confirmBtn;
                if (btn && window.FazDirtySave && window.FazDirtySave.runAction) {
                    await window.FazDirtySave.runAction(btn, run, { busyLabel: 'Verifying…' });
                } else {
                    await run();
                }
            }
            function isVerified() {
                const t = target();
                if (state.verified && state.target && state.target === t) return true;
                if (state.original && state.original === t) return true;
                return false;
            }
            function setOriginal(rawValue, verifiedAt) {
                state.original = targetFromRaw(rawValue);
                state.originalVerified = Boolean(verifiedAt);
                state.verified = false; state.token = ''; state.target = '';
                render();
            }
            function reset() { state.original = ''; state.originalVerified = false; clear(); }
            els.verifyBtn?.addEventListener('click', function () { void send(this); });
            els.confirmBtn?.addEventListener('click', function () { void confirm(this); });
            els.resendBtn?.addEventListener('click', function () { void send(this); });
            input()?.addEventListener('input', () => {
                const t = target();
                if (state.verified && state.target === t) return;
                if (state.original && state.original === t) { state.verified = false; state.target = ''; render(); return; }
                if (state.verified) clear(); else render();
            });
            return { state, isVerified, setOriginal, reset, render };
        }
        const phoneVerification = makeVerificationController('phone', { input: 'phoneNumber', verifyBtn: 'phoneVerifyBtn', badge: 'phoneVerifiedBadge', unverifiedBadge: 'phoneUnverifiedBadge', box: 'phoneVerifyBox', codeInput: 'phoneVerifyCode', confirmBtn: 'phoneVerifyConfirmBtn', resendBtn: 'phoneVerifyResendBtn', status: 'phoneVerifyStatus' });
        const emailVerification = makeVerificationController('email', { input: 'customerEmail', verifyBtn: 'emailVerifyBtn', badge: 'emailVerifiedBadge', unverifiedBadge: 'emailUnverifiedBadge', box: 'emailVerifyBox', codeInput: 'emailVerifyCode', confirmBtn: 'emailVerifyConfirmBtn', resendBtn: 'emailVerifyResendBtn', status: 'emailVerifyStatus' });
        const hubPhoneVerification = makeVerificationController('phone', { input: 'cpPhone', verifyBtn: 'cpPhoneVerifyBtn', badge: 'cpPhoneVerifiedBadge', box: 'cpPhoneVerifyBox', codeInput: 'cpPhoneVerifyCode', confirmBtn: 'cpPhoneVerifyConfirmBtn', resendBtn: 'cpPhoneVerifyResendBtn', status: 'cpPhoneVerifyStatus' });
        const hubEmailVerification = makeVerificationController('email', { input: 'cpEmail', verifyBtn: 'cpEmailVerifyBtn', badge: 'cpEmailVerifiedBadge', box: 'cpEmailVerifyBox', codeInput: 'cpEmailVerifyCode', confirmBtn: 'cpEmailVerifyConfirmBtn', resendBtn: 'cpEmailVerifyResendBtn', status: 'cpEmailVerifyStatus' });
        if (window.FazDirtySave && window.FazDirtySave.attach && document.getElementById('addCustomerForm') && document.getElementById('saveCustomerBtn')) {
            window.__customerFormDirtyApi = window.FazDirtySave.attach({
                container: '#addCustomerForm',
                button: '#saveCustomerBtn',
                mode: 'create',
                excludeIds: ['customerPopSearch', 'phoneVerifyCode', 'emailVerifyCode'],
                createLabel: '<i class="bi bi-person-plus-fill me-1"></i><span>Save &amp; Provision Customer</span>',
                onSave: () => handleCustomerSubmit(null, { managedByDirtySave: true })
            });
        } else {
            document.getElementById('addCustomerForm')?.addEventListener('submit', handleCustomerSubmit);
        }
        // ---- Duplicate phone check (real-time + submit block) ----
        // The backend enforces the same check; this is the live warning.
        const duplicatePhoneState = { exists: false, message: '', customer: null, timer: null, lastChecked: '' };
        function clearDuplicatePhoneError() {
            duplicatePhoneState.exists = false; duplicatePhoneState.message = ''; duplicatePhoneState.customer = null; duplicatePhoneState.lastChecked = '';
            const err = document.getElementById('phoneDuplicateError');
            if (err) { err.textContent = ''; err.classList.add('d-none'); }
            const input = document.getElementById('phoneNumber');
            if (input) input.classList.remove('is-invalid');
        }
        function canonicalPhoneForCheck(rawValue) {
            const H = window.CustomerFormHelpers;
            if (H && H.canonicalBdPhone880) return H.canonicalBdPhone880(rawValue);
            const digits = String(rawValue || '').replace(/[^0-9]/g, '');
            if (/^8801[3-9]\d{8}$/.test(digits)) return digits;
            if (/^01[3-9]\d{8}$/.test(digits)) return '88' + digits;
            return '';
        }
        async function checkDuplicatePhoneNow() {
            const input = document.getElementById('phoneNumber');
            const err = document.getElementById('phoneDuplicateError');
            if (!input || !err) return;
            const canonical = canonicalPhoneForCheck(input.value);
            if (!canonical) { clearDuplicatePhoneError(); return; }
            if (duplicatePhoneState.lastChecked === canonical && duplicatePhoneState.exists) return;
            duplicatePhoneState.lastChecked = canonical;
            const editId = String(document.getElementById('customerEditId')?.value || '').trim();
            try {
                const url = '/api/customers/check-phone?phone=' + encodeURIComponent(canonical) + (editId ? '&excludeId=' + encodeURIComponent(editId) : '');
                const res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || data.success === false) return;
                if (data.exists && data.customer) {
                    const name = data.customer.full_name || data.customer.username || '';
                    duplicatePhoneState.exists = true;
                    duplicatePhoneState.customer = data.customer;
                    duplicatePhoneState.message = 'This phone number already belongs to an existing customer' + (name ? ' (' + name + ', ' + data.customer.username + ')' : '') + '.';
                    err.textContent = duplicatePhoneState.message;
                    err.classList.remove('d-none');
                    input.classList.add('is-invalid');
                } else {
                    clearDuplicatePhoneError();
                    duplicatePhoneState.lastChecked = canonical;
                }
            } catch (_) { /* duplicate check is advisory; the backend still enforces it */ }
        }
        function scheduleDuplicatePhoneCheck() {
            if (duplicatePhoneState.timer) clearTimeout(duplicatePhoneState.timer);
            duplicatePhoneState.timer = setTimeout(checkDuplicatePhoneNow, 600);
        }
        document.getElementById('phoneNumber')?.addEventListener('input', () => { clearDuplicatePhoneError(); scheduleDuplicatePhoneCheck(); });
        document.getElementById('phoneNumber')?.addEventListener('blur', checkDuplicatePhoneNow);

        // ---- Google Maps location picker (no API key) ----
        const customerLocationState = { latitude: null, longitude: null, locationUrl: '' };
        function setCustomerLocation(lat, lng, url) {
            customerLocationState.latitude = (lat === null || lat === undefined || lat === '') ? null : Number(lat);
            customerLocationState.longitude = (lng === null || lng === undefined || lng === '') ? null : Number(lng);
            customerLocationState.locationUrl = String(url || '').trim();
            const latEl = document.getElementById('customerLatitude');
            const lngEl = document.getElementById('customerLongitude');
            const urlEl = document.getElementById('customerLocationUrl');
            if (latEl) latEl.value = customerLocationState.latitude === null ? '' : String(customerLocationState.latitude);
            if (lngEl) lngEl.value = customerLocationState.longitude === null ? '' : String(customerLocationState.longitude);
            if (urlEl) urlEl.value = customerLocationState.locationUrl;
            renderCustomerLocationStatus();
        }
        function setCustomerLocationFromCustomer(customer) {
            setCustomerLocation(customer?.latitude, customer?.longitude, customer?.location_url || customer?.locationUrl || '');
        }
        function customerLocationMapsUrl() {
            const H = window.CustomerFormHelpers;
            if (H && H.customerMapsUrl) return H.customerMapsUrl({ latitude: customerLocationState.latitude, longitude: customerLocationState.longitude, location_url: customerLocationState.locationUrl });
            if (customerLocationState.locationUrl) return customerLocationState.locationUrl;
            if (customerLocationState.latitude !== null && customerLocationState.longitude !== null) return 'https://www.google.com/maps/search/?api=1&query=' + customerLocationState.latitude + ',' + customerLocationState.longitude;
            return '';
        }
        function renderCustomerLocationStatus() {
            const el = document.getElementById('customerLocationStatus');
            if (!el) return;
            const url = customerLocationMapsUrl();
            if (!url) { el.classList.add('d-none'); el.textContent = ''; return; }
            const label = customerLocationState.latitude !== null ? customerLocationState.latitude + ', ' + customerLocationState.longitude : 'Saved location';
            el.classList.remove('d-none');
            el.textContent = '';
            const icon = document.createElement('i'); icon.className = 'bi bi-geo-alt-fill me-1 text-success';
            el.appendChild(icon);
            el.appendChild(document.createTextNode('Pinned: ' + label + ' · '));
            const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Open in Google Maps';
            el.appendChild(a);
        }
        function renderCustomer360MapLink(customer) {
            const link = document.getElementById('cpAddressMapLink');
            if (!link) return;
            const H = window.CustomerFormHelpers;
            const url = H && H.customerMapsUrl ? H.customerMapsUrl(customer || {}) : '';
            if (url) { link.href = url; link.classList.remove('d-none'); }
            else { link.removeAttribute('href'); link.classList.add('d-none'); }
        }
        function clearCustomerLocation() {
            setCustomerLocation(null, null, '');
            const paste = document.getElementById('customerLocationPaste');
            if (paste) paste.value = '';
            const status = document.getElementById('customerLocationModalStatus');
            if (status) status.textContent = '';
        }
        function openCustomerLocationModal() {
            const modalEl = document.getElementById('customerLocationModal');
            if (!modalEl) return;
            const paste = document.getElementById('customerLocationPaste');
            const status = document.getElementById('customerLocationModalStatus');
            if (paste) paste.value = customerLocationState.locationUrl || (customerLocationState.latitude !== null ? customerLocationState.latitude + ', ' + customerLocationState.longitude : '');
            if (status) status.textContent = '';
            if (window.bootstrap?.Modal) window.bootstrap.Modal.getOrCreateInstance(modalEl).show();
            else { modalEl.style.display = 'block'; modalEl.classList.add('show'); }
        }
        function saveCustomerLocationFromModal() {
            const paste = document.getElementById('customerLocationPaste');
            const status = document.getElementById('customerLocationModalStatus');
            const H = window.CustomerFormHelpers;
            const raw = String(paste?.value || '').trim();
            if (!raw) { if (status) status.textContent = 'Paste a Google Maps link or coordinates first.'; return; }
            if (!H || !H.parseMapsInput) { if (status) status.textContent = 'Location helper is unavailable. Paste coordinates like 23.8103, 90.4125.'; return; }
            const parsed = H.parseMapsInput(raw);
            if (parsed.error) { if (status) status.textContent = parsed.error; return; }
            setCustomerLocation(parsed.latitude, parsed.longitude, parsed.locationUrl);
            if (status) status.textContent = 'Location saved for this customer.';
            const modalEl = document.getElementById('customerLocationModal');
            if (window.bootstrap?.Modal && modalEl) window.bootstrap.Modal.getOrCreateInstance(modalEl).hide();
        }
        document.getElementById('installationMapBtn')?.addEventListener('click', openCustomerLocationModal);
        document.getElementById('customerLocationSaveBtn')?.addEventListener('click', saveCustomerLocationFromModal);
        document.getElementById('customerLocationClearBtn')?.addEventListener('click', () => { clearCustomerLocation(); const modalEl = document.getElementById('customerLocationModal'); if (window.bootstrap?.Modal && modalEl) window.bootstrap.Modal.getOrCreateInstance(modalEl).hide(); });
        document.getElementById('customerLocationOpenMapsBtn')?.addEventListener('click', () => { window.open('https://www.google.com/maps', '_blank', 'noopener'); });
        document.getElementById('customerLocationGpsBtn')?.addEventListener('click', () => {
            const status = document.getElementById('customerLocationModalStatus');
            if (!navigator.geolocation) { if (status) status.textContent = 'Geolocation is not available in this browser. Paste a Google Maps link instead.'; return; }
            if (status) status.textContent = 'Reading your current location…';
            navigator.geolocation.getCurrentPosition(
                (pos) => { setCustomerLocation(pos.coords.latitude, pos.coords.longitude, ''); const paste = document.getElementById('customerLocationPaste'); if (paste) paste.value = pos.coords.latitude + ', ' + pos.coords.longitude; if (status) status.textContent = 'Current location captured. Press “Save location”.'; },
                () => { if (status) status.textContent = 'Location access was denied. Paste a Google Maps link or coordinates instead.'; },
                { enableHighAccuracy: true, timeout: 15000 }
            );
        });

        // ---- NID OCR (lazy Tesseract.js, client-side only) ----
        // The NID image is read in the browser; nothing is uploaded for OCR.
        // Auto-fill only touches EMPTY fields; a typed value is never replaced.
        const nidOcrState = { running: false, loadFailed: false, pending: null, lastName: '', lastAddress: '' };
        function clearNidOcrState() {
            nidOcrState.running = false; nidOcrState.pending = null; nidOcrState.lastName = ''; nidOcrState.lastAddress = '';
            const status = document.getElementById('nidOcrStatus');
            if (status) { status.textContent = ''; status.classList.add('d-none'); }
            const hint = document.getElementById('fullNameNidHint');
            if (hint) { hint.textContent = ''; hint.classList.add('d-none'); }
            const nameInput = document.getElementById('fullName');
            if (nameInput) nameInput.classList.remove('border-warning');
        }
        function setNidOcrStatus(text) {
            const status = document.getElementById('nidOcrStatus');
            if (!status) return;
            if (!text) { status.textContent = ''; status.classList.add('d-none'); return; }
            status.textContent = text;
            status.classList.remove('d-none');
        }
        function applyNidOcr(result) {
            const H = window.CustomerFormHelpers;
            const nameInput = document.getElementById('fullName');
            const addressInput = document.getElementById('installationAddress');
            const hint = document.getElementById('fullNameNidHint');
            const filled = [];
            if (result.name) {
                nidOcrState.lastName = result.name;
                const typed = String(nameInput?.value || '').trim();
                if (!typed) {
                    if (nameInput) nameInput.value = result.name;
                    filled.push('name');
                } else if (H && H.nameSimilarity) {
                    const sim = H.nameSimilarity(typed, result.name);
                    if (sim < (H.NID_NAME_MISMATCH_THRESHOLD || 0.6)) {
                        if (nameInput) nameInput.classList.add('border-warning');
                        if (hint) { hint.textContent = 'NID shows a different name: ' + result.name + '. Check the spelling.'; hint.classList.remove('d-none'); }
                    } else {
                        if (nameInput) nameInput.classList.remove('border-warning');
                        if (hint) { hint.textContent = ''; hint.classList.add('d-none'); }
                    }
                }
            }
            if (result.address) {
                nidOcrState.lastAddress = result.address;
                if (!String(addressInput?.value || '').trim()) {
                    if (addressInput) addressInput.value = result.address;
                    filled.push('address');
                }
            }
            if (filled.length) setNidOcrStatus('NID read: ' + filled.join(' and ') + ' filled from the card. Check before saving.');
            else if (result.name || result.address) setNidOcrStatus('NID read. Nothing was overwritten — the fields already had values.');
            else setNidOcrStatus('Could not read this NID — enter the name and address manually.');
        }
        async function loadTesseract() {
            if (window.Tesseract) return window.Tesseract;
            if (nidOcrState.loadFailed) return null;
            if (nidOcrState._loading) return nidOcrState._loading;
            nidOcrState._loading = new Promise((resolve) => {
                const s = document.createElement('script');
                s.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
                s.onload = () => resolve(window.Tesseract || null);
                s.onerror = () => { nidOcrState.loadFailed = true; resolve(null); };
                document.head.appendChild(s);
            });
            return nidOcrState._loading;
        }
        async function runNidOcr(slot, file) {
            if (!file) return;
            if (nidOcrState.running) { nidOcrState.pending = { slot, file }; return; }
            const H = window.CustomerFormHelpers;
            if (!H || !H.parseNidText) { setNidOcrStatus('Could not read this NID — enter the name and address manually.'); return; }
            nidOcrState.running = true;
            setNidOcrStatus('Reading NID…');
            try {
                const T = await loadTesseract();
                if (!T) { setNidOcrStatus('NID reader could not load (check internet). Enter the name and address manually.'); return; }
                const res = await T.recognize(file, 'eng+ben');
                const parsed = H.parseNidText(String(res?.data?.text || ''), slot);
                applyNidOcr(parsed);
            } catch (_) {
                setNidOcrStatus('Could not read this NID — enter the name and address manually.');
            } finally {
                nidOcrState.running = false;
                const next = nidOcrState.pending; nidOcrState.pending = null;
                if (next) runNidOcr(next.slot, next.file);
            }
        }
        document.getElementById('fullName')?.addEventListener('input', () => {
            const H = window.CustomerFormHelpers;
            const hint = document.getElementById('fullNameNidHint');
            const nameInput = document.getElementById('fullName');
            if (!nidOcrState.lastName || !H || !H.nameSimilarity) return;
            const typed = String(nameInput?.value || '').trim();
            if (!typed) { if (nameInput) nameInput.classList.remove('border-warning'); if (hint) { hint.textContent = ''; hint.classList.add('d-none'); } return; }
            const sim = H.nameSimilarity(typed, nidOcrState.lastName);
            if (sim < (H.NID_NAME_MISMATCH_THRESHOLD || 0.6)) {
                if (nameInput) nameInput.classList.add('border-warning');
                if (hint) { hint.textContent = 'NID shows a different name: ' + nidOcrState.lastName + '. Check the spelling.'; hint.classList.remove('d-none'); }
            } else {
                if (nameInput) nameInput.classList.remove('border-warning');
                if (hint) { hint.textContent = ''; hint.classList.add('d-none'); }
            }
        });

        // ---- Reset: one full reset for the Add/Edit form ----
        // Native form.reset() alone leaves JS state behind (verification
        // badges/tokens, photo previews, duplicate warning, OCR hints, map
        // pin, billing presets, flatpickr dates). In edit mode Reset restores
        // the loaded customer instead of blanking the form.
        function resetCustomerForm(options) {
            const opts = options || {};
            const form = document.getElementById('addCustomerForm');
            const editId = String(document.getElementById('customerEditId')?.value || '').trim();
            if (opts.restoreEdit && editId && window.__lastEditCustomer) {
                clearDuplicatePhoneError(); clearNidOcrState(); clearCustomerLocation();
                populateCustomerEditForm(window.__lastEditCustomer, window.__lastEditCustomer.username || editId);
                return;
            }
            if (form) { form.reset(); form.classList.remove('was-validated'); }
            phoneVerification.reset(); emailVerification.reset();
            clearDuplicatePhoneError(); clearNidOcrState(); clearCustomerLocation();
            document.querySelectorAll('.billing-preset').forEach(btn => btn.classList.remove('active'));
            updateCustomerValidityStatus(); applyCustomerPackagePrice();
            form?.querySelectorAll('#connectionDate, #activationDate, #expirationDate').forEach(input => { if (input._flatpickr) input._flatpickr.clear(); });
            const editField = document.getElementById('customerEditId');
            if (editField) editField.value = '';
            renderCustomerPopOptions('', false);
        }
        document.getElementById('customerFormResetBtn')?.addEventListener('click', async () => {
            resetCustomerForm({ restoreEdit: true });
            if (!String(document.getElementById('customerEditId')?.value || '').trim()) {
                const today = localDateValue();
                const connection = document.getElementById('connectionDate'), activation = document.getElementById('activationDate'), expiration = document.getElementById('expirationDate');
                if (connection) setCustomerDateValue(connection, today);
                if (activation) setCustomerDateValue(activation, today);
                if (expiration) setCustomerDateValue(expiration, addCalendarMonths(today, 1));
                updateCustomerValidityStatus();
                await loadCustomerPackages();
            }
        });
        // ---- Customer identity photos: upload from device or capture with camera ----
        const IDENTITY_PHOTO_SLOTS = ['photo', 'nid_front', 'nid_back'];
        const IDENTITY_PHOTO_COLUMNS = { photo: 'photo_url', nid_front: 'nid_front_url', nid_back: 'nid_back_url' };
        const IDENTITY_PHOTO_LABELS = { photo: 'Customer photo', nid_front: 'NID front', nid_back: 'NID back' };
        const identityPhotoState = {
            photo: { file: null, url: '', removed: false, objectUrl: null },
            nid_front: { file: null, url: '', removed: false, objectUrl: null },
            nid_back: { file: null, url: '', removed: false, objectUrl: null }
        };
        let identityPhotosPreserveAfterReset = false;
        function identityInitials(name) {
            const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
            const initials = ((parts[0] || '').charAt(0) + (parts[1] ? parts[1].charAt(0) : (parts[0] || '').charAt(1))).toUpperCase();
            return initials || '?';
        }
        function identitySlotEls(slot) {
            const prefix = slot === 'photo' ? 'identityPhoto' : slot === 'nid_front' ? 'identityNidFront' : 'identityNidBack';
            return {
                preview: document.getElementById(prefix + 'Preview'),
                placeholder: document.getElementById(prefix + 'Placeholder'),
                input: document.getElementById(prefix + 'Input'),
                removeBtn: document.querySelector('[data-identity-remove="' + slot + '"]')
            };
        }
        function identitySlotLabel(slot) { return IDENTITY_PHOTO_LABELS[slot] || slot; }
        function identityRevokeObjectUrl(slot) {
            const st = identityPhotoState[slot];
            if (st.objectUrl) { try { URL.revokeObjectURL(st.objectUrl); } catch (_) {} st.objectUrl = null; }
        }
        function renderIdentitySlot(slot) {
            const st = identityPhotoState[slot], els = identitySlotEls(slot);
            const src = st.objectUrl || st.url || '';
            if (els.preview) {
                if (src) { els.preview.src = src; els.preview.classList.remove('d-none'); }
                else { els.preview.removeAttribute('src'); els.preview.classList.add('d-none'); }
            }
            if (els.placeholder) els.placeholder.classList.toggle('d-none', Boolean(src));
            if (els.removeBtn) els.removeBtn.classList.toggle('d-none', !(st.file || st.url));
        }
        function setIdentitySlotFile(slot, file) {
            if (!file) return;
            if (!/^image\/(jpeg|png|webp)$/.test(file.type || '')) { alert(identitySlotLabel(slot) + ': upload a JPG, PNG, or WEBP image.'); return; }
            if (file.size > 2 * 1024 * 1024) { alert(identitySlotLabel(slot) + ': image must be 2 MB or smaller.'); return; }
            identityRevokeObjectUrl(slot);
            identityPhotoState[slot] = { file: file, url: '', removed: false, objectUrl: URL.createObjectURL(file) };
            renderIdentitySlot(slot);
            if (slot === 'nid_front' || slot === 'nid_back') runNidOcr(slot, file);
        }
        function removeIdentitySlot(slot) {
            const st = identityPhotoState[slot];
            identityRevokeObjectUrl(slot);
            identityPhotoState[slot] = { file: null, url: '', removed: Boolean(st.url), objectUrl: null };
            const els = identitySlotEls(slot);
            if (els.input) els.input.value = '';
            renderIdentitySlot(slot);
            if (slot === 'nid_front' || slot === 'nid_back') clearNidOcrState();
        }
        function setIdentityPhotos(customer) {
            for (const slot of IDENTITY_PHOTO_SLOTS) {
                const column = IDENTITY_PHOTO_COLUMNS[slot];
                const url = String((customer && customer[column]) || '').trim();
                identityRevokeObjectUrl(slot);
                identityPhotoState[slot] = { file: null, url: url, removed: false, objectUrl: null };
                const els = identitySlotEls(slot);
                if (els.input) els.input.value = '';
                renderIdentitySlot(slot);
            }
        }
        function clearIdentityPhotos() {
            for (const slot of IDENTITY_PHOTO_SLOTS) {
                identityRevokeObjectUrl(slot);
                identityPhotoState[slot] = { file: null, url: '', removed: false, objectUrl: null };
                const els = identitySlotEls(slot);
                if (els.input) els.input.value = '';
                renderIdentitySlot(slot);
            }
        }
        function identityPhotosHaveChanges() {
            return IDENTITY_PHOTO_SLOTS.some((slot) => identityPhotoState[slot].file || identityPhotoState[slot].removed);
        }
        async function uploadIdentityPhotos(customerKey) {
            const form = new FormData();
            let hasChange = false;
            for (const slot of IDENTITY_PHOTO_SLOTS) {
                const st = identityPhotoState[slot];
                if (st.file) { form.append(slot, st.file); hasChange = true; }
                if (st.removed) { form.append('remove_' + slot, '1'); hasChange = true; }
            }
            if (!hasChange) return '';
            try {
                const response = await fetch('/api/customers/' + encodeURIComponent(customerKey) + '/identity-photos', { method: 'POST', credentials: 'include', body: form });
                const data = await response.json().catch(() => ({}));
                if (!response.ok || data.success === false) return data.error || data.message || ('Photo upload failed (HTTP ' + response.status + ').');
                for (const slot of IDENTITY_PHOTO_SLOTS) {
                    const column = IDENTITY_PHOTO_COLUMNS[slot];
                    identityPhotoState[slot] = { file: null, url: String(data[column] || ''), removed: false, objectUrl: null };
                    renderIdentitySlot(slot);
                }
                return '';
            } catch (error) { return error?.message || 'Photo upload failed.'; }
        }
        IDENTITY_PHOTO_SLOTS.forEach((slot) => {
            const els = identitySlotEls(slot);
            if (els.input) els.input.addEventListener('change', () => { const f = els.input.files && els.input.files[0]; if (f) setIdentitySlotFile(slot, f); els.input.value = ''; });
            const uploadBtn = document.querySelector('[data-identity-upload="' + slot + '"]');
            if (uploadBtn) uploadBtn.addEventListener('click', () => { if (els.input) els.input.click(); });
            const cameraBtn = document.querySelector('[data-identity-camera="' + slot + '"]');
            if (cameraBtn) cameraBtn.addEventListener('click', () => openIdentityCamera(slot));
            if (els.removeBtn) els.removeBtn.addEventListener('click', () => removeIdentitySlot(slot));
            renderIdentitySlot(slot);
        });
        // ---- Camera capture (one shared modal) ----
        let identityCameraStream = null;
        let identityCameraSlot = null;
        let identityCameraShotBlob = null;
        function identityCameraEls() {
            return {
                video: document.getElementById('identityCameraVideo'),
                canvas: document.getElementById('identityCameraCanvas'),
                shot: document.getElementById('identityCameraShot'),
                error: document.getElementById('identityCameraError'),
                capture: document.getElementById('identityCameraCapture'),
                use: document.getElementById('identityCameraUse'),
                retake: document.getElementById('identityCameraRetake')
            };
        }
        function stopIdentityCamera() {
            if (identityCameraStream) { identityCameraStream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} }); identityCameraStream = null; }
            const els = identityCameraEls();
            if (els.video) els.video.srcObject = null;
        }
        async function openIdentityCamera(slot) {
            identityCameraSlot = slot;
            identityCameraShotBlob = null;
            const els = identityCameraEls();
            const modalEl = document.getElementById('identityCameraModal');
            if (!modalEl || !els.video) return;
            els.shot.classList.add('d-none');
            els.video.classList.remove('d-none');
            els.error.classList.add('d-none');
            els.error.textContent = '';
            els.capture.classList.remove('d-none');
            els.use.classList.add('d-none');
            els.retake.disabled = true;
            if (window.bootstrap?.Modal) window.bootstrap.Modal.getOrCreateInstance(modalEl).show();
            else { modalEl.style.display = 'block'; modalEl.classList.add('show'); }
            try {
                if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('Camera is not available in this browser. Use Upload instead.');
                stopIdentityCamera();
                identityCameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
                els.video.srcObject = identityCameraStream;
                await els.video.play();
            } catch (error) {
                els.error.textContent = error?.message || 'Camera could not be started. Use Upload instead.';
                els.error.classList.remove('d-none');
                els.capture.classList.add('d-none');
            }
        }
        function identityCameraCapture() {
            const els = identityCameraEls();
            if (!els.video || !els.canvas || !els.video.videoWidth) return;
            els.canvas.width = els.video.videoWidth;
            els.canvas.height = els.video.videoHeight;
            els.canvas.getContext('2d').drawImage(els.video, 0, 0);
            els.canvas.toBlob((blob) => {
                if (!blob) { els.error.textContent = 'Could not capture the photo. Try again.'; els.error.classList.remove('d-none'); return; }
                identityCameraShotBlob = blob;
                els.shot.src = URL.createObjectURL(blob);
                els.shot.classList.remove('d-none');
                els.video.classList.add('d-none');
                els.capture.classList.add('d-none');
                els.use.classList.remove('d-none');
                els.retake.disabled = false;
            }, 'image/jpeg', 0.9);
        }
        function identityCameraUsePhoto() {
            if (!identityCameraShotBlob || !identityCameraSlot) return;
            const file = new File([identityCameraShotBlob], 'camera-' + identityCameraSlot + '.jpg', { type: 'image/jpeg' });
            setIdentitySlotFile(identityCameraSlot, file);
            const modalEl = document.getElementById('identityCameraModal');
            if (window.bootstrap?.Modal && modalEl) window.bootstrap.Modal.getOrCreateInstance(modalEl).hide();
            stopIdentityCamera();
        }
        function identityCameraRetake() {
            const els = identityCameraEls();
            identityCameraShotBlob = null;
            els.shot.classList.add('d-none');
            els.video.classList.remove('d-none');
            els.capture.classList.remove('d-none');
            els.use.classList.add('d-none');
            els.retake.disabled = true;
        }
        document.getElementById('identityCameraCapture')?.addEventListener('click', identityCameraCapture);
        document.getElementById('identityCameraUse')?.addEventListener('click', identityCameraUsePhoto);
        document.getElementById('identityCameraRetake')?.addEventListener('click', identityCameraRetake);
        document.getElementById('identityCameraModal')?.addEventListener('hidden.bs.modal', () => { stopIdentityCamera(); identityCameraShotBlob = null; });

        bindCustomerPopSearch();
        if (!customerAddCoverageScope()) loadCustomerPopOptions('', false).catch(error => {
            console.error('[CUSTOMER POP UI] Initial POP selector setup failed:', error);
            setCustomerPopStatus('POP selector unavailable. Customer form remains usable; retry when the service is restored.', 'error');
        });



