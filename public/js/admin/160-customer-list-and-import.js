        function customerTitle(key) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            return translations[lang]?.[key] || translations.en[key] || key;
        }

        function getOrCreateModal(modalElement) {
            if (!modalElement || !window.bootstrap?.Modal) return null;
            return bootstrap.Modal.getInstance(modalElement) || new bootstrap.Modal(modalElement);
        }

        function formatBdPhoneNumber(phone) {
            if (!phone) return '—';
            try {
                let clean = String(phone).replace(/[^0-9]/g, '');
                if (clean.startsWith('00880')) clean = clean.substring(4);
                else if (clean.startsWith('880')) clean = clean.substring(2);
                else if (clean.startsWith('00')) clean = clean.substring(1);
                if (!clean.startsWith('0') && clean.length === 10) clean = '0' + clean;
                return clean || '—';
            } catch (e) {
                return String(phone || '—');
            }
        }

        function parseCustomerMetadata(user) {
            const rawComment = String(user?.comment || user?.full_name || user?.fullName || user?.name || '').trim();
            let displayName = String(user?.full_name || user?.fullName || user?.name || '-').trim() || '-';
            let displayPhone = formatBdPhoneNumber(user?.phone || user?.phoneNumber || '');
            if (rawComment.includes('|') || /Customer:/i.test(rawComment)) {
                const nameMatch = rawComment.match(/Customer:\s*([^|]+)/i);
                const phoneMatch = rawComment.match(/Phone:\s*([^|]+)/i);
                if (nameMatch?.[1]) displayName = nameMatch[1].trim();
                if (phoneMatch?.[1] && displayPhone === '—') displayPhone = formatBdPhoneNumber(phoneMatch[1].trim());
            }
            return { rawComment, displayName, displayPhone };
        }

        function formatDhakaExpiration(value, rawComment = '') {
            let raw = String(value ?? '').trim();
            if (!raw) {
                const expMatch = rawComment.match(/EXP:\s*([^|]+)/i);
                raw = expMatch?.[1]?.trim() || '';
            }
            if (!raw) return '-';
            if (/^(?:EXPIRED_|UNLIMITED)/i.test(raw)) return 'EXP: ' + raw;
            if (/^\d{2}\/\d{2}\/\d{4}$/.test(raw)) return 'EXP: ' + FazDate.formatDate(raw);
            try {
                const source = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + 'T00:00:00+06:00' : raw;
                const date = new Date(source);
                if (Number.isNaN(date.getTime())) return 'EXP: ' + raw;
                const dateFormatted = new Intl.DateTimeFormat('en-GB', {
                    timeZone: 'Asia/Dhaka', day: '2-digit', month: '2-digit', year: 'numeric'
                }).format(date);
                return 'EXP: ' + dateFormatted;
            } catch (_) {
                return 'EXP: ' + raw;
            }
        }

        const customerCalendar = new Intl.DateTimeFormat('en-CA', {timeZone:'Asia/Dhaka', year:'numeric', month:'2-digit', day:'2-digit'});
        function customerExpiry(user) {
            const raw = String(user?.expiration_date || user?.expiry_date || '').trim();
            const local = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
            const instant = /^\d{4}-\d{2}-\d{2}[T\s]/.test(raw) ? Date.parse(raw) : NaN;
            const date = local ? local[3] + '-' + local[2] + '-' + local[1]
                : Number.isFinite(instant) ? customerCalendar.format(instant) : raw;
            const today = customerCalendar.format(new Date());
            const days = /^\d{4}-\d{2}-\d{2}$/.test(date) ? (Date.parse(date) - Date.parse(today)) / 86400000 : NaN;
            return { date, today, days, expired: days <= 0 };
        }

        function customerStatus(user) {
            const validity = customerExpiry(user);
            const online = user?.liveSync === 'ok' ? Boolean(user.online)
                : user?.liveSync === 'partial' && user.online === true ? true : null;
            const { date: expiry, expired } = validity;
            // Ignore stale router/computed flags when the canonical customer expiry is still valid.
            if (expired || (!expiry && String(user?.computed_status || '').toLowerCase() === 'expired')) return { expiry: validity, key: 'expired_status', cls: 'bg-danger', online };
            if (online == null) return { expiry: validity, key: 'unknown_status', cls: 'bg-secondary', online };
            if (online) return { expiry: validity, key: 'online_status', cls: 'bg-success', online: true };
            return { expiry: validity, key: 'offline_status', cls: 'bg-secondary', online: false };
        }

        function isCustomerPaidCurrentCycle(user) {
            const billingStatus = String(user?.billing_status || '').trim().toLowerCase();
            const paidUntil = String(user?.paid_until || '').slice(0, 10);
            const { today, expired } = customerExpiry(user);
            const accountState = String(user?.status || '').trim().toLowerCase();
            const suspended = Boolean(user?.disabled || user?.pppoe_disabled) || ['expired','inactive','suspended','disabled','left','terminated','due'].includes(accountState);
            return billingStatus === 'paid' && /^\d{4}-\d{2}-\d{2}$/.test(paidUntil) && paidUntil > today && !suspended && !expired;
        }

        let customerSearchDebounceTimer = null;
        function scheduleCustomerSearch(query) {
            if (customerSearchDebounceTimer) clearTimeout(customerSearchDebounceTimer);
            customerSearchDebounceTimer = setTimeout(() => filterCustomerRows(query), 180);
        }
        function syncCustomerListQuery(query, status, pop) {
            try {
                if (!/^\/admin\/customers\//.test(window.location.pathname)) return;
                const params = new URLSearchParams(window.location.search);
                const page = params.get('page') || '';
                const next = window.FazAdminReturn
                    ? window.FazAdminReturn.withListState(window.location.pathname + window.location.search + window.location.hash,
                        { search: query || '', status: status || 'all', pop: pop || '', page }, window.location.origin)
                    : window.location.pathname;
                if (next !== window.location.pathname + window.location.search + window.location.hash) {
                    window.history.replaceState(window.history.state, '', next);
                }
            } catch (_) {}
        }
        function filterCustomerRows(query) {
            const q = String(query || '').trim().toLowerCase();
            const activeTab = document.querySelector('#customerBillingTabs button[data-billing-filter].active');
            const wanted = String(activeTab?.getAttribute('data-billing-filter') || 'all').toLowerCase();
            const subZone = customerCoverageScope()?.subZoneId;
            document.querySelectorAll('#customerFilterBody tr[data-customer-row]').forEach(row => {
                const rowStatus = String(row.getAttribute('data-billing-status') || 'unpaid').toLowerCase();
                const live = row.dataset.online;
                const matchesStatus = wanted === 'all' ||
                    (wanted === 'online' ? live === 'true' : wanted === 'offline' ? live === 'false' : rowStatus === wanted);
                const searchIndex = String(row.dataset.search || row.innerText || '').toLowerCase();
                const matchesSearch = !q || searchIndex.includes(q);
                const selectedPop=String(document.getElementById('customerPopFilter')?.value||'');
                const matchesPop=!selectedPop||(selectedPop==='direct'?(!row.dataset.popId||row.dataset.popName==='Direct'):String(row.dataset.popId||'')===selectedPop);
                const selectedZone=String(document.getElementById('customerZoneFilter')?.value||'');
                const matchesZone=!selectedZone||String(row.dataset.zoneId||'')===selectedZone;
                const matchesSubZone=!subZone||row.dataset.subZoneId===subZone;
                row.style.display=matchesStatus&&matchesSearch&&matchesPop&&matchesZone&&matchesSubZone?'':'none';
            });
            syncCustomerListQuery(query, wanted, document.getElementById('customerPopFilter')?.value || '');
        }

        async function openCustomerEditModal(customerId, usernameFallback) {
            const id=String(customerId||'').trim();
            if(!id&&!usernameFallback)return;
            try{
                const data=id?await jsonFetch('/api/customers/'+encodeURIComponent(id)+'/profile',{timeout:30000}):await jsonFetch('/api/customers/profile?username='+encodeURIComponent(usernameFallback),{timeout:30000});
                const customer=data.customer||{};
                const username=String(customer.username||usernameFallback||id).trim();
                if(!username)throw new Error('Customer username is missing.');
                await openCustomerProfile(username,data);
            }catch(error){alert(error.message||'Unable to open Customer 360 / Master Management Hub.');}
        }

        let customerEditFormOrigin=null;
        function ensureCustomerEditFormModal(){
            const form=document.getElementById('addCustomerForm'),modalEl=document.getElementById('customerEditFormModal'),body=document.getElementById('customerEditFormModalBody');
            if(!form||!modalEl||!body)throw new Error('Customer edit form modal is unavailable.');
            if(!customerEditFormOrigin)customerEditFormOrigin={parent:form.parentNode,next:form.nextSibling};
            if(form.parentNode!==body)body.appendChild(form);
            if(!modalEl.dataset.restoreBound){
                modalEl.addEventListener('hidden.bs.modal',()=>{
                    const f=document.getElementById('addCustomerForm'),origin=customerEditFormOrigin;
                    if(f&&origin?.parent)origin.parent.insertBefore(f,origin.next&&origin.next.parentNode===origin.parent?origin.next:null);
                    const editId=document.getElementById('customerEditId');if(editId)editId.value='';
                    const title=document.getElementById('customerEditFormModalTitle');if(title)title.textContent='Edit Customer';
                    const save=document.getElementById('saveCustomerBtn');if(save)save.innerHTML='<i class="bi bi-person-plus-fill me-1"></i><span>Save &amp; Provision Customer</span>';
                    if(window.__customerFormDirtyApi)window.__customerFormDirtyApi.setMode('create','<i class="bi bi-person-plus-fill me-1"></i><span>Save &amp; Provision Customer</span>');
                    customerEditFormOrigin=null;
                });
                modalEl.dataset.restoreBound='1';
            }
            return window.bootstrap?.Modal?.getOrCreateInstance(modalEl);
        }
        async function openCustomerEditForm(customerId,usernameFallback){
            // RouterOS IDs are not customer-table IDs and can collide with a
            // panel-created customer's numeric database ID. Resolve edits by
            // the selected PPPoE username, never by the row's router ID.
            const username=String(usernameFallback||customerId||'').trim();
            if(!username){alert('Customer ID or PPPoE username is missing.');return;}
            try{
                const data=await jsonFetch('/api/customers/profile?username='+encodeURIComponent(username)),customer=data.customer||{};
                if(!customer.username)throw new Error('Customer details could not be loaded for '+username+'.');
                await populateCustomerEditForm(customer,customer.username);
                const modal=ensureCustomerEditFormModal();
                if(!modal)throw new Error('Bootstrap modal is unavailable. Refresh the admin panel and try again.');
                modal.show();
            }catch(error){console.error('[Customer Edit Form]',error);alert(error.message||'Unable to open customer edit form.');}
        }

        async function deleteCustomer(customerId, username) {
            const id=String(customerId||'').trim(), name=String(username||'').trim();
            if(!id && !name)return;
            if(!name){alert('Cannot safely delete this customer: PPPoE username is missing. No records were changed.');return;}
            if(!confirm('Are you sure you want to permanently delete "'+name+'" from MikroTik and Database?'))return;
            const typedUsername=prompt('Type the exact PPPoE username "'+name+'" to confirm permanent deletion:');
            if(typedUsername===null)return;
            if(String(typedUsername).trim().toLowerCase()!==name.toLowerCase()){
                alert('Username did not match. No customer records were deleted.');
                return;
            }
            const row=Array.from(document.querySelectorAll('#customerFilterBody tr[data-customer-row]')).find(function(el){
                return String(el.dataset.customerId||el.dataset.id||'')===id;
            });
            const button=row?.querySelector('.action-delete-btn');
            if(button?.disabled)return;
            const run=async()=>{
                try{
                    // Await the server transaction completely before mutating local state.
                    const data=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id||name),{
                        method:'DELETE',
                        headers:{'Content-Type':'application/json'},
                        body:JSON.stringify({username:name})
                    });

                    window.__deletedCustomerIds = window.__deletedCustomerIds instanceof Set ? window.__deletedCustomerIds : new Set();
                    window.__deletedCustomerUsernames = window.__deletedCustomerUsernames instanceof Set ? window.__deletedCustomerUsernames : new Set();
                    if(id)window.__deletedCustomerIds.add(id);
                    if(name)window.__deletedCustomerUsernames.add(name.toLowerCase());

                    currentCustomerUsers = (currentCustomerUsers||[]).filter(function(user){
                        return String(user?.customer_id||user?.id||'')!==id && String(user?.username||'').toLowerCase()!==name.toLowerCase();
                    });
                    if(Array.isArray(window.cachedCustomers)){
                        window.cachedCustomers = window.cachedCustomers.filter(function(user){
                            return String(user?.customer_id||user?.id||'')!==id && String(user?.username||'').toLowerCase()!==name.toLowerCase();
                        });
                    }

                    // Remove the exact row immediately; the deleted-id guard also blocks
                    // a stale in-flight polling response from rendering it again.
                    document.querySelectorAll('#customerFilterBody tr[data-customer-row]').forEach(function(el){
                        const rowId=String(el.dataset.customerId||el.dataset.id||'');
                        const rowUsername=String(el.dataset.username||'').toLowerCase();
                        if((id&&rowId===id)||(name&&rowUsername===name.toLowerCase()))el.remove();
                    });

                    if(typeof showCustomerActionToast==='function')showCustomerActionToast(data.message||'Customer deleted successfully.');
                    else alert(data.message||'Customer deleted successfully.');
                }catch(error){
                    alert(error.message||'Unable to delete customer.');
                }
            };
            if(button&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(button,run,{busyLabel:'Deleting…'});
            return run();
        }

        window.openCustomerRenewalModal = function(customerId, username, price) {
            const id = String(customerId || '').trim();
            if (!id) { alert('Customer ID is missing.'); return; }
            const modalEl = document.getElementById('mobileCustomerRenewalModal');
            const form = document.getElementById('mobileCustomerRenewalForm');
            if (!modalEl || !form || !window.bootstrap?.Modal) { alert('Payment modal is unavailable. Please refresh the admin panel.'); return; }
            form.reset();
            document.getElementById('mobileRenewCustomerId').value = id;
            document.getElementById('mobileRenewCustomerName').textContent = String(username || id);
            document.getElementById('mobileRenewAmount').value = Number(price) > 0 ? Number(price).toFixed(2) : '';
            document.getElementById('mobileRenewTrx').required = false;
            document.getElementById('mobileRenewMethod').onchange = function() {
                document.getElementById('mobileRenewTrx').required = this.value !== 'CASH';
            };
            window.bootstrap.Modal.getOrCreateInstance(modalEl).show();
        };
        document.addEventListener('DOMContentLoaded', function bindMobileCustomerRenewalForm() {
            const form = document.getElementById('mobileCustomerRenewalForm');
            if (!form || form.dataset.bound === '1') return;
            form.dataset.bound = '1';
            form.addEventListener('submit', async function(event) {
                event.preventDefault();
                event.stopPropagation();
                const id = String(document.getElementById('mobileRenewCustomerId').value || '').trim();
                const amount = Number(document.getElementById('mobileRenewAmount').value);
                const method = String(document.getElementById('mobileRenewMethod').value || 'CASH').toUpperCase();
                const trx = String(document.getElementById('mobileRenewTrx').value || '').trim();
                if (!id || !Number.isFinite(amount) || amount <= 0) { alert('Enter a valid customer and payment amount.'); return; }
                if (method !== 'CASH' && !trx) { alert('Transaction ID is required for mobile banking.'); return; }
                const button = document.getElementById('mobileRenewSubmit');
                const run = async () => {
                    try {
                        const data = window.assertJsonOk(await jsonFetch('/api/customers/' + encodeURIComponent(id) + '/renew', {
                            method: 'POST',
                            timeout: 120000,
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ amount, paymentMethod: method, trxId: trx || 'CASH-RENEW-' + Date.now() })
                        }));
                        window.bootstrap.Modal.getInstance(document.getElementById('mobileCustomerRenewalModal'))?.hide();
                        if (typeof showCustomerActionToast === 'function') showCustomerActionToast(data.message || 'Payment recorded and customer renewed.');
                        await refreshCustomerSection();
                    } catch (error) {
                        alert(error.message || 'Unable to record payment / renew customer.');
                    }
                };
                if (button && window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(button, run, { busyLabel: 'Renewing…' });
                else await run();
            });
        });

        function renewalDateIso(value){const raw=String(value||'').trim();if(/^\d{4}-\d{2}-\d{2}$/.test(raw))return raw;const m=raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);if(m)return m[3]+'-'+m[2]+'-'+m[1];if(/^\d{4}-\d{2}-\d{2}[T\s]/.test(raw)){const d=new Date(raw);if(!Number.isNaN(d.getTime()))return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(d);}return '';}
        function previewRenewalExpiry(expiry,cycleValue,durationValue){const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());let base=renewalDateIso(expiry);if(!base||base<today)base=today;const cycle=String(cycleValue||'monthly').trim().toLowerCase(),fixed=cycle==='15_days'?15:cycle==='30_days'?30:null;if(cycle==='custom_days'||fixed!==null){const days=fixed===null?Number.parseInt(durationValue,10):fixed;if(Number.isInteger(days)&&days>0&&days<=3650){const [y,m,d]=base.split('-').map(Number),n=new Date(Date.UTC(y,m-1,d+days));return [n.getUTCFullYear(),String(n.getUTCMonth()+1).padStart(2,'0'),String(n.getUTCDate()).padStart(2,'0')].join('-');}}const [y,m,d]=base.split('-').map(Number),n=new Date(Date.UTC(y,m,1)),ty=n.getUTCFullYear(),tm=n.getUTCMonth()+1;return [ty,String(tm).padStart(2,'0'),String(Math.min(d,new Date(Date.UTC(ty,tm,0)).getUTCDate())).padStart(2,'0')].join('-');}
        function renewalDateLabel(value){const iso=renewalDateIso(value);if(!iso)return 'Not available';const [y,m,d]=iso.split('-').map(Number);return new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Dhaka',day:'2-digit',month:'short',year:'numeric'}).format(new Date(Date.UTC(y,m-1,d,6)));}
        window.handleOpenRenewConfirm=async function(customer,triggerButton){if(window.__renewConfirmLoading)return;const selected=customer||{},id=String(selected.id||'').trim();if(!id){alert('Customer ID is missing.');return;}const modal=document.getElementById('customerRenewConfirmModal'),submit=document.getElementById('renewConfirmSubmit');if(!modal||!submit||!window.bootstrap?.Modal){alert('Renewal confirmation is unavailable. Please refresh the page.');return;}const state={id,username:String(selected.username||id),name:String(selected.name||selected.username||'Customer'),price:Number(selected.price||0),expiry:String(selected.expiry||''),cycle:'monthly',duration:null,button:triggerButton||null,ready:false};window.__renewConfirmState=state;document.getElementById('renewConfirmName').textContent=state.name;document.getElementById('renewConfirmUsername').textContent=state.username;document.getElementById('renewConfirmRate').textContent=state.price>0?'৳ '+state.price.toFixed(2):'Loading…';document.getElementById('renewConfirmExpiry').textContent=renewalDateLabel(previewRenewalExpiry(state.expiry,'monthly'));document.getElementById('renewConfirmStatus').textContent='Loading current package and billing details…';submit.disabled=true;submit.innerHTML='<span class="spinner-border spinner-border-sm me-1" aria-hidden="true"></span>Loading…';window.bootstrap.Modal.getOrCreateInstance(modal).show();window.__renewConfirmLoading=true;try{const details=await jsonFetch('/api/customers/'+encodeURIComponent(id)+'/profile'),c=details.customer||{},pkg=details.package||{};state.name=String(c.fullName||c.full_name||c.name||c.username||state.name);state.username=String(c.username||c.pppoeUsername||c.pppoe_username||state.username);state.price=Number(pkg.price??c.monthly_bill??c.monthlyBill??state.price);state.expiry=String(c.expirationDate||c.expiration_date||c.expiry_date||c.billing_expiry_date||state.expiry);state.cycle=String(c.billingCycle||c.billing_cycle||'monthly');state.duration=c.billingDurationDays??c.billing_duration_days??null;if(!Number.isFinite(state.price)||state.price<=0)throw new Error('Package rate is unavailable for this customer.');document.getElementById('renewConfirmName').textContent=state.name;document.getElementById('renewConfirmUsername').textContent=state.username;document.getElementById('renewConfirmRate').textContent='৳ '+state.price.toFixed(2);document.getElementById('renewConfirmExpiry').textContent=renewalDateLabel(previewRenewalExpiry(state.expiry,state.cycle,state.duration));document.getElementById('renewConfirmStatus').textContent='This will record a cash payment and renew the current package for one billing period.';state.ready=true;submit.disabled=false;submit.innerHTML='<i class="bi bi-check2-circle me-1"></i>Confirm Renewal';}catch(error){document.getElementById('renewConfirmStatus').textContent=error.message||'Unable to load renewal details.';submit.disabled=true;submit.innerHTML='<i class="bi bi-exclamation-circle me-1"></i>Unavailable';}finally{window.__renewConfirmLoading=false;}};
        document.addEventListener('DOMContentLoaded',function bindRenewConfirmation(){const modal=document.getElementById('customerRenewConfirmModal'),submit=document.getElementById('renewConfirmSubmit');if(!modal||!submit)return;submit.addEventListener('click',async function(){const state=window.__renewConfirmState;if(!state||!state.ready||submit.disabled)return;const run=async()=>{const ok=await quickRenewCustomer(state.id,state.price,{skipConfirm:true,button:state.button});if(ok){window.bootstrap.Modal.getInstance(modal)?.hide();state.ready=false;}return ok;};if(window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(submit,run,{busyLabel:'Renewing…'});else await run();});modal.addEventListener('hidden.bs.modal',function(){window.__renewConfirmState=null;window.__renewConfirmLoading=false;});});

        async function quickRenewCustomer(customerId, packagePrice, options) {
            const opts=options||{},id=String(customerId||'').trim();if(!id)return false;
            let price=Number(packagePrice||0),name='Customer';
            const localUser=currentCustomerUsers.find(function(u){return String(u.customer_id||u.id||'')===id;});
            name=String(localUser?.full_name||localUser?.fullName||localUser?.name||localUser?.username||name);
            if(!Number.isFinite(price)||price<=0){try{const details=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/profile');price=Number(details.package?.price||details.customer?.monthly_bill||0);name=String(details.customer?.fullName||details.customer?.full_name||details.customer?.name||details.customer?.username||name);}catch(error){alert(error.message||'Unable to load customer package price.');return false;}}
            if(!Number.isFinite(price)||price<=0){alert('Package price is unavailable.');return false;}
            if(!opts.skipConfirm&&!confirm('Renew '+name+' for 1 Month (৳'+price.toFixed(2)+')?'))return false;
            const row=Array.from(document.querySelectorAll('#customerFilterBody tr[data-customer-row]')).find(function(el){return String(el.dataset.id||'')===id;});
            const button=opts.button||row?.querySelector('.action-renew-btn, .mc-pay');
            const run=async()=>{
                try{const data=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/renew',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({amount:price,paymentMethod:'CASH',trxId:'CASH-RENEW-'+Date.now()}),timeout:120000});await refreshCustomerSection();if(typeof showCustomerActionToast==='function')showCustomerActionToast(data.message||'Customer renewed successfully.');else alert(data.message||'Customer renewed successfully.');return true;}
                catch(error){alert(error.message||'Unable to renew customer.');return false;}
            };
            if(button&&window.FazDirtySave&&window.FazDirtySave.runAction){const res=await window.FazDirtySave.runAction(button,run,{busyLabel:'Renewing…'});return Boolean(res);}
            return run();
        }

        try {
            window.openCustomerEditModal=openCustomerEditModal;
        window.openCustomerEditForm=openCustomerEditForm;
            window.deleteCustomer=deleteCustomer;
            window.quickRenewCustomer=quickRenewCustomer;
        } catch (actionInitError) {
            console.error('[Customer Actions] Initialization failed:', actionInitError);
        }

        try {
        window.deleteCustomer=deleteCustomer;
        window.quickRenewCustomer=quickRenewCustomer;

        if(!window.__customerActionDelegationBound){
            document.addEventListener('click',async function(event){
                const profileLink=event.target.closest('.customer-profile-link');
                const editBtn=event.target.closest('.action-edit-btn');
                const paidBtn=event.target.closest('.action-paid-btn');
                const viewBtn=event.target.closest('.action-view-btn');
                if(editBtn){
                    event.preventDefault();
                    event.stopPropagation();
                    const customerId=String(editBtn.dataset.id||'').trim();
                    const username=String(editBtn.dataset.username||'').trim();
                    if(editBtn.disabled)return;
                    if(typeof window.openCustomerEditModal==='function'&&(customerId||username)){
                        window.openCustomerEditModal(customerId,username);
                    }else if(username){
                        window.openCustomerProfile(username);
                    }else{
                        alert('Customer ID or PPPoE username is missing.');
                    }
                    return;
                }
                const username=String((profileLink||paidBtn||viewBtn)?.dataset?.username||'').trim();
                if(!username)return;
                if(profileLink){
                    // Customer 360 is a dedicated page, not the missing editCustomerModal.
                    // Follow the standard server route so the browser requests /admin/customers/:username.
                    event.preventDefault();
                    if(window.FazAdminReturn)window.FazAdminReturn.saveCurrent();
                    window.location.href=profileLink.href;
                    return;
                }
                if(paidBtn){
                    event.preventDefault();
                    event.stopPropagation();
                    if(String(paidBtn.dataset.status||'').toLowerCase()==='paid')return;
                    if(!confirm('Mark "'+username+'" as paid for the current billing cycle?'))return;
                    const prevHtml=paidBtn.innerHTML;
                    let marked=false;
                    const run=async()=>{
                        try{
                            const data=window.assertJsonOk(await jsonFetch('/api/customers/mark-paid',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username}),timeout:120000}));
                            marked=true;
                            paidBtn.innerHTML='Paid';paidBtn.dataset.status='Paid';paidBtn.title='Already paid for current cycle';
                            paidBtn.classList.remove('btn-danger','btn-outline-success');paidBtn.classList.add('btn-success','text-white');
                            const billingBadge=paidBtn.closest('tr')?.querySelector('.customer-billing-badge');
                            if(billingBadge){billingBadge.className='badge bg-success-subtle text-success border customer-billing-badge ms-1';billingBadge.textContent='Paid';}
                            if(data.message)console.info(data.message);
                        }catch(error){alert(error.message||'Unable to mark bill as paid.');}
                    };
                    if(window.FazDirtySave&&window.FazDirtySave.runAction){
                        await window.FazDirtySave.runAction(paidBtn,run,{busyLabel:'Saving…',keepHtmlOnSuccess:true});
                        if(!marked&&paidBtn.isConnected&&paidBtn.dataset.status!=='Paid')paidBtn.innerHTML=prevHtml;
                    }else await run();
                    return;
                }
                if(viewBtn){event.preventDefault();viewCustomerDetails(encodeURIComponent(username));}
            });
            window.__customerActionDelegationBound=true;
        }
        } catch (actionBindingError) {
            console.error('[Customer Actions] Event binding failed:', actionBindingError);
        }

        function customerBillingCounts(users) {
            return (users || []).reduce(function(counts, user) {
                const status = String(user?.billing_status || 'unpaid').toLowerCase();
                if (status === 'paid') counts.paid++; else if (status === 'due') counts.due++; else counts.unpaid++;
                const online = customerStatus(user).online;
                if (online === true) counts.online++;
                if (online === false) counts.offline++;
                counts.all++; return counts;
            }, {all:0,paid:0,due:0,unpaid:0,offline:0,online:0});
        }

        function setCustomerBillingFilter(status, button) {
            const wanted = String(status || 'all').toLowerCase();
            document.querySelectorAll('#customerBillingTabs button[data-billing-filter]').forEach(function(btn) {
                const active = btn.getAttribute('data-billing-filter') === wanted;
                btn.classList.toggle('active', active);
                btn.setAttribute('aria-pressed', active ? 'true' : 'false');
            });
            // One combined filtering path prevents search from revealing rows excluded by the tab.
            filterCustomerRows(document.getElementById('customerLiveSearch')?.value || '');
        }
        function exportAllCustomersCsv() {
            // Apply a pending debounced search before reading the filtered DOM.
            filterCustomerRows(document.getElementById('customerLiveSearch')?.value || '');
            const byId = new Map(currentCustomerUsers.map(user => [String(user.customer_id || user.id || user.username), user]));
            const users = Array.from(document.querySelectorAll('#customerFilterBody tr[data-customer-row]'))
                .filter(row => !row.hidden && row.style.display !== 'none')
                .map(row => byId.get(row.dataset.customerId || row.dataset.username)).filter(Boolean);
            if (!Array.isArray(users) || !users.length) {
                alert('There are no customer records to export.');
                return;
            }
            const columns = [
                ['Customer Name', user => parseCustomerMetadata(user).displayName || user.full_name || user.name || ''],
                ['Phone', user => parseCustomerMetadata(user).displayPhone || user.phone || ''],
                ['PPPoE Username', user => user.username || ''],
                ['Package / Profile', user => user.package_name || user.profile || ''],
                ['IP Address', user => user.session_ip || user.remote_address || user.remoteAddress || ''],
                ['MAC / Caller ID', user => user.session_caller_id || user.caller_id || user.mac || user.router_mac || ''],
                ['Status', user => String(user.billing_status || 'unpaid')],
                ['Validity Date', user => user.expiry_date || user.expiration_date || '']
            ];
            const csvCell = value => {
                const raw = String(value ?? '');
                const safe = /^\s*[=+@\-\t\r\n]/.test(raw) ? "'" + raw : raw;
                return '"' + safe.replace(/"/g, '""') + '"';
            };
            const csv = [columns.map(column => csvCell(column[0])).join(',')].concat(
                users.map(user => columns.map(column => csvCell(column[1](user))).join(','))
            ).join('\r\n');
            const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'faz-network-customers-' + new Date().toISOString().slice(0, 10) + '.csv';
            document.body.appendChild(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(url);
        }

        // ---- P0-4 Customer CSV Import Wizard (4 steps) ----
        const CUSTOMER_IMPORT_FIELDS = [
            ['fullName', 'Customer Name', ['customer name', 'name', 'full name', 'fullname']],
            ['phone', 'Phone', ['phone', 'mobile', 'phone number', 'contact']],
            ['username', 'PPPoE Username', ['pppoe username', 'username', 'user name', 'user id', 'userid']],
            ['password', 'PPPoE Password', ['pppoe password', 'password', 'pass']],
            ['package', 'Package', ['package', 'package name', 'profile', 'plan']],
            ['pop', 'POP', ['pop', 'pop name']],
            ['connectionDate', 'Connection Date', ['connection date', 'activation date', 'start date', 'join date']],
            ['expirationDate', 'Expiry Date', ['expiry date', 'expiration date', 'expire date', 'validity date', 'validity']],
            ['email', 'Email', ['email', 'e-mail']],
            ['address', 'Address', ['address', 'installation address']],
            ['areaZone', 'Area', ['area', 'area zone', 'zone']],
            ['nid', 'NID', ['nid', 'national id']],
            ['remarks', 'Remarks', ['remarks', 'note', 'notes', 'comment']]
        ];
        let customerImportState = { headers: [], rows: [], mapping: {}, validation: null };

        function customerImportT(key, fallback) {
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const dict = (translations && (translations[lang] || translations.en)) || {};
            return dict[key] || fallback;
        }

        // Minimal RFC-4180 CSV parser: quoted cells, escaped quotes, CRLF.
        function parseCustomerImportCsv(text) {
            const rows = [];
            let row = [], cell = '', inQuotes = false;
            const src = String(text || '').replace(/^﻿/, '');
            for (let i = 0; i < src.length; i++) {
                const ch = src[i];
                if (inQuotes) {
                    if (ch === '"') {
                        if (src[i + 1] === '"') { cell += '"'; i++; }
                        else inQuotes = false;
                    } else cell += ch;
                } else if (ch === '"') inQuotes = true;
                else if (ch === ',') { row.push(cell); cell = ''; }
                else if (ch === '\n' || ch === '\r') {
                    if (ch === '\r' && src[i + 1] === '\n') i++;
                    row.push(cell); cell = '';
                    if (row.some(c => String(c).trim() !== '')) rows.push(row);
                    row = [];
                } else cell += ch;
            }
            row.push(cell);
            if (row.some(c => String(c).trim() !== '')) rows.push(row);
            return rows;
        }

        function openCustomerImportWizard() {
            let modal = document.getElementById('customerImportModal');
            if (!modal) {
                modal = document.createElement('div');
                modal.className = 'modal fade';
                modal.id = 'customerImportModal';
                modal.tabIndex = -1;
                modal.innerHTML = '<div class="modal-dialog modal-dialog-centered modal-xl modal-dialog-scrollable"><div class="modal-content">' +
                    '<div class="modal-header"><h5 class="modal-title fw-bold">' + escapeHtml(customerImportT('customer_import_title', 'Import Customers (CSV)')) + '</h5>' +
                    '<button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>' +
                    '<div class="modal-body" id="customerImportBody"></div>' +
                    '<div class="modal-footer" id="customerImportFooter"></div></div></div>';
                document.body.appendChild(modal);
            }
            customerImportState = { headers: [], rows: [], mapping: {}, validation: null };
            renderCustomerImportStep(1);
            (bootstrap.Modal.getInstance(modal) || new bootstrap.Modal(modal)).show();
        }

        function renderCustomerImportStep(step) {
            const body = document.getElementById('customerImportBody');
            const footer = document.getElementById('customerImportFooter');
            if (!body || !footer) return;
            const t = customerImportT;
            const steps = [t('customer_import_step_upload', 'Upload'), t('customer_import_step_mapping', 'Column Mapping'), t('customer_import_step_preview', 'Validation Preview'), t('customer_import_step_done', 'Result')];
            const stepper = '<div class="d-flex flex-wrap gap-2 mb-3">' + steps.map((label, i) =>
                '<span class="badge ' + (i + 1 === step ? 'text-bg-primary' : 'text-bg-secondary') + '">' + (i + 1) + '. ' + escapeHtml(label) + '</span>').join('') + '</div>';

            if (step === 1) {
                body.innerHTML = stepper +
                    '<p class="text-muted">' + escapeHtml(t('customer_import_csv_only', 'CSV files only. XLSX is not supported yet — save the sheet as CSV first.')) + '</p>' +
                    '<div class="mb-3"><a class="btn btn-outline-secondary btn-sm" href="/api/customers/import/template"><i class="bi bi-download me-1"></i>' + escapeHtml(t('customer_import_template', 'Download sample template')) + '</a></div>' +
                    '<input type="file" id="customerImportWizardFile" class="form-control" accept=".csv,text/csv">' +
                    '<div id="customerImportFileError" class="alert alert-warning py-2 mt-3 d-none" role="alert"></div>';
                footer.innerHTML = '<button type="button" class="btn btn-light border" data-bs-dismiss="modal">' + escapeHtml(t('cancel', 'Cancel')) + '</button>' +
                    '<button type="button" class="btn btn-primary" id="customerImportNext1">' + escapeHtml(t('customer_import_next', 'Next')) + '</button>';
                document.getElementById('customerImportNext1').onclick = async () => {
                    const input = document.getElementById('customerImportWizardFile');
                    const file = input && input.files && input.files[0];
                    if (!file) { const e = document.getElementById('customerImportFileError'); if (e) { e.textContent = t('customer_import_choose_file', 'Choose a CSV file first.'); e.classList.remove('d-none'); } input && input.focus(); return; }
                    const parsed = parseCustomerImportCsv(await file.text());
                    if (parsed.length < 2) { alert(t('customer_import_empty', 'The CSV has no data rows.')); return; }
                    customerImportState.headers = parsed[0].map(h => String(h).trim());
                    customerImportState.rows = parsed.slice(1);
                    customerImportState.mapping = {};
                    CUSTOMER_IMPORT_FIELDS.forEach(([field, , aliases]) => {
                        const idx = customerImportState.headers.findIndex(h => aliases.includes(h.toLowerCase()));
                        if (idx >= 0) customerImportState.mapping[field] = idx;
                    });
                    renderCustomerImportStep(2);
                };
            } else if (step === 2) {
                const options = selected => '<option value="-1">—</option>' + customerImportState.headers.map((h, i) =>
                    '<option value="' + i + '"' + (selected === i ? ' selected' : '') + '>' + escapeHtml(h) + '</option>').join('');
                body.innerHTML = stepper + '<div class="row g-3">' + CUSTOMER_IMPORT_FIELDS.map(([field, label]) =>
                    '<div class="col-md-4"><label class="form-label">' + escapeHtml(label) + '</label>' +
                    '<select class="form-select customer-import-map" data-field="' + field + '">' + options(customerImportState.mapping[field]) + '</select></div>').join('') + '</div>' +
                    '<p class="text-muted mt-3 mb-0">' + customerImportState.rows.length + ' ' + escapeHtml(t('customer_import_rows_found', 'rows found')) + '</p>';
                footer.innerHTML = '<button type="button" class="btn btn-light border" id="customerImportBack2">' + escapeHtml(t('customer_import_back', 'Back')) + '</button>' +
                    '<button type="button" class="btn btn-primary" id="customerImportNext2">' + escapeHtml(t('customer_import_validate', 'Validate')) + '</button>';
                document.getElementById('customerImportBack2').onclick = () => renderCustomerImportStep(1);
                const next2Btn = document.getElementById('customerImportNext2');
                if (next2Btn) next2Btn.onclick = async () => {
                    const run = async () => {
                        document.querySelectorAll('.customer-import-map').forEach(sel => {
                            const idx = Number(sel.value);
                            if (idx >= 0) customerImportState.mapping[sel.dataset.field] = idx;
                            else delete customerImportState.mapping[sel.dataset.field];
                        });
                        try {
                            const data = await window.jsonFetchStrict('/api/customers/import/dry-run', { method: 'POST', timeout: 120000, body: JSON.stringify({ rows: customerImportMappedRows() }) });
                            customerImportState.validation = data;
                            renderCustomerImportStep(3);
                        } catch (err) {
                            alert(err.message || 'Validation failed.');
                        }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(next2Btn, run, { busyLabel: 'Validating…' });
                    else await run();
                };
            } else if (step === 3) {
                const v = customerImportState.validation || { rows: [], validCount: 0, errorCount: 0 };
                const shown = v.rows.slice(0, 200);
                body.innerHTML = stepper +
                    '<div class="alert alert-info py-2">' + escapeHtml(t('customer_import_valid', 'Valid')) + ': <strong>' + v.validCount + '</strong> · ' +
                    escapeHtml(t('customer_import_errors', 'Errors')) + ': <strong>' + v.errorCount + '</strong></div>' +
                    '<div class="table-responsive"><table class="table table-sm align-middle"><thead><tr><th>#</th><th>' + escapeHtml(t('customer_import_col_name', 'Name')) + '</th><th>' + escapeHtml(t('customer_import_col_phone', 'Phone')) + '</th><th>' + escapeHtml(t('customer_import_col_username', 'Username')) + '</th><th>' + escapeHtml(t('customer_import_col_package', 'Package')) + '</th><th>' + escapeHtml(t('customer_import_col_status', 'Status')) + '</th></tr></thead><tbody>' +
                    shown.map(r => '<tr><td>' + r.row + '</td><td>' + escapeHtml(r.fullName) + '</td><td>' + escapeHtml(r.phone) + '</td><td>' + escapeHtml(r.username) + '</td><td>' + escapeHtml(r.package) + '</td><td>' +
                        (r.valid ? '<span class="badge text-bg-success">OK</span>' : '<span class="badge text-bg-danger">' + escapeHtml(r.errors.join(', ')) + '</span>') + '</td></tr>').join('') +
                    '</tbody></table></div>' +
                    (v.errorCount ? '<button type="button" class="btn btn-outline-danger btn-sm" id="customerImportErrorCsv"><i class="bi bi-download me-1"></i>' + escapeHtml(t('customer_import_error_csv', 'Download error CSV')) + '</button>' : '');
                footer.innerHTML = '<button type="button" class="btn btn-light border" id="customerImportBack3">' + escapeHtml(t('customer_import_back', 'Back')) + '</button>' +
                    '<button type="button" class="btn btn-success" id="customerImportCommit"' + (v.validCount ? '' : ' disabled') + '>' + escapeHtml(t('customer_import_commit', 'Import valid rows')) + ' (' + v.validCount + ')</button>';
                document.getElementById('customerImportBack3').onclick = () => renderCustomerImportStep(2);
                const errorBtn = document.getElementById('customerImportErrorCsv');
                if (errorBtn) errorBtn.onclick = downloadCustomerImportErrors;
                const commitBtn = document.getElementById('customerImportCommit');
                if (commitBtn) commitBtn.onclick = async () => {
                    const run = async () => {
                        try {
                            const data = await window.jsonFetchStrict('/api/customers/import/commit', { method: 'POST', timeout: 120000, body: JSON.stringify({ rows: customerImportMappedRows() }) });
                            customerImportState.result = data;
                            renderCustomerImportStep(4);
                        } catch (err) {
                            alert(err.message || 'Import failed.');
                        }
                    };
                    if (window.FazDirtySave && window.FazDirtySave.runAction) await window.FazDirtySave.runAction(commitBtn, run, { busyLabel: 'Importing…' });
                    else await run();
                };
            } else {
                const r = customerImportState.result || {};
                body.innerHTML = stepper + '<div class="alert alert-success">' +
                    escapeHtml(t('customer_import_inserted', 'Imported')) + ': <strong>' + (r.inserted || 0) + '</strong> · ' +
                    escapeHtml(t('customer_import_skipped', 'Skipped (errors/conflicts)')) + ': <strong>' + ((r.errorCount || 0) + (r.skippedConflicts || 0)) + '</strong></div>' +
                    '<p class="text-muted mb-0">' + escapeHtml(t('customer_import_unverified_note', 'Imported customers are unverified and pending router provisioning. Use Sync from Panel to push them to MikroTik.')) + '</p>';
                footer.innerHTML = '<button type="button" class="btn btn-primary" data-bs-dismiss="modal">' + escapeHtml(t('customer_import_close', 'Close')) + '</button>';
                if (typeof refreshCustomerSection === 'function') refreshCustomerSection();
            }
        }

        function customerImportMappedRows() {
            return customerImportState.rows.map(cells => {
                const row = {};
                CUSTOMER_IMPORT_FIELDS.forEach(([field]) => {
                    const idx = customerImportState.mapping[field];
                    row[field] = idx == null ? '' : String(cells[idx] == null ? '' : cells[idx]).trim();
                });
                return row;
            });
        }

        function downloadCustomerImportErrors() {
            const v = customerImportState.validation || { rows: [] };
            const cell = value => '"' + String(value == null ? '' : value).replace(/"/g, '""') + '"';
            const lines = [['Row', 'Name', 'Phone', 'Username', 'Package', 'POP', 'Errors'].map(cell).join(',')];
            v.rows.filter(r => !r.valid).forEach(r => lines.push([r.row, r.fullName, r.phone, r.username, r.package, r.pop, r.errors.join('; ')].map(cell).join(',')));
            const url = URL.createObjectURL(new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' }));
            const link = document.createElement('a');
            link.href = url;
            link.download = 'customer-import-errors.csv';
            document.body.appendChild(link);
            link.click();
            link.remove();
            URL.revokeObjectURL(url);
        }

        function handleCustomerImportSelection(input) {
            if (input) input.value = '';
            openCustomerImportWizard();
        }

        function customerCoverageScope() {
            if (window.location.pathname.replace(/\/+$/, '') !== '/admin/customers/all') return null;
            const params = new URLSearchParams(window.location.search);
            const validId = value => /^\d+$/.test(value || '') && Number.isSafeInteger(Number(value)) && Number(value) > 0;
            const zoneId = params.get('zone_id');
            const subZoneId = params.get('sub_zone_id');
            if (!validId(zoneId) || (subZoneId !== null && !validId(subZoneId))) return null;
            return { zoneId, subZoneId };
        }
        function renderCustomerTable(users, liveSync) {
            const staff = customerActorRole === 'staff';
            const availability = liveSync === 'partial' ? 'Partial live status' : 'Live status unavailable';
            const liveUnavailable = ['online','offline'].includes(currentCustomerFilter) && liveSync !== 'ok';
            const sourceUsers = Array.isArray(users) ? users : [];
            const deletedIds = window.__deletedCustomerIds instanceof Set ? window.__deletedCustomerIds : new Set();
            const deletedUsernames = window.__deletedCustomerUsernames instanceof Set ? window.__deletedCustomerUsernames : new Set();
            const visibleUsers = sourceUsers.filter(function(user) {
                const id = String(user?.customer_id || user?.id || '').trim();
                const username = String(user?.username || '').trim().toLowerCase();
                return !deletedIds.has(id) && !deletedUsernames.has(username);
            }).map(user => ({ ...user, liveSync }));
            currentCustomerUsers = visibleUsers;
            window.cachedCustomers = visibleUsers.slice();
            const lang = localStorage.getItem('faz_preferred_lang') || 'en';
            const t = translations[lang] || translations.en;
            const counts=customerBillingCounts(visibleUsers);
            const coverageScope = customerCoverageScope();
            const coverageZone = coverageScope && (customerZoneOptions || []).find(z => String(z.id) === coverageScope.zoneId);
            const coverageSubZone = coverageScope?.subZoneId && (coverageZone?.sub_zones || []).find(s => String(s.id) === coverageScope.subZoneId);
            const coverageLabel = coverageScope && (coverageScope.subZoneId ? coverageSubZone?.name || 'Sub-zone #' + coverageScope.subZoneId : coverageZone?.name || 'Zone #' + coverageScope.zoneId);
            const content = document.getElementById('view-customer-filter');
            if (!content) return;
            content.innerHTML = `
                    <div class="card card-custom">
                        <div class="card-custom-header customer-enterprise-header">
                            <div class="customer-header-left">
                                <i class="bi bi-people text-success fs-5"></i>
                                <span class="fw-bold" data-key="customer_table">${escapeHtml(t.customer_table)}</span>
                                <span class="customer-count-pill">${visibleUsers.length}</span>
                                ${liveSync === 'ok'
                                    ? '<span class="customer-router-pill"><i class="bi bi-circle-fill"></i><span data-key="router_live">' + escapeHtml(t.router_live) + '</span></span>'
                                    : '<span class="badge bg-secondary">' + availability + '</span>'}
                            </div>
                            <div class="customer-header-right">
                                <div class="customer-toolbar-actions">
                                    <a href="/admin/reports/usage?type=pppoe" class="btn btn-outline-success btn-sm" title="PPPoE data usage report"><i class="bi bi-graph-up-arrow me-1"></i><span data-key="usage_report">Usage Report</span></a>
                                    ${staff ? '' : `
                                    <button type="button" class="btn btn-outline-primary btn-sm" onclick="openCustomerImportWizard()" title="Import customers from CSV"><i class="bi bi-upload me-1"></i>Import</button>
                                    <input id="customerImportFile" type="file" accept=".csv,text/csv" hidden onchange="handleCustomerImportSelection(this)">`}
                                    <button type="button" class="btn btn-outline-secondary btn-sm" onclick="exportAllCustomersCsv()" title="Export customer records to CSV"><i class="bi bi-download me-1"></i>Export</button>
                                    ${staff ? '' : `
                                    <button type="button" class="btn btn-success btn-add-customer" onclick="showAddCustomerForm()"><i class="bi bi-plus-lg me-1"></i>Add Customer</button>
                                    <button type="button" class="btn btn-success btn-sm" title="Push current Billing Panel customers: update existing PPPoE secrets and create missing ones." onclick="syncPanelCustomersToMikroTik(this)"><i class="bi bi-cloud-arrow-up me-1"></i>Sync from Panel</button>`}
                                    <button type="button" class="btn btn-outline-success btn-sm" onclick="refreshCustomerSection()" title="Refresh customer records" aria-label="Refresh customer records"><i class="bi bi-arrow-clockwise"></i></button>
                                </div>
                            </div>
                        </div>
                        ${coverageScope ? '<div class="d-flex align-items-center justify-content-between gap-2 flex-wrap px-3 pt-3"><span class="badge text-bg-success-subtle text-success-emphasis border"><i class="bi bi-geo-alt me-1"></i>' + escapeHtml(coverageLabel) + '</span><a class="btn btn-sm btn-outline-secondary" href="/admin/customers/all">Clear area filter</a></div>' : ''}
                        <div class="customer-record-filters">
                            <div class="customer-search-wrap customer-toolbar-search">
                                <div class="input-group">
                                    <span class="input-group-text bg-white border-end-0"><i class="bi bi-search text-secondary"></i></span>
                                    <input id="customerLiveSearch" name="customer-filter-query" type="search" value="" readonly autocomplete="off" data-lpignore="true" data-1p-ignore="true" data-form-type="other" autocapitalize="none" spellcheck="false" class="form-control border-start-0 ps-0" placeholder="${escapeHtml(t.search_customers)}" data-placeholder-key="search_customers" oninput="scheduleCustomerSearch(this.value)" aria-label="Search by customer name, phone, PPPoE username or IP">
                                </div>
                            </div>
                            <div id="customerBillingTabs" class="customer-filter-tabs">
                                <button type="button" class="btn btn-sm btn-outline-secondary active" data-billing-filter="all" aria-pressed="true" onclick="setCustomerBillingFilter('all',this)">All Customers <span class="customer-filter-count-wrap">(<span>${counts.all}</span>)</span></button>
                                <button type="button" class="btn btn-sm btn-outline-success" data-billing-filter="paid" aria-pressed="false" onclick="setCustomerBillingFilter('paid',this)">Paid / Active <span class="customer-filter-count-wrap">(<span>${counts.paid}</span>)</span></button>
                                <button type="button" class="btn btn-sm btn-outline-warning" data-billing-filter="due" aria-pressed="false" onclick="setCustomerBillingFilter('due',this)">Due Soon <span class="customer-filter-count-wrap">(<span>${counts.due}</span>)</span></button>
                                <button type="button" class="btn btn-sm btn-outline-danger" data-billing-filter="unpaid" aria-pressed="false" onclick="setCustomerBillingFilter('unpaid',this)">Unpaid / Expired <span class="customer-filter-count-wrap">(<span>${counts.unpaid}</span>)</span></button>
                                <button type="button" class="btn btn-sm btn-outline-secondary customer-offline-filter" data-billing-filter="offline" aria-pressed="false" onclick="setCustomerBillingFilter('offline',this)">Offline <span class="customer-filter-count customer-filter-count-offline">${counts.offline}</span></button>
                                <button type="button" class="btn btn-sm btn-outline-success customer-online-filter" data-billing-filter="online" aria-pressed="false" onclick="setCustomerBillingFilter('online',this)">Online <span class="customer-filter-count customer-filter-count-online">${counts.online}</span></button>
                            </div>
                            <div class="customer-geography-filters" role="group" aria-label="Filter customers by POP and zone">
                                <select id="customerPopFilter" class="form-select form-select-sm" aria-label="Filter by assigned POP"><option value="">All POPs</option><option value="direct">Direct Only</option>
                                    ${(Array.isArray(customerFilterPopOptions)&&customerFilterPopOptions.length?customerFilterPopOptions.map(pop=>[String(pop.id),String(pop.name||('POP #'+pop.id))]):Array.from(new Map(visibleUsers.filter(user=>user.pop_id!=null&&user.pop_name).map(user=>[String(user.pop_id),String(user.pop_name)])).entries())).sort((x,y)=>x[1].localeCompare(y[1])).map(([id,label])=>'<option value="'+escapeHtml(id)+'">'+escapeHtml(label)+'</option>').join('')}
                                </select>
                                <select id="customerZoneFilter" class="form-select form-select-sm" aria-label="Filter by assigned Zone"><option value="">All Zones</option>
                                    ${(Array.isArray(customerZoneOptions)&&customerZoneOptions.length?customerZoneOptions.filter(z=>z.is_active!==false).map(z=>[String(z.id),String(z.name||('Zone #'+z.id))]):Array.from(new Map(visibleUsers.filter(user=>user.zone_id!=null&&user.zone_name).map(user=>[String(user.zone_id),String(user.zone_name)])).entries())).sort((x,y)=>x[1].localeCompare(y[1])).map(([id,label])=>'<option value="'+escapeHtml(id)+'">'+escapeHtml(label)+'</option>').join('')}
                                </select>
                            </div>
                        </div>
                        <div class="card-body p-0 mt-2 table-responsive">
                            <table class="table table-hover mb-0 customer-live-table">
                                <thead class="table-light">
                                    <tr>
                                        <th class="ps-3">#</th>
                                        <th>Customer</th>
                                        <th>POP</th>
                                        <th>Reseller</th>
                                        <th>PPPoE Username</th>
                                        <th>Package / Profile</th>
                                        <th>Connection</th>
                                        <th>Status</th>
                                        <th>Validity</th>
                                        <th class="text-end pe-3">Actions</th>
                                    </tr>
                                </thead>
                                <tbody id="customerFilterBody">
                                    ${visibleUsers.length ? visibleUsers.map((user, index) => customerRowHtml(user, index + 1, t)).join('') : `<tr><td colspan="10" class="text-center py-5 text-muted" ${liveUnavailable ? '' : 'data-key="no_customers"'}>${liveUnavailable ? availability : escapeHtml(t.no_customers)}</td></tr>`}
                                </tbody>
                            </table>
                        </div>
                    </div>
                </section>`;
            // Keep this dynamically rendered filter read-only until a real user focuses it.
            // Browser autofill/password managers can ignore autocomplete hints; readonly prevents
            // them from injecting a saved login such as "admin" during initial render.
            // Preserve search only when the URL explicitly contains ?search=...
            const customerSearchInput = content.querySelector('#customerLiveSearch');
            if (customerSearchInput) {
                const params = new URLSearchParams(window.location.search);
                const hasExplicitSearch = params.has('search');
                customerSearchInput.value = hasExplicitSearch ? String(params.get('search') || '') : '';
                const popFilter = document.getElementById('customerPopFilter');
                if (popFilter && params.has('pop')) popFilter.value = String(params.get('pop') || '');
                const wantedStatus = String(params.get('status') || 'all').toLowerCase();
                document.querySelectorAll('#customerBillingTabs button[data-billing-filter]').forEach(function(btn) {
                    const active = btn.getAttribute('data-billing-filter') === wantedStatus;
                    btn.classList.toggle('active', active);
                    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
                });
                filterCustomerRows(customerSearchInput.value);
                // One-time scroll restore after returning from a standalone
                // page; consumed here so fresh menu clicks start at the top.
                if (window.FazAdminReturn) {
                    const restoreState = window.FazAdminReturn.consumeRestoreState(window.sessionStorage, window.location);
                    if (restoreState) {
                        const y = Math.max(0, Number(restoreState.scrollY) || 0);
                        requestAnimationFrame(() => window.scrollTo(0, y));
                        setTimeout(() => window.scrollTo(0, y), 250);
                    }
                }

                const enableCustomerSearch = () => {
                    if (customerSearchInput.readOnly) {
                        if (!hasExplicitSearch) {
                            customerSearchInput.value = '';
                            filterCustomerRows('');
                        }
                        customerSearchInput.readOnly = false;
                    }
                };
                customerSearchInput.addEventListener('pointerdown', enableCustomerSearch, { once: true });
                customerSearchInput.addEventListener('keydown', event => {
                    if (!event.ctrlKey && !event.metaKey && (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete')) enableCustomerSearch();
                });
            }
            document.getElementById('customerPopFilter')?.addEventListener('change',()=>filterCustomerRows(document.getElementById('customerLiveSearch')?.value||''));
            document.getElementById('customerZoneFilter')?.addEventListener('change',()=>filterCustomerRows(document.getElementById('customerLiveSearch')?.value||''));
            const presetZoneId=new URLSearchParams(window.location.search).get('zone_id')||'';
            if(presetZoneId){const zf=document.getElementById('customerZoneFilter');if(zf&&Array.from(zf.options).some(o=>o.value===presetZoneId)){zf.value=presetZoneId;filterCustomerRows(customerSearchInput?.value || '');}}
            updateLanguage(lang);
        }

        function customerRowHtml(user, index, t) {
            const serial = Number(index) || 1;
            const staff = typeof customerActorRole !== 'undefined' && customerActorRole === 'staff';
            const networkStatus = customerStatus(user);
            const unknown = networkStatus.online == null;
            const metadata = parseCustomerMetadata(user);
            const billingStatus = String(user?.billing_status || 'unpaid').toLowerCase();
            const billingLabel = String(user?.billing_label || 'Unpaid / Expired');
            const ip = user.session_ip || user.remote_address || user.remoteAddress || '-';
            const caller = user.session_caller_id || user.caller_id || '-';
            const { date: expiryRaw, days: diffDays } = networkStatus.expiry || {};
            const displayExp = formatDhakaExpiration(expiryRaw || user.expiration_date || user.expiry_date || '', metadata.rawComment);
            const expiryDateMatch = expiryRaw?.match(/^\d{4}-\d{2}-\d{2}$/);
            let validityLabel = displayExp.replace(/^EXP:\s*/i, '');
            let daysLabel = '';
            let daysClass = 'days-positive';
            if (expiryDateMatch && Number.isFinite(diffDays)) {
                validityLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dhaka', day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(expiryRaw + 'T00:00:00+06:00'));
                if (diffDays <= 0) { daysLabel = 'Expired'; daysClass = 'days-expired'; }
                else { daysLabel = diffDays + ' day' + (diffDays === 1 ? '' : 's') + ' left'; }
            }
            const initials = metadata.displayName.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part.charAt(0).toUpperCase()).join('') || 'CU';
            const photoUrl = String(user?.photo_url || '').trim();
            const isVerified = Boolean(user?.phone_verified_at);
            const avatarImg = photoUrl ? '<img src="' + escapeHtml(photoUrl) + '" alt="' + escapeHtml(metadata.displayName || 'Customer') + '" loading="lazy" style="width:100%;height:100%;object-fit:cover;border-radius:inherit;display:block" onerror="this.style.display=\'none\';if(this.nextElementSibling)this.nextElementSibling.style.display=\'\';">' : '';
            const verifiedBadge = isVerified ? ' <span class="badge badge-verified" title="Verified"><i class="bi bi-patch-check-fill" aria-hidden="true"></i>Verified</span>' : ' <span class="customer-unverified-badge" title="Unverified"><i class="bi bi-patch-exclamation" aria-hidden="true"></i><span class="customer-unverified-label">Unverified</span></span>';
            const walletBalance=Number(user?.wallet_balance||0);
            const walletBadge=walletBalance>0?' <span class="badge text-bg-success-subtle border border-success-subtle text-success-emphasis" title="Wallet balance">৳'+walletBalance.toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2})+'</span>':'';
            const sessionMeta = networkStatus.online ? '<div class="customer-session text-success"><i class="bi bi-broadcast"></i> ' + escapeHtml(t.uptime) + ': ' + escapeHtml(user.session_uptime || '-') + '</div>' : '';
            const routerStatusBadge = unknown ? '<br><span class="customer-status-badge text-muted">Unknown</span>' : '<br><span class="customer-status-badge ' + (networkStatus.online ? 'status-paid' : 'status-unpaid') + '"><i class="bi ' + (networkStatus.online ? 'bi-wifi' : 'bi-wifi-off') + '"></i>' + (networkStatus.online ? 'Router Online' : 'Router Offline') + '</span>';
            const isExpired = networkStatus.key === 'expired_status' || (!expiryRaw && (billingStatus === 'expired' || user.status === 'expired'));
            const state = String(user.status || '').trim().toLowerCase();
            const blocked = ['inactive','suspended','left','disabled','terminated'].includes(state)
                ? state[0].toUpperCase() + state.slice(1) : user.disabled || user.pppoe_disabled ? 'Disabled' : '';
            const statusLabel = blocked || (isExpired ? 'Expired' : 'Active');
            const statusClass = blocked || isExpired ? 'status-expired' : 'status-paid';
            const customerId = user.customer_id || user.id || '';
            const popId=user.pop_id==null?'':String(user.pop_id),zoneId=user.zone_id==null?'':String(user.zone_id),resellerId=user.reseller_id==null?'':String(user.reseller_id);
            const popName=String(user.pop_name||'Direct'),zoneName=String(user.zone_name||''),resellerName=String(user.reseller_name||'Direct / No reseller');
            const zoneBadgeHtml=zoneName?' <span class="badge rounded-pill text-bg-warning-subtle border border-warning-subtle text-warning-emphasis mt-1"><i class="bi bi-geo-alt me-1"></i>'+escapeHtml(zoneName)+'</span>':'';
            const networkBadges='<div class="d-flex flex-wrap gap-1 mt-2"><span class="badge rounded-pill text-bg-success-subtle border border-success-subtle text-success-emphasis"><i class="bi bi-diagram-3 me-1"></i>'+escapeHtml(popName)+'</span>'+(zoneName?'<span class="badge rounded-pill text-bg-warning-subtle border border-warning-subtle text-warning-emphasis"><i class="bi bi-geo-alt me-1"></i>'+escapeHtml(zoneName)+'</span>':'')+'<span class="badge rounded-pill text-bg-primary-subtle border border-primary-subtle text-primary-emphasis"><i class="bi bi-person-check me-1"></i>'+escapeHtml(resellerName)+'</span></div>';
            return '<tr data-search="' + escapeHtml([metadata.displayName, metadata.displayPhone, user.username || '', ip, caller, user.package_name || user.profile || '',popName,zoneName,resellerName].join(' ')) + '" data-customer-row data-customer-id="' + escapeHtml(customerId) + '" data-billing-status="' + escapeHtml(billingStatus === 'expired' ? 'unpaid' : billingStatus) + '" data-online="' + (unknown ? 'unknown' : String(networkStatus.online)) + '" data-pop-id="'+escapeHtml(popId)+'" data-pop-name="'+escapeHtml(popName)+'" data-zone-id="'+escapeHtml(zoneId)+'" data-sub-zone-id="'+escapeHtml(user.sub_zone_id ?? '')+'" data-reseller-id="'+escapeHtml(resellerId)+'" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '">' +
                '<td class="ps-3 px-4 py-4 customer-serial-cell"><span class="customer-serial">#' + String(serial).padStart(2, '0') + '</span></td>' +
                '<td class="customer-identity-cell px-4 py-4"><div class="d-flex align-items-center gap-2"><span class="customer-avatar" aria-hidden="true">' + avatarImg + '<span' + (photoUrl ? ' style="display:none"' : '') + '>' + escapeHtml(initials) + '</span></span><div class="min-w-0">' +
                    '<a href="/admin/customers/' + encodeURIComponent(customerId || user.username) + (customerId?'':'?by=username') + '" class="customer-profile-link fw-semibold text-decoration-none d-inline-flex align-items-center" data-customer-id="' + escapeHtml(customerId) + '" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '">' + escapeHtml(metadata.displayName) + verifiedBadge + walletBadge + '</a>' +
                    '<div class="customer-phone mt-1"><i class="bi bi-telephone-fill me-1"></i>' + escapeHtml(metadata.displayPhone) + '</div></div></div></td>' +
                '<td class="px-3 py-4"><div>' + escapeHtml(popName) + '</div>' + zoneBadgeHtml + '</td>' +
                '<td class="px-3 py-4">' + escapeHtml(resellerName) + '</td>' +
                '<td class="customer-pppoe-cell px-4 py-4"><span class="customer-username" title="' + escapeHtml(user.username || '') + '"><i class="bi bi-key-fill me-1 text-secondary"></i>' + escapeHtml(user.username || '-') + '</span></td>' +
                '<td class="customer-package-cell px-4 py-4"><span class="customer-package"><i class="bi bi-box-seam me-1"></i>' + escapeHtml(user.package_name || user.profile || 'N/A') + '</span></td>' +
                '<td class="customer-connection-cell px-4 py-4"><div class="customer-connection-value">' + escapeHtml(ip) + '</div><div class="customer-connection-meta"><i class="bi bi-broadcast-pin me-1"></i>' + escapeHtml(caller) + '</div></td>' +
                '<td class="customer-status-cell px-4 py-4"><span class="customer-status-badge ' + statusClass + '"><i class="bi ' + (billingStatus === 'paid' ? 'bi-check-circle-fill' : 'bi-exclamation-circle-fill') + '"></i>' + escapeHtml(statusLabel) + '</span>' + routerStatusBadge + sessionMeta + '</td>' +
                '<td class="customer-validity-cell px-4 py-4"><span class="customer-validity-date"><i class="bi bi-calendar3 me-1 text-primary"></i>' + escapeHtml(validityLabel) + '</span>' + (daysLabel ? '<span class="customer-days-pill ' + daysClass + '">' + escapeHtml(daysLabel) + '</span>' : '') + '</td>' +
                '<td class="text-end pe-3 px-4 py-4 text-nowrap customer-actions-cell"><div class="customer-action-group">' +
                    (staff ? '' : '<button type="button" class="btn btn-sm ' + (billingStatus === 'paid' ? 'btn-success text-white' : 'btn-outline-danger') + ' px-2 py-1 action-paid-btn" data-username="' + escapeHtml(user.username || '') + '" data-status="' + escapeHtml(billingStatus) + '" title="' + (billingStatus === 'paid' ? 'Already paid / active' : 'Mark as Paid') + '">' + (billingStatus === 'paid' ? '<i class="bi bi-check2"></i>' : '<i class="bi bi-cash-coin"></i>') + '</button>') +
                    (staff ? '' : '<button type="button" class="btn btn-sm btn-outline-success px-2 py-1 action-renew-btn" data-id="' + escapeHtml(customerId) + '" data-name="' + escapeHtml(metadata.displayName || user.username || '') + '" data-username="' + escapeHtml(user.username || '') + '" data-price="' + Number(user.monthly_bill || user.monthlyBill || 0) + '" data-expiry="' + escapeHtml(expiryRaw) + '" title="Renew for 1 Month" aria-label="Renew customer for one month" onclick="event.preventDefault(); event.stopPropagation(); window.handleOpenRenewConfirm({id:this.dataset.id,name:this.dataset.name,username:this.dataset.username,price:Number(this.dataset.price||0),expiry:this.dataset.expiry},this)"><i class="bi bi-arrow-repeat"></i></button>') +
                    '<button type="button" class="btn btn-sm btn-outline-info px-2 py-1 action-view-btn" data-username="' + escapeHtml(user.username || '') + '" title="View Summary"><i class="bi bi-eye"></i></button>' +
                    (staff ? '' : '<button type="button" class="btn btn-sm btn-outline-primary px-2 py-1 action-edit-btn" data-id="' + escapeHtml(customerId) + '" data-username="' + escapeHtml(user.username || '') + '" title="Edit Customer" aria-label="Edit ' + escapeHtml(metadata.displayName || user.username || 'customer') + '" ><i class="bi bi-pencil-square"></i></button>') +
                    (staff ? '' : '<button type="button" class="btn btn-sm btn-outline-danger px-2 py-1 action-delete-btn" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '" title="Delete from MikroTik & DB" onclick="window.deleteCustomer(this.dataset.id, this.dataset.username)"><i class="bi bi-trash3"></i></button>') +
                '</div></td>' +
                '<td class="mobile-customer-card-cell" colspan="10">' +
                  '<div class="mc-row mc-head"><span class="mc-avatar">' + avatarImg + '<span' + (photoUrl ? ' style="display:none"' : '') + '>' + escapeHtml(initials) + '</span></span><div class="mc-identity"><a href="/admin/customers/' + encodeURIComponent(customerId || user.username) + (customerId?'':'?by=username') + '" class="customer-profile-link mc-name fw-bold text-decoration-none" data-customer-id="' + escapeHtml(customerId) + '" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '">' + escapeHtml(metadata.displayName) + verifiedBadge + walletBadge + '</a><a class="mc-call mc-call-inline" href="tel:' + escapeHtml(metadata.displayPhone || '') + '" aria-label="Call ' + escapeHtml(metadata.displayName || 'customer') + '"><i class="bi bi-telephone-fill"></i></a><a class="mc-phone" href="tel:' + escapeHtml(metadata.displayPhone || '') + '"><i class="bi bi-telephone-fill"></i> ' + escapeHtml(metadata.displayPhone || '-') + '</a>' + networkBadges + '</div><div class="mc-dock"><span class="mc-live ' + (unknown ? 'unknown' : networkStatus.online ? 'online' : 'offline') + '"><i></i>' + escapeHtml(unknown ? 'Unknown' : networkStatus.online ? (user.session_uptime || 'Online') : 'Router Offline') + '</span><span class="mc-package">⚡ ' + escapeHtml(user.package_name || user.profile || 'N/A') + '</span></div></div>' +
                  '<div class="mc-telemetry-grid"><div class="mc-telemetry-item"><span>🔑 PPPoE</span><code>' + escapeHtml(user.username || '-') + '</code></div><div class="mc-telemetry-item"><span>🌐 IP</span><code>' + escapeHtml(ip || 'Dynamic') + '</code></div><div class="mc-telemetry-item mc-mac"><span>MAC</span><code>' + escapeHtml(user.mac || user.router_mac || user.routerMac || caller || '--') + '</code><span class="mc-session-status ' + (unknown ? 'is-unknown' : networkStatus.online ? 'is-online' : 'is-offline') + '"><i></i>' + escapeHtml(unknown ? 'UNKNOWN' : networkStatus.online ? 'ROUTER ONLINE' : 'ROUTER OFFLINE') + '</span></div></div>' +
                  '<div class="mc-row mc-foot"><div class="mc-validity"><span>📅 Exp: ' + escapeHtml(validityLabel || '—') + '</span>' + (daysLabel ? '<small class="' + daysClass + '">' + escapeHtml(daysLabel) + '</small>' : '') + '</div><div class="mc-actions">' +
                    (staff ? '' : '<button type="button" class="btn mc-pay action-paid-btn" data-id="' + escapeHtml(customerId) + '" data-name="' + escapeHtml(metadata.displayName || user.username || '') + '" data-username="' + escapeHtml(user.username || '') + '" data-status="' + escapeHtml(billingStatus) + '" title="' + (billingStatus === 'paid' ? 'Already paid for current cycle' : 'Mark as Paid') + '" aria-label="' + (billingStatus === 'paid' ? 'Already paid' : 'Mark customer as paid') + '"><i class="bi ' + (billingStatus === 'paid' ? 'bi-check2' : 'bi-cash-coin') + '"></i></button>') +
                    (staff ? '' : '<button type="button" class="btn mc-sync" data-id="' + escapeHtml(customerId) + '" data-name="' + escapeHtml(metadata.displayName || user.username || '') + '" data-username="' + escapeHtml(user.username || '') + '" data-price="' + Number(user.monthly_bill || user.monthlyBill || 0) + '" data-expiry="' + escapeHtml(expiryRaw) + '" title="Renew for 1 Month" aria-label="Renew customer for one month" onclick="event.preventDefault();event.stopPropagation();if(typeof window.handleOpenRenewConfirm===\'function\')window.handleOpenRenewConfirm({id:this.dataset.id,name:this.dataset.name,username:this.dataset.username,price:Number(this.dataset.price||0),expiry:this.dataset.expiry},this);else alert(\'Renewal confirmation is unavailable. Please refresh the page.\')"><i class="bi bi-arrow-repeat"></i></button>') +
                    '<button type="button" class="btn mc-view action-view-btn" data-username="' + escapeHtml(user.username || '') + '" title="View Summary" aria-label="View customer summary"><i class="bi bi-eye"></i></button>' +
                    (staff ? '' : '<button type="button" class="btn mc-edit action-edit-btn" data-id="' + escapeHtml(customerId) + '" data-username="' + escapeHtml(user.username || '') + '" title="Edit Customer" aria-label="Edit customer" ><i class="bi bi-pencil-square"></i></button>') +
                    (staff ? '' : '<button type="button" class="btn mc-delete action-delete-btn" data-username="' + escapeHtml(user.username || '') + '" data-id="' + escapeHtml(customerId) + '" title="Delete from MikroTik & DB" aria-label="Delete customer" onclick="window.deleteCustomer(this.dataset.id, this.dataset.username)"><i class="bi bi-trash3"></i></button>') +
                  '</div></div></td>' +
            '</tr>';
        }
