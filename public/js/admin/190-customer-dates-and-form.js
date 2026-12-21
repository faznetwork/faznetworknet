        // Customer-facing dates are DD/MM/YYYY; API and date arithmetic use YYYY-MM-DD.
        // Slash dates default to DMY; unambiguous dates are resolved automatically.
        function parseCustomerDate(value, slashOrder = 'DMY') {
            if (value == null || value === '') return null;
            if (value instanceof Date) {
                if (Number.isNaN(value.getTime())) return null;
                return validateCustomerDate(value.getFullYear(), value.getMonth() + 1, value.getDate());
            }
            const raw = String(value).trim();
            if (!raw) return null;
            let match = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/);
            if (match) return validateCustomerDate(Number(match[1]), Number(match[2]), Number(match[3]));
            match = raw.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
            if (!match) return null;
            const first = Number(match[1]), second = Number(match[2]), year = Number(match[3]);
            let day, month;
            if (first > 12) { day = first; month = second; }
            else if (second > 12) { month = first; day = second; }
            else if (String(slashOrder).toUpperCase() === 'MDY') { month = first; day = second; }
            else { day = first; month = second; }
            return validateCustomerDate(year, month, day);
        }
        function validateCustomerDate(year, month, day) {
            if (year < 1000 || year > 9999) return null;
            const date = new Date(Date.UTC(year, month - 1, day));
            if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
            return { year, month, day };
        }
        function dateInputToIso(value) {
            const parts = parseCustomerDate(value, 'DMY');
            if (!parts) return '';
            return String(parts.year).padStart(4, '0') + '-' + String(parts.month).padStart(2, '0') + '-' + String(parts.day).padStart(2, '0');
        }
        // Display-only formatter. Never use this result as the RouterOS/API payload.
        function formatMikrotikDate(dateStr) {
            if (!dateStr || dateStr === '-') return '-';
            const parts = parseCustomerDate(dateStr, 'DMY');
            if (!parts) return '';
            const iso = String(parts.year).padStart(4, '0') + '-' +
                String(parts.month).padStart(2, '0') + '-' +
                String(parts.day).padStart(2, '0');
            // Format only a validated calendar date; preserve the canonical date separately.
            const match = iso.match(/^(\\d{4})-(\\d{2})-(\\d{2})$/);
            return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
        }
        function formatDateForInput(value) {
            const formatted = formatMikrotikDate(value);
            return formatted === '-' ? '' : formatted;
        }
        function initializeCustomerDatePickers(root = document) {
            if (typeof window.flatpickr !== 'function') {
                console.error('[Customer Date Picker] Flatpickr did not load.');
                return;
            }
            const selectors = '#connectionDate, #activationDate, #expirationDate, #cpExpiration';
            const candidates = [];
            if (root instanceof Element && root.matches?.(selectors)) candidates.push(root);
            if (root.querySelectorAll) root.querySelectorAll(selectors).forEach(input => candidates.push(input));
            candidates.forEach(input => {
                if (!(input instanceof HTMLInputElement)) return;
                if (input.type !== 'text') input.type = 'text';
                input.placeholder = 'DD/MM/YYYY';
                input.inputMode = 'numeric';
                input.autocomplete = 'off';
                input.maxLength = 10;
                input.setAttribute('pattern', '\\d{2}/\\d{2}/\\d{4}');
                input.dataset.dateFormat = 'DD/MM/YYYY';
                if (input._flatpickr) return;
                const prior = input.value;
                window.flatpickr(input, {
                    dateFormat: 'd/m/Y',
                    allowInput: true,
                    disableMobile: true,
                    clickOpens: true,
                    onClose(selectedDates, dateStr, instance) {
                        if (!dateStr) {
                            instance.input.setCustomValidity('');
                            return;
                        }
                        const iso = dateInputToIso(dateStr);
                        instance.input.setCustomValidity(iso ? '' : 'Enter a valid date in DD/MM/YYYY format.');
                        if (iso) instance.setDate(iso, false, 'Y-m-d');
                    }
                });
                const iso = dateInputToIso(prior);
                if (iso) input._flatpickr.setDate(iso, false, 'Y-m-d');
            });
        }
        function setCustomerDateValue(input, value) {
            if (!input) return;
            const iso = dateInputToIso(value);
            if (input._flatpickr) input._flatpickr.setDate(iso || '', false, 'Y-m-d');
            else input.value = iso ? formatDateForInput(iso) : '';
            input.setCustomValidity('');
        }
        function localDateValue() {
            const now = new Date();
            const offset = now.getTimezoneOffset();
            return new Date(now.getTime() - offset * 60000).toISOString().slice(0, 10);
        }
        function addCalendarMonths(dateString, months) {
            const base=new Date(String(dateString||"")+"T00:00:00Z"); if(Number.isNaN(base.getTime())) return "";
            const day=base.getUTCDate(), target=new Date(Date.UTC(base.getUTCFullYear(),base.getUTCMonth()+Number(months),1));
            const last=new Date(Date.UTC(target.getUTCFullYear(),target.getUTCMonth()+1,0)).getUTCDate(); target.setUTCDate(Math.min(day,last));
            return target.toISOString().slice(0,10);
        }
        let selectedBillingDurationLabel = '1 Month';
        function yesterdayLocalDateValue() {
            const d = new Date(localDateValue() + 'T00:00:00Z');
            d.setUTCDate(d.getUTCDate() - 1);
            return d.toISOString().slice(0, 10);
        }
        function updateCustomerValidityStatus() {
            const input=document.getElementById('expirationDate'), badge=document.getElementById('customerStatusPreview'); if(!input||!badge) return;
            const expirationIso=dateInputToIso(input.value);
            if(!expirationIso){badge.className='badge bg-secondary-subtle text-secondary border border-secondary-subtle px-3 py-2';badge.textContent=input.value?'Status: Enter DD/MM/YYYY':'Status: Select expiration date';return;}
            const expired=expirationIso<=localDateValue(); badge.className=expired?'badge bg-danger-subtle text-danger border border-danger-subtle px-3 py-2':'badge bg-success-subtle text-success border border-success-subtle px-3 py-2'; badge.textContent=expired?'Status: Expired (Expired Profile)':'Status: Active';
        }
        function applyBillingPreset(months, label) {
            const activation=document.getElementById('activationDate'), expiration=document.getElementById('expirationDate'); if(!activation||!expiration)return;
            const activationIso=dateInputToIso(activation.value)||localDateValue();
            setCustomerDateValue(activation,activationIso);
            setCustomerDateValue(expiration,addCalendarMonths(activationIso,months));
            selectedBillingDurationLabel=label||(months===12?'1 Year':months+' Month'+(months===1?'':'s'));
            document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.toggle('active',Number(btn.dataset.months)===Number(months)));
            updateCustomerValidityStatus();
        }
        function applyExpiredPreset() {
            const activation=document.getElementById('activationDate'), expiration=document.getElementById('expirationDate'); if(!activation||!expiration)return;
            const activationIso=dateInputToIso(activation.value)||localDateValue();
            setCustomerDateValue(activation,activationIso);
            setCustomerDateValue(expiration,yesterdayLocalDateValue());
            const billingStatus=document.getElementById('customerBillingStatus');
            if(billingStatus)billingStatus.value='unpaid';
            selectedBillingDurationLabel='Expired';
            document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.toggle('active',btn.dataset.preset==='expired'));
            updateCustomerValidityStatus();
        }
        async function prefillNextPppoeUsername() {
            const editId=document.getElementById('customerEditId')?.value||'';
            const input=document.getElementById('username');
            if(editId||!input||input.value.trim())return;
            try{
                const data=await jsonFetch('/api/customers/next-username',{timeout:8000});
                if(data&&data.success&&data.nextUsername&&!input.value.trim()&&!(document.getElementById('customerEditId')?.value)){
                    input.value=String(data.nextUsername);
                }
            }catch(_){/* keep field empty and editable if lookup fails */}
        }
        function syncActivationDate(){const activation=document.getElementById('activationDate'),expiration=document.getElementById('expirationDate');if(!activation||!expiration)return;const activationIso=dateInputToIso(activation.value)||localDateValue();if(!dateInputToIso(activation.value))setCustomerDateValue(activation,activationIso);setCustomerDateValue(expiration,addCalendarMonths(activationIso,1));document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.remove('active'));updateCustomerValidityStatus();}


        async function loadCustomerPackages(selectedProfile = '') {
            const select = document.getElementById('packageSelect');
            if (!select) return;
            select.innerHTML = '<option value="">Loading packages...</option>';
            try {
                const data = await jsonFetch('/api/packages');
                const packages = data.packages || [];
                if (!packages.length) {
                    select.innerHTML = '<option value="">No packages configured</option>';
                    applyCustomerPackagePrice();
                    return;
                }
                select.innerHTML = '<option value="">Select a package / profile</option>' + packages.map(pkg => {
                    const price = Number(pkg.price || 0);
                    return '<option value="' + escapeHtml(pkg.profile || pkg.name) + '" data-price="' + price.toFixed(2) + '" data-pool-name="' + escapeHtml(pkg.poolName || '') + '" data-pool-range="' + escapeHtml(pkg.poolRanges || '') + '">' +
                        escapeHtml(pkg.name || pkg.profile) + ' — ৳' + price.toFixed(2) + (pkg.poolRanges ? ' · ' + escapeHtml(pkg.poolRanges) : '') + '</option>';
                }).join('');
                if (selectedProfile) select.value = selectedProfile;
                applyCustomerPackagePrice();
            } catch (error) {
                select.innerHTML = '<option value="">Unable to load packages</option>';
                const hint = document.getElementById('packagePriceHint');
                if (hint) hint.innerHTML = '<i class="bi bi-exclamation-triangle me-1"></i>' + escapeHtml(error.message);
            }
        }

        let selectedCustomerPackageRate = 0;
        function applyCustomerPackagePrice() {
            const select = document.getElementById('packageSelect');
            const hint = document.getElementById('packagePriceHint');
            if (!select) return;
            const option = select.options[select.selectedIndex];
            selectedCustomerPackageRate = option ? Number(option.dataset.price || 0) : 0;
            const poolRange = option ? (option.dataset.poolRange || '') : '';
            if (select.value) {
                if (hint) hint.innerHTML = '<i class="bi bi-check-circle-fill me-1 text-success"></i>Package rate: <strong>৳' + selectedCustomerPackageRate.toFixed(2) + '</strong>' + (poolRange ? ' · IP Pool: <span class="font-monospace">' + escapeHtml(poolRange) + '</span>' : '') + '. Rate is linked automatically.';
            } else {
                if (hint) hint.innerHTML = '<i class="bi bi-info-circle me-1"></i>Select a package/profile to load its linked rate and IP pool.';
            }
        }

        function customerAddCoverageScope() {
            if (window.location.pathname.replace(/\/+$/, '') !== '/admin/customers/add') return null;
            const params = new URLSearchParams(window.location.search);
            if (!params.has('zone_id') && !params.has('sub_zone_id')) return null;
            const zoneId = params.get('zone_id'), subZoneId = params.get('sub_zone_id');
            const valid = v => /^\d+$/.test(v || '') && Number.isSafeInteger(Number(v)) && Number(v) > 0;
            return { zoneId, subZoneId, valid: valid(zoneId) && valid(subZoneId) };
        }

        let addCoverageRequest = 0;
        async function prefillAddCustomerCoverage(scope, form, request) {
            const notice = document.getElementById('customerAddCoverageNotice');
            if (!scope || !form) return;
            form.dataset.coveragePrefill = 'pending';
            notice.className = 'alert alert-info py-2 small mb-3';
            notice.textContent = 'Loading selected zone and sub-zone…';
            const current = () => request === addCoverageRequest && customerAddCoverageScope()?.zoneId === scope.zoneId &&
                customerAddCoverageScope()?.subZoneId === scope.subZoneId;
            try {
                if (!scope.valid || !isCustomerAdmin) throw new Error('Invalid or unauthorized area selection.');
                const zones = await ensureCustomerZoneOptions();
                const zone = zones.find(z => String(z.id) === scope.zoneId && z.is_active !== false);
                const sub = zone && (zone.sub_zones || []).find(sz => String(sz.id) === scope.subZoneId && sz.is_active !== false);
                if (!zone || !sub) throw new Error('This zone or sub-zone is no longer available.');
                if (!current()) return;
                const popId = zone.pop_id == null ? '' : String(zone.pop_id);
                if (!await loadCustomerPopOptions(popId, false)) throw new Error('POP options could not be loaded.');
                if (!current()) return;
                if (document.getElementById('customerPopSelect')?.value !== popId) throw new Error('The selected zone’s POP is not available.');
                renderCustomerZoneOptions(scope.zoneId, popId, scope.subZoneId, '');
                bindCustomerZoneCascade();
                if (document.getElementById('customerZoneSelect')?.value !== scope.zoneId ||
                    document.getElementById('subZone')?.value !== scope.subZoneId) throw new Error('Could not select the requested area.');
                form.dataset.coveragePrefill = 'ready';
                notice.className = 'alert alert-success py-2 small mb-3';
                notice.textContent = 'Preselected area: ' + zone.name + ' / ' + sub.name + '. Review the details before saving.';
            } catch (error) {
                if (!current()) return;
                form.dataset.coveragePrefill = 'failed';
                notice.className = 'alert alert-danger py-2 small mb-3';
                notice.textContent = error.message + ' Return to Zones & Areas and try again, or open Add Customer to choose manually.';
            }
        }

        async function showAddCustomerForm() {
            purgeStuckBackdrops(); switchView('add-customer');
            const scope = customerAddCoverageScope(), request = ++addCoverageRequest;
            const form=document.getElementById('addCustomerForm'); if(form){form.reset();form.classList.remove('was-validated');delete form.dataset.coveragePrefill;}
            const coverageNotice = document.getElementById('customerAddCoverageNotice');
            if (coverageNotice) { coverageNotice.classList.add('d-none'); coverageNotice.textContent = ''; }
            phoneVerification.reset();emailVerification.reset();
            const today=localDateValue(), connection=document.getElementById('connectionDate'), activation=document.getElementById('activationDate'), expiration=document.getElementById('expirationDate'), editId=document.getElementById('customerEditId');
            setCustomerDateValue(connection,today);setCustomerDateValue(activation,today);setCustomerDateValue(expiration,addCalendarMonths(today,1));if(editId)editId.value='';
            selectedBillingDurationLabel='1 Month';
            document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.toggle('active',Number(btn.dataset.months)===1));updateCustomerValidityStatus();
            await Promise.all([loadCustomerPackages(), prefillNextPppoeUsername(), scope ? prefillAddCustomerCoverage(scope, form, request) : loadCustomerPopOptions('', false)]);
            const save=document.getElementById('saveCustomerBtn');if(save)save.innerHTML='<i class="bi bi-person-plus-fill me-1"></i><span>Save & Provision Customer</span>';
            if(window.__customerFormDirtyApi)window.__customerFormDirtyApi.setMode('create','<i class="bi bi-person-plus-fill me-1"></i><span>Save &amp; Provision Customer</span>');
            if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
        }

        document.getElementById('packageSelect')?.addEventListener('change', applyCustomerPackagePrice);
        document.getElementById('customerBillingCycle')?.addEventListener('change',function(){const w=document.getElementById('customerBillingDaysWrap');if(w)w.classList.toggle('d-none',this.value!=='custom_days');});
        document.getElementById('activationDate')?.addEventListener('change', syncActivationDate);
        document.getElementById('expirationDate')?.addEventListener('change', function(){selectedBillingDurationLabel='';document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.remove('active'));updateCustomerValidityStatus();});
        document.querySelectorAll('.billing-preset').forEach(btn=>btn.addEventListener('click',function(){if(this.dataset.preset==='expired'){applyExpiredPreset();}else{applyBillingPreset(Number(this.dataset.months),this.dataset.label);}}));
        document.getElementById('toggleCustomerPassword')?.addEventListener('click', function(){
            const input=document.getElementById('password');
            if(!input) return;
            const visible=input.type==='text';
            input.type=visible?'password':'text';
            this.innerHTML='<i class="bi '+(visible?'bi-eye':'bi-eye-slash')+'"></i>';
        });

        document.getElementById('addCustomerForm').addEventListener('reset', function(){
            setTimeout(function(){
                const dateInput=document.getElementById('connectionDate');
                if(dateInput) setCustomerDateValue(dateInput,localDateValue());
                applyCustomerPackagePrice();
                if(identityPhotosPreserveAfterReset){identityPhotosPreserveAfterReset=false;}else{clearIdentityPhotos();}
                phoneVerification.reset();emailVerification.reset();
                clearDuplicatePhoneError();clearNidOcrState();clearCustomerLocation();
                document.querySelectorAll('.billing-preset').forEach(btn=>btn.classList.remove('active'));
                document.getElementById('addCustomerForm').querySelectorAll('#connectionDate, #activationDate, #expirationDate').forEach(input => { if (input._flatpickr) input._flatpickr.clear(); });
                void prefillNextPppoeUsername();
            },0);
        });

        const customerActorRole = String(document.body?.dataset?.userRole || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
        const isCustomerAdmin = ['super_admin', 'admin'].includes(customerActorRole) || customerActorRole === 'tenant_admin';
        let customerPopOptions = [];
        let customerPopOptionsLoaded = false;
        let customerPopOptionsPromise = null;
        let customerFilterPopOptions = [];
        let customerFilterPopOptionsLoaded = false;
        let customerFilterPopOptionsPromise = null;

        function setCustomerPopStatus(message, state) {
            const status = document.getElementById('customerPopStatus');
            if (!status) return;
            status.className = 'small mt-2 ' + (state === 'error' ? 'text-danger' : state === 'success' ? 'text-success' : 'text-muted');
            status.textContent = message || '';
        }

        function renderCustomerPopOptions(selectedId, isEdit) {
            const select = document.getElementById('customerPopSelect');
            if (!select) return;
            const selected = selectedId == null ? '' : String(selectedId);
            const sorted = [...customerPopOptions].sort((a,b) => String(a.name || '').localeCompare(String(b.name || '')));
            select.replaceChildren(new Option('Direct (No POP)', ''));
            sorted.forEach(pop => select.add(new Option(String(pop.name || ('POP #' + pop.id)) + (pop.area_zone ? ' · ' + pop.area_zone : ''), String(pop.id))));
            if (selected && sorted.some(pop => String(pop.id) === selected)) select.value = selected;
            else if (!isEdit) {
                setCustomerPopStatus('Direct (No POP) is the company default. Choose a POP only for sub-station / reseller customers.', 'success');
            } else if (selected) {
                // Legacy/inactive POP not in options = Direct; never render POP #id.
                select.value = '';
                select.dataset.initialValue = '';
                setCustomerPopStatus('Direct (No POP). Choose a POP only for sub-station / reseller customers.', 'success');
                return;
            }
            select.dataset.initialValue = selected;
        }

        async function ensureCustomerPopOptions() {
            if (customerPopOptionsLoaded) return customerPopOptions;
            if (!customerPopOptionsPromise) {
                customerPopOptionsPromise = (async () => {
                    try {
                        const response = await fetch('/api/pops/options', {
                            credentials: 'include',
                            headers: { Accept: 'application/json' }
                        });
                        const data = await response.json();
                        if (!response.ok || data.success === false) {
                            throw new Error(data.message || 'POP options request failed (HTTP ' + response.status + ').');
                        }
                        if (!Array.isArray(data.pops)) {
                            throw new Error('POP options response is invalid.');
                        }
                        customerPopOptions = data.pops;
                        customerPopOptionsLoaded = true;
                        return customerPopOptions;
                    } catch (error) {
                        console.error('[CUSTOMER POP UI] Unable to load active POP options:', error);
                        customerPopOptionsPromise = null;
                        throw error;
                    }
                })();
            }
            return await customerPopOptionsPromise;
        }

        async function ensureCustomerFilterPopOptions() {
            if (customerFilterPopOptionsLoaded) return customerFilterPopOptions;
            if (!customerFilterPopOptionsPromise) {
                customerFilterPopOptionsPromise = (async () => {
                    try {
                        const response = await fetch('/api/pops', { credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' } });
                        const data = await response.json();
                        if (!response.ok || data.success === false || !Array.isArray(data.pops)) throw new Error(data.message || 'POP filter list is unavailable.');
                        customerFilterPopOptions = data.pops;
                        customerFilterPopOptionsLoaded = true;
                        return customerFilterPopOptions;
                    } catch (error) {
                        customerFilterPopOptionsPromise = null;
                        throw error;
                    }
                })();
            }
            return await customerFilterPopOptionsPromise;
        }

        let customerZoneOptions = [];
        let customerZoneOptionsLoaded = false;
        let customerZoneOptionsPromise = null;
        window.invalidateCustomerZonesCache = function() { customerZoneOptionsLoaded = false; customerZoneOptionsPromise = null; };

        async function ensureCustomerZoneOptions() {
            if (customerZoneOptionsLoaded) return customerZoneOptions;
            if (!customerZoneOptionsPromise) {
                customerZoneOptionsPromise = (async () => {
                    try {
                        const response = await fetch('/api/zones', { credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' } });
                        const data = await response.json();
                        if (!response.ok || data.success === false || !Array.isArray(data.zones)) throw new Error(data.message || 'Zone list unavailable.');
                        customerZoneOptions = data.zones;
                        customerZoneOptionsLoaded = true;
                        return customerZoneOptions;
                    } catch (error) {
                        customerZoneOptionsPromise = null;
                        throw error;
                    }
                })();
            }
            return await customerZoneOptionsPromise;
        }

        function renderSubZoneSelectOptions(selectEl, zonesList, zoneId, selectedSubZoneId, legacySubZoneText) {
            if (!selectEl) return;
            const zKey = zoneId == null ? '' : String(zoneId).trim();
            const zone = (Array.isArray(zonesList) ? zonesList : []).find(z => String(z.id) === zKey);
            const list = (zone && Array.isArray(zone.sub_zones) ? zone.sub_zones : [])
                .filter(s => s && (s.is_active !== false || String(s.id) === String(selectedSubZoneId || '')));
            selectEl.replaceChildren(new Option('No sub-zone assigned', ''));
            list.forEach(s => {
                const opt = new Option(String(s.name), String(s.id));
                opt.dataset.subZoneName = String(s.name);
                selectEl.add(opt);
            });
            const selId = selectedSubZoneId == null ? '' : String(selectedSubZoneId);
            const leg = String(legacySubZoneText || '').trim();
            if (selId && Array.from(selectEl.options).some(o => o.value === selId)) {
                selectEl.value = selId;
            } else if (leg) {
                const byName = list.find(s => String(s.name || '').toLowerCase() === leg.toLowerCase());
                if (byName) {
                    selectEl.value = String(byName.id);
                } else {
                    const legOpt = new Option(leg + ' (Legacy)', '__legacy__:' + leg);
                    legOpt.dataset.subZoneName = leg;
                    selectEl.add(legOpt);
                    selectEl.value = legOpt.value;
                }
            } else {
                selectEl.value = '';
            }
        }

        function renderCustomerZoneOptions(selectedZoneId, filterPopId, selectedSubZoneId, legacySubZoneText) {
            const select = document.getElementById('customerZoneSelect');
            if (!select) return;
            const selected = selectedZoneId == null ? '' : String(selectedZoneId);
            const popKey = filterPopId == null ? '' : String(filterPopId).trim();
            const activeZones = customerZoneOptions.filter(z => z && (z.is_active !== false || String(z.id) === selected));
            const visible = popKey
                ? activeZones.filter(z => z.pop_id == null || String(z.pop_id) === popKey || String(z.id) === selected)
                : activeZones;
            select.replaceChildren(new Option('All / No zone assigned', ''));
            visible.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))).forEach(z => {
                const label = String(z.name || ('Zone #' + z.id)) + (z.pop_name && !popKey ? ' · ' + z.pop_name : '');
                const opt = new Option(label, String(z.id));
                if (z.pop_id != null) opt.dataset.popId = String(z.pop_id);
                opt.dataset.zoneName = String(z.name || '');
                select.add(opt);
            });
            if (selected && Array.from(select.options).some(o => o.value === selected)) select.value = selected;
            else select.value = '';
            renderSubZoneSelectOptions(document.getElementById('subZone'), customerZoneOptions, select.value, selectedSubZoneId, legacySubZoneText);
        }

        async function loadCustomerZoneOptions(selectedZoneId, filterPopId, selectedSubZoneId, legacySubZoneText) {
            try {
                await ensureCustomerZoneOptions();
                renderCustomerZoneOptions(selectedZoneId, filterPopId, selectedSubZoneId, legacySubZoneText);
                bindCustomerZoneCascade();
            } catch (_) {}
        }

        function bindCustomerZoneCascade() {
            const popSel = document.getElementById('customerPopSelect');
            const zoneSel = document.getElementById('customerZoneSelect');
            if (popSel && !popSel.dataset.zoneCascadeBound) {
                popSel.dataset.zoneCascadeBound = '1';
                popSel.addEventListener('change', () => {
                    const currentZone = zoneSel ? zoneSel.value : '';
                    renderCustomerZoneOptions(currentZone, popSel.value);
                });
            }
            if (zoneSel && !zoneSel.dataset.zoneCascadeBound) {
                zoneSel.dataset.zoneCascadeBound = '1';
                zoneSel.addEventListener('change', () => {
                    renderSubZoneSelectOptions(document.getElementById('subZone'), customerZoneOptions, zoneSel.value, '', '');
                    const opt = zoneSel.options[zoneSel.selectedIndex];
                    if (opt && opt.dataset && opt.dataset.popId && popSel && popSel.value !== opt.dataset.popId) {
                        if (Array.from(popSel.options).some(o => o.value === opt.dataset.popId)) {
                            popSel.value = opt.dataset.popId;
                        }
                    }
                });
            }
            const quickBtn = document.getElementById('customerQuickAddZoneBtn');
            const quickBox = document.getElementById('customerQuickZoneBox');
            const quickSave = document.getElementById('customerQuickZoneSave');
            const quickCancel = document.getElementById('customerQuickZoneCancel');
            const quickName = document.getElementById('customerQuickZoneName');
            const quickStatus = document.getElementById('customerQuickZoneStatus');
            if (quickBtn && !quickBtn.dataset.bound) {
                quickBtn.dataset.bound = '1';
                quickBtn.addEventListener('click', () => {
                    if (quickBox) { quickBox.classList.toggle('d-none'); if (!quickBox.classList.contains('d-none') && quickName) quickName.focus(); }
                });
                quickCancel?.addEventListener('click', () => {
                    if (quickBox) quickBox.classList.add('d-none');
                    if (quickName) quickName.value = '';
                    if (quickStatus) quickStatus.textContent = '';
                });
                quickSave?.addEventListener('click', async () => {
                    const name = String(quickName?.value || '').trim();
                    if (!name) { if (quickStatus) { quickStatus.className = 'small mt-1 text-danger'; quickStatus.textContent = 'Enter a zone name.'; } return; }
                    const run = async () => {
                        const popIdVal = popSel && popSel.value ? Number(popSel.value) : null;
                        const resp = await fetch('/api/zones', {
                            method: 'POST', credentials: 'include',
                            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                            body: JSON.stringify({ name, pop_id: popIdVal })
                        });
                        const data = await resp.json();
                        if (!resp.ok || data.success === false || !data.zone) throw new Error(data.message || 'Unable to create zone.');
                        window.invalidateCustomerZonesCache();
                        await ensureCustomerZoneOptions();
                        renderCustomerZoneOptions(String(data.zone.id), popSel ? popSel.value : '');
                        if (quickName) quickName.value = '';
                        if (quickStatus) { quickStatus.className = 'small mt-1 text-success'; quickStatus.textContent = 'Zone "' + data.zone.name + '" added & selected.'; }
                        setTimeout(() => { if (quickBox) quickBox.classList.add('d-none'); if (quickStatus) quickStatus.textContent = ''; }, 900);
                    };
                    try {
                        if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(quickSave, run, { busyLabel: 'Adding…' });
                        else await run();
                    } catch (err) {
                        if (quickStatus) { quickStatus.className = 'small mt-1 text-danger'; quickStatus.textContent = err.message || 'Unable to add zone.'; }
                    }
                });
            }
        }

        async function loadCustomerPopOptions(selectedId, isEdit) {
            const adminControls = document.getElementById('customerPopAdminControls');
            const resellerView = document.getElementById('customerPopResellerView');
            if (!isCustomerAdmin) {
                adminControls?.classList.add('d-none');
                resellerView?.classList.remove('d-none');
                const locked = document.getElementById('customerPopLockedLabel');
                if (locked) locked.textContent = selectedId ? 'Assigned POP #' + selectedId + ' · Locked' : 'Assigned POP unavailable · Locked';
                return false;
            }
            adminControls?.classList.remove('d-none');
            resellerView?.classList.add('d-none');
            try {
                setCustomerPopStatus('Loading active POPs…');
                await ensureCustomerPopOptions();
                renderCustomerPopOptions(selectedId, isEdit);
                if (!document.getElementById('customerPopStatus')?.classList.contains('text-danger')) {
                    setCustomerPopStatus(isEdit ? 'Current customer POP loaded. Review before changing.' : 'Active POPs loaded. Choose one to assign; leave empty for the core/direct default.', 'success');
                }
                if (!isEdit) await loadCustomerZoneOptions('', selectedId || '');
                return true;
            } catch (error) {
                const select = document.getElementById('customerPopSelect');
                if (select) select.replaceChildren(new Option(isEdit ? 'Keep current assignment (POP #' + (selectedId || 'unknown') + ')' : 'Use core/direct default routing', ''));
                setCustomerPopStatus((error.message || 'POP options could not be loaded.') + ' The customer form remains available. ' + (isEdit ? 'Existing assignment will be preserved.' : 'The server will apply its canonical core/direct default when no reseller POP is selected.') + ' Use Retry POP list when ready.', 'error');
                return false;
            }
        }

        function bindCustomerPopSearch() {
            const search = document.getElementById('customerPopSearch'), select = document.getElementById('customerPopSelect');
            if (!search || !select || search.dataset.bound) return;
            search.dataset.bound = '1';
            search.addEventListener('input', () => {
                const term = search.value.trim().toLowerCase();
                Array.from(select.options).forEach(option => {
                    const pop = customerPopOptions.find(item => String(item.id) === option.value);
                    option.hidden = Boolean(term) && Boolean(option.value) && !(String(pop?.name || '').toLowerCase().includes(term) || String(pop?.area_zone || '').toLowerCase().includes(term));
                });
            });
        }

        document.getElementById('customerPopRetry')?.addEventListener('click', async () => {
            customerPopOptionsLoaded = false;
            await loadCustomerPopOptions(document.getElementById('customerEditId')?.value ? document.getElementById('customerPopSelect')?.value : '', Boolean(document.getElementById('customerEditId')?.value));
        });

        async function handleCustomerSubmit(e, opts) {
            if (e) e.preventDefault();
            const managedByDirtySave = Boolean(opts && opts.managedByDirtySave);

            const form = e?.currentTarget || document.getElementById('addCustomerForm');
            const submitBtn = document.getElementById('saveCustomerBtn') || document.querySelector('#addCustomerForm button[type="submit"]');
            const originalText = submitBtn ? submitBtn.innerHTML : 'Save';

            if (!managedByDirtySave && submitBtn) {
                submitBtn.disabled = true;
                submitBtn.innerHTML = '<span class="spinner-border spinner-border-sm me-2"></span>Saving to MikroTik...';
            }

            try {
                if (!form) throw new Error('Customer form was not found.');

                if (!form.checkValidity()) {
                    form.classList.add('was-validated');
                    throw new Error('Please complete all required customer fields.');
                }

                const valueOf = (id, fallback = '') => document.getElementById(id)?.value ?? fallback;
                const select = document.getElementById('packageSelect');
                const profile = String(valueOf('packageSelect')).trim();
                const option = select?.options?.[select.selectedIndex] || null;
                const editId = String(valueOf('customerEditId')).trim();
                if (!editId && customerAddCoverageScope() && form.dataset.coveragePrefill !== 'ready') {
                    throw new Error('The selected sub-zone has not been loaded. Return to Zones & Areas and try again.');
                }

                const payload = {
                    ...(isCustomerAdmin && (!editId || String(valueOf('customerPopSelect')).trim() !== String(document.getElementById('customerPopSelect')?.dataset.initialValue || '').trim()) ? { pop_id: String(valueOf('customerPopSelect')).trim() || null } : {}),
                    ...(document.getElementById('customerZoneSelect') ? { zone_id: String(valueOf('customerZoneSelect')).trim() || null } : {}),
                    name: String(valueOf('fullName')).trim(),
                    fullName: String(valueOf('fullName')).trim(),
                    phone: String(valueOf('phoneNumber')).trim(),
                    connectionDate: dateInputToIso(valueOf('connectionDate')) || '',
                    activationDate: dateInputToIso(valueOf('activationDate')) || '',
                    expirationDate: dateInputToIso(valueOf('expirationDate')) || '',
                    username: String(valueOf('username')).trim(),
                    password: String(valueOf('password')).trim(),
                    package: option?.textContent?.split(' — ৳')[0]?.trim() || profile,
                    profile,
                    packageProfile: profile,
                    email: String(valueOf('customerEmail')).trim(),


                    package_id: option?.dataset?.packageId || option?.value || '',
                    nid: String(valueOf('nidNumber')).trim(),
                    installationAddress: String(valueOf('installationAddress')).trim(),
                    latitude: String(valueOf('customerLatitude')).trim(),
                    longitude: String(valueOf('customerLongitude')).trim(),
                    locationUrl: String(valueOf('customerLocationUrl')).trim(),
                    sub_zone_id: (()=>{const el=document.getElementById('subZone');const v=String(el?.value||'').trim();return (v&&!v.startsWith('__legacy__:'))?Number(v):null;})(),
                    subZone: (()=>{const el=document.getElementById('subZone');return el?.selectedOptions?.[0]?.dataset?.subZoneName||'';})(),
                    fiberBox: String(valueOf('fiberBox')).trim(),
                    alternativePhone: String(valueOf('alternativePhone')).trim(),
                    oltDeviceId: String(valueOf('customerOltDevice')).trim() || undefined,
                    distributionBox: String(valueOf('fiberBox')).trim(),
                    fiberDropCore: String(valueOf('fiberDropCore')).trim(),
                    billingCycle: String(valueOf('customerBillingCycle')||'monthly'),
                    billingDurationDays: String(valueOf('customerBillingDays')).trim(),
                    durationLabel: selectedBillingDurationLabel || undefined,
                    billingStatus: String(valueOf('customerBillingStatus')||'unpaid'),
                    billingExpiryOverride: !Boolean(document.getElementById('customerAutoExpire')?.checked),
                    billing_expiry_override: !Boolean(document.getElementById('customerAutoExpire')?.checked),
                    disabled: !Boolean(document.getElementById('customerAccountEnabled')?.checked),
                    remarks: String(valueOf('customerRemarks')).trim(),
                    phoneVerificationToken: phoneVerification.state.token || undefined,
                    emailVerificationToken: emailVerification.state.token || undefined
                };

                const requiredFields = [
                    ['fullName', payload.fullName],
                    ['phoneNumber', payload.phone],
                    ['connectionDate', payload.connectionDate],
                    ['username', payload.username],
                    ['password', payload.password],
                    ['packageSelect', payload.profile],
                    ['activationDate', payload.activationDate],
                    ['expirationDate', payload.expirationDate]
                ];
                const missingField = requiredFields.find(([id, value]) =>
                    !document.getElementById(id) || !String(value || '').trim()
                );

                if (missingField) {
                    throw new Error('Customer form field is missing or empty: ' + missingField[0]);
                }

                if (duplicatePhoneState.exists) {
                    throw new Error(duplicatePhoneState.message || 'This phone number already belongs to an existing customer.');
                }

                if (!phoneVerification.isVerified()) {
                    throw new Error('Verify the phone number first. Send the WhatsApp code and enter it before saving.');
                }
                const emailValue = String(payload.email || '').trim();
                if (emailValue && !emailVerification.isVerified()) {
                    throw new Error('Verify the email address first. Send the code and enter it before saving.');
                }

                const endpoint = editId
                    ? '/api/customers/' + encodeURIComponent(editId)
                    : '/api/customers';

                const response = await fetch(endpoint, {
                    method: editId ? 'PUT' : 'POST',
                    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                    credentials: 'include',
                    body: JSON.stringify(payload)
                });

                const data = await response.json().catch(() => ({}));

                if (!response.ok || data.success === false) {
                    throw new Error(data.message || data.error || ('Server returned HTTP ' + response.status));
                }
                const photoCustomerKey = (data.customer && data.customer.id) || editId || '';
                let identityPhotoWarning = '';
                if (photoCustomerKey) {
                    identityPhotoWarning = await uploadIdentityPhotos(photoCustomerKey);
                    if (identityPhotoWarning) identityPhotosPreserveAfterReset = true;
                } else if (identityPhotosHaveChanges()) {
                    identityPhotoWarning = 'The saved customer id is missing, so the identity photos were not uploaded.';
                    identityPhotosPreserveAfterReset = true;
                }

                // A successful API response means the customer record is saved. If RouterOS is
                // temporarily unavailable, keep the saved record and show its pending status instead
                // of treating the save as a failure (which could cause duplicate retries).
                alert((data.message || (editId
                    ? 'Customer updated successfully in MikroTik.'
                    : 'Customer saved and provisioned successfully in MikroTik.'))
                    + (identityPhotoWarning ? '\n\nIdentity photos were not uploaded: ' + identityPhotoWarning : ''));

                resetCustomerForm();
                if(editId){const editModalEl=document.getElementById('customerEditFormModal');if(editModalEl&&window.bootstrap?.Modal)window.bootstrap.Modal.getOrCreateInstance(editModalEl).hide();}

                if (typeof loadCustomerSection === 'function') {
                    await loadCustomerSection('all', 'all_customer');
                } else if (typeof window.loadCustomers === 'function') {
                    await window.loadCustomers();
                }
            } catch (error) {
                console.error('[CUSTOMER UI] Submission error:', error);
                alert('Failed to Provision: ' + (error?.message || 'Unknown server or MikroTik error'));
                if (managedByDirtySave) throw error;
            } finally {
                if (!managedByDirtySave && submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.innerHTML = originalText;
                }
            }
        }

        // ---- Dynamic OLT Device & Splitter/TJ-Box suggestions for Add/Edit Customer ----
        let customerOltDataCache = { devices: [], splitters: [], loadedAt: 0 };
        async function loadCustomerNetworkOptions(force = false) {
            const oltSel = document.getElementById('customerOltDevice');
            const splitterList = document.getElementById('splitterBoxSuggestions');
            if (!oltSel && !splitterList) return;

            const fresh = !force && customerOltDataCache.loadedAt && (Date.now() - customerOltDataCache.loadedAt < 30000);
            if (!fresh) {
                try {
                    const devRes = await jsonFetch('/api/devices', { timeout: 10000 });
                    const list = Array.isArray(devRes) ? devRes : (Array.isArray(devRes?.devices) ? devRes.devices : []);
                    const olts = list.filter(d => String(d.deviceType || '').toLowerCase() === 'olt');
                    const labels = new Set();
                    await Promise.all(olts.map(async d => {
                        try {
                            const inv = await jsonFetch('/api/olt/' + encodeURIComponent(d.id) + '/inventory', { timeout: 12000 });
                            for (const o of (Array.isArray(inv?.onus) ? inv.onus : [])) {
                                if (o.splitterLabel) labels.add(String(o.splitterLabel).trim());
                                if (o.customer?.fiberBox) labels.add(String(o.customer.fiberBox).trim());
                            }
                        } catch (_) {}
                    }));
                    customerOltDataCache = {
                        devices: olts,
                        splitters: [...labels].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
                        loadedAt: Date.now()
                    };
                } catch (e) {
                    console.warn('[Customer Form] Dynamic OLT/splitter options unavailable:', e?.message || e);
                    return;
                }
            }

            if (oltSel) {
                const prevOlt = oltSel.value;
                oltSel.innerHTML = '<option value="">Select registered OLT (optional)</option>' +
                    customerOltDataCache.devices.map(d => '<option value="' + escapeHtml(d.id) + '">' + escapeHtml(d.name || ('OLT #' + d.id)) + (d.managementIp ? ' (' + escapeHtml(d.managementIp) + ')' : '') + '</option>').join('');
                if (prevOlt && customerOltDataCache.devices.some(d => String(d.id) === prevOlt)) oltSel.value = prevOlt;
            }
            if (splitterList) {
                splitterList.innerHTML = customerOltDataCache.splitters.map(l => '<option value="' + escapeHtml(l) + '"></option>').join('');
            }
        }
        window.loadCustomerNetworkOptions = loadCustomerNetworkOptions;
        document.getElementById('customerComplianceCollapse')?.addEventListener('show.bs.collapse', () => {
            void loadCustomerNetworkOptions();
        });


