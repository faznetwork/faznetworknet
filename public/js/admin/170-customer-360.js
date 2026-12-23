        // Offline duration for the Customer 360 pill: "2h 15m" / "3d 4h".
        // Never invents a time: null/empty/invalid input returns "" and the
        // pill stays plain "Offline".
        function formatOfflineDuration(lastSeenAt){
            const ms=Date.parse(String(lastSeenAt||''));
            if(!Number.isFinite(ms))return '';
            const diff=Date.now()-ms;
            if(diff<0)return '';
            const mins=Math.floor(diff/60000);
            if(mins<1)return 'just now';
            const days=Math.floor(mins/1440),hours=Math.floor((mins%1440)/60),rest=mins%60;
            if(days>0)return days+'d '+hours+'h';
            if(hours>0)return hours+'h '+rest+'m';
            return mins+'m';
        }
        async function loadCustomer360Usage(customerId){
            const modalEl=document.getElementById('editCustomerModal');if(!modalEl||!customerId)return;
            const fmtBytes=(v)=>{const n=Number(v||0);if(!Number.isFinite(n)||n<=0)return '0 B';const u=['B','KB','MB','GB','TB'];const i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),u.length-1);return (n/Math.pow(1024,i)).toFixed(i>=3?2:1)+' '+u[i];};
            const setUsageText=(id,value)=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent=value;};
            setUsageText('cpUsageDownload','Loading…');setUsageText('cpUsageUpload','Loading…');setUsageText('cpUsageTotal','Loading…');setUsageText('cpUsagePeriod','Loading usage…');
            try{
                const d=await jsonFetch('/api/customers/'+encodeURIComponent(customerId)+'/usage-records',{timeout:15000});
                if(!d||d.success===false)throw new Error(d?.message||'Usage response is empty.');
                const cycle=d.cycle||{},summary=d.summary||{},monthly=Array.isArray(d.monthly)?d.monthly:[];
                setUsageText('cpUsageDownload',fmtBytes(summary.downloadBytes));setUsageText('cpUsageUpload',fmtBytes(summary.uploadBytes));setUsageText('cpUsageTotal',fmtBytes(summary.totalBytes));
                setUsageText('cpUsagePeriod',(cycle.startDate&&cycle.endDate?FazDate.formatDate(cycle.startDate)+' – '+FazDate.formatDate(cycle.endDate):'Current cycle')+' · '+Number(summary.recordedDays||0)+' days recorded');
                const fupBox=modalEl.querySelector('#cpFupBox');
                if(fupBox){
                    const fup=d.fup;
                    if(fup&&fup.enabled){
                        const pct=Math.min(100,Number(fup.percentUsed||0));
                        const barCls=fup.throttled?'bg-danger':(pct>=Number(fup.warnPercent||80)?'bg-warning':'bg-success');
                        fupBox.innerHTML='<div class="d-flex justify-content-between align-items-center gap-2"><span class="fw-semibold small" data-key="fup_title">FUP (Data Cap)</span>'+(fup.throttled?'<span class="badge text-bg-danger" data-key="fup_throttled_badge">Throttled (FUP)</span>':'<span class="badge text-bg-success" data-key="fup_on">FUP on</span>')+'</div>'
                          +'<div class="progress mt-2" style="height:8px" role="progressbar" aria-valuenow="'+pct+'" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar '+barCls+'" style="width:'+pct+'%"></div></div>'
                          +'<div class="small text-muted mt-1">'+escapeHtml(fmtBytes(fup.usedBytes))+' / '+escapeHtml(fmtBytes(fup.capBytes))+' ('+escapeHtml(String(fup.percentUsed??0))+'%)'+(fup.rateLimit?' · '+escapeHtml(fup.rateLimit):'')+'</div>';
                    }else if(fup&&fup.throttled){
                        fupBox.innerHTML='<span class="badge text-bg-danger" data-key="fup_throttled_badge">Throttled (FUP)</span>';
                    }else fupBox.innerHTML='';
                }
                const list=modalEl.querySelector('#cpUsageMonthlyList');
                if(list)list.innerHTML=monthly.length?'<div class="fw-semibold mb-1">Monthly history</div>'+monthly.slice(0,6).map(r=>'<div class="d-flex justify-content-between gap-2"><span>'+escapeHtml(r.month)+'</span><span class="text-end">'+escapeHtml(fmtBytes(r.totalBytes))+' ('+escapeHtml(fmtBytes(r.downloadBytes))+' down / '+escapeHtml(fmtBytes(r.uploadBytes))+' up)</span></div>').join(''):'<span class="text-muted">No monthly history yet.</span>';
            }catch(e){setUsageText('cpUsageDownload','—');setUsageText('cpUsageUpload','—');setUsageText('cpUsageTotal','—');setUsageText('cpUsagePeriod','Usage is temporarily unavailable.');const list=modalEl.querySelector('#cpUsageMonthlyList');if(list)list.textContent='';}
        }

        // Live OLT telemetry for the Customer 360 modal. Non-blocking: any failure
        // leaves the saved-inventory placeholders in place.
        function oltHealthInfo(rxPowerDbm,status){
            if(window.OltSignalHealth&&typeof window.OltSignalHealth.classifyOpticalSignal==='function'){
                return window.OltSignalHealth.classifyOpticalSignal(rxPowerDbm,status);
            }
            return {band:'unknown',tier:'unknown',label:'No OPM data',shortLabel:'No OPM data',hint:'No optical power reading',badgeClass:'text-bg-secondary',textClass:'text-muted'};
        }
        function oltStatusLabel(status){
            const s=String(status||'').toLowerCase();
            if(s==='online'||s==='up')return 'Online';
            if(s==='offline'||s==='down')return 'Offline';
            if(s==='los')return 'LOS';
            if(s==='power_off'||s==='poweroff'||s==='dying_gasp')return 'Power Off';
            return status?String(status):'—';
        }
        function oltStatusBadgeClass(status){
            const s=String(status||'').toLowerCase();
            if(s==='online'||s==='up')return 'text-bg-success';
            if(s==='los'||s==='power_off'||s==='poweroff')return 'text-bg-danger';
            return 'text-bg-secondary';
        }
        function oltDbm(value){if(value==null||String(value).trim()==='')return '—';const n=Number(value);return Number.isFinite(n)?n.toFixed(1)+' dBm':'—';}
        function oltFreshnessLabel(freshness,observedAt){
            const when=observedAt?new Date(observedAt):null;
            const whenText=when&&!Number.isNaN(when.getTime())?when.toLocaleString():'';
            if(freshness==='live')return 'Live'+(whenText?' · '+whenText:'');
            if(freshness==='stale')return 'Last known (stale)'+(whenText?' · '+whenText:'');
            return 'Awaiting OLT reading';
        }
        async function loadCustomer360OltTelemetry(customerId){
            const modalEl=document.getElementById('editCustomerModal');if(!modalEl||!customerId)return;
            try{
                const d=await jsonFetch('/api/olt/customers/'+encodeURIComponent(customerId)+'/telemetry',{timeout:8000});
                if(modalEl.dataset.customerId!==String(customerId))return;
                if(!d||d.success===false||d.mappingVerified===false)throw new Error(d?.message||'OLT telemetry unavailable');
                const setText=(id,value)=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent=value;};
                const hasReading=d.onuMac||d.onuId||d.ponPort||d.rxPowerDbm!=null;
                if(d.onuMac)setText('cpOnuIdentityMac',d.onuMac);
                if(d.onuId)setText('cpOnuIdentityId',String(d.onuId));
                if(d.ponPort)setText('cpOnuIdentityPon',String(d.ponPort));
                const statusEl=modalEl.querySelector('#cpOnuStatus');
                if(statusEl){statusEl.textContent=oltStatusLabel(d.status);statusEl.className='badge '+oltStatusBadgeClass(d.status);}
                const health=oltHealthInfo(d.rxPowerDbm,d.status);
                const onuRxEl=modalEl.querySelector('#cpOnuRxPower');
                if(onuRxEl){onuRxEl.textContent=oltDbm(d.rxPowerDbm);onuRxEl.className='fw-semibold '+(hasReading?health.textClass:'');}
                setText('cpOnuTxPower',oltDbm(d.txPowerDbm));
                const badge=modalEl.querySelector('#cpOnuHealthBadge');
                if(badge){badge.textContent=hasReading?health.label:'Awaiting reading';badge.className='badge '+(hasReading?health.badgeClass:'text-bg-secondary');}
                const opticalBadge=modalEl.querySelector('#cpOpticalHealthBadge');
                if(opticalBadge){opticalBadge.textContent=hasReading?health.label:'Awaiting reading';opticalBadge.className='badge '+(hasReading?health.badgeClass:'text-bg-secondary');}
                const optRxEl=modalEl.querySelector('#cpOpticalRx');
                if(optRxEl){optRxEl.textContent=oltDbm(d.rxPowerDbm);optRxEl.className='fs-5 fw-bold '+(hasReading?health.textClass:'');}
                setText('cpOpticalTx',oltDbm(d.txPowerDbm));
                setText('cpOpticalObservedAt',hasReading?oltFreshnessLabel(d.freshness,d.observedAt):'Awaiting OLT reading');
                setText('cpOnuIdentitySource',hasReading?oltFreshnessLabel(d.freshness,d.observedAt)+(d.deviceName?' · '+d.deviceName:''):'Awaiting OLT reading');
            }catch(e){if(modalEl.dataset.customerId!==String(customerId))return;['cpOnuIdentityMac','cpOnuIdentityId','cpOnuIdentityPon','cpOnuStatus','cpOnuRxPower','cpOnuTxPower','cpOpticalRx','cpOpticalTx','cpOnuHealthBadge','cpOpticalHealthBadge'].forEach(key=>{const el=modalEl.querySelector('#'+key);if(el)el.textContent='—';});const note=modalEl.querySelector('#cpOnuIdentitySource');if(note)note.textContent=e.message;const observed=modalEl.querySelector('#cpOpticalObservedAt');if(observed)observed.textContent='Awaiting OLT reading';console.warn('[Customer 360] OLT telemetry unavailable:',e.message||e);}
        }
        function renderCustomer360Wallet(modalEl,wallet){
            const balanceEl=modalEl.querySelector('#cpWalletBalance');
            const headerBadge=modalEl.querySelector('#cpWalletHeaderBadge');
            const body=modalEl.querySelector('#cpWalletBody');
            if(!wallet||typeof wallet!=='object'){
                if(balanceEl)balanceEl.textContent='—';
                if(headerBadge)headerBadge.textContent='Wallet —';
                if(body)body.innerHTML='<tr><td colspan="6" class="text-center text-muted py-3">Wallet data unavailable.</td></tr>';
                return;
            }
            const bal=Number(wallet.balance);
            const hasBal=Number.isFinite(bal);
            if(balanceEl)balanceEl.textContent=hasBal?('৳'+bal.toFixed(2)):'—';
            if(headerBadge)headerBadge.textContent=hasBal?('Wallet ৳'+bal.toFixed(2)):'Wallet —';
            if(body)body.innerHTML=Array.isArray(wallet.history)&&wallet.history.length?wallet.history.map(h=>'<tr><td>'+escapeHtml(h.createdAt?FazDate.formatDate(h.createdAt):'—')+'</td><td>'+escapeHtml(h.type||'—')+'</td><td>৳'+Number(h.amount||0).toFixed(2)+'</td><td>'+escapeHtml(h.referenceTrxId||'—')+'</td><td>৳'+Number(h.balanceAfter||0).toFixed(2)+'</td><td>'+escapeHtml(h.note||'—')+'</td></tr>').join(''):'<tr><td colspan="6" class="text-center text-muted py-3">No wallet activity yet.</td></tr>';
        }
        // Consistent customer opening: name/profile links open the full
        // Customer 360 page; eye/edit actions open this in-shell summary/edit
        // modal with the same customer data. Neither path uses replace().
        async function openCustomerProfile(username,prefetchedData){
            const name=String(username||'').trim();
            const modalEl=document.getElementById('editCustomerModal');
            if(!modalEl){console.error('[Customer 360] Modal element #editCustomerModal was not found.');return;}
            let modal=null;
            const forceModalVisible=()=>{
                try{
                    if(window.bootstrap?.Modal){
                        modal=modal||window.bootstrap.Modal.getOrCreateInstance(modalEl);
                        modal.show();
                        return;
                    }
                }catch(showError){console.error('[Customer 360] Bootstrap modal show failed; using DOM fallback.',showError);}
                modalEl.style.display='block';
                modalEl.classList.add('show');
                modalEl.removeAttribute('aria-hidden');
                modalEl.setAttribute('aria-modal','true');
                modalEl.setAttribute('role','dialog');
                document.body.classList.add('modal-open');
                if(!document.getElementById('customer360FallbackBackdrop')){
                    const backdrop=document.createElement('div');
                    backdrop.id='customer360FallbackBackdrop';
                    backdrop.className='modal-backdrop fade show';
                    backdrop.addEventListener('click',()=>{
                        modalEl.classList.remove('show');
                        modalEl.style.display='none';
                        modalEl.setAttribute('aria-hidden','true');
                        document.body.classList.remove('modal-open');
                        backdrop.remove();
                    });
                    document.body.appendChild(backdrop);
                }
            };
            const loading=modalEl.querySelector('#customerProfileLoading');
            if(loading)loading.classList.remove('d-none');
            const earlyTitle=modalEl.querySelector('#modalCustomerTitle');
            if(earlyTitle)earlyTitle.textContent='Customer 360 · '+(name||'Customer');
            forceModalVisible();
            try{
                if(!name)throw new Error('Customer username is missing.');
                const data=prefetchedData||await jsonFetch('/api/customers/profile?username='+encodeURIComponent(name),{timeout:30000});
                if(!data||data.success===false||!data.customer||typeof data.customer!=='object')throw new Error(data?.message||'Customer profile response is empty or invalid.');
                const customer=data.customer||{},live=data.live&&typeof data.live==='object'?data.live:{online:false,bytesIn:0,bytesOut:0},plans=Array.isArray(data.plans)?data.plans:[],payments=Array.isArray(data.payments)?data.payments:[];
                const setText=(id,value)=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent=value??'—';};
                const setVal=(id,value)=>{const el=modalEl.querySelector('#'+id);if(!el)return;if(id==='cpExpiration'){setCustomerDateValue(el,value);return;}el.value=value??'';};
                const opticalBadge=modalEl.querySelector('#cpOpticalHealthBadge');
                setText('cpOnuIdentityMac',customer.onuMac||'ONU MAC not assigned');
                setText('cpOnuIdentityId','—');
                setText('cpOnuIdentityPon',customer.oltPonPort||'—');
                setText('cpOpticalRx','—');
                setText('cpOpticalTx','—');
                setText('cpOpticalObservedAt','Awaiting OLT reading');
                setText('cpOnuIdentitySource','Awaiting OLT reading');
                if(opticalBadge){opticalBadge.textContent='Awaiting reading';opticalBadge.className='badge text-bg-secondary';}
                const cpOnuStatusEl=modalEl.querySelector('#cpOnuStatus');if(cpOnuStatusEl){cpOnuStatusEl.textContent='—';cpOnuStatusEl.className='badge text-bg-secondary';}
                const cpOnuHealthEl=modalEl.querySelector('#cpOnuHealthBadge');if(cpOnuHealthEl){cpOnuHealthEl.textContent='Awaiting reading';cpOnuHealthEl.className='badge text-bg-secondary';}
                setText('cpOnuRxPower','—');setText('cpOnuTxPower','—');
                const safeDate=dateInputToIso(customer.expirationDate||customer.expiration_date||customer.billing_expiry_date||customer.billingExpiryDate)||'';
                const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
                const days=safeDate?Math.ceil((Date.parse(safeDate+'T00:00:00Z')-Date.parse(today+'T00:00:00Z'))/86400000):null;
                const statusText=live.online?'Online':'Offline';
                const statusClass=live.online?'bg-success':'bg-secondary';
                const uptime=String(live.uptime||'');
                const bytes=(v)=>{const n=Number(v||0);if(!Number.isFinite(n)||n<=0)return '0 B';const u=['B','KB','MB','GB','TB'];const i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),u.length-1);return (n/Math.pow(1024,i)).toFixed(i>=3?1:i?1:0)+' '+u[i];};
                const remaining=days===null?'—':days<0?'Expired '+Math.abs(days)+' day'+(Math.abs(days)===1?'':'s')+' ago':days===0?'Expires today':'Remaining: '+days+' day'+(days===1?'':'s');
                const selectedPlan=plans.find(p=>String(p.profileName||'').toLowerCase()===String(customer.profile||'').toLowerCase())||plans.find(p=>String(p.name||'').toLowerCase()===String(customer.package_name||'').toLowerCase());
                setText('modalCustomerTitle',(customer.fullName||customer.full_name||name)+' · '+(customer.username||name));modalEl.dataset.customerVerifiedAt=customer.phone_verified_at||'';modalEl.dataset.customerEmailVerifiedAt=customer.email_verified_at||'';const cpVerified=Boolean(customer.phone_verified_at);const cpVerifyBtn=modalEl.querySelector('#cpVerifyCustomerBtn'),cpVerifiedBadge=modalEl.querySelector('#cpCustomerVerifiedBadge'),cpUnverifiedBadge=modalEl.querySelector('#cpCustomerUnverifiedBadge');if(cpVerifyBtn)cpVerifyBtn.classList.toggle('d-none',cpVerified);if(cpVerifiedBadge)cpVerifiedBadge.classList.toggle('d-none',!cpVerified);if(cpUnverifiedBadge)cpUnverifiedBadge.classList.toggle('d-none',cpVerified);
                const cpPhotoImg=modalEl.querySelector('#cpCustomerPhoto'),cpPhotoInitials=modalEl.querySelector('#cpCustomerPhotoInitials');
                if(cpPhotoImg&&cpPhotoInitials){const cpPhotoUrl=String(customer.photo_url||'').trim();cpPhotoImg.onerror=()=>{cpPhotoImg.removeAttribute('src');cpPhotoImg.classList.add('d-none');cpPhotoInitials.classList.remove('d-none');cpPhotoInitials.textContent=identityInitials(customer.fullName||customer.full_name||name);};if(cpPhotoUrl){cpPhotoImg.src=cpPhotoUrl;cpPhotoImg.classList.remove('d-none');cpPhotoInitials.classList.add('d-none');}else{cpPhotoImg.onerror=null;cpPhotoImg.removeAttribute('src');cpPhotoImg.classList.add('d-none');cpPhotoInitials.classList.remove('d-none');cpPhotoInitials.textContent=identityInitials(customer.fullName||customer.full_name||name);}}
                setText('cpNidNumber',customer.nid||'—');
                const cpNidThumb=(imgId,linkId,emptyId,url)=>{const img=modalEl.querySelector('#'+imgId),link=modalEl.querySelector('#'+linkId),empty=modalEl.querySelector('#'+emptyId);if(!img||!link||!empty)return;const u=String(url||'').trim();img.onerror=()=>{img.removeAttribute('src');link.classList.add('d-none');empty.classList.remove('d-none');};if(u){img.src=u;link.href=u;link.classList.remove('d-none');empty.classList.add('d-none');}else{img.onerror=null;img.removeAttribute('src');link.classList.add('d-none');empty.classList.remove('d-none');}};
                cpNidThumb('cpNidFrontImg','cpNidFrontLink','cpNidFrontEmpty',customer.nid_front_url);
                cpNidThumb('cpNidBackImg','cpNidBackLink','cpNidBackEmpty',customer.nid_back_url);
                setText('cpPopName',customer.pop_name||'Direct');setText('cpResellerName',customer.reseller_name||'Direct / No reseller');
                setText('cpVlanId',customer.vlan_id==null?'—':String(customer.vlan_id));setText('cpMikrotikPool',customer.mikrotik_ip_pool||'—');
                const commissionType=String(customer.commission_type||'').toLowerCase();setText('cpCommissionType',commissionType==='percentage'?'Percentage':commissionType==='fixed'?'Fixed':'—');
                const commissionRate=customer.commission_rate;setText('cpCommissionRate',commissionRate==null?'—':commissionType==='percentage'?Number(commissionRate).toLocaleString('en-US')+'%':commissionType==='fixed'?'৳'+Number(commissionRate).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2}):String(commissionRate));
                const pill=modalEl.querySelector('#modalCustomerLivePill');if(pill){pill.className='badge '+statusClass+' rounded-pill px-3 py-2';pill.innerHTML=(live.online?'● Online':'○ Offline')+(live.online&&uptime?' · Uptime: '+escapeHtml(uptime):(!live.online&&live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?' · Offline: '+escapeHtml(formatOfflineDuration(live.lastSeenAt)):''));}
                setText('cpLiveStatus',live.online?statusText:(live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?'Offline · '+formatOfflineDuration(live.lastSeenAt):statusText));const liveBadge=modalEl.querySelector('#cpLiveStatus');if(liveBadge)liveBadge.className='badge '+statusClass;
                setText('cpAssignedIp',live.ip||customer.remote_address||'—');setText('cpCallerId',live.mac||customer.caller_id||'—');setText('cpUptime',uptime||(!live.online&&live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?'Offline '+formatOfflineDuration(live.lastSeenAt):'—'));setText('cpRx',bytes(live.bytesIn));setText('cpTx',bytes(live.bytesOut));
                const macLock=data.macLock&&typeof data.macLock==='object'?data.macLock:{};setText('cpLockedMac',macLock.lockedMac||'—');const macBadge=modalEl.querySelector('#cpMacLockBadge');if(macBadge){macBadge.className='badge '+(macLock.locked?'bg-warning text-dark':'bg-secondary');macBadge.textContent=macLock.locked?'Locked':'Unlocked';}const macLockBtn=modalEl.querySelector('#cpMacLockBtn'),macUnlockBtn=modalEl.querySelector('#cpMacUnlockBtn');if(macLockBtn)macLockBtn.classList.toggle('d-none',Boolean(macLock.locked));if(macUnlockBtn)macUnlockBtn.classList.toggle('d-none',!macLock.locked);
                setText('cpRemaining',remaining);setText('cpBilling',customer.billing_status||'Unpaid');setText('cpLiveIp',live.ip||'—');
                const bill=modalEl.querySelector('#cpBillingStatus');if(bill)bill.value=String(customer.billing_status||'Unpaid').toLowerCase();
                const disabled=Boolean(customer.disabled);const toggle=modalEl.querySelector('#cpSecretToggle');if(toggle){toggle.checked=!disabled;toggle.dataset.username=customer.username||name;}
                const accountStatus=modalEl.querySelector('#cpAccountStatus');if(accountStatus)accountStatus.value=['active','suspended','expired','left'].includes(String(customer.status||'').toLowerCase())?String(customer.status).toLowerCase():(disabled?'suspended':(safeDate&&safeDate<today?'expired':'active'));const leftWrap=modalEl.querySelector('#cpLeftReasonWrap');if(leftWrap)leftWrap.classList.toggle('d-none',accountStatus.value!=='left');const leftReasonEl=modalEl.querySelector('#cpLeftReason');if(leftReasonEl)leftReasonEl.value=customer.leftReason||customer.left_reason||'';const leftNoteEl=modalEl.querySelector('#cpLeftNote');if(leftNoteEl)leftNoteEl.value=customer.leftNote||customer.left_note||'';
                setVal('cpFullName',customer.fullName||customer.full_name||'');setVal('cpPhone',customer.phone||'');setVal('cpEmail',customer.email||'');setVal('cpWhatsappNumber',customer.whatsapp_phone||customer.whatsappPhone||'');hubPhoneVerification.setOriginal(customer.phone||'',customer.phone_verified_at);hubEmailVerification.setOriginal(customer.email||'',customer.email_verified_at);setVal('cpAltPhone',customer.alternative_phone||'');
                const contactStatus=modalEl.querySelector('#cpNotificationReadiness');if(contactStatus){const validPhone=/^(?:\+?8801[3-9]\d{8}|01[3-9]\d{8})$/.test(String(customer.whatsapp_phone||customer.phone||'').replace(/[\s()-]/g,''));contactStatus.className='alert '+((customer.email||validPhone)?'alert-success':'alert-info')+' py-2 mb-0 small';contactStatus.innerHTML='<i class="bi '+((customer.email||validPhone)?'bi-check-circle':'bi-info-circle')+' me-1"></i>'+((customer.email||validPhone)?'Contact details saved. Actual delivery still depends on the corresponding sender being configured.':'Add a valid email or phone number. Sender configuration is managed separately.');}
                setVal('cpAddress',customer.installation_address||'');
                ensureCustomerZoneOptions().then(zones=>{const zsel=document.getElementById('cpZoneSelect');if(zsel){zsel.replaceChildren(new Option('No zone assigned',''));(zones||[]).filter(z=>z.is_active!==false||String(z.id)===String(customer.zone_id||'')).forEach(z=>zsel.add(new Option(String(z.name||('Zone #'+z.id))+(z.pop_name?' · '+z.pop_name:''),String(z.id))));zsel.value=customer.zone_id==null?'':String(customer.zone_id);if(!zsel.dataset.subZoneBound){zsel.dataset.subZoneBound='1';zsel.addEventListener('change',()=>renderSubZoneSelectOptions(document.getElementById('cpSubZone'),customerZoneOptions,zsel.value,'',''));}}renderSubZoneSelectOptions(document.getElementById('cpSubZone'),zones,customer.zone_id??'',customer.sub_zone_id??'',customer.sub_zone||customer.subZone||'');}).catch(()=>{});renderCustomer360MapLink(customer);setVal('cpOltPon',customer.olt_pon_port||'');setVal('cpDistribution',customer.distribution_box||'');
                setVal('cpOnuMac',customer.onu_mac||'');setVal('cpOnuSerial',customer.onu_serial||'');setVal('cpFiberCore',customer.fiber_drop_core||'');
                setVal('cpUsername',customer.username||name);const savedRemoteAddress=String(customer.remoteAddress||customer.remote_address||'');setVal('cpRemoteAddress',/^(?:\d{1,3}\.){3}\d{1,3}$/.test(savedRemoteAddress)?savedRemoteAddress:'');setVal('cpPassword',customer.password||'');setVal('cpRemarks',customer.remarks||'');
                setVal('cpExpiration',formatDateForInput(safeDate));
                const storedCycle=String(customer.billing_cycle||customer.billingCycle||'monthly').trim().toLowerCase().replace(/[\s-]+/g,'_');const storedDays=customer.billing_duration_days??customer.billingDurationDays??'';const billingCycle=['monthly','month','1_month'].includes(storedCycle)?'monthly':['15_days','15_day'].includes(storedCycle)?'15_days':['30_days','30_day'].includes(storedCycle)?'30_days':Number(storedDays)===15?'15_days':Number(storedDays)===30?'30_days':'custom_days';
                const cycleInput=modalEl.querySelector('#cpBillingCycle'),daysInput=modalEl.querySelector('#cpBillingDays'),autoExpire=modalEl.querySelector('#cpAutoExpire');
                if(cycleInput)cycleInput.value=billingCycle;
                if(daysInput)daysInput.value=storedDays;
                if(autoExpire)autoExpire.checked=!(customer.billing_expiry_override||customer.billingExpiryOverride);
                const formatExpiry=value=>value?FazDate.formatDate(value):'Not set';
                setText('cpCurrentExpiry',formatExpiry(safeDate));
                setText('cpCurrentCycle',billingCycle==='monthly'?'Billing cycle: Monthly (30-day renewal)':billingCycle==='15_days'?'Billing cycle: 15 Days':billingCycle==='30_days'?'Billing cycle: 30 Days':'Billing cycle: Custom Days ('+(storedDays||'—')+' days)');
                const expiryInput=modalEl.querySelector('#cpExpiration'),cycleEl=modalEl.querySelector('#cpBillingCycle'),daysEl=modalEl.querySelector('#cpBillingDays');
                if(expiryInput)expiryInput.dataset.initialValue=formatDateForInput(safeDate);
                if(cycleEl)cycleEl.dataset.initialValue=billingCycle;
                if(daysEl)daysEl.dataset.initialValue=String(customer.billing_duration_days??customer.billingDurationDays??'');
                if(autoExpire)autoExpire.dataset.initialValue=String(autoExpire.checked);
                const daysWrap=modalEl.querySelector('#cpCustomDaysWrap');if(daysWrap)daysWrap.classList.toggle('d-none',billingCycle!=='custom_days');
                const planSelect=modalEl.querySelector('#cpPlan');if(planSelect){
                    planSelect.innerHTML=plans.length?plans.map(p=>'<option value="'+escapeHtml(p.profileName||p.name)+'" data-price="'+Number(p.price||0)+'">'+escapeHtml(p.name||p.profileName||'Plan')+(p.rateLimit?' · '+escapeHtml(p.rateLimit):'')+' — ৳'+Number(p.price||0).toFixed(2)+'</option>').join(''):'<option value="">No plans configured</option>';
                    planSelect.value=selectedPlan?.profileName||selectedPlan?.name||customer.profile||customer.package_name||'';
                    if(!planSelect.value&&planSelect.options.length)planSelect.selectedIndex=0;
                }
                const priceEl=modalEl.querySelector('#cpBillAmount');if(priceEl){const p=plans.find(x=>String(x.profileName||x.name)===String(planSelect?.value||''));priceEl.value=p?'৳ '+Number(p.price||0).toFixed(2):'৳ 0.00';}
                setText('cpPackageLabel',customer.package_name||customer.profile||'—');
                const wa=modalEl.querySelector('#cpWhatsapp');if(wa){const rawWa=String(customer.whatsapp_phone||customer.phone||'').trim();let phone=rawWa.replace(/\D/g,'');if(phone.startsWith('00880'))phone=phone.slice(2);if(phone.startsWith('0'))phone='88'+phone;if(phone&&!phone.startsWith('880'))phone='880'+phone;const valid=/^8801[3-9]\d{8}$/.test(phone);wa.href=valid?'https://wa.me/'+phone:'#';wa.classList.toggle('disabled',!valid);wa.setAttribute('aria-disabled',String(!valid));wa.title=valid?'Open WhatsApp chat':'A valid Bangladesh mobile number is required';}
                const paymentBody=modalEl.querySelector('#cpPaymentsBody');if(paymentBody)paymentBody.innerHTML=payments.length?payments.map(p=>'<tr><td>'+escapeHtml(p.date?FazDate.formatDate(p.date):'—')+'</td><td>৳'+Number(p.amount||0).toFixed(2)+'</td><td>'+escapeHtml(p.gateway||'—')+'</td><td>'+escapeHtml(p.trxId||'—')+'</td></tr>').join(''):'<tr><td colspan="4" class="text-center text-muted py-3">No recent payments.</td></tr>';
                renderCustomer360Wallet(modalEl,data.wallet);const walletAmountEl=modalEl.querySelector('#cpWalletAmount');if(walletAmountEl)walletAmountEl.value='';const walletNoteEl=modalEl.querySelector('#cpWalletNote');if(walletNoteEl)walletNoteEl.value='';const walletStatusEl=modalEl.querySelector('#cpWalletStatus');if(walletStatusEl)walletStatusEl.textContent='';
                modalEl.dataset.username=customer.username||name;
                modalEl.dataset.customerId=customer.id||'';
                if(customer.id){loadCustomer360Usage(customer.id);loadCustomer360OltTelemetry(customer.id);}
                modalEl.dataset.loaded='1';
                if(window.__cpDirtyApi)window.__cpDirtyApi.refreshBaseline();
                if(loading)loading.classList.add('d-none');
            }catch(error){
                console.error('[Customer Hub] Profile load failed:',error);
                // Keep the hub open even if the profile API or optional data is unavailable.
                // The user can still see a clear error instead of a silently closing modal.
                modalEl.dataset.username=name;modalEl.querySelector('#cpVerifyCustomerBtn')?.classList.add('d-none');modalEl.querySelector('#cpCustomerVerifiedBadge')?.classList.add('d-none');modalEl.querySelector('#cpCustomerUnverifiedBadge')?.classList.add('d-none');const cpWalletBadge=modalEl.querySelector('#cpWalletHeaderBadge');if(cpWalletBadge)cpWalletBadge.textContent='Wallet —';const cpWalletBal=modalEl.querySelector('#cpWalletBalance');if(cpWalletBal)cpWalletBal.textContent='—';
                modalEl.dataset.loaded='0';
                const title=modalEl.querySelector('#modalCustomerTitle');
                if(title)title.textContent='Customer 360 · '+name;
                const cpPhotoImgErr=modalEl.querySelector('#cpCustomerPhoto'),cpPhotoInitialsErr=modalEl.querySelector('#cpCustomerPhotoInitials');if(cpPhotoImgErr){cpPhotoImgErr.removeAttribute('src');cpPhotoImgErr.classList.add('d-none');}if(cpPhotoInitialsErr){cpPhotoInitialsErr.classList.remove('d-none');cpPhotoInitialsErr.textContent=identityInitials(name);}
                const pill=modalEl.querySelector('#modalCustomerLivePill');
                if(pill){pill.className='badge bg-secondary rounded-pill px-3 py-2';pill.textContent='○ Status unavailable';}
                const liveBadge=modalEl.querySelector('#cpLiveStatus');
                if(liveBadge){liveBadge.className='badge bg-secondary';liveBadge.textContent='Offline / unavailable';}
                ['cpAssignedIp','cpCallerId','cpLockedMac','cpUptime','cpLiveIp'].forEach(id=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent='—';});
                const macBadgeReset=modalEl.querySelector('#cpMacLockBadge');if(macBadgeReset){macBadgeReset.className='badge bg-secondary';macBadgeReset.textContent='Unlocked';}modalEl.querySelector('#cpMacLockBtn')?.classList.add('d-none');modalEl.querySelector('#cpMacUnlockBtn')?.classList.add('d-none');
                ['cpRx','cpTx'].forEach(id=>{const el=modalEl.querySelector('#'+id);if(el)el.textContent='0 B';});
                const body=modalEl.querySelector('.modal-body');
                if(body){
                    let errorBox=body.querySelector('#customerProfileLoadError');
                    if(!errorBox){errorBox=document.createElement('div');errorBox.id='customerProfileLoadError';errorBox.className='alert alert-warning mx-3 mt-3';body.prepend(errorBox);}
                    errorBox.textContent='Customer details could not be loaded right now. The Customer 360 panel is open; please retry. '+String(error?.message||'Temporary API/database error').slice(0,180);
                }
                if(loading)loading.classList.add('d-none');
                forceModalVisible();
            }
        }

        async function populateCustomerEditForm(customer,name){
            initializeCustomerDatePickers(document.getElementById('addCustomerForm')||document);
            window.__lastEditCustomer = customer;
            const set=(id,value)=>{const el=document.getElementById(id);if(!el)return;if(['connectionDate','activationDate','expirationDate'].includes(id)){setCustomerDateValue(el,value);return;}el.value=value??'';};
            // Submit the selected PPPoE username as the edit key; database/RouterOS IDs may collide.
            set('customerEditId',customer.username||name);set('username',customer.username||name);
            await loadCustomerPopOptions(customer.pop_id, true);
            await loadCustomerZoneOptions(customer.zone_id, customer.pop_id, customer.sub_zone_id, customer.subZone || customer.sub_zone || '');
            if (!isCustomerAdmin) {
                const lockedLabel = document.getElementById('customerPopLockedLabel');
                const popName = customer.pop_name || customer.popName || '';
                if (lockedLabel) lockedLabel.textContent = popName ? popName + ' · Locked' : (customer.pop_id ? 'Assigned POP #' + customer.pop_id + ' · Locked' : 'No assigned POP · Locked');
            }
            bindCustomerPopSearch();
            set('fullName',customer.fullName||customer.full_name||customer.name||'');set('phoneNumber',customer.phone||customer.rawPhone||'');
            const activationIso=dateInputToIso(customer.activationDate||customer.activation_date||customer.connectionDate||customer.connection_date)||localDateValue();
            const connectionIso=dateInputToIso(customer.connectionDate||customer.connection_date)||activationIso;
            const expirationIso=dateInputToIso(customer.expirationDate||customer.expiration_date)||addCalendarMonths(activationIso,1);
            set('connectionDate',formatDateForInput(connectionIso));set('activationDate',formatDateForInput(activationIso));
            set('expirationDate',formatDateForInput(expirationIso));
            set('password',customer.password||'');set('nidNumber',customer.nid||'');setIdentityPhotos(customer);
            set('installationAddress',customer.installationAddress||customer.installation_address||'');
            setCustomerLocationFromCustomer(customer);
            set('fiberBox',customer.distributionBox||customer.distribution_box||customer.fiberBox||customer.fiber_box||customer.splitterBox||'');
            set('customerEmail',customer.email||'');phoneVerification.setOriginal(customer.phone||customer.rawPhone||'',customer.phone_verified_at);emailVerification.setOriginal(customer.email||'',customer.email_verified_at);
            set('alternativePhone',customer.alternativePhone||customer.alternative_phone||'');
            set('fiberDropCore',customer.fiberDropCore||customer.fiber_drop_core||'');
            if(typeof window.loadCustomerNetworkOptions==='function')void window.loadCustomerNetworkOptions();
            set('customerBillingCycle',customer.billingCycle||customer.billing_cycle||'monthly');set('customerBillingDays',customer.billingDurationDays??customer.billing_duration_days??'');
            set('customerBillingStatus',customer.billingStatus||customer.billing_status||'unpaid');
            const autoExpire=document.getElementById('customerAutoExpire');if(autoExpire)autoExpire.checked=!(customer.billingExpiryOverride??customer.billing_expiry_override);
            const accountEnabled=document.getElementById('customerAccountEnabled');if(accountEnabled)accountEnabled.checked=!(customer.disabled);
            const daysWrap=document.getElementById('customerBillingDaysWrap');if(daysWrap)daysWrap.classList.toggle('d-none',document.getElementById('customerBillingCycle')?.value!=='custom_days');
            set('customerRemarks',customer.remarks||'');
            const title=document.getElementById('customerEditFormModalTitle');if(title)title.textContent='Edit Customer — '+(customer.fullName||customer.full_name||customer.username||name);
            const form=document.getElementById('addCustomerForm');if(form)form.classList.remove('was-validated');
            await loadCustomerPackages(customer.profile||'');
            const save=document.getElementById('saveCustomerBtn');if(save)save.innerHTML='<i class="bi bi-save me-1"></i><span>Update Customer</span>';
            updateCustomerValidityStatus();
            if(window.__customerFormDirtyApi){window.__customerFormDirtyApi.setMode('edit');window.__customerFormDirtyApi.refreshBaseline();}
        }

        function initializeCustomerHub(){
            if(window.__customerHubBound)return;
            window.__customerHubBound=true;
            window.__customerHubBound=true;
            const hub=()=>document.getElementById('editCustomerModal');
            const hubSetText=(id,v)=>{const e=hub()?.querySelector('#'+id);if(e)e.textContent=v??'—';};
            let hubLiveBusy=false;
            const refreshHubLive=async()=>{const m=hub(),id=m?.dataset.customerId;if(hubLiveBusy||document.hidden||!m||!id||m.getAttribute('aria-hidden')==='true')return;hubLiveBusy=true;try{const d=await jsonFetch('/api/customers/'+encodeURIComponent(id)+'/live-session',{timeout:30000});if(m.dataset.customerId!==id||m.getAttribute('aria-hidden')==='true')return;const live=d.live||{},online=Boolean(live.online),pill=m.querySelector('#modalCustomerLivePill'),badge=m.querySelector('#cpLiveStatus');if(pill){pill.className='badge '+(online?'bg-success':'bg-secondary')+' rounded-pill px-3 py-2 ms-auto';pill.textContent=(online?'● Online':'○ Offline')+(online&&live.uptime?' · Uptime: '+live.uptime:(!online&&live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?' · Offline: '+formatOfflineDuration(live.lastSeenAt):''));}if(badge){badge.className='badge '+(online?'bg-success':'bg-secondary');badge.textContent=online?'Online':(live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?'Offline · '+formatOfflineDuration(live.lastSeenAt):'Offline');}hubSetText('cpAssignedIp',live.ip||'—');hubSetText('cpCallerId',live.mac||'—');hubSetText('cpUptime',live.uptime||(!online&&live.lastSeenAt&&formatOfflineDuration(live.lastSeenAt)?'Offline '+formatOfflineDuration(live.lastSeenAt):'—'));hubSetText('cpRx',(()=>{const n=Number(live.bytesIn||0);if(!n)return'0 B';const u=['B','KB','MB','GB','TB'],i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),u.length-1);return(n/Math.pow(1024,i)).toFixed(i?1:0)+' '+u[i];})());hubSetText('cpTx',(()=>{const n=Number(live.bytesOut||0);if(!n)return'0 B';const u=['B','KB','MB','GB','TB'],i=Math.min(Math.floor(Math.log(n)/Math.log(1024)),u.length-1);return(n/Math.pow(1024,i)).toFixed(i?1:0)+' '+u[i];})());hubSetText('cpLiveIp',live.ip||'—');}catch(_){/* keep last live state */}finally{hubLiveBusy=false;}};
            const modalElement=hub();
            if(modalElement&&!modalElement.dataset.liveBound){modalElement.dataset.liveBound='1';modalElement.addEventListener('shown.bs.modal',()=>{refreshHubLive();clearInterval(modalElement._liveTimer);modalElement._liveTimer=setInterval(refreshHubLive,30000);});modalElement.addEventListener('hidden.bs.modal',()=>{clearInterval(modalElement._liveTimer);modalElement._liveTimer=null;});}
            const hubLoading=(button,on,label)=>{if(!button)return;if(on){button.dataset.originalText=button.innerHTML;button.disabled=true;button.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>'+label;}else{button.disabled=false;button.innerHTML=button.dataset.originalText||label;}};
            hub()?.querySelector('#cpPasswordToggle')?.addEventListener('click',()=>{const input=hub().querySelector('#cpPassword'),icon=hub().querySelector('#cpPasswordToggle i');if(input.type==='password'){input.type='text';icon.className='bi bi-eye-slash';}else{input.type='password';icon.className='bi bi-eye';}});
            hub()?.querySelector('#cpPlan')?.addEventListener('change',function(){const option=this.selectedOptions[0],price=Number(option?.dataset.price||0);const e=hub()?.querySelector('#cpBillAmount');if(e)e.value='৳ '+price.toFixed(2);});
            hub()?.querySelector('#cpKickBtn')?.addEventListener('click',async()=>{const m=hub(),username=m?.dataset.username;if(!username)return;if(!confirm('Disconnect active session for '+username+'?'))return;const b=m.querySelector('#cpKickBtn');const run=async()=>{try{const d=window.assertJsonOk(await jsonFetch('/api/customers/'+encodeURIComponent(m.dataset.customerId)+'/kick',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username}),timeout:120000}));alert(d.message||'Active session disconnected.');await openCustomerProfile(username);}catch(e){alert(e.message||'Unable to disconnect session.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Disconnecting…'});else await run();});
            hub()?.querySelector('#cpMacUnlockBtn')?.addEventListener('click',async()=>{const m=hub(),id=m?.dataset.customerId;if(!m||!id)return;if(!confirm('Remove the MAC lock for '+(m.dataset.username||'this customer')+'? The customer will then be able to connect from a new router.'))return;const b=m.querySelector('#cpMacUnlockBtn');const run=async()=>{try{const d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/mac-unlock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({}),timeout:120000});alert(d.message||'MAC lock removed.');await openCustomerProfile(m.dataset.username||id);}catch(e){alert(e.message||'Unable to remove MAC lock.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Unlocking…'});else await run();});
            hub()?.querySelector('#cpMacLockBtn')?.addEventListener('click',async()=>{const m=hub(),id=m?.dataset.customerId;if(!m||!id)return;const b=m.querySelector('#cpMacLockBtn');const online=(m.querySelector('#modalCustomerLivePill')?.textContent||'').includes('Online');if(online){const liveMac=(m.querySelector('#cpCallerId')?.textContent||'').trim();if(liveMac&&liveMac!=='—'&&!confirm('Lock this line to the connected MAC '+liveMac+'? Only this router will be able to connect.'))return;}const run=async()=>{try{let d;try{d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/mac-lock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({}),timeout:120000});}catch(firstError){if(!/offline/i.test(String(firstError?.message||'')))throw firstError;const typed=window.prompt('Customer is offline. Enter the MAC address to lock (AA:BB:CC:DD:EE:FF):','');if(!typed)return;d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/mac-lock',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mac:typed}),timeout:120000});}alert(d.message||'MAC locked.');await openCustomerProfile(m.dataset.username||id);}catch(e){alert(e.message||'Unable to lock MAC.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Locking…'});else await run();});
            hub()?.querySelector('#cpSecretToggle')?.addEventListener('change',async function(){const m=hub(),username=m?.dataset.username;if(!username)return;const enabled=this.checked;const statusInput=hub()?.querySelector('#cpAccountStatus');const prevStatus=statusInput?statusInput.value:'';if(statusInput)statusInput.value=enabled?'active':'suspended';this.disabled=true;try{window.assertJsonOk(await jsonFetch('/api/customers/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,disabled:!enabled,accountStatus:enabled?'active':'suspended'}),timeout:120000}));if(window.__cpDirtyApi)window.__cpDirtyApi.refreshBaseline();}catch(e){this.checked=!enabled;if(statusInput)statusInput.value=prevStatus||(this.checked?'active':'suspended');if(window.__cpDirtyApi)window.__cpDirtyApi.check();alert(e.message||'Unable to update secret state.');}finally{this.disabled=false;}});
            const accountStatusInput=hub()?.querySelector('#cpAccountStatus');
            accountStatusInput?.addEventListener('change',()=>{const status=accountStatusInput.value,toggle=hub()?.querySelector('#cpSecretToggle');if(toggle){toggle.checked=!['suspended','left'].includes(status);}const wrap=hub()?.querySelector('#cpLeftReasonWrap');if(wrap)wrap.classList.toggle('d-none',status!=='left');});
            const cycleInput=hub()?.querySelector('#cpBillingCycle'),daysInput=hub()?.querySelector('#cpBillingDays'),expiryInput=hub()?.querySelector('#cpExpiration'),autoExpire=hub()?.querySelector('#cpAutoExpire');
            cycleInput?.addEventListener('change',()=>{const wrap=hub()?.querySelector('#cpCustomDaysWrap');if(wrap)wrap.classList.toggle('d-none',cycleInput.value!=='custom_days');if(cycleInput.value==='15_days'&&daysInput)daysInput.value='15';else if(cycleInput.value==='30_days'&&daysInput)daysInput.value='30';if(autoExpire&&cycleInput.value!==cycleInput.dataset.initialValue)autoExpire.checked=false;});
            expiryInput?.addEventListener('change',()=>{if(autoExpire&&expiryInput.value!==expiryInput.dataset.initialValue)autoExpire.checked=false;});
            daysInput?.addEventListener('input',()=>{if(autoExpire&&daysInput.value!==daysInput.dataset.initialValue)autoExpire.checked=false;});
            hub()?.querySelector('#cpSyncBtn')?.addEventListener('click',async()=>{const m=hub(),id=m?.dataset.customerId;if(!m||!id)return;if(!confirm('Sync '+(m.dataset.username||'this customer')+' credentials, expiry and Caller ID/MAC from the panel to MikroTik?'))return;const b=m.querySelector('#cpSyncBtn');const run=async()=>{try{const d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(id)+'/sync-mikrotik',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({}),timeout:120000});alert(d.message||'Customer synced to MikroTik.');await openCustomerProfile(m.dataset.username||id);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(e){alert(e.message||'Unable to sync this customer.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Syncing…'});else await run();});
            const saveCpProfile=async()=>{const m=hub(),username=m?.dataset.username;if(!m||!username)throw new Error('Customer username is missing.');const expiry=m.querySelector('#cpExpiration'),cycle=m.querySelector('#cpBillingCycle'),days=m.querySelector('#cpBillingDays'),enforce=m.querySelector('#cpAutoExpire'),accountStatus=m.querySelector('#cpAccountStatus');const requestedStatus=String(accountStatus?.value||'active').toLowerCase();const expiryIso=dateInputToIso(expiry.value)||'';const todayDhaka=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());if(requestedStatus==='expired'&&(!expiryIso||expiryIso>=todayDhaka))throw new Error('To mark this account Expired, set its expiry date to a date before today.');if(requestedStatus==='active'&&expiryIso&&expiryIso<todayDhaka)throw new Error('This expiry date is already past. Update the expiry date before marking the account Active.');const leftReason=m.querySelector('#cpLeftReason')?.value||'';if(requestedStatus==='left'&&!leftReason)throw new Error('Select a reason for leaving.');const billingSettingsChanged=expiry.value!==expiry.dataset.initialValue||cycle.value!==cycle.dataset.initialValue||days.value!==days.dataset.initialValue||String(enforce.checked)!==enforce.dataset.initialValue;const rawPhone=m.querySelector('#cpPhone').value.trim(),phoneDigits=rawPhone.replace(/\D/g,'').replace(/^880(?=1[3-9]\d{8}$)/,'');if(!/^01[3-9]\d{8}$/.test(phoneDigits))throw new Error('Enter a valid 11-digit Bangladesh mobile number (01XXXXXXXXX).');const payload={id:m.dataset.customerId||username,username,fullName:m.querySelector('#cpFullName').value.trim(),phone:phoneDigits,email:m.querySelector('#cpEmail').value.trim(),whatsappPhone:m.querySelector('#cpWhatsappNumber').value.trim(),alternativePhone:m.querySelector('#cpAltPhone').value.trim(),installationAddress:m.querySelector('#cpAddress').value.trim(),zone_id:m.querySelector('#cpZoneSelect')?.value||null,sub_zone_id:(()=>{const el=m.querySelector('#cpSubZone');const v=String(el?.value||'').trim();return (v&&!v.startsWith('__legacy__:'))?Number(v):null;})(),subZone:(()=>{const el=m.querySelector('#cpSubZone');return el?.selectedOptions?.[0]?.dataset?.subZoneName||'';})(),oltPonPort:m.querySelector('#cpOltPon').value.trim(),distributionBox:m.querySelector('#cpDistribution').value.trim(),onuMac:m.querySelector('#cpOnuMac').value.trim(),onuSerial:m.querySelector('#cpOnuSerial').value.trim(),fiberDropCore:m.querySelector('#cpFiberCore').value.trim(),profile:m.querySelector('#cpPlan').value,packageProfile:m.querySelector('#cpPlan').value,remoteAddress:m.querySelector('#cpRemoteAddress').value.trim(),expirationDate:dateInputToIso(expiry.value)||'',password:m.querySelector('#cpPassword').value,phoneVerificationToken:hubPhoneVerification.state.token||undefined,emailVerificationToken:hubEmailVerification.state.token||undefined,remarks:m.querySelector('#cpRemarks').value.trim(),billingStatus:m.querySelector('#cpBillingStatus').value,accountStatus:requestedStatus,leftReason:leftReason||undefined,leftNote:m.querySelector('#cpLeftNote')?.value.trim()||undefined,disabled:['suspended','left'].includes(requestedStatus)||(requestedStatus==='expired'?false:!m.querySelector('#cpSecretToggle').checked)};if(billingSettingsChanged){payload.billing_expiry_date=dateInputToIso(expiry.value)||'';payload.billing_cycle=cycle.value;payload.billing_duration_days=cycle.value==='15_days'?15:cycle.value==='30_days'?30:cycle.value==='custom_days'?days.value:null;payload.billing_expiry_override=!enforce.checked;}if(!hubPhoneVerification.isVerified())throw new Error('Verify the phone number first. Send the WhatsApp code and enter it before saving.');const hubEmailValue=m.querySelector('#cpEmail').value.trim();if(hubEmailValue&&!hubEmailVerification.isVerified())throw new Error('Verify the email address first. Send the code and enter it before saving.');const d=window.assertJsonOk(await jsonFetch('/api/customers/update',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),timeout:120000}));if(typeof showCustomerActionToast==='function')showCustomerActionToast(d.message||'Customer profile saved.');else alert(d.message||'Customer profile synchronized.');await openCustomerProfile(username);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();};
            const cpSaveBtn=hub()?.querySelector('#cpSaveBtn');
            if(hub()&&cpSaveBtn&&window.FazDirtySave&&window.FazDirtySave.attach){
                window.__cpDirtyApi=window.FazDirtySave.attach({
                    container:hub(),
                    button:cpSaveBtn,
                    mode:'edit',
                    excludeIds:['cpWalletAmount','cpWalletNote','cpPhoneVerifyCode','cpEmailVerifyCode','cpAvatarFileInput','cpNidFrontFileInput','cpNidBackFileInput'],
                    onSave:saveCpProfile
                });
            }else{
                cpSaveBtn?.addEventListener('click',async()=>{const b=cpSaveBtn;hubLoading(b,true,'Saving & Syncing...');try{await saveCpProfile();}catch(e){alert(e.message||'Unable to save customer profile.');}finally{hubLoading(b,false,'Save & Sync');}});
            }
                        // ---- Customer 360 one-time verification + clickable avatar (items 1-2) ----
            const cpvModalEl=()=>document.getElementById('cpVerifyCustomerModal');
            function cpvTargetFromRaw(channel,raw){if(channel==='phone'){const d=String(raw||'').replace(/[^0-9]/g,'');if(/^8801[3-9]\d{8}$/.test(d))return d;if(/^01[3-9]\d{8}$/.test(d))return '88'+d;return '';}return String(raw||'').trim().toLowerCase();}
            function makeHubOneTimeVerify(channel,ids){
                const st={token:'',target:'',timer:null,cooldownUntil:0,done:false};
                const el=id=>document.getElementById(id);
                const setDone=()=>{el(ids.doneBadge)?.classList.toggle('d-none',!st.done);el(ids.codeBox)?.classList.toggle('d-none',st.done);el(ids.sendBtn)?.classList.toggle('d-none',st.done);if(st.done&&el(ids.status))el(ids.status).textContent='Verified.';};
                const startCooldown=s=>{st.cooldownUntil=Date.now()+s*1000;if(st.timer)clearInterval(st.timer);const tick=()=>{const left=Math.ceil((st.cooldownUntil-Date.now())/1000),resend=el(ids.resendBtn);if(left<=0){clearInterval(st.timer);st.timer=null;if(resend){resend.disabled=false;resend.textContent='Resend code';}return;}if(resend){resend.disabled=true;resend.textContent='Resend in '+left+'s';}};tick();st.timer=setInterval(tick,1000);};
                const send=async(btn)=>{const t=st.target,status=el(ids.status);if(!t){if(status)status.textContent=channel==='phone'?'No valid phone number stored for this customer.':'No email address stored for this customer.';return;}const run=async()=>{st.token='';if(status)status.textContent='Sending code...';try{const data=await window.jsonFetchStrict('/api/customers/verify/send',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channel:channel==='phone'?'whatsapp':'email',target:t})});el(ids.codeBox)?.classList.remove('d-none');if(status)status.textContent='Code sent. Enter the 6-digit code.';startCooldown(Number(data.retryAfterSeconds)||60);el(ids.codeInput)?.focus();}catch(e){if(status)status.textContent=e.message||'Could not send the code.';}};if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(btn,run,{busyLabel:'Sending…',restoreDisabled:()=>st.cooldownUntil>Date.now()});else await run();};
                const confirm=async(btn)=>{const code=String(el(ids.codeInput)?.value||'').trim(),status=el(ids.status),m=hub();if(!/^\d{6}$/.test(code)){if(status)status.textContent='Enter the 6-digit code.';return;}const run=async()=>{if(status)status.textContent='Checking code...';try{const checked=await window.jsonFetchStrict('/api/customers/verify/check',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channel:channel==='phone'?'whatsapp':'email',target:st.target,code})});const customerId=m?.dataset.customerId||'';await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(customerId)+'/verify/complete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({channel:channel==='phone'?'whatsapp':'email',token:checked.verificationToken||''})});st.done=true;st.token='';setDone();if(typeof showCustomerActionToast==='function')showCustomerActionToast('Customer verified.');const username=m?.dataset.username;if(username)await openCustomerProfile(username);}catch(e){if(status)status.textContent=e.message||'Invalid code.';}};if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(btn,run,{busyLabel:'Verifying…'});else await run();};
                el(ids.sendBtn)?.addEventListener('click',function(){void send(this);});
                el(ids.confirmBtn)?.addEventListener('click',function(){void confirm(this);});
                el(ids.resendBtn)?.addEventListener('click',function(){void send(this);});
                return{setTarget(v,done){st.target=cpvTargetFromRaw(channel,v);st.done=Boolean(done);const text=el(ids.targetText);if(text)text.textContent=v||'—';setDone();}};
            }
            const hubOneTimePhoneVerify=makeHubOneTimeVerify('phone',{targetText:'cpvPhoneText',sendBtn:'cpvPhoneSendBtn',codeBox:'cpvPhoneCodeBox',codeInput:'cpvPhoneCode',confirmBtn:'cpvPhoneConfirmBtn',resendBtn:'cpvPhoneResendBtn',status:'cpvPhoneStatus',doneBadge:'cpvPhoneDone'});
            const hubOneTimeEmailVerify=makeHubOneTimeVerify('email',{targetText:'cpvEmailText',sendBtn:'cpvEmailSendBtn',codeBox:'cpvEmailCodeBox',codeInput:'cpvEmailCode',confirmBtn:'cpvEmailConfirmBtn',resendBtn:'cpvEmailResendBtn',status:'cpvEmailStatus',doneBadge:'cpvEmailDone'});
            hub()?.querySelector('#cpVerifyCustomerBtn')?.addEventListener('click',()=>{const m=hub();if(!m)return;const phone=m.querySelector('#cpPhone')?.value||'',email=m.querySelector('#cpEmail')?.value||'';hubOneTimePhoneVerify.setTarget(phone,Boolean(m.dataset.customerVerifiedAt));const emailRow=document.getElementById('cpvEmailRow');const hasEmail=Boolean(String(email).trim());if(emailRow){emailRow.classList.toggle('d-none',!hasEmail);if(hasEmail)hubOneTimeEmailVerify.setTarget(email,Boolean(m.dataset.customerEmailVerifiedAt));}const modal=cpvModalEl();if(!modal)return;if(window.bootstrap?.Modal)window.bootstrap.Modal.getOrCreateInstance(modal).show();else{modal.style.display='block';modal.classList.add('show');}});
            const cpAvatarInput=()=>document.getElementById('cpAvatarFileInput');
            hub()?.querySelector('#cpCustomerPhotoWrap')?.addEventListener('click',()=>cpAvatarInput()?.click());
            hub()?.querySelector('#cpCustomerPhotoWrap')?.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();cpAvatarInput()?.click();}});
            cpAvatarInput()?.addEventListener('change',async e=>{const file=e.target.files&&e.target.files[0];e.target.value='';if(!file)return;const m=hub(),customerId=m?.dataset.customerId||'';if(!customerId)return;const triggerBtn=document.getElementById('cpvPhotoBtn');const run=async()=>{const form=new FormData();form.append('photo',file);try{const res=await fetch('/api/customers/'+encodeURIComponent(customerId)+'/identity-photos',{method:'POST',credentials:'include',body:form});const data=await res.json().catch(()=>({}));if(!res.ok||data.success===false)throw new Error(data.error||data.message||'Photo upload failed.');const username=m?.dataset.username;if(username)await openCustomerProfile(username);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(err){alert(err.message||'Photo upload failed.');}};if(triggerBtn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(triggerBtn,run,{busyLabel:'Uploading…'});else await run();});
            const cpUploadIdentitySlot=async(slot,file)=>{const m=hub(),customerId=m?.dataset.customerId||'';if(!customerId||!file)return;const triggerBtn=document.getElementById(slot==='nid_front'?'cpNidFrontUploadBtn':'cpNidBackUploadBtn');const run=async()=>{const form=new FormData();form.append(slot,file);try{const res=await fetch('/api/customers/'+encodeURIComponent(customerId)+'/identity-photos',{method:'POST',credentials:'include',body:form});const data=await res.json().catch(()=>({}));if(!res.ok||data.success===false)throw new Error(data.error||data.message||'Upload failed.');const username=m?.dataset.username;if(username)await openCustomerProfile(username);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(err){alert(err.message||'Upload failed.');}};if(triggerBtn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(triggerBtn,run,{busyLabel:'Uploading…'});else await run();};
            const cpNidInput=(slot,inputId)=>{const input=document.getElementById(inputId);input?.addEventListener('change',async e=>{const file=e.target.files&&e.target.files[0];e.target.value='';if(file)await cpUploadIdentitySlot(slot,file);});};
            cpNidInput('nid_front','cpNidFrontFileInput');cpNidInput('nid_back','cpNidBackFileInput');
            document.getElementById('cpNidFrontUploadBtn')?.addEventListener('click',()=>{const input=document.getElementById('cpNidFrontFileInput');input?.removeAttribute('capture');input?.click();});
            document.getElementById('cpNidBackUploadBtn')?.addEventListener('click',()=>{const input=document.getElementById('cpNidBackFileInput');input?.removeAttribute('capture');input?.click();});
            document.getElementById('cpNidFrontCameraBtn')?.addEventListener('click',()=>{const input=document.getElementById('cpNidFrontFileInput');if(input){input.setAttribute('capture','environment');input.click();}});
            document.getElementById('cpNidBackCameraBtn')?.addEventListener('click',()=>{const input=document.getElementById('cpNidBackFileInput');if(input){input.setAttribute('capture','environment');input.click();}});
            document.getElementById('cpvPhotoBtn')?.addEventListener('click',()=>cpAvatarInput()?.click());
            hub()?.querySelector('#cpRenewBtn')?.addEventListener('click',async()=>{const m=hub(),username=m?.dataset.username;if(!username||!confirm('Renew '+username+' for the configured billing cycle?'))return;const b=m.querySelector('#cpRenewBtn');const run=async()=>{try{const d=window.assertJsonOk(await jsonFetch('/api/customers/renew',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username}),timeout:120000}));alert(d.message||'Customer renewed.');await openCustomerProfile(username);if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(e){alert(e.message||'Unable to renew customer.');}};if(b&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(b,run,{busyLabel:'Renewing…'});else await run();});
            async function adjustCustomerWallet(type){const m=hub(),customerId=m?.dataset.customerId;if(!m||!customerId)return;const amountEl=m.querySelector('#cpWalletAmount'),noteEl=m.querySelector('#cpWalletNote'),statusEl=m.querySelector('#cpWalletStatus');const amount=Number(amountEl?.value||0),note=String(noteEl?.value||'').trim();if(!Number.isFinite(amount)||amount<=0){if(statusEl){statusEl.className='small mt-2 text-danger fw-semibold';statusEl.textContent='Enter an amount greater than ৳0.';}return;}if(!note){if(statusEl){statusEl.className='small mt-2 text-danger fw-semibold';statusEl.textContent='A reason is required for a manual wallet adjustment.';}return;}const key='wallet-admin-'+Date.now()+'-'+Math.random().toString(36).slice(2,10);const btn=type==='admin_credit'?m.querySelector('#cpWalletCreditBtn'):m.querySelector('#cpWalletDebitBtn');const run=async()=>{try{const d=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(customerId)+'/wallet/adjust',{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({type,amount,note}),timeout:30000});try{const refreshed=await window.jsonFetchStrict('/api/customers/'+encodeURIComponent(customerId)+'/wallet',{timeout:15000});if(refreshed&&refreshed.wallet)renderCustomer360Wallet(m,refreshed.wallet);}catch(_walletErr){if(Number.isFinite(Number(d.balance))){const balEl=m.querySelector('#cpWalletBalance');if(balEl)balEl.textContent='৳'+Number(d.balance).toFixed(2);const hb=m.querySelector('#cpWalletHeaderBadge');if(hb)hb.textContent='Wallet ৳'+Number(d.balance).toFixed(2);}}if(amountEl)amountEl.value='';if(noteEl)noteEl.value='';if(statusEl){statusEl.className='small mt-2 text-success fw-semibold';statusEl.textContent=(type==='admin_credit'?'Credited ৳':'Debited ৳')+Number(amount).toFixed(2)+(Number.isFinite(Number(d.balance))?'. New balance: ৳'+Number(d.balance).toFixed(2)+'.':'.');}if(typeof refreshCustomerSection==='function')await refreshCustomerSection();}catch(e){if(statusEl){statusEl.className='small mt-2 text-danger fw-semibold';statusEl.textContent=e.message||'Wallet adjustment failed.';}}};if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(btn,run,{busyLabel:type==='admin_credit'?'Crediting…':'Debiting…'});else await run();}
        hub()?.querySelector('#cpWalletCreditBtn')?.addEventListener('click',()=>adjustCustomerWallet('admin_credit'));
        hub()?.querySelector('#cpWalletDebitBtn')?.addEventListener('click',()=>adjustCustomerWallet('admin_debit'));
        }

        if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',initializeCustomerHub,{once:true});else initializeCustomerHub();
        window.openCustomerProfile=openCustomerProfile;
         window.openCustomerEditModal=openCustomerEditModal;

