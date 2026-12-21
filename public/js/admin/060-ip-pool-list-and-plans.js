        async function loadIpPools(){
            purgeStuckBackdrops(); currentCustomerTitleKey=''; currentPaymentTitleKey=''; setPageTitleSafe('IP Pools');
            hideAdminViews(); removeHotspotView();
            const dynamic=document.getElementById('dynamicPageContent'); if(!dynamic)return; dynamic.style.display='block';
            dynamic.innerHTML='<section class="admin-view ipam-shell"><div class="ipam-loading"><span class="spinner-border spinner-border-sm"></span> Loading saved IP pools…</div></section>';
            try{
                const response=await jsonFetch('/api/ip-pools'),pools=Array.isArray(response)?response:(response.pools||[]);
                ipPoolCache={}; pools.forEach(p=>{ipPoolCache[String(p.name||'').toLowerCase()]=p;});
                const esc=escapeHtml;
                const ipNum=function(ip){const a=String(ip||'').split('.');if(a.length!==4||a.some(x=>!/^\d{1,3}$/.test(x)||Number(x)>255))return null;return a.reduce((n,x)=>n*256+Number(x),0);};
                const countRange=function(value){let total=0;String(value||'').split(',').forEach(function(part){part=part.trim();let m=part.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);if(m){const n=ipNum(m[1]),prefix=Number(m[2]);if(n!==null&&prefix>=0&&prefix<=32)total+=Math.pow(2,32-prefix);return;}m=part.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s*-\s*(\d{1,3}(?:\.\d{1,3}){3})$/);if(m){const a=ipNum(m[1]),b=ipNum(m[2]);if(a!==null&&b!==null&&b>=a)total+=b-a+1;}else if(ipNum(part)!==null)total+=1;});return total;};
                const poolType=function(p){const s=(String(p.name)+' '+String(p.ranges)).toLowerCase();if(/cgnat|100\.64\.|100\.65\.|100\.66\.|100\.67\./.test(s))return 'CGNAT';if(/public|static/.test(s))return 'Static Public';if(/infra|management|mgmt|10\.10\./.test(s))return 'Infra / Management';if(/pppoe|ppp/.test(s))return 'PPPoE Local';return 'Other';};
                const rows=pools.map(p=>{const allocations=Array.isArray(p.allocations)?p.allocations:[];return Object.assign({},p,{allocations,totalIps:countRange(p.ranges),usedIps:allocations.length,type:poolType(p)});});
                const total=rows.reduce((n,p)=>n+p.totalIps,0),used=rows.reduce((n,p)=>n+p.usedIps,0),free=Math.max(0,total-used),util=total?Math.min(100,used/total*100):0;
                const health=function(pct){return pct>90?{label:'Critical',color:'#fb7185',cls:'ipam-critical'}:pct>80?{label:'Warning',color:'#fbbf24',cls:'ipam-warning'}:{label:'Healthy',color:'#34d399',cls:'ipam-healthy'};};
                const overall=health(util);
                const summary='<div class="ipam-metrics"><article class="ipam-metric ipam-metric-sky"><span>Total IP capacity</span><strong>'+total.toLocaleString()+'</strong><small>'+rows.length+' configured pools · range-derived</small></article><article class="ipam-metric ipam-metric-amber"><span>Allocated / in use</span><strong>'+used.toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })+'</strong><small>Reported by RouterOS /ip/pool/used</small></article><article class="ipam-metric ipam-metric-green"><span>Free / available</span><strong>'+free.toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true })+'</strong><small>Range capacity minus reported allocations</small></article><article class="ipam-metric ipam-metric-util"><span>Overall utilization</span><div class="ipam-util-line"><strong>'+util.toFixed(1)+'%</strong><b class="'+overall.cls+'">'+overall.label+'</b></div><div class="ipam-meter"><i style="width:'+util+'%;background:'+overall.color+'"></i></div></article></div>';
                const cards=rows.map(function(p,index){const pct=p.totalIps?Math.min(100,p.usedIps/p.totalIps*100):0,h=health(pct),colors=['#10b981','#38bdf8','#a78bfa','#fbbf24','#fb7185','#2dd4bf'],accent=colors[index%colors.length];const topo=p.topology||null;const overlapBadge=(topo&&Array.isArray(topo.overlaps)&&topo.overlaps.length)?'<span class="badge rounded-pill text-bg-danger ms-1" title="Overlap Conflict with: '+esc(topo.overlaps.join(', '))+'">Overlap Conflict: '+esc(topo.overlaps.join(', '))+'</span>':'';const topoChip=(topo&&topo.summaryChip)?'<div class="small mt-2 px-2 py-1 rounded border bg-light text-secondary text-truncate" title="'+esc(topo.summaryChip)+'"><i class="bi bi-diagram-3 me-1 text-success"></i>'+esc(topo.summaryChip)+'</div>':'';return '<article class="ipam-pool-card" data-pool-name="'+esc(p.name)+'" data-pool-id="'+esc(p.pool_id??'')+'" style="--ipam-accent:'+accent+'"><div class="ipam-pool-head"><div><span class="ipam-type">'+esc(p.type)+'</span><h4>'+esc(p.name)+'</h4></div><span class="ipam-badge '+h.cls+'">'+pct.toFixed(1)+'% used</span>'+(p.auto_assign_static_ip?'<span class="badge rounded-pill text-bg-success ms-1">Static IP: ON</span>':'')+overlapBadge+'</div>'+topoChip+'<div class="ipam-pool-data"><div><span>Pool range / CIDR</span><code>'+esc(p.ranges||'Not configured')+'</code></div><div><span>Local address / gateway</span><code>'+esc(p.localAddress||'Not reported')+'</code></div><div><span>Address capacity</span><strong>'+p.totalIps.toLocaleString()+'</strong></div><div><span>Used / available</span><strong>'+p.usedIps.toLocaleString()+' / '+Math.max(0,p.totalIps-p.usedIps).toLocaleString()+'</strong></div></div><div class="ipam-meter"><i style="width:'+pct+'%;background:'+h.color+'"></i></div><div class="ipam-pool-actions"><button type="button" class="btn btn-sm btn-outline-primary edit-pool-btn" data-name="'+esc(p.name)+'"><i class="bi bi-pencil-square me-1"></i>Edit range</button><button type="button" class="btn btn-sm btn-outline-secondary" disabled title="RouterOS does not expose an inactive-lease flush action for IP pools"><i class="bi bi-eraser me-1"></i>Flush inactive</button><button type="button" class="btn btn-sm btn-outline-info ipam-export-pool" data-name="'+esc(p.name)+'"><i class="bi bi-download me-1"></i>Export subnet</button><button type="button" class="btn btn-sm btn-outline-danger delete-pool-btn" data-name="'+esc(p.name)+'"><i class="bi bi-trash3 me-1"></i>' + esc(window.mt('mikrotik_delete', 'Delete')) + '</button></div></article>';}).join('');
                const allocations=rows.flatMap(p=>p.allocations.map(a=>Object.assign({},a,{poolName:p.name,type:p.type})));
                const types=[...new Set(rows.map(p=>p.type))];
                const options='<option value="">All pool types</option>'+types.map(t=>'<option value="'+esc(t)+'">'+esc(t)+'</option>').join('');
                dynamic.innerHTML='<section class="admin-view ipam-shell"><div class="ipam-hero"><div><div class="ipam-eyebrow"><i class="bi bi-activity me-1"></i> NETWORK OPERATIONS / IPAM</div><h3>IP Pool &amp; Subnet Management</h3><p>Saved pool capacity and range health, with addresses currently allocated by RouterOS.</p><div class="ipam-live-note"><span></span> Saved in the panel · live allocations when the router answers</div></div><div class="ipam-toolbar"><button class="btn btn-outline-success" id="syncIpPoolBtn" onclick="syncIpPoolsFromMikrotik()"><i class="bi bi-arrow-repeat me-1"></i> Sync from MikroTik</button><button class="btn btn-outline-primary" id="pushIpPoolBtn" onclick="syncIpPoolsToMikrotik()"><i class="bi bi-cloud-upload me-1"></i> Sync from Panel</button><button class="btn btn-success" onclick="openAddIpPoolModal()"><i class="bi bi-plus-lg me-1"></i> Add IP Pool</button></div></div>'+summary+'<section class="ipam-section"><div class="ipam-section-head"><div><h4>Configured pools &amp; subnet health</h4><p>Amber above 80% utilization · red above 90%</p></div><span>'+rows.length+' pools</span></div><div class="ipam-grid">'+(cards||'<div class="ipam-empty">No custom IP pools found. Add a pool or sync from MikroTik.</div>')+'</div></section><section class="ipam-section ipam-table-section"><div class="ipam-section-head"><div><h4>IP allocation map</h4><p>Only live allocations reported by RouterOS are shown; free IPs are summarized above.</p></div><span id="ipamRowCount">'+allocations.length+' live allocations</span></div><div class="ipam-filters"><input id="ipamSearch" class="form-control" placeholder="Search IP / pool / owner / MAC / info" aria-label="Search IP allocations"><select id="ipamTypeFilter" class="form-select">'+options+'</select><select id="ipamStatusFilter" class="form-select"><option value="">All reported statuses</option><option value="in-use">In use</option></select></div><div class="table-responsive"><table class="table ipam-table align-middle mb-0"><thead><tr><th>IP address</th><th>Assigned user / owner</th><th>MAC / info</th><th>Status</th><th>Pool tag</th><th class="text-end">Quick actions</th></tr></thead><tbody id="ipamAllocationRows"></tbody></table></div><div class="ipam-table-foot">RouterOS pool usage does not provide DHCP lease status, MAC address, blacklist status or traffic counters for every pool entry. Those fields are not fabricated.</div></section></section>';
                const tableBody=document.getElementById('ipamAllocationRows');
                const renderAllocations=function(){const q=(document.getElementById('ipamSearch')?.value||'').trim().toLowerCase(),type=document.getElementById('ipamTypeFilter')?.value||'',status=document.getElementById('ipamStatusFilter')?.value||'';const filtered=allocations.filter(a=>(!q||[a.address,a.poolName,a.owner,a.info].some(x=>String(x||'').toLowerCase().includes(q)))&&(!type||a.type===type)&&(!status||status==='in-use'));if(!tableBody)return;tableBody.innerHTML=filtered.length?filtered.map(a=>'<tr><td><code>'+esc(a.address)+'</code></td><td>'+esc(a.owner||a.info||'RouterOS allocation')+'</td><td><span class="ipam-muted">'+esc(a.info||'Not provided by pool API')+'</span></td><td><span class="ipam-badge ipam-healthy">In use</span></td><td><span class="ipam-pool-tag">'+esc(a.poolName)+'</span></td><td class="text-end"><button class="btn btn-sm btn-outline-info ipam-view-usage" data-ip="'+esc(a.address)+'" data-pool="'+esc(a.poolName)+'" title="Allocation details"><i class="bi bi-info-circle"></i></button></td></tr>').join(''):'<tr><td colspan="6" class="text-center py-5 ipam-muted">No live allocations match these filters.</td></tr>';const count=document.getElementById('ipamRowCount');if(count)count.textContent=filtered.length+' of '+allocations.length+' live allocations';};
                document.getElementById('ipamSearch').addEventListener('input',renderAllocations);document.getElementById('ipamTypeFilter').addEventListener('change',renderAllocations);document.getElementById('ipamStatusFilter').addEventListener('change',renderAllocations);renderAllocations();
                dynamic.querySelectorAll('.ipam-export-pool').forEach(function(button){button.addEventListener('click',function(){const p=rows.find(x=>x.name===button.dataset.name);if(!p)return;const data=[['name','type','ranges','localAddress','totalIps','usedIps','availableIps'],[p.name,p.type,p.ranges,p.localAddress,p.totalIps,p.usedIps,Math.max(0,p.totalIps-p.usedIps)]].map(row=>row.map(x=>'"'+String(x??'').replace(/"/g,'""')+'"').join(',')).join('\r\n');const url=URL.createObjectURL(new Blob([data],{type:'text/csv;charset=utf-8;'}));const link=document.createElement('a');link.href=url;link.download=p.name.replace(/[^a-z0-9_-]/gi,'_')+'.csv';link.click();URL.revokeObjectURL(url);});});
                dynamic.querySelectorAll('.ipam-view-usage').forEach(function(button){button.addEventListener('click',function(){alert('RouterOS reports '+button.dataset.ip+' as allocated in pool '+button.dataset.pool+'. Traffic/MAC details are not exposed by this pool-usage endpoint.');});});
                if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
            }catch(error){dynamic.innerHTML='<section class="admin-view ipam-shell"><div class="alert alert-danger m-3"><i class="bi bi-exclamation-triangle me-2"></i>'+escapeHtml(error.message)+'</div></section>';}
        }

                let currentPackageEdit = null;

        function openCreatePlanModal() {
            openPlanModal(null);
        }

        function planDataAttr(value) {
            return escapeHtml(value ?? '');
        }

        function ensurePlanModal() {
            let el=document.getElementById('planModal');
            if(el) return el;
            document.body.insertAdjacentHTML('beforeend',
                '<div class="modal fade" id="planModal" tabindex="-1" aria-hidden="true">' +
                '<div class="modal-dialog modal-lg modal-dialog-centered"><div class="modal-content">' +
                '<form id="planForm"><input type="hidden" id="planId" value=""><div class="modal-header"><div><h5 class="modal-title" id="planModalTitle">Create Plan</h5><div class="small text-muted">MikroTik PPP Profile</div></div><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>' +
                '<div class="modal-body"><div class="row g-3">' +
                '<div class="col-md-6"><label class="form-label">Plan Name *</label><input id="planName" class="form-control" required></div>' +
                '<div class="col-md-6"><label class="form-label">Exact Monthly Price (৳) *</label><input id="planPrice" type="number" step="0.01" min="0.01" class="form-control" required></div>' +
                '<div class="col-md-6"><label class="form-label">Duration (Months)</label><input id="planDuration" type="number" min="1" value="1" class="form-control" required></div>' +
                '<div class="col-md-6"><label class="form-label">Bandwidth / Rate Limit (Optional)</label><input id="planRateLimit" class="form-control" placeholder="e.g. 100M/100M"></div>' +
                '<div class="col-md-6"><label class="form-label">Local Address (Gateway IP / Pool)</label><input id="planLocalAddress" class="form-control" placeholder="e.g. 10.0.0.1 or local-pool"></div>' +
                '<div class="col-md-6"><label class="form-label">Remote Address / IP Pool</label><select id="planRemoteAddress" class="form-select"><option value="">No pool / direct address</option></select></div>' +
                '<div class="col-md-6"><label class="form-label">DNS Servers</label><input id="planDnsServer" class="form-control" placeholder="8.8.8.8, 1.1.1.1"></div>' +
                '<div class="col-md-6"><label class="form-label">Change TCP MSS</label><select id="planChangeTcpMss" class="form-select"><option value="yes">yes</option><option value="no">no</option><option value="default">default</option></select></div>' +
                '<div class="col-12"><hr class="my-1"><div class="fw-bold" data-key="fup_title">FUP (Data Cap)</div></div>' +
                '<div class="col-md-4"><div class="form-check form-switch mt-4"><input class="form-check-input" type="checkbox" id="planFupEnabled"><label class="form-check-label" for="planFupEnabled" data-key="fup_enable">Enable FUP data cap</label></div></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_cap_gb">Data cap (GB)</label><input id="planFupCapGb" type="number" min="0.1" step="0.1" class="form-control" placeholder="e.g. 300"></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_throttled_speed">Throttled speed</label><input id="planFupRateLimit" class="form-control" placeholder="e.g. 2M/2M"></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_profile">Throttle profile (blank = auto)</label><input id="planFupThrottleProfile" class="form-control" placeholder="PlanName-FUP"></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_reset">Reset rule</label><select id="planFupResetMode" class="form-select"><option value="cycle" data-key="fup_reset_cycle">Billing cycle</option><option value="monthly_1st" data-key="fup_reset_monthly">Monthly (1st)</option><option value="daily" data-key="fup_reset_daily">Daily (resets 12:00 AM)</option></select></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_warn_percent">Warn at (%)</label><input id="planFupWarnPercent" type="number" min="1" max="99" value="80" class="form-control"></div>' +
                '<div class="col-md-4"><label class="form-label" data-key="fup_action_mode">Action when limit is reached</label><select id="planFupActionMode" class="form-select"><option value="throttle" data-key="fup_action_throttle">Throttle speed</option><option value="warn_only" data-key="fup_action_warn_only">Warn only (polite upgrade request, no throttle)</option></select></div>' +
                '</div></div><div class="modal-footer"><button type="button" class="btn btn-light" data-bs-dismiss="modal">Cancel</button><button id="planSaveBtn" class="btn btn-theme">Save &amp; Sync to MikroTik</button></div>' +
                '</form></div></div></div>'
            );
            el=document.getElementById('planModal');
            el.addEventListener('hidden.bs.modal',function(){
                currentPackageEdit=null;
                const idEl=document.getElementById('planId');
                if(idEl)idEl.value='';
            });
            const pf=document.getElementById('planForm'),pb=document.getElementById('planSaveBtn');
            if(window.FazDirtySave&&pf&&pb&&!pb.dataset.fazDirtySaveBound){
                window.FazDirtySave.attach({container:pf,button:pb,mode:'create',createLabel:'Save &amp; Sync to MikroTik',onSave:()=>savePlan()});
            }
            return el;
        }

        async function populatePlanPools(selected='') {
            const select=document.getElementById('planRemoteAddress');
            if(!select)return;
            try{
                const data=await jsonFetch('/api/packages-admin/pools');
                select.innerHTML='<option value="">No pool / direct address</option>'+(data.pools||[]).map(p=>'<option value="'+planDataAttr(p.name)+'">'+planDataAttr(p.name)+' — '+planDataAttr(p.ranges||'')+'</option>').join('');
                select.value=selected||'';
                if(selected&&!select.value){
                    select.insertAdjacentHTML('beforeend','<option value="'+planDataAttr(selected)+'">'+planDataAttr(selected)+'</option>');
                    select.value=selected;
                }
            }catch(error){
                select.innerHTML='<option value="">Unable to load IP pools</option>';
                throw error;
            }
        }

        async function openPlanModal(plan=null){
            purgeStuckBackdrops();
            currentPackageEdit=plan||null;
            const el=ensurePlanModal();
            const idEl=document.getElementById('planId');
            if(idEl) idEl.value=plan?.id??'';
            document.getElementById('planModalTitle').textContent=plan?'Edit Plan':'Create Plan';
            document.getElementById('planName').value=plan?.plan_name||plan?.name||'';
            document.getElementById('planPrice').value=plan?.price??'';
            document.getElementById('planDuration').value=plan?.duration_months||1;
            document.getElementById('planRateLimit').value=plan?.rate_limit||'';
            document.getElementById('planLocalAddress').value=plan?.local_address||plan?.localAddress||'';
            document.getElementById('planDnsServer').value=plan?.dns_server||plan?.dnsServer||'';
            document.getElementById('planChangeTcpMss').value=plan?.change_tcp_mss||plan?.changeTcpMss||'default';
            const fupEnabledEl=document.getElementById('planFupEnabled'); if(fupEnabledEl)fupEnabledEl.checked=plan?.fup_enabled===true||plan?.fupEnabled===true;
            const fupCapEl=document.getElementById('planFupCapGb'); if(fupCapEl)fupCapEl.value=plan?.fupCapGb??(plan?.fup_cap_bytes?Number((Number(plan.fup_cap_bytes)/(1024**3)).toFixed(2)):'');
            const fupRateEl=document.getElementById('planFupRateLimit'); if(fupRateEl)fupRateEl.value=plan?.fup_rate_limit||plan?.fupRateLimit||'';
            const fupProfileEl=document.getElementById('planFupThrottleProfile'); if(fupProfileEl)fupProfileEl.value=plan?.fup_throttle_profile||plan?.fupThrottleProfile||'';
            const fupResetEl=document.getElementById('planFupResetMode'); if(fupResetEl)fupResetEl.value=plan?.fup_reset_mode||plan?.fupResetMode||'cycle';
            const fupWarnEl=document.getElementById('planFupWarnPercent'); if(fupWarnEl)fupWarnEl.value=plan?.fup_warn_percent??plan?.fupWarnPercent??80;
            const fupActionEl=document.getElementById('planFupActionMode'); if(fupActionEl)fupActionEl.value=(plan?.fup_action_mode||plan?.fupActionMode)==='warn_only'?'warn_only':'throttle';
            await populatePlanPools(plan?.remote_address||plan?.remoteAddress||plan?.pool_name||'');
            const pb=document.getElementById('planSaveBtn');
            if(pb&&pb._fazDirtySaveApi){
                pb._fazDirtySaveApi.setMode(plan?'edit':'create','Save &amp; Sync to MikroTik');
                pb._fazDirtySaveApi.refreshBaseline();
            }
            bootstrap.Modal.getOrCreateInstance(el).show();
        }

        let planSaveInFlight=false;
        async function savePlan(e){
            if(e)e.preventDefault();
            if(planSaveInFlight)return;
            planSaveInFlight=true;
            const button=document.getElementById('planSaveBtn');
            const helperOwned=Boolean(button?.dataset?.fazDirtySave);
            const old=button?.innerHTML;
            if(button&&!helperOwned){button.disabled=true;button.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>Saving & Syncing...';}
            try{
                const hiddenId=document.getElementById('planId')?.value;
                const rawId=(hiddenId&&String(hiddenId).trim()!=='')?hiddenId:(currentPackageEdit?.id ?? null);
                const cleanId=(rawId && rawId!=='undefined' && rawId!=='null' && String(rawId).trim()!=='') ? String(rawId).trim() : null;
                const payload={
                    id:cleanId,
                    planName:document.getElementById('planName').value.trim(),
                    price:document.getElementById('planPrice').value.trim(),
                    durationMonths:document.getElementById('planDuration')?.value || 1,
                    rateLimit:document.getElementById('planRateLimit')?.value?.trim() || null,
                    localAddress:document.getElementById('planLocalAddress')?.value?.trim() || null,
                    remoteAddress:document.getElementById('planRemoteAddress')?.value?.trim() || null,
                    dnsServer:document.getElementById('planDnsServer')?.value?.trim() || null,
                    changeTcpMss:document.getElementById('planChangeTcpMss')?.value || 'yes',
                    fupEnabled:document.getElementById('planFupEnabled')?.checked===true,
                    fupCapGb:document.getElementById('planFupCapGb')?.value || null,
                    fupRateLimit:document.getElementById('planFupRateLimit')?.value?.trim() || null,
                    fupThrottleProfile:document.getElementById('planFupThrottleProfile')?.value?.trim() || null,
                    fupResetMode:document.getElementById('planFupResetMode')?.value || 'cycle',
                    fupWarnPercent:document.getElementById('planFupWarnPercent')?.value || 80,
                    fupActionMode:document.getElementById('planFupActionMode')?.value || 'throttle'
                };
                const response=await fetch('/api/packages/save',{
                    method:'POST',
                    headers:{'Content-Type':'application/json'},
                    body:JSON.stringify(payload)
                });
                const data=await response.json().catch(()=>({}));
                if(!response.ok||data.success===false)throw new Error(data.message||'Failed to save and synchronize plan.');
                bootstrap.Modal.getInstance(document.getElementById('planModal'))?.hide();
                purgeStuckBackdrops();
                currentPackageEdit=null;
                await loadPlanPackages();
                alert(data.message||'Plan saved and synchronized with MikroTik.');
            }catch(error){
                console.error('[PLAN UI] Save & Sync error:',error);
                if(helperOwned)throw error;
                alert(error.message||'Failed to save plan.');
            }finally{
                planSaveInFlight=false;
                if(button&&!helperOwned){button.disabled=false;button.innerHTML=old;}
            }
        }

async function deletePlan(id,name,btn){
            if(!id&&!name)return;
            if(!confirm('Are you sure you want to delete "'+(name||'')+'"?'))return;
            const run=async()=>{
                try{
                    const res=await fetch('/api/packages/delete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:id||null,name:name||''})});
                    const data=await res.json().catch(()=>({}));
                    if(!res.ok||!data.success){alert('Delete Failed: '+(data.message||res.statusText||'Server error'));return;}
                    alert(data.message||('Plan "'+(name||'')+'" deleted successfully'));
                    if(typeof window.loadPlans==='function')await window.loadPlans();else await loadPlanPackages();
                }catch(err){alert('Network error while deleting plan: '+(err?.message||'Unknown error'));}
            };
            if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Deleting…'});
            return run();
        }

        async function syncPlansToMikrotik(){
            const button=document.getElementById('syncPlansToMikrotikBtn');
            const run=async()=>{
                try{
                    const data=await window.jsonFetchStrict('/api/packages/sync-to-mikrotik',{method:'POST',timeout:120000});
                    const failed=(data.results||[]).filter(item=>item.status==='failed');
                    const details=failed.slice(0,8).map(item=>item.name+': '+item.message).join('\\n');
                    alert((data.message||'Plan sync completed.')+(details?'\\n\\nFailed plans:\\n'+details:''));
                    if(typeof window.loadPlans==='function')await window.loadPlans();
                }catch(error){alert('Failed to sync plans from panel to MikroTik: '+(error?.message||'Unknown error'));}
            };
            if(button&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(button,run,{busyLabel:'Syncing...'});
            return run();
        }

        async function syncPlansFromMikrotik() {
            const syncBtn = document.getElementById('syncPlansBtn') || document.querySelector('.sync-plans-btn');
            const run = async () => {
                try {
                    const data = await window.jsonFetchStrict('/api/packages/sync', { method: 'POST', timeout: 120000 });
                    alert(data.message || 'Sync completed successfully!');
                    if (typeof window.loadPlans === 'function') {
                        await window.loadPlans();
                    } else {
                        window.location.reload();
                    }
                } catch (err) {
                    alert('Failed to sync plans from MikroTik: ' + (err?.message || 'Unknown error'));
                }
            };
            if (syncBtn && window.FazDirtySave && window.FazDirtySave.runAction) return window.FazDirtySave.runAction(syncBtn, run, { busyLabel: 'Syncing...' });
            return run();
        }

        window.openCreatePlanModal = function() {
            currentPackageEdit = null;
            purgeStuckBackdrops();
            openPlanModal(null);
        };

        window.openPlanModal = openPlanModal;

        if(!window.__planPackageDelegationBound){
            document.addEventListener('click', function(e) {
                const createBtn = e.target.closest('#createPlanBtn, .create-plan-btn');
                if (createBtn) {
                    e.preventDefault();
                    window.openCreatePlanModal();
                    return;
                }

                const editBtn = e.target.closest('.edit-plan-btn');
                if (editBtn) {
                    e.preventDefault();
                    let plan = null;
                    try {
                        plan = JSON.parse(editBtn.getAttribute('data-plan-json') || '{}');
                    } catch (_) {
                        plan = {
                            id: editBtn.getAttribute('data-id') || '',
                            name: editBtn.getAttribute('data-name') || '',
                            price: editBtn.getAttribute('data-price') || '',
                            duration_months: editBtn.getAttribute('data-duration') || '1',
                            rate_limit: editBtn.getAttribute('data-ratelimit') || '',
                            local_address: editBtn.getAttribute('data-localaddress') || '',
                            remote_address: editBtn.getAttribute('data-remoteaddress') || '',
                            dns_server: editBtn.getAttribute('data-dnsserver') || '',
                            change_tcp_mss: editBtn.getAttribute('data-tcpmss') || 'default'
                        };
                    }

                    const idEl = document.getElementById('planId');
                    const nameEl = document.getElementById('planName');
                    const priceEl = document.getElementById('planPrice');
                    const durationEl = document.getElementById('planDuration');
                    const rateEl = document.getElementById('planRateLimit');
                    const localEl = document.getElementById('planLocalAddress');
                    const remoteEl = document.getElementById('planRemoteAddress');
                    const dnsEl = document.getElementById('planDnsServer');
                    const mssEl = document.getElementById('planChangeTcpMss');

                    if (idEl) idEl.value = editBtn.getAttribute('data-id') || plan.id || '';
                    if (nameEl) nameEl.value = editBtn.getAttribute('data-name') || plan.plan_name || plan.name || '';
                    if (priceEl) priceEl.value = editBtn.getAttribute('data-price') || plan.price || '';
                    if (durationEl) durationEl.value = editBtn.getAttribute('data-duration') || plan.duration_months || plan.duration || '1';
                    if (rateEl) rateEl.value = editBtn.getAttribute('data-ratelimit') || plan.rate_limit || plan.rateLimit || '';
                    if (localEl) localEl.value = editBtn.getAttribute('data-localaddress') || plan.local_address || plan.localAddress || '';
                    if (remoteEl) remoteEl.value = editBtn.getAttribute('data-remoteaddress') || plan.remote_address || plan.remoteAddress || plan.pool_name || '';
                    if (dnsEl) dnsEl.value = editBtn.getAttribute('data-dnsserver') || plan.dns_server || plan.dnsServer || '';
                    if (mssEl) mssEl.value = editBtn.getAttribute('data-tcpmss') || plan.change_tcp_mss || plan.changeTcpMss || 'default';

                    purgeStuckBackdrops();
                    openPlanModal(plan);
                    return;
                }

                const deleteBtn = e.target.closest('.delete-plan-btn');
                if (deleteBtn) {
                    e.preventDefault();
                    const planId = deleteBtn.getAttribute('data-id') || '';
                    const planName = deleteBtn.getAttribute('data-name') || '';
                    if (!planName) return;
                    if (!confirm('Are you sure you want to delete Plan "' + planName + '" from MikroTik and Database?')) return;

                    deletePlan(planId, planName).catch(function(error) {
                        console.error('[PLAN UI] Delete error:', error);
                        alert(error?.message || 'Network error while deleting plan.');
                    });
                }
            });

            document.addEventListener('submit', function(e) {
                const form = e.target.closest('#planForm, #createPlanForm');
                if (!form) return;
                e.preventDefault();
                // FazDirtySave already owns #planForm submit (dirty tracking +
                // saving lock); firing savePlan here too double-submitted.
                if (form.id === 'planForm' && document.getElementById('planSaveBtn')?.dataset?.fazDirtySave) return;
                savePlan(e);
            });

            window.__planPackageDelegationBound = true;
        }

        window.savePlan = savePlan;
        window.deletePlan = deletePlan;
        window.syncPlansFromMikrotik = syncPlansFromMikrotik;

        async function loadPlanPackages(){
            purgeStuckBackdrops();
            setPageTitleSafe('Plan & Packages');
            hideAdminViews();
            removeHotspotView();
            const d=await jsonFetch('/api/packages');
            const el=document.getElementById('dynamicPageContent');
            if(!el)return;
            el.style.display='block';
            const rows=(d.packages||[]).map((p,i)=>{
                const json=JSON.stringify(p).replace(/</g,'\\u003c').replace(/>/g,'\\u003e').replace(/&/g,'\\u0026');
                return '<tr><td>'+(i+1)+'</td>' +
                    '<td><strong>'+escapeHtml(p.plan_name||p.name)+'</strong><div class="small text-muted">'+escapeHtml(p.profile_name||p.profile||'')+'</div></td>' +
                    '<td>'+escapeHtml(p.local_address||p.localAddress||p["local-address"]||'-')+'</td>' +
                    '<td><span class="badge bg-success-subtle text-success border">'+escapeHtml(p.remote_address||p.remoteAddress||p["remote-address"]||p.pool_name||'-')+'</span></td>' +
                    '<td>'+escapeHtml(p.dns_server||p.dnsServer||p["dns-server"]||'-')+'</td>' +
                    '<td class="font-monospace">'+escapeHtml(p.rate_limit||p.rateLimit||p["rate-limit"]||'-')+'</td>' +
                    '<td><strong>৳'+Number(p.price||0).toFixed(2)+'</strong></td>' +
                    '<td>'+Number(p.duration_months||p.duration||1)+' month(s)</td>' +
                    '<td><span class="badge bg-light text-dark border">'+escapeHtml(p.change_tcp_mss||p.changeTcpMss||p["change-tcp-mss"]||'default')+'</span></td>' +
                    '<td class="text-end pe-3">' +
                    '<button type="button" class="btn btn-sm btn-primary edit-plan-btn me-1" data-id="'+planDataAttr(p.id)+'" data-name="'+planDataAttr(p.plan_name||p.name)+'" data-price="'+planDataAttr(p.price)+'" data-duration="'+planDataAttr(p.duration_months||p.duration||1)+'" data-pool="'+planDataAttr(p.pool_name||'')+'" data-ratelimit="'+planDataAttr(p.rate_limit||p.rateLimit||p["rate-limit"]||'')+'" data-localaddress="'+planDataAttr(p.local_address||p.localAddress||p["local-address"]||'')+'" data-remoteaddress="'+planDataAttr(p.remote_address||p.remoteAddress||p["remote-address"]||'')+'" data-dnsserver="'+planDataAttr(p.dns_server||p.dnsServer||p["dns-server"]||'')+'" data-tcpmss="'+planDataAttr(p.change_tcp_mss||p.changeTcpMss||p["change-tcp-mss"]||'default')+'" data-plan-json="'+planDataAttr(json)+'"><i class="bi bi-pencil-square"></i> Edit</button>' +
                    '<button type="button" class="btn btn-sm btn-danger delete-plan-btn" data-id="'+planDataAttr(p.id)+'" data-name="'+planDataAttr(p.plan_name||p.name)+'"><i class="bi bi-trash3"></i> Delete</button>' +
                    '</td></tr>';
            }).join('');
            el.innerHTML='<section class="admin-view"><div class="card card-custom"><div class="card-header bg-white d-flex align-items-center"><h5 class="mb-0">Plan & Packages <span class="badge bg-success">'+(d.packages||[]).length+'</span></h5><div class="ms-auto d-flex gap-2"><button class="btn btn-success" id="syncPlansBtn" onclick="syncPlansFromMikrotik()"><i class="bi bi-arrow-repeat me-1"></i> Sync from MikroTik</button><button class="btn btn-outline-primary" id="syncPlansToMikrotikBtn" onclick="syncPlansToMikrotik()"><i class="bi bi-cloud-upload me-1"></i> Sync from Panel</button><button class="btn btn-primary" onclick="openCreatePlanModal()"><i class="bi bi-plus-lg me-1"></i> Create Plan</button></div></div><div class="table-responsive"><table class="table table-hover mb-0"><thead><tr><th>#</th><th>Plan / Profile</th><th>Local Address</th><th>Remote Address / IP Pool</th><th>DNS Servers</th><th>Rate Limit</th><th>Exact Bill</th><th>Duration</th><th>TCP MSS</th><th class="text-end">Actions</th></tr></thead><tbody>'+(rows||'<tr><td colspan="10" class="text-center py-4 text-muted">No plans found.</td></tr>')+'</tbody></table></div></div></section>';
        }
        window.loadPlans = loadPlanPackages;

