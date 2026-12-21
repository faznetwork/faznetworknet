        let currentIpPoolEdit = null; let ipPoolCache = {};

        function ipPoolDefaultModalHtml() {
            return '<div class="modal fade ip-pool-modal" id="ipPoolModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered modal-lg"><div class="modal-content border-0"><div class="modal-header"><div><h5 class="modal-title fw-bold" id="ipPoolModalTitle">Add IP Pool</h5><small class="text-muted">MikroTik /ip/pool configuration</small></div><button type="button" class="btn-close" data-bs-dismiss="modal"></button></div><form id="ipPoolForm"><div class="modal-body"><input id="ipPoolMikrotikId" type="hidden"><div class="row g-3"><div class="col-md-6"><label class="form-label">Pool Name <span class="text-danger">*</span></label><input id="ipPoolName" class="form-control" required maxlength="100" placeholder="100 mbps"></div><div class="col-md-6"><label class="form-label">Subnet (CIDR)</label><input id="ipPoolSubnet" class="form-control font-monospace" maxlength="50" placeholder="10.0.0.1/24"></div><div class="col-md-6"><label class="form-label">Local Address / Gateway <span class="text-danger">*</span></label><input id="ipPoolLocalAddress" class="form-control font-monospace" required placeholder="10.0.0.1"></div><div class="col-md-6"><label class="form-label">Pool Range (Usable Range) <span class="text-danger">*</span></label><input id="ipPoolRanges" class="form-control font-monospace" required maxlength="1000" placeholder="10.0.0.2-10.0.0.254"></div><div class="col-12"><label class="form-label">Next Pool <span class="text-muted fw-normal">(Optional)</span></label><select id="ipPoolNext" class="form-select"><option value="none">None</option></select><div id="ipPoolFormHint" class="form-text mt-2"><i class="bi bi-magic me-1"></i>Enter a CIDR such as <span class="font-monospace">10.0.0.1/24</span> to auto-fill the gateway and usable range.</div></div><div class="col-12"><div class="border rounded p-3"><div class="form-check form-switch m-0 d-flex align-items-center gap-2"><input class="form-check-input" type="checkbox" id="ipPoolStaticMode"><label class="form-check-label fw-semibold" for="ipPoolStaticMode">Static IP Mode (Auto-assign &amp; Sync Pool)</label></div><div class="form-text mt-2"><strong>ON + Save:</strong> auto-assign for new/updated customers in this pool AND assign/verify static IPs on MikroTik for existing eligible customers in this pool.<br><strong>OFF + Save:</strong> disable auto-assign AND clear static IPs on MikroTik (back to Dynamic) for customers in this pool.</div><div id="ipPoolStaticResult" class="small mt-2 d-none" role="status" aria-live="polite"></div></div></div></div></div><div class="modal-footer"><button type="button" class="btn btn-light border" data-bs-dismiss="modal">Cancel</button><button id="ipPoolSaveBtn" type="submit" class="btn btn-primary px-4 ip-pool-save"><i class="bi bi-check2-circle me-1"></i>Save IP Pool</button></div></form></div></div></div>';
        }

        let ipPoolDirtyApi=null;
        function ensureIpPoolModal() {
            let modal=document.getElementById('ipPoolModal');
            if(!modal){
                document.body.insertAdjacentHTML('beforeend',ipPoolDefaultModalHtml());
                modal=document.getElementById('ipPoolModal');
                const ipForm=document.getElementById('ipPoolForm'),ipBtn=document.getElementById('ipPoolSaveBtn');
                if(window.FazDirtySave&&ipForm&&ipBtn){
                    ipPoolDirtyApi=window.FazDirtySave.attach({container:ipForm,button:ipBtn,mode:'create',createLabel:ipBtn.innerHTML,onSave:()=>saveIpPool()});
                }else{
                    ipForm.addEventListener('submit',saveIpPool);
                }
                document.getElementById('ipPoolSubnet').addEventListener('input',autoFillIpPoolFromSubnet);
            }
            return modal;
        }

        function ipv4Number(value){
            const parts=String(value||'').trim().split('.');
            if(parts.length!==4||parts.some(p=>!/^\d{1,3}$/.test(p)||Number(p)>255))return null;
            return parts.reduce((n,p)=>n*256+Number(p),0);
        }
        function ipv4Text(value){
            const n=Number(value); if(!Number.isInteger(n)||n<0||n>4294967295)return '';
            return [24,16,8,0].map(s=>(n>>>s)&255).join('.');
        }
        function cidrInfo(value){
            const m=String(value||'').trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
            if(!m)return null;
            const ip=ipv4Number(m[1]),prefix=Number(m[2]);
            if(ip===null||prefix<0||prefix>32)return null;
            const mask=prefix===0?0:(0xffffffff<<(32-prefix))>>>0;
            const network=(ip&mask)>>>0,size=2**(32-prefix),broadcast=network+size-1;
            // Gateway = network+1, pool starts at network+2 so the gateway
            // can never be handed to a customer. /31 and /32 have no usable
            // gateway+pool split: fill nothing instead of an inverted range.
            if(prefix>30)return {local:'',range:''};
            return {local:ipv4Text(network+1),range:ipv4Text(network+2)+'-'+ipv4Text(broadcast-1)};
        }
        function autoFillIpPoolFromSubnet(){
            const subnet=document.getElementById('ipPoolSubnet')?.value||'',info=cidrInfo(subnet);
            if(!info)return;
            const local=document.getElementById('ipPoolLocalAddress'),range=document.getElementById('ipPoolRanges');
            if(local&&!local.value.trim())local.value=info.local;
            if(range&&!range.value.trim()&&info.range)range.value=info.range;
        }

        async function populateIpPoolNextOptions(selectedName){
            const select=document.getElementById('ipPoolNext'); if(!select)return;
            try{
                const response=await jsonFetch('/api/ip-pools'),pools=Array.isArray(response)?response:(response.pools||[]);
                const current=String(selectedName||'').toLowerCase();
                select.innerHTML='<option value="none">None</option>'+pools.filter(p=>String(p.name||'').toLowerCase()!==current).map(p=>'<option value="'+escapeHtml(p.name)+'">'+escapeHtml(p.name)+'</option>').join('');
            }catch(_){select.innerHTML='<option value="none">None</option>';}
        }

        async function openIpPoolModal(pool) {
            purgeStuckBackdrops(); currentIpPoolEdit=pool||null;
            const modal=ensureIpPoolModal();
            document.getElementById('ipPoolModalTitle').textContent=pool?'Edit IP Pool':'Add IP Pool';
            document.getElementById('ipPoolMikrotikId').value=pool?.id||'';
            document.getElementById('ipPoolName').value=pool?.name||'';
            document.getElementById('ipPoolSubnet').value=pool?.subnet||'';
            document.getElementById('ipPoolLocalAddress').value=pool?.localAddress||'';
            document.getElementById('ipPoolRanges').value=pool?.ranges||'';
            await populateIpPoolNextOptions(pool?.name||'');
            document.getElementById('ipPoolNext').value=pool?.nextPool||'none';
            const staticToggle=document.getElementById('ipPoolStaticMode'); if(staticToggle)staticToggle.checked=pool?.auto_assign_static_ip===true;
            const staticResult=document.getElementById('ipPoolStaticResult'); if(staticResult){staticResult.textContent='';staticResult.className='small mt-2 d-none';}
            if(!pool?.subnet)autoFillIpPoolFromSubnet();
            if(ipPoolDirtyApi){
                ipPoolDirtyApi.setMode(pool?'edit':'create','<i class="bi bi-save me-1"></i>Save IP Pool');
                ipPoolDirtyApi.refreshBaseline();
            }
            bootstrap.Modal.getOrCreateInstance(modal).show();
        }
        function openAddIpPoolModal(){openIpPoolModal();}

        async function saveIpPool(event){
            if(event)event.preventDefault();
            const button=document.getElementById('ipPoolSaveBtn'); if(!button)return;
            const helperOwned=Boolean(button.dataset?.fazDirtySave);
            const oldHtml=button.innerHTML; if(!helperOwned){button.disabled=true; button.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>Saving...';}
            try{
                const payload={
                    originalName:(currentIpPoolEdit?.name||document.getElementById('ipPoolName').value).trim(),
                    name:document.getElementById('ipPoolName').value.trim(),
                    subnet:document.getElementById('ipPoolSubnet').value.trim(),
                    localAddress:document.getElementById('ipPoolLocalAddress').value.trim(),
                    ranges:document.getElementById('ipPoolRanges').value.trim(),
                    nextPool:document.getElementById('ipPoolNext').value||'none',
                    auto_assign_static_ip:document.getElementById('ipPoolStaticMode')?.checked===true
                };
                if(!payload.name||!payload.localAddress||!payload.ranges)throw new Error('Pool Name, Local Address and Pool Range are required.');
                const endpoint=currentIpPoolEdit?'/api/ip-pools/update':'/api/ip-pools/save';
                const res=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
                const data=await res.json().catch(()=>({}));
                if(!res.ok||!data.success){throw new Error(data.message||res.statusText||'Server error');}
                const sr=document.getElementById('ipPoolStaticResult'); if(sr&&data.staticSync){sr.textContent=data.message||'';sr.className='small mt-2 '+(data.staticSync.failed>0?'text-warning fw-semibold':'text-success fw-semibold');}
                alert(data.message||'IP Pool saved and synchronized with MikroTik.');
                const modal=bootstrap.Modal.getInstance(document.getElementById('ipPoolModal')); if(modal)modal.hide();
                purgeStuckBackdrops(); currentIpPoolEdit=null; await loadIpPools();
            }catch(error){
                if(helperOwned)throw error;
                alert('Operation Failed: '+(error?.message||'Network error while saving IP Pool'));
            }finally{if(!helperOwned){button.disabled=false;button.innerHTML=oldHtml;}}
        }

        async function syncIpPoolsFromMikrotik(){
            const button=document.getElementById('syncIpPoolBtn');
            const run=async()=>{
                try{
                    const result=await window.jsonFetchStrict('/api/ip-pools/sync',{method:'POST',timeout:120000});
                    // Re-render cards first so newly imported pools (and any
                    // Overlap Conflict badge) appear immediately, then show
                    // the honest imported/updated summary as a toast.
                    await loadIpPools();
                    const imported=Number(result?.imported??result?.created??0),updated=Number(result?.updated??0);
                    const names=Array.isArray(result?.importedNames)&&result.importedNames.length?' ('+result.importedNames.join(', ')+')':'';
                    const summary=result?.message||(imported>0?'Synced from Router — Imported: '+imported+names+', Updated: '+updated:'Synced from Router — All '+updated+' pools up to date (Updated: '+updated+').');
                    if(typeof showCustomerActionToast==='function')showCustomerActionToast(summary);else alert(summary);
                }
                catch(error){alert(error.message||'Failed to sync IP pools from MikroTik.');}
            };
            if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:'Syncing…'});
            return run();
        }

        async function syncIpPoolsToMikrotik(){
            const button=document.getElementById('pushIpPoolBtn');
            const run=async()=>{
                try{const result=await window.jsonFetchStrict('/api/ip-pools/sync-to-mikrotik',{method:'POST',timeout:120000});alert(result.message||'IP pools synchronized from panel to MikroTik.');await loadIpPools();}
                catch(error){alert(error.message||'Failed to sync IP pools from panel to MikroTik.');}
            };
            if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:'Syncing…'});
            return run();
        }

        async function deleteIpPool(id,name){
            const poolName=String(name||id||'').trim();
            if(!poolName||!confirm('Permanently delete IP Pool "'+poolName+'"? It will be removed from the panel database and from MikroTik if it exists there.'))return;
            const button=Array.from(document.querySelectorAll('.delete-pool-btn')).find(el=>String(el.dataset.name||'')===poolName);
            const run=async()=>{
                try{
                    const result=window.assertJsonOk(await jsonFetch('/api/ip-pools/'+encodeURIComponent(poolName),{method:'DELETE',timeout:120000}));
                    await loadIpPools();
                    if(typeof showCustomerActionToast==='function')showCustomerActionToast(result.message||'IP pool deleted.');
                }catch(error){alert(error.message||'IP pool deletion failed.');}
            };
            if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:''});
            return run();
        }

        function initIpPoolActionHandlers(){
            if(window.__ipPoolActionHandlersReady)return;
            window.__ipPoolActionHandlersReady=true;
            document.addEventListener('click',function(event){
                const editButton=event.target.closest('.edit-pool-btn');
                if(editButton){event.preventDefault();openIpPoolModal(ipPoolCache[String(editButton.dataset.name).toLowerCase()]||{name:editButton.dataset.name||'',ranges:editButton.dataset.ranges||'',subnet:editButton.dataset.subnet||'',localAddress:editButton.dataset.localAddress||'',nextPool:editButton.dataset.next||'none'});return;}
                const deleteButton=event.target.closest('.delete-pool-btn');
                if(deleteButton){event.preventDefault();deleteIpPool('',deleteButton.dataset.name||'');}
            });
        }
        initIpPoolActionHandlers();


