        // ---- Multi-vendor OLT live actions (Test / Sync / Auto-Match / Bind) ----
        // All calls are non-blocking: failures render inline under the card and never break the page.
        function oltDiagEl(deviceId){return document.getElementById('oltDiag-'+deviceId);}
        function oltSetDiag(deviceId,html,cls){const el=oltDiagEl(deviceId);if(el){el.className='small mt-2 '+(cls||'');el.innerHTML=html;}}
        async function oltTestConnection(deviceId,btn){
            const run=async()=>{
                const el=oltDiagEl(deviceId);if(el){el.className='small mt-2 text-muted';el.textContent='Testing OLT connection…';}
                try{
                    const d=await window.jsonFetchStrict('/api/olt/'+encodeURIComponent(deviceId)+'/test',{method:'POST',timeout:30000});
                    const rows=[];
                    rows.push('<div><strong>'+(d.reachable?'Reachable':'Unreachable')+'</strong>'+(d.authOk!=null?' · Auth: '+(d.authOk?'OK':'failed'):'')+'</div>');
                    if(d.vendor||d.technology)rows.push('<div>'+escapeHtml([d.vendor,d.technology].filter(Boolean).join(' · '))+'</div>');
                    if(d.ponPortsDetected!=null||d.onuCount!=null)rows.push('<div>PON ports detected: '+(d.ponPortsDetected??'—')+' · ONUs: '+(d.onuCount??'—')+'</div>');
                    if(d.note)rows.push('<div class="text-muted">'+escapeHtml(d.note)+'</div>');
                    if(d.error)rows.push('<div class="text-danger">'+escapeHtml(d.error)+'</div>');
                    if(d.checkedAt)rows.push('<div class="text-muted">Checked '+escapeHtml(new Date(d.checkedAt).toLocaleString())+'</div>');
                    oltSetDiag(deviceId,rows.join(''),d.reachable?'text-success':'text-danger');
                }catch(error){oltSetDiag(deviceId,'<span class="text-danger">'+escapeHtml(error.message||'OLT test failed.')+'</span>');}
            };
            if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Testing…'});
            return run();
        }
        async function oltSyncOnus(deviceId,btn){
            const run=async()=>{
                const el=oltDiagEl(deviceId);if(el){el.className='small mt-2 text-muted';el.textContent='Syncing ONUs from OLT…';}
                try{
                    const d=await window.jsonFetchStrict('/api/olt/'+encodeURIComponent(deviceId)+'/sync',{method:'POST',timeout:60000});
                    const c=d.counts||{};
                    oltSetDiag(deviceId,'<div>Sync complete: '+Number(d.processed||0)+' processed · '+Number(d.matched||0)+' matched'+(c.unmatched!=null?' · '+Number(c.unmatched)+' unmatched':'')+(d.note?' — '+escapeHtml(d.note):'')+'</div>'+(d.checkedAt?'<div class="text-muted">Checked '+escapeHtml(new Date(d.checkedAt).toLocaleString())+'</div>':''),'text-success');
                }catch(error){oltSetDiag(deviceId,'<span class="text-danger">'+escapeHtml(error.message||'ONU sync failed.')+'</span>');}
            };
            if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Syncing…'});
            return run();
        }
        // ---- Unified OLT System Info Modal (P2-02) ----
        async function oltOpenSystemInfoModal(device){
            const deviceId=device?.id;
            if(!deviceId)return;
            document.getElementById('oltSystemInfoModal')?.remove();
            const wrap=document.createElement('div');
            wrap.innerHTML='<div class="modal fade" id="oltSystemInfoModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog modal-dialog-centered modal-lg"><div class="modal-content">'
                +'<div class="modal-header"><div class="d-flex align-items-center gap-2 flex-wrap"><h5 class="modal-title mb-0">'+escapeHtml(device.name||'OLT')+' · '+escapeHtml(mt('olt_system_info','System Info'))+'</h5><span id="oltSysInfoSourceBadge" class="badge bg-light text-muted border">Loading…</span></div><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
                +'<div class="modal-body" id="oltSystemInfoModalBody"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>'+escapeHtml(mt('olt_loading','Loading from OLT…'))+'</div></div>'
                +'<div class="modal-footer"><button type="button" class="btn btn-outline-secondary btn-sm" data-bs-dismiss="modal">'+escapeHtml(mt('close','Close'))+'</button></div>'
                +'</div></div></div>';
            document.body.appendChild(wrap.firstElementChild);
            const modalEl=document.getElementById('oltSystemInfoModal');
            const modal=window.bootstrap?new window.bootstrap.Modal(modalEl):null;
            modalEl.addEventListener('hidden.bs.modal',()=>modalEl.remove());
            modal?.show();
            const renderGrid=(s,isLive,note)=>{
                const badge=document.getElementById('oltSysInfoSourceBadge');
                if(badge){
                    badge.className='badge border '+(isLive?'bg-success-subtle text-success border-success-subtle':'bg-warning-subtle text-warning-emphasis border-warning-subtle');
                    badge.textContent=isLive?'Live from OLT':'Cached';
                }
                const cell=(label,value)=>'<div class="col-6 col-md-3"><div class="border rounded-3 p-2.5 h-100 bg-light-subtle"><div class="small text-muted">'+escapeHtml(label)+'</div><div class="fw-semibold text-dark text-break mt-0.5">'+escapeHtml(value==null||value===''?'—':String(value))+'</div></div></div>';
                const body=document.getElementById('oltSystemInfoModalBody');
                if(!body)return;
                body.innerHTML=(note?'<div class="alert alert-warning py-2 px-3 small mb-3">'+escapeHtml(note)+'</div>':'')
                    +'<div class="row g-2">'
                    +cell(mt('olt_model','Model'),s.model||s.name||device.model)
                    +cell(mt('olt_hardware','Hardware'),s.hardwareVersion)
                    +cell(mt('olt_firmware','Firmware'),s.firmwareVersion)
                    +cell(mt('olt_serial','Serial'),s.serialNumber||device.serialNumber)
                    +cell(mt('olt_uptime','Uptime'),s.uptime)
                    +cell(mt('olt_cpu','CPU'),s.cpuPercent!=null?s.cpuPercent+'%':null)
                    +cell(mt('olt_memory','Memory'),s.memoryPercent!=null?s.memoryPercent+'%':null)
                    +cell(mt('olt_temperature','Temperature'),s.temperatureC!=null?s.temperatureC+' °C':null)
                    +'</div>';
            };
            try{
                const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/system-info',{timeout:20000});
                if(!modalEl.isConnected)return;
                if(!d||d.success===false)throw new Error(d?.message||'Live system info unavailable.');
                renderGrid(d.systemInfo||{},true,null);
            }catch(error){
                if(!modalEl.isConnected)return;
                renderGrid({model:device.model,name:device.name,serialNumber:device.serialNumber},false,'Showing cached device record ('+(error.message||'Web UI unreachable')+')');
            }
        }
        // ---- OLT Management Hub (V-SOL Web UI) ----
        function oltHubHost(deviceId){return document.getElementById('oltHub-'+deviceId);}
        function oltHubSet(deviceId,html){const el=oltHubHost(deviceId);if(el)el.innerHTML=html;}
        async function oltHubLoad(deviceId,kind){
            oltHubSet(deviceId,'<div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>'+escapeHtml(mt('olt_loading','Loading from OLT…'))+'</div>');
            try{
                const path=kind==='system'?'system-info':kind==='alarms'?'alarms':'pon-ports';
                const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/'+path,{timeout:20000});
                if(!d||d.success===false)throw new Error(d?.message||'OLT request failed.');
                if(kind==='system'){
                    const s=d.systemInfo||{};
                    const cell=(label,value)=>'<div class="col-6 col-md-3"><div class="small text-muted">'+escapeHtml(label)+'</div><strong>'+escapeHtml(value==null||value===''?'—':String(value))+'</strong></div>';
                    oltHubSet(deviceId,'<div class="border rounded p-3"><div class="fw-bold mb-2">'+escapeHtml(mt('olt_system_info','OLT System Info'))+'</div><div class="row g-2">'
                        +cell(mt('olt_cpu','CPU'),s.cpuPercent!=null?s.cpuPercent+'%':null)
                        +cell(mt('olt_memory','Memory'),s.memoryPercent!=null?s.memoryPercent+'%':null)
                        +cell(mt('olt_temperature','Temperature'),s.temperatureC!=null?s.temperatureC+' °C':null)
                        +cell(mt('olt_uptime','Uptime'),s.uptime)
                        +cell(mt('olt_model','Model'),s.model||s.name)
                        +cell(mt('olt_firmware','Firmware'),s.firmwareVersion)
                        +cell(mt('olt_hardware','Hardware'),s.hardwareVersion)
                        +cell(mt('olt_serial','Serial'),s.serialNumber)
                        +'</div></div>');
                }else if(kind==='alarms'){
                    const rows=(d.alarms||[]).slice(0,50);
                    const sevCounts={critical:0,warning:0,info:0};
                    rows.forEach(a=>{
                        const lv=String(a.level||a.type||'').toLowerCase();
                        if(lv.includes('crit')||lv.includes('los')||lv.includes('err')||lv.includes('down'))sevCounts.critical++;
                        else if(lv.includes('warn')||lv.includes('low'))sevCounts.warning++;
                        else sevCounts.info++;
                    });
                    const sevBadge=(lv)=>{
                        const s=String(lv||'').toLowerCase();
                        if(s.includes('crit')||s.includes('los')||s.includes('err')||s.includes('down'))return '<span class="badge bg-danger-subtle text-danger border border-danger-subtle">'+escapeHtml(lv||'Critical')+'</span>';
                        if(s.includes('warn')||s.includes('low'))return '<span class="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle">'+escapeHtml(lv||'Warning')+'</span>';
                        return '<span class="badge bg-secondary-subtle text-secondary-emphasis border">'+escapeHtml(lv||'Info')+'</span>';
                    };
                    oltHubSet(deviceId,'<div class="border rounded-3 p-3 bg-white">'
                        +'<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">'
                        +'<div class="fw-bold">'+escapeHtml(mt('olt_alarms','Alarms'))+'</div>'
                        +'<div class="d-flex flex-wrap gap-1.5 small">'
                        +'<span class="badge bg-danger-subtle text-danger border border-danger-subtle">Critical: '+sevCounts.critical+'</span>'
                        +'<span class="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle">Warning: '+sevCounts.warning+'</span>'
                        +'<span class="badge bg-secondary-subtle text-secondary-emphasis border">Info: '+sevCounts.info+'</span>'
                        +'</div></div>'
                        +(rows.length?'<div class="d-none d-md-block table-responsive"><table class="table table-sm table-hover align-middle mb-0"><thead><tr><th>Time</th><th>Type</th><th>Level</th><th>Source</th><th>Message</th></tr></thead><tbody>'
                            +rows.map(a=>'<tr><td class="text-nowrap small text-muted">'+escapeHtml(a.time||'—')+'</td><td class="small fw-semibold">'+escapeHtml(a.type||'—')+'</td><td>'+sevBadge(a.level)+'</td><td class="font-monospace small">'+escapeHtml(a.source||'—')+'</td><td class="small">'+escapeHtml(a.message||'—')+'</td></tr>').join('')
                            +'</tbody></table></div><div class="d-md-none d-flex flex-column gap-2">'
                            +rows.map(a=>'<div class="olt-alarm-mobile-card p-2.5">'
                                +'<div class="d-flex align-items-center justify-content-between gap-2 mb-1">'+sevBadge(a.level)+'<span class="small text-muted">'+escapeHtml(a.time||'—')+'</span></div>'
                                +'<div class="small fw-semibold text-dark">'+escapeHtml(a.type||'—')+(a.source?' · <code class="small">'+escapeHtml(a.source)+'</code>':'')+'</div>'
                                +'<div class="small text-muted mt-1 text-break">'+escapeHtml(a.message||'—')+'</div>'
                                +'</div>').join('')
                            +'</div>':'<div class="text-muted">'+escapeHtml(mt('olt_no_alarms','No alarms reported.'))+'</div>')+'</div>');
                }else{
                    const rows=d.ponPorts||[];
                    const tempPill=(t)=>{
                        if(t==null)return '<span class="text-muted">—</span>';
                        const n=Number(t);
                        const cls=n>=60?'bg-danger-subtle text-danger':n>=50?'bg-warning-subtle text-warning-emphasis':'bg-light text-dark border';
                        return '<span class="badge '+cls+'">'+escapeHtml(n+' °C')+'</span>';
                    };
                    const linkPill=(st)=>{
                        const s=String(st||'').toLowerCase();
                        const up=s==='up'||s==='online'||s==='1';
                        return '<span class="badge rounded-pill '+(up?'bg-success-subtle text-success border border-success-subtle':'bg-secondary-subtle text-secondary-emphasis border')+'">'+escapeHtml(st||'—')+'</span>';
                    };
                    oltHubSet(deviceId,'<div class="border rounded-3 p-3 bg-white"><div class="d-flex align-items-center justify-content-between mb-3"><div class="fw-bold text-muted small text-uppercase">Interfaces</div><span class="small text-muted">'+rows.length+' port'+(rows.length===1?'':'s')+'</span></div>'
                        +(rows.length?'<div class="row g-2">'
                            +rows.map(p=>'<div class="col-12 col-sm-6 col-xl-3"><div class="border rounded-3 p-2.5 bg-light-subtle h-100 d-flex flex-column justify-content-between">'
                                +'<div><div class="d-flex align-items-center justify-content-between gap-2 mb-2"><strong class="font-monospace text-dark">'+escapeHtml(p.ponPort)+'</strong>'+linkPill(p.linkStatus)+'</div>'
                                +'<div class="row g-1 small mb-2">'
                                +'<div class="col-6"><div class="text-muted" style="font-size:11px">Temp</div><div>'+tempPill(p.temperatureC)+'</div></div>'
                                +'<div class="col-6"><div class="text-muted" style="font-size:11px">TX Power</div><div>'+(p.txPowerDbm!=null?'<span class="badge bg-primary-subtle text-primary-emphasis">'+escapeHtml(p.txPowerDbm+' dBm')+'</span>':'<span class="text-muted">—</span>')+'</div></div>'
                                +'<div class="col-6"><div class="text-muted" style="font-size:11px">Voltage</div><div class="fw-semibold text-dark">'+escapeHtml(p.voltageV!=null?p.voltageV+' V':'—')+'</div></div>'
                                +'<div class="col-6"><div class="text-muted" style="font-size:11px">Bias</div><div class="fw-semibold text-dark">'+escapeHtml(p.biasMa!=null?p.biasMa+' mA':'—')+'</div></div>'
                                +'</div></div>'
                                +'<button type="button" class="btn btn-sm btn-outline-primary w-100 py-1" data-olt-view-pon="'+escapeHtml(p.ponPort)+'" data-olt-id="'+escapeHtml(String(deviceId))+'"><i class="bi bi-hdd-stack me-1"></i>View ONUs</button>'
                                +'</div></div>').join('')
                            +'</div>':'<div class="text-muted">—</div>')
                        +'<hr><div class="fw-bold mb-2">'+escapeHtml(mt('olt_vlans','VLANs'))+'</div>'
                        +'<div id="oltVlanList-'+escapeHtml(String(deviceId))+'"><span class="spinner-border spinner-border-sm me-2"></span>'+escapeHtml(mt('olt_loading','Loading from OLT…'))+'</div>'
                        +'<div class="row g-2 mt-2 align-items-end"><div class="col-4 col-md-2"><label class="form-label small fw-semibold">'+escapeHtml(mt('olt_vlan_id','VLAN ID'))+'</label><input class="form-control" type="number" min="1" max="4094" id="oltNewVlanId-'+escapeHtml(String(deviceId))+'"></div>'
                        +'<div class="col-8 col-md-4"><label class="form-label small fw-semibold">'+escapeHtml(mt('olt_vlan_description','Description'))+'</label><input class="form-control" maxlength="64" id="oltNewVlanDes-'+escapeHtml(String(deviceId))+'"></div>'
                        +'<div class="col-auto"><button type="button" class="btn btn-outline-primary" id="oltCreateVlanBtn-'+escapeHtml(String(deviceId))+'">'+escapeHtml(mt('olt_create_vlan','Create VLAN'))+'</button></div></div>'
                        +'<div id="oltVlanStatus-'+escapeHtml(String(deviceId))+'" class="small mt-2 text-break" role="status"></div></div>');
                    void oltLoadVlans(deviceId);
                }
            }catch(error){oltHubSet(deviceId,'<div class="alert alert-danger py-2 mb-0">'+escapeHtml(error.message||'OLT request failed.')+'</div>');}
        }
        async function oltLoadVlans(deviceId){
            const host=document.getElementById('oltVlanList-'+deviceId);
            const status=document.getElementById('oltVlanStatus-'+deviceId);
            const setStatus=(html)=>{if(status)status.innerHTML=html;};
            try{
                const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/vlans',{timeout:20000});
                if(!d||d.success===false)throw new Error(d?.message||'OLT request failed.');
                const rows=d.vlans||[];
                if(host)host.innerHTML=rows.length
                    ?'<div class="d-flex flex-wrap gap-2">'+rows.map(v=>'<span class="badge text-bg-secondary">'+escapeHtml(String(v.vlanId))+(v.description?' · '+escapeHtml(v.description):'')+'</span>').join('')+'</div>'
                    :'<div class="text-muted">'+escapeHtml(mt('olt_no_vlans','No VLANs reported.'))+'</div>';
            }catch(error){if(host)host.innerHTML='<span class="text-danger">'+escapeHtml(error.message||'OLT request failed.')+'</span>';}
            const createVlanBtn=document.getElementById('oltCreateVlanBtn-'+deviceId);
            if(createVlanBtn&&!createVlanBtn.dataset.vlanBound){
                createVlanBtn.dataset.vlanBound='1';
                createVlanBtn.addEventListener('click',async()=>{
                    const vlanId=Number(document.getElementById('oltNewVlanId-'+deviceId)?.value||0);
                    const description=document.getElementById('oltNewVlanDes-'+deviceId)?.value?.trim()||'';
                    const confirmed=await oltConfirmModal({title:mt('olt_create_vlan','Create VLAN'),message:'VLAN '+vlanId+(description?' · '+description:'')});
                    if(confirmed===null||confirmed===false)return;
                    const run=async()=>{
                        try{
                            await window.jsonFetchStrict('/api/olt/'+encodeURIComponent(deviceId)+'/vlans',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({vlanId,description,confirm:true}),timeout:20000});
                            setStatus('<span class="text-success">'+escapeHtml(mt('olt_action_done','Done.'))+'</span>');
                            void oltLoadVlans(deviceId);
                        }catch(error){setStatus('<span class="text-danger">'+escapeHtml(error.message||'Create VLAN failed.')+'</span>');}
                    };
                    if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(createVlanBtn,run,{busyLabel:'Creating…'});
                    return run();
                });
            }
        }
        function oltConfirmModal({title,message,typedWord}){
            return new Promise(resolve=>{
                document.getElementById('oltConfirmModal')?.remove();
                const wrap=document.createElement('div');
                wrap.innerHTML='<div class="modal fade" id="oltConfirmModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog"><div class="modal-content">'
                    +'<div class="modal-header"><h5 class="modal-title">'+escapeHtml(title)+'</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
                    +'<div class="modal-body"><p>'+escapeHtml(message)+'</p>'
                    +(typedWord?'<label class="form-label small fw-semibold">'+escapeHtml(mt('olt_type_to_confirm','Type'))+' <code>'+escapeHtml(typedWord)+'</code> '+escapeHtml(mt('olt_to_confirm','to confirm'))+'</label><input class="form-control" id="oltConfirmInput" autocomplete="off">':'')
                    +'</div><div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">'+escapeHtml(mt('cancel','Cancel'))+'</button>'
                    +'<button type="button" class="btn btn-danger" id="oltConfirmYes"'+(typedWord?' disabled':'')+'>'+escapeHtml(mt('confirm','Confirm'))+'</button></div>'
                    +'</div></div></div>';
                document.body.appendChild(wrap.firstElementChild);
                const modalEl=document.getElementById('oltConfirmModal');
                const modal=window.bootstrap?new window.bootstrap.Modal(modalEl):null;
                let done=false;
                const finish=value=>{if(done)return;done=true;modal?.hide();setTimeout(()=>modalEl.remove(),300);resolve(value);};
                const input=document.getElementById('oltConfirmInput');
                const yes=document.getElementById('oltConfirmYes');
                input?.addEventListener('input',()=>{yes.disabled=input.value.trim()!==typedWord;});
                yes?.addEventListener('click',()=>finish(typedWord?input.value.trim():true));
                modalEl.addEventListener('hidden.bs.modal',()=>finish(null));
                if(modal)modal.show();else finish(window.confirm(message)?(typedWord||true):null);
            });
        }
        async function oltHubWrite(deviceId,path,body,{title,message,typedWord,button}={}){
            const confirm=await oltConfirmModal({title:title||mt('confirm','Confirm'),message:message||'',typedWord});
            if(confirm===null||confirm===false)return;
            const run=async()=>{
                try{
                    const d=await window.jsonFetchStrict('/api/olt/'+encodeURIComponent(deviceId)+'/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,confirm:typedWord?confirm:undefined}),timeout:20000});
                    oltSetDiag(deviceId,'<span class="text-success">'+escapeHtml(d.result?.message||mt('olt_action_done','Done.'))+'</span>');
                }catch(error){oltSetDiag(deviceId,'<span class="text-danger">'+escapeHtml(error.message||'OLT action failed.')+'</span>');}
            };
            if(button&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(button,run,{busyLabel:path==='reboot'?'Rebooting…':'Saving…'});
            return run();
        }
        function openRouterUrlNoReferrer(url,preOpenedWin){
            const safeUrl=String(url||'');
            if(!/^(?:https?:\/\/|\/)/i.test(safeUrl))return;
            if(preOpenedWin&&!preOpenedWin.closed){
                try{
                    const doc=preOpenedWin.document;
                    doc.open();
                    doc.write('<!doctype html><html><head><meta name="referrer" content="no-referrer"></head><body><script>location.replace('+JSON.stringify(safeUrl)+');</script></body></html>');
                    doc.close();
                    return;
                }catch(_){}
                preOpenedWin.location.href=safeUrl;
                return;
            }
            window.open(safeUrl,'_blank','noopener,noreferrer');
        }
        // Access ONU / Temp Link reuse the Customer 360 router-remote
        // endpoints (live PPPoE IP + auto port detection + MikroTik dstnat
        // temp forward). No bound customer = honest disabled state above.
        async function oltAccessOnu(customerId,kind,status){
            if(!customerId)return;
            const win=kind==='access'?window.open('about:blank','_blank'):null;
            if(win)win.opener=null;
            try{
                const d=await jsonFetch('/api/customers/'+encodeURIComponent(customerId)+'/router-remote/'+kind,{
                    method:'POST',headers:{'Content-Type':'application/json'},
                    body:JSON.stringify(kind==='temp-link'?{ttlMinutes:30}:{}),timeout:30000});
                if(!d||d.success===false){
                    const raw=d?.message||'Access ONU failed.';
                    const msg=d?.code==='ROUTER_REMOTE_NO_PORT'
                        ?mt('olt_access_no_port','Customer is online at {{ip}}, but Remote Web Management is not responding on common ports. Enable remote management on the ONU / router, then try again.').replace('{{ip}}',d.liveIp||'')
                        :raw.replace(/customer router/gi,'ONU / router');
                    throw new Error(msg);
                }
                const url=kind==='access'?(d.dnatUrl||d.proxyUrl||null):(d.tempForward?.url||null);
                if(kind==='access'&&!url){
                    throw new Error(d.proxyError||'Secure router proxy is unavailable for this router.');
                }
                if(url){
                    openRouterUrlNoReferrer(url,win);
                    status('<div class="alert alert-success py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(mt('olt_action_done','Done.'))+' <a href="'+escapeHtml(url)+'" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer" class="text-break">'+escapeHtml(url)+'</a></div>');
                }else{
                    if(win)win.close();
                    status('<div class="alert alert-warning py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml((d.message||mt('olt_access_needs_customer','Bind a customer to this ONU first to use Access ONU.')).replace(/customer router/gi,'ONU / router'))+'</div>');
                }
            }catch(error){
                if(win)win.close();
                status('<div class="alert alert-danger py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(error.message||'Access ONU failed.')+'</div>');
            }
        }
        function oltSetupPppoeModal(deviceId,onuId,onuMac,customerUsername,status){
            document.getElementById('oltSetupPppoeModal')?.remove();
            const wrap=document.createElement('div');
            const field=(id,label,input)=>'<div class="col-md-6"><label class="form-label small fw-semibold" for="'+id+'">'+escapeHtml(label)+'</label>'+input+'</div>';
            wrap.innerHTML='<div class="modal fade" id="oltSetupPppoeModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog"><div class="modal-content">'
                +'<div class="modal-header"><h5 class="modal-title">'+escapeHtml(mt('olt_setup_pppoe','Setup ONU PPPoE'))+' <span class="font-monospace small text-muted">'+escapeHtml(onuId)+'</span></h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
                +'<div class="modal-body"><p class="small text-muted">'+escapeHtml(mt('olt_setup_pppoe_msg','Set PPPoE WAN on this HGU ONU. The ONU may reconnect.'))+'</p>'
                +'<div class="row g-2">'
                +field('oltPppoeUsername',mt('olt_pppoe_username','PPPoE Username'),'<input class="form-control" id="oltPppoeUsername" autocomplete="off" maxlength="64" value="'+escapeHtml(customerUsername||'')+'">')
                +field('oltPppoePassword',mt('olt_pppoe_password','PPPoE Password'),'<input class="form-control" id="oltPppoePassword" type="password" autocomplete="new-password" maxlength="64">')
                +field('oltPppoeVlanId',mt('olt_vlan_id','VLAN ID (0 = none)'),'<input class="form-control" id="oltPppoeVlanId" type="number" min="0" max="4095" value="0">')
                +field('oltPppoeVlanCos',mt('olt_vlan_cos','VLAN CoS'),'<input class="form-control" id="oltPppoeVlanCos" type="number" min="0" max="7" value="0">')
                +field('oltPppoeWanProfile',mt('olt_wan_profile','WAN Profile ID'),'<input class="form-control" id="oltPppoeWanProfile" type="number" min="1" value="1">')
                +field('oltPppoeServiceMode',mt('olt_service_mode','Service Mode'),'<select class="form-select" id="oltPppoeServiceMode"><option>Internet</option><option>Tr069_Internet</option><option>Other</option></select>')
                +'<div class="col-12"><div class="form-check"><input class="form-check-input" type="checkbox" id="oltPppoeNat" checked><label class="form-check-label" for="oltPppoeNat">'+escapeHtml(mt('olt_nat','NAT'))+'</label></div></div>'
                +'</div><div id="oltSetupPppoeStatus" class="small mt-3" role="status"></div></div>'
                +'<div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">'+escapeHtml(mt('cancel','Cancel'))+'</button>'
                +'<button type="button" class="btn btn-primary" id="oltSetupPppoeSubmit">'+escapeHtml(mt('olt_setup_pppoe','Setup ONU PPPoE'))+'</button></div>'
                +'</div></div></div>';
            document.body.appendChild(wrap.firstElementChild);
            const modalEl=document.getElementById('oltSetupPppoeModal');
            const modal=window.bootstrap?new window.bootstrap.Modal(modalEl):null;
            modalEl.addEventListener('hidden.bs.modal',()=>modalEl.remove());
            if(modal)modal.show();
            document.getElementById('oltSetupPppoeSubmit')?.addEventListener('click',async()=>{
                const val=id=>document.getElementById(id)?.value?.trim()||'';
                const msg=document.getElementById('oltSetupPppoeStatus');
                const body={onuId,onuMac,confirm:true,
                    pppoeUsername:val('oltPppoeUsername'),pppoePassword:val('oltPppoePassword'),
                    vlanId:Number(val('oltPppoeVlanId')||0),vlanCos:Number(val('oltPppoeVlanCos')||0),
                    wanProfileId:Number(val('oltPppoeWanProfile')||1),
                    serviceMode:val('oltPppoeServiceMode')||'Internet',
                    natEnable:document.getElementById('oltPppoeNat')?.checked!==false};
                if(!body.pppoeUsername||!body.pppoePassword){
                    if(msg){msg.className='small mt-3 text-danger';msg.textContent=mt('olt_pppoe_username','PPPoE Username')+' / '+mt('olt_pppoe_password','PPPoE Password');}
                    return;
                }
                try{
                    const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/onu/setup-pppoe',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),timeout:20000});
                    if(!d||d.success===false)throw new Error(d?.message||'Setup ONU PPPoE failed.');
                    modal?.hide();
                    status('<span class="text-success">'+escapeHtml(d.result?.message||mt('olt_action_done','Done.'))+'</span>');
                }catch(error){
                    if(msg){msg.className='small mt-3 text-danger';msg.textContent=error.message||'Setup ONU PPPoE failed.';}
                }
            });
        }
        function oltVlanModal(deviceId,onuId,onuMac,status){
            document.getElementById('oltVlanModal')?.remove();
            const wrap=document.createElement('div');
            const field=(id,label,input)=>'<div class="col-md-6"><label class="form-label small fw-semibold" for="'+id+'">'+escapeHtml(label)+'</label>'+input+'</div>';
            wrap.innerHTML='<div class="modal fade" id="oltVlanModal" tabindex="-1" aria-hidden="true"><div class="modal-dialog"><div class="modal-content">'
                +'<div class="modal-header"><h5 class="modal-title">'+escapeHtml(mt('olt_vlan_setup','ONU VLAN Setup'))+' <span class="font-monospace small text-muted">'+escapeHtml(onuId)+'</span></h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
                +'<div class="modal-body"><p class="small text-muted">'+escapeHtml(mt('olt_vlan_setup_msg','Set the service VLAN profile for this ONU. The ONU may reconnect.'))+'</p>'
                +'<div class="row g-2">'
                +field('oltVlanId',mt('olt_vlan_id','VLAN ID (0 = none)'),'<input class="form-control" id="oltVlanId" type="number" min="0" max="4094" value="0">')
                +field('oltVlanCos',mt('olt_vlan_cos','VLAN CoS'),'<input class="form-control" id="oltVlanCos" type="number" min="0" max="7" value="0">')
                +field('oltVlanMode',mt('olt_vlan_mode','VLAN Mode'),'<select class="form-select" id="oltVlanMode"><option>tag</option><option>Transparent</option><option>Trunk</option><option>Translation</option><option>Aggregation</option></select>')
                +field('oltVlanProfile',mt('olt_vlan_profile','VLAN Profile ID'),'<input class="form-control" id="oltVlanProfile" type="number" min="1" value="1">')
                +field('oltVlanEth',mt('olt_eth_port','ETH Port'),'<input class="form-control" id="oltVlanEth" type="number" min="1" value="1">')
                +'</div><div id="oltVlanModalStatus" class="small mt-3" role="status"></div></div>'
                +'<div class="modal-footer"><button type="button" class="btn btn-outline-secondary" data-bs-dismiss="modal">'+escapeHtml(mt('cancel','Cancel'))+'</button>'
                +'<button type="button" class="btn btn-primary" id="oltVlanSubmit">'+escapeHtml(mt('olt_vlan_setup','ONU VLAN Setup'))+'</button></div>'
                +'</div></div></div>';
            document.body.appendChild(wrap.firstElementChild);
            const modalEl=document.getElementById('oltVlanModal');
            const modal=window.bootstrap?new window.bootstrap.Modal(modalEl):null;
            modalEl.addEventListener('hidden.bs.modal',()=>modalEl.remove());
            if(modal)modal.show();
            document.getElementById('oltVlanSubmit')?.addEventListener('click',async()=>{
                const val=id=>document.getElementById(id)?.value?.trim()||'';
                const msg=document.getElementById('oltVlanModalStatus');
                const body={onuId,onuMac,confirm:true,vlanId:Number(val('oltVlanId')||0),vlanCos:Number(val('oltVlanCos')||0),
                    mode:val('oltVlanMode')||'tag',profileId:Number(val('oltVlanProfile')||1),ethId:Number(val('oltVlanEth')||1)};
                try{
                    const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/onu/vlan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),timeout:20000});
                    if(!d||d.success===false)throw new Error(d?.message||'ONU VLAN setup failed.');
                    modal?.hide();
                    status('<span class="text-success">'+escapeHtml(d.result?.message||mt('olt_action_done','Done.'))+'</span>');
                }catch(error){
                    if(msg){msg.className='small mt-3 text-danger';msg.textContent=error.message||'ONU VLAN setup failed.';}
                }
            });
        }
        async function oltOnuDrawer(deviceId,onuId,onuMac,customerLabel,customerId,customerUsername){
            document.getElementById('oltOnuDrawer')?.remove();
            const cachedDev=oltInventoryCache.find(d=>String(d.id)===String(deviceId))||null;
            const hasSshCaps=Boolean(cachedDev?.managementIp&&cachedDev?.managementUsername&&cachedDev?.hasManagementPassword);
            const wrap=document.createElement('div');
            wrap.innerHTML='<div class="offcanvas offcanvas-end" tabindex="-1" id="oltOnuDrawer" style="width:min(480px,100vw);--bs-offcanvas-width:min(480px,100vw)"><div class="offcanvas-header px-3 px-sm-4"><h5 class="offcanvas-title font-monospace text-break" style="word-break:break-word;overflow-wrap:anywhere;min-width:0">'+escapeHtml(onuId)+'</h5><button type="button" class="btn-close flex-shrink-0" data-bs-dismiss="offcanvas" aria-label="Close"></button></div>'
                +'<div class="offcanvas-body px-3 px-sm-4" style="overflow-x:hidden;word-break:break-word;overflow-wrap:anywhere"><div class="small text-muted mb-2 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(onuMac||'')+(customerLabel?' · '+escapeHtml(customerLabel):'')+'</div>'
                +'<div id="oltOnuDrawerBody"><span class="spinner-border spinner-border-sm me-2"></span>'+escapeHtml(mt('olt_loading','Loading from OLT…'))+'</div>'
                +'<div id="oltOnuSignalHistoryBox" class="mt-3 p-2.5 rounded-3 border" style="background:var(--faz-surface-muted);border-color:var(--faz-border)!important"><div class="d-flex justify-content-between align-items-center mb-1"><span class="small fw-semibold" style="color:var(--faz-text)">7-Day RX Signal Trend</span><span class="small" style="color:var(--faz-text-muted)" id="oltOnuSignalSummary">Loading…</span></div><div id="oltOnuSignalChartWrap" class="small" style="color:var(--faz-text-muted)"></div></div>'
                +'<div class="mt-3 p-2.5 rounded-3 border" style="background:var(--faz-surface-muted);border-color:var(--faz-border)!important"><label class="form-label small fw-semibold mb-1" for="oltOnuDescInput" style="color:var(--faz-text)">ONU Description</label><div class="input-group input-group-sm"><input type="text" id="oltOnuDescInput" class="form-control" maxlength="32" placeholder="Enter ONU description (max 32 chars)"><button type="button" class="btn btn-outline-primary" id="oltOnuDescSaveBtn"'+(hasSshCaps?'':' disabled')+'>Save</button></div><div class="small mt-1" style="color:var(--faz-text-muted)">Letters, numbers, spaces, <code>_</code>, <code>.</code>, <code>-</code> (blank clears).</div></div>'
                +'<hr><div id="oltOnuDrawerStatus" class="small mb-2 text-break" style="word-break:break-word;overflow-wrap:anywhere" role="status"></div>'
                +'<div class="d-flex flex-wrap gap-2">'
                +'<button type="button" class="btn btn-sm btn-warning" id="oltOnuInstantRebootBtn"'+(hasSshCaps?'':' disabled')+'>'+escapeHtml(mt('olt_instant_reboot','Instant Reboot'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-warning" id="oltOnuRebootBtn" disabled>'+escapeHtml(mt('olt_schedule_reboot','Schedule Reboot'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-danger" id="oltOnuResetBtn"'+(hasSshCaps?'':' disabled')+'>'+escapeHtml(mt('olt_reset_onu','Reset ONU'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-danger" id="oltOnuDeregisterBtn"'+(hasSshCaps?'':' disabled')+'>'+escapeHtml(mt('olt_deregister_onu','Deregister ONU'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-success" id="oltOnuEnableBtn"'+(hasSshCaps?'':' disabled')+'>'+escapeHtml(mt('olt_enable_onu','Enable ONU'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-secondary" id="oltOnuDisableBtn"'+(hasSshCaps?'':' disabled')+'>'+escapeHtml(mt('olt_disable_onu','Disable ONU'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-primary" id="oltOnuSetupPppoeBtn">'+escapeHtml(mt('olt_setup_pppoe','Setup ONU PPPoE'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-info" id="oltOnuVlanBtn">'+escapeHtml(mt('olt_vlan_setup','ONU VLAN Setup'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-success" id="oltOnuAccessBtn" title="'+escapeHtml(customerId?'Open customer router remote web UI':'Bind a customer to use Access Router')+'"'+(customerId?'':' disabled')+'>'+escapeHtml(mt('olt_access_router','Access Router'))+'</button>'
                +'<button type="button" class="btn btn-sm btn-outline-secondary" id="oltOnuTempLinkBtn" title="'+escapeHtml(customerId?'Create temporary customer router link':'Bind a customer to use Router Temp Link')+'"'+(customerId?'':' disabled')+'>'+escapeHtml(mt('olt_router_temp_link','Router Temp Link'))+'</button>'
                +'</div>'+(customerId?'':'<div class="small text-muted mt-2">'+escapeHtml(mt('olt_access_needs_customer','Bind a customer to this ONU first to use Access Router.'))+'</div>')
                +'</div></div>';
            document.body.appendChild(wrap.firstElementChild);
            const drawerEl=document.getElementById('oltOnuDrawer');
            if(window.bootstrap)new window.bootstrap.Offcanvas(drawerEl).show();
            const status=html=>{
                const el=document.getElementById('oltOnuDrawerStatus');
                if(el){
                    el.innerHTML=html;
                    if(html)el.scrollIntoView({behavior:'smooth',block:'nearest'});
                }
            };
            const actionBtns=['#oltOnuInstantRebootBtn','#oltOnuRebootBtn','#oltOnuResetBtn','#oltOnuDeregisterBtn','#oltOnuEnableBtn','#oltOnuDisableBtn','#oltOnuDescSaveBtn'].map(s=>drawerEl.querySelector(s)).filter(Boolean);
            const refreshDrawerDetail=async()=>{
                try{
                    const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/onu-detail?onuId='+encodeURIComponent(onuId),{timeout:20000});
                    if(!d||d.success===false||!drawerEl.isConnected)return;
                    const o=d.onu||{};
                    const caps=d.capabilities||{};
                    if (o.found !== false) {
                        if (caps.instant_reboot === true) {
                            drawerEl.querySelector('#oltOnuInstantRebootBtn').disabled=false;
                            const descBtn=drawerEl.querySelector('#oltOnuDescSaveBtn');
                            if(descBtn)descBtn.disabled=false;
                        }
                        if (caps.scheduled_reboot === true) drawerEl.querySelector('#oltOnuRebootBtn').disabled=false;
                        if (caps.reset_onu === true) drawerEl.querySelector('#oltOnuResetBtn').disabled=false;
                        if (caps.deregister_onu === true) drawerEl.querySelector('#oltOnuDeregisterBtn').disabled=false;
                        if (caps.enable_onu === true) drawerEl.querySelector('#oltOnuEnableBtn').disabled=false;
                        if (caps.disable_onu === true) drawerEl.querySelector('#oltOnuDisableBtn').disabled=false;
                    }
                    const descInput=drawerEl.querySelector('#oltOnuDescInput');
                    if(descInput&&document.activeElement!==descInput&&o.description!=null)descInput.value=String(o.description);
                    const row=(label,value)=>'<div class="d-flex justify-content-between align-items-start gap-3 py-1 border-bottom"><span class="text-muted flex-shrink-0">'+escapeHtml(label)+'</span><strong class="text-end text-break" style="word-break:break-word;overflow-wrap:anywhere;min-width:0">'+escapeHtml(value==null||value===''?'—':String(value))+'</strong></div>';
                    const offlineBadge=o.status&&String(o.status).toLowerCase()!=='online'?oltOfflineBadgeHtml(o.offlineReason||o.offline_reason,o.status):'';
                    const body=document.getElementById('oltOnuDrawerBody');
                    if(body)body.innerHTML=o.found===false
                        ?'<div class="alert alert-warning py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(mt('olt_onu_not_found','ONU not found in live OPM data.'))+'</div>'
                        :row('PON',o.ponPort)+row('MAC',o.onuMac)
                         +row('Description',o.description)
                         +'<div class="d-flex justify-content-between align-items-center gap-3 py-1 border-bottom"><span class="text-muted flex-shrink-0">VLAN</span>'+(o.vlanId?'<span class="badge bg-secondary-subtle text-secondary-emphasis border">VLAN '+escapeHtml(String(o.vlanId))+'</span>':'<strong class="text-end">—</strong>')+'</div>'
                         +(offlineBadge?'<div class="d-flex justify-content-between align-items-center gap-3 py-1 border-bottom"><span class="text-muted flex-shrink-0">State</span><span>'+offlineBadge+'</span></div>':'')
                         +row(mt('olt_rx','RX Power'),o.rxPowerDbm!=null?o.rxPowerDbm+' dBm':null)
                         +row(mt('olt_tx','TX Power'),o.txPowerDbm!=null?o.txPowerDbm+' dBm':null)
                         +row(mt('olt_distance','Distance'),o.distanceM!=null?o.distanceM+' m':null)
                         +row(mt('olt_temperature','Temperature'),o.temperatureC!=null?o.temperatureC+' °C':null)
                         +row(mt('olt_voltage','Voltage'),o.voltageV!=null?o.voltageV+' V':null)
                         +row(mt('olt_bias','TX Bias'),o.biasMa!=null?o.biasMa+' mA':null);
                }catch(_){}
            };
            const write=async(path,body,opts)=>{
                const confirm=await oltConfirmModal(opts);
                if(confirm===null||confirm===false)return;
                const prevDisabled=actionBtns.map(b=>b.disabled);
                actionBtns.forEach(b=>{b.disabled=true;});
                status('<div class="alert alert-info py-2 px-3 mb-0 d-flex align-items-center gap-2"><span class="spinner-border spinner-border-sm flex-shrink-0"></span><span>Executing '+escapeHtml(opts.title||'action')+' on OLT…</span></div>');
                try{
                    const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...body,onuId,onuMac,confirm:opts.typedWord?confirm:undefined}),timeout:20000});
                    if(!d||d.success===false)throw new Error(d?.message||'OLT action failed.');
                    status('<div class="alert alert-success py-2 px-3 mb-0"><i class="bi bi-check-circle me-1"></i><strong>Success:</strong> '+escapeHtml(d.result?.message||mt('olt_action_done','Done.'))+'</div>');
                    void refreshDrawerDetail();
                    if(document.getElementById('ontTableBody'))void loadOltManagement('onts');
                }catch(error){
                    status('<div class="alert alert-danger py-2 px-3 mb-0"><i class="bi bi-exclamation-triangle me-1"></i><strong>Failed:</strong> '+escapeHtml(error.message||'OLT action failed.')+'</div>');
                }finally{
                    actionBtns.forEach((b,i)=>{b.disabled=prevDisabled[i];});
                }
            };
            document.getElementById('oltOnuDescSaveBtn')?.addEventListener('click',async()=>{
                const input=document.getElementById('oltOnuDescInput');
                const desc=input?input.value.trim():'';
                const prevDisabled=actionBtns.map(b=>b.disabled);
                actionBtns.forEach(b=>{b.disabled=true;});
                status('<div class="alert alert-info py-2 px-3 mb-0 d-flex align-items-center gap-2"><span class="spinner-border spinner-border-sm flex-shrink-0"></span><span>Updating ONU description on OLT…</span></div>');
                try{
                    const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/onu/description',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({onuId,onuMac,description:desc}),timeout:20000});
                    if(!d||d.success===false)throw new Error(d?.message||'Failed to update description.');
                    status('<div class="alert alert-success py-2 px-3 mb-0"><i class="bi bi-check-circle me-1"></i><strong>Success:</strong> '+escapeHtml(d.result?.message||'ONU description updated.')+'</div>');
                    void refreshDrawerDetail();
                    if(document.getElementById('ontTableBody'))void loadOltManagement('onts');
                }catch(error){
                    status('<div class="alert alert-danger py-2 px-3 mb-0"><i class="bi bi-exclamation-triangle me-1"></i><strong>Failed:</strong> '+escapeHtml(error.message||'Failed to update description.')+'</div>');
                }finally{
                    actionBtns.forEach((b,i)=>{b.disabled=prevDisabled[i];});
                }
            });
            const ponLabel=String(onuId||'').split(':')[0]||'PON';
            document.getElementById('oltOnuInstantRebootBtn')?.addEventListener('click',()=>void write('onu/reboot',{mode:'instant'},{title:mt('olt_instant_reboot','Instant Reboot ONU'),message:onuId+' ('+ponLabel+') — Immediately reboots this ONU via SSH CLI. The subscriber connection will drop for ~60 seconds.'}));
            document.getElementById('oltOnuRebootBtn')?.addEventListener('click',()=>void write('onu/reboot',{mode:'scheduled'},{title:mt('olt_schedule_reboot','Schedule ONU reboot'),message:onuId+' ('+ponLabel+') — '+mt('olt_reboot_onu_msg','Save a scheduled reboot for this ONU in Web UI?')}));
            document.getElementById('oltOnuResetBtn')?.addEventListener('click',()=>void write('onu/reset',{},{title:mt('olt_reset_onu','Reset ONU'),message:onuId+' ('+ponLabel+') — Resets authenticated ONU on the PON via SSH CLI. Traffic will interrupt briefly.',typedWord:'RESET'}));
            document.getElementById('oltOnuDeregisterBtn')?.addEventListener('click',()=>void write('onu/deregister',{},{title:mt('olt_deregister_onu','Deregister ONU'),message:onuId+' ('+ponLabel+') — Deregisters the ONU MPCP session from this PON port until it re-authenticates.',typedWord:'RESET'}));
            document.getElementById('oltOnuEnableBtn')?.addEventListener('click',()=>void write('onu/enabled',{enable:true},{title:mt('olt_enable_onu','Enable ONU'),message:onuId}));
            document.getElementById('oltOnuDisableBtn')?.addEventListener('click',()=>void write('onu/enabled',{enable:false},{title:mt('olt_disable_onu','Disable ONU'),message:onuId}));
            document.getElementById('oltOnuSetupPppoeBtn')?.addEventListener('click',()=>void oltSetupPppoeModal(deviceId,onuId,onuMac,customerUsername||'',status));
            document.getElementById('oltOnuVlanBtn')?.addEventListener('click',()=>void oltVlanModal(deviceId,onuId,onuMac,status));
            document.getElementById('oltOnuAccessBtn')?.addEventListener('click',()=>void oltAccessOnu(customerId,'access',status));
            document.getElementById('oltOnuTempLinkBtn')?.addEventListener('click',()=>void oltAccessOnu(customerId,'temp-link',status));
            try{
                const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/onu-detail?onuId='+encodeURIComponent(onuId),{timeout:20000});
                if(!d||d.success===false)throw new Error(d?.message||'OLT request failed.');
                const o=d.onu||{};
                if (!drawerEl.isConnected) return;
                const caps=d.capabilities||{};
                if (o.found !== false) {
                    if (caps.instant_reboot === true) {
                        drawerEl.querySelector('#oltOnuInstantRebootBtn').disabled=false;
                        const descBtn=drawerEl.querySelector('#oltOnuDescSaveBtn');
                        if(descBtn)descBtn.disabled=false;
                    }
                    if (caps.scheduled_reboot === true) drawerEl.querySelector('#oltOnuRebootBtn').disabled=false;
                    if (caps.reset_onu === true) drawerEl.querySelector('#oltOnuResetBtn').disabled=false;
                    if (caps.deregister_onu === true) drawerEl.querySelector('#oltOnuDeregisterBtn').disabled=false;
                    if (caps.enable_onu === true) drawerEl.querySelector('#oltOnuEnableBtn').disabled=false;
                    if (caps.disable_onu === true) drawerEl.querySelector('#oltOnuDisableBtn').disabled=false;
                }
                const descInput=drawerEl.querySelector('#oltOnuDescInput');
                if(descInput&&o.description!=null)descInput.value=String(o.description);
                const row=(label,value)=>'<div class="d-flex justify-content-between align-items-start gap-3 py-1 border-bottom"><span class="text-muted flex-shrink-0">'+escapeHtml(label)+'</span><strong class="text-end text-break" style="word-break:break-word;overflow-wrap:anywhere;min-width:0">'+escapeHtml(value==null||value===''?'—':String(value))+'</strong></div>';
                const offlineBadge=o.status&&String(o.status).toLowerCase()!=='online'?oltOfflineBadgeHtml(o.offlineReason||o.offline_reason,o.status):'';
                const body=document.getElementById('oltOnuDrawerBody');
                if(body)body.innerHTML=o.found===false
                    ?'<div class="alert alert-warning py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(mt('olt_onu_not_found','ONU not found in live OPM data.'))+'</div>'
                    :row('PON',o.ponPort)+row('MAC',o.onuMac)
                     +row('Description',o.description)
                     +'<div class="d-flex justify-content-between align-items-center gap-3 py-1 border-bottom"><span class="text-muted flex-shrink-0">VLAN</span>'+(o.vlanId?'<span class="badge bg-secondary-subtle text-secondary-emphasis border">VLAN '+escapeHtml(String(o.vlanId))+'</span>':'<strong class="text-end">—</strong>')+'</div>'
                     +(offlineBadge?'<div class="d-flex justify-content-between align-items-center gap-3 py-1 border-bottom"><span class="text-muted flex-shrink-0">State</span><span>'+offlineBadge+'</span></div>':'')
                     +row(mt('olt_rx','RX Power'),o.rxPowerDbm!=null?o.rxPowerDbm+' dBm':null)
                     +row(mt('olt_tx','TX Power'),o.txPowerDbm!=null?o.txPowerDbm+' dBm':null)
                     +row(mt('olt_distance','Distance'),o.distanceM!=null?o.distanceM+' m':null)
                     +row(mt('olt_temperature','Temperature'),o.temperatureC!=null?o.temperatureC+' °C':null)
                     +row(mt('olt_voltage','Voltage'),o.voltageV!=null?o.voltageV+' V':null)
                     +row(mt('olt_bias','TX Bias'),o.biasMa!=null?o.biasMa+' mA':null);
                void oltLoadSignalHistory(deviceId,onuId);
            }catch(error){
                const body=document.getElementById('oltOnuDrawerBody');
                if(body)body.innerHTML='<div class="alert alert-danger py-2 mb-0 text-break" style="word-break:break-word;overflow-wrap:anywhere">'+escapeHtml(error.message||'OLT request failed.')+'</div>';
                void oltLoadSignalHistory(deviceId,onuId);
            }
        }
        function oltOfflineBadgeHtml(offlineReason,status){
            const st=String(status||'unknown').toLowerCase();
            if(st==='online')return '<span class="badge text-bg-success">Online</span>';
            const r=String(offlineReason||'').toLowerCase();
            if(r==='dying_gasp'||st==='power_off')return '<span class="badge border" style="background:#fef3c7;color:#92400e;border-color:#fde68a!important">Power Off</span>';
            if(r==='los'||st==='los')return '<span class="badge text-bg-danger">LOS</span>';
            return '<span class="badge text-bg-secondary">Offline</span>';
        }
        function oltSignalHistorySvg(points){
            const valid=(Array.isArray(points)?points:[]).filter(p=>p&&p.rx_dbm!=null&&Number.isFinite(Number(p.rx_dbm)));
            if(valid.length<2)return '<div class="py-2 text-center" style="color:var(--faz-text-muted)">Collecting signal history — auto-syncs every 10 min</div>';
            const vals=valid.map(p=>Number(p.rx_dbm));
            let min=Math.min(...vals),max=Math.max(...vals);
            if(max-min<1){max+=0.5;min-=0.5;}
            const w=360,h=68,px=6,py=8;
            const pts=vals.map((v,i)=>{
                const x=px+(i/(vals.length-1))*(w-px*2);
                const y=py+(1-(v-min)/(max-min))*(h-py*2);
                return x.toFixed(1)+','+y.toFixed(1);
            }).join(' ');
            const last=pts.split(' ').pop().split(',');
            return '<svg viewBox="0 0 '+w+' '+h+'" width="100%" height="'+h+'" style="display:block;max-width:100%;overflow:hidden" aria-label="7-Day RX dBm Signal Chart">'
                +'<polyline fill="none" stroke="#16a34a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="'+pts+'"></polyline>'
                +'<circle cx="'+last[0]+'" cy="'+last[1]+'" r="3" fill="#15803d"></circle>'
                +'</svg>';
        }
        async function oltLoadSignalHistory(deviceId,onuId){
            const sumEl=document.getElementById('oltOnuSignalSummary');
            const wrapEl=document.getElementById('oltOnuSignalChartWrap');
            if(!sumEl||!wrapEl)return;
            try{
                const res=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/onu/signal-history?onu_id='+encodeURIComponent(onuId)+'&days=7',{timeout:10000});
                const s=res?.summary||{};
                const pts=Array.isArray(res?.points)?res.points:[];
                if(s.latest_rx!=null){
                    const d=s.trend_delta_dbm!=null?(s.trend_delta_dbm>=0?'+':'')+Number(s.trend_delta_dbm).toFixed(2)+' dB':'0.00 dB';
                    sumEl.textContent='Min '+Number(s.min_rx).toFixed(1)+' · Max '+Number(s.max_rx).toFixed(1)+' · Now '+Number(s.latest_rx).toFixed(1)+' ('+d+')';
                }else{
                    sumEl.textContent=pts.length+' sample'+(pts.length===1?'':'s');
                }
                wrapEl.innerHTML=oltSignalHistorySvg(pts);
            }catch(err){
                sumEl.textContent='Unavailable';
                wrapEl.innerHTML='<span style="color:var(--faz-text-muted)">'+escapeHtml(err?.message||'Unable to load history')+'</span>';
            }
        }
        async function oltOpenUnconfiguredModal(preselectedDeviceId){
            document.getElementById('oltUnconfiguredModal')?.remove();
            if(!oltInventoryCache.length){
                try{const st=await jsonFetch('/api/olt/status',{timeout:10000});oltInventoryCache=Array.isArray(st?.devices)?st.devices:[];}catch{}
            }
            const olts=oltInventoryCache;
            const activeId=preselectedDeviceId||olts[0]?.id||'';
            const wrap=document.createElement('div');
            wrap.innerHTML='<div class="modal fade" id="oltUnconfiguredModal" tabindex="-1"><div class="modal-dialog modal-lg modal-dialog-scrollable modal-dialog-centered"><div class="modal-content border-0 shadow" style="background:var(--faz-surface)">'
                +'<div class="modal-header border-bottom" style="background:var(--faz-surface)"><h5 class="modal-title fw-bold mb-0" style="color:var(--faz-text)">New / Unbound ONUs</h5><button type="button" class="btn-close" data-bs-dismiss="modal" aria-label="Close"></button></div>'
                +'<div class="modal-body" style="background:var(--faz-surface)">'
                +'<div class="d-flex flex-wrap gap-2 align-items-center justify-content-between mb-3">'
                +'<div class="d-flex align-items-center gap-2"><label class="small fw-semibold mb-0" for="oltUnconfSelect">OLT</label><select id="oltUnconfSelect" class="form-select form-select-sm" style="min-width:190px">'+(olts.length?olts.map(d=>'<option value="'+escapeHtml(d.id)+'"'+(String(d.id)===String(activeId)?' selected':'')+'>'+escapeHtml(d.name||('OLT #'+d.id))+'</option>').join(''):'<option value="">No OLTs</option>')+'</select></div>'
                +'<button type="button" class="btn btn-sm btn-outline-secondary" id="oltUnconfReloadBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh</button>'
                +'</div>'
                +'<div id="oltUnconfAlert" class="d-none alert py-2 small mb-3"></div>'
                +'<div id="oltUnconfBody"><div class="text-muted small"><span class="spinner-border spinner-border-sm me-2"></span>Scanning OLT…</div></div>'
                +'</div>'
                +'<div class="modal-footer border-top" style="background:var(--faz-surface)"><button type="button" class="btn btn-outline-secondary btn-sm" data-bs-dismiss="modal">Cancel</button></div>'
                +'</div></div></div>';
            document.body.appendChild(wrap.firstElementChild);
            const modalEl=document.getElementById('oltUnconfiguredModal');
            const modal=window.bootstrap?window.bootstrap.Modal.getOrCreateInstance(modalEl):null;
            modalEl?.addEventListener('hidden.bs.modal',()=>modalEl.remove(),{once:true});
            modal?.show();

            const setAlert=(ok,msg)=>{
                const box=document.getElementById('oltUnconfAlert');
                if(!box)return;
                if(!msg){box.className='d-none alert py-2 small mb-3';box.textContent='';return;}
                box.className='alert '+(ok?'alert-success':'alert-danger')+' py-2 small mb-3';
                box.textContent=(ok?'Success: ':'Failed: ')+msg;
            };
            const loadList=async()=>{
                const devId=document.getElementById('oltUnconfSelect')?.value||activeId;
                const body=document.getElementById('oltUnconfBody');
                if(!devId){if(body)body.innerHTML='<div class="text-muted small">No OLT selected.</div>';return;}
                if(body)body.innerHTML='<div class="text-muted small"><span class="spinner-border spinner-border-sm me-2"></span>Loading unconfigured &amp; unbound ONUs…</div>';
                try{
                    const res=await jsonFetch('/api/olt/'+encodeURIComponent(devId)+'/unconfigured-onus',{timeout:15000});
                    const unauth=Array.isArray(res?.unauth)?res.unauth:[];
                    const unbound=Array.isArray(res?.unbound)?res.unbound:[];
                    const items=[...unauth.map(u=>({...u,_kind:'unauth'})),...unbound.map(u=>({...u,_kind:'unbound'}))];
                    if(!items.length){
                        if(body)body.innerHTML='<div class="text-center py-4 small" style="color:var(--faz-text-muted)">No unconfigured or unbound ONUs found on this OLT.</div>';
                        return;
                    }
                    if(body)body.innerHTML='<div class="d-flex flex-column gap-2">'+items.map((item,idx)=>{
                        const onuId=item.onuId||item.onu_id||'';
                        const pon=item.ponPort||item.pon_port||'—';
                        const mac=item.onuMac||item.onu_mac||item.mac||'—';
                        const isUnauth=item._kind==='unauth';
                        return '<div class="border rounded-3 p-2.5" style="border-color:#e7e5e4!important;background:#fafaf9" data-unconf-row="'+idx+'">'
                            +'<div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">'
                            +'<div class="d-flex align-items-center gap-2 flex-wrap"><code class="fw-bold" style="color:var(--faz-text)">'+escapeHtml(onuId||mac)+'</code><span class="badge bg-light text-dark border">'+escapeHtml(pon)+'</span><span class="badge '+(isUnauth?'text-bg-warning':'text-bg-secondary')+'">'+(isUnauth?'Unauth':'Unbound')+'</span><span class="small font-monospace" style="color:var(--faz-text-muted)">'+escapeHtml(mac)+'</span></div>'
                            +'</div>'
                            +'<div class="row g-2 align-items-end">'
                            +'<div class="col-12 col-md-4"><label class="form-label small mb-1" style="color:#57534e">Customer (optional)</label><input type="text" class="form-control form-control-sm" placeholder="Customer ID or username" data-prov-cust="'+idx+'"></div>'
                            +'<div class="col-8 col-md-4"><label class="form-label small mb-1" style="color:#57534e">ONU Description (max 32)</label><input type="text" maxlength="32" class="form-control form-control-sm" placeholder="e.g. cust-01" data-prov-desc="'+idx+'"></div>'
                            +'<div class="col-4 col-md-2"><label class="form-label small mb-1" style="color:#57534e">VLAN ID</label><input type="number" min="1" max="4094" value="500" class="form-control form-control-sm" data-prov-vlan="'+idx+'"></div>'
                            +'<div class="col-12 col-md-2 d-grid"><button type="button" class="btn btn-sm text-white" style="background:#1c1917;border-color:#1c1917" data-prov-submit="'+idx+'" data-prov-onu-id="'+escapeHtml(onuId)+'" data-prov-pon="'+escapeHtml(pon==='—'?'':pon)+'" data-prov-mac="'+escapeHtml(mac==='—'?'':mac)+'" data-prov-unauth="'+(isUnauth?'1':'0')+'">Provision</button></div>'
                            +'</div></div>';
                    }).join('')+'</div>';

                    body?.querySelectorAll('[data-prov-submit]').forEach(btn=>{
                        btn.addEventListener('click',async()=>{
                            const idx=btn.dataset.provSubmit;
                            const custVal=body.querySelector('[data-prov-cust="'+idx+'"]')?.value.trim()||'';
                            const descVal=body.querySelector('[data-prov-desc="'+idx+'"]')?.value.trim()||'';
                            const vlanVal=Number(body.querySelector('[data-prov-vlan="'+idx+'"]')?.value||500);
                            const payload={
                                onu_id:btn.dataset.provOnuId||undefined,
                                pon_port:btn.dataset.provPon||undefined,
                                mac:btn.dataset.provMac||undefined,
                                authorize:btn.dataset.provUnauth==='1',
                                description:descVal||undefined,
                                vlan_id:Number.isFinite(vlanVal)?vlanVal:500
                            };
                            if(custVal){
                                if(/^\d+$/.test(custVal))payload.customer_id=Number(custVal);
                                else payload.customer_username=custVal;
                            }
                            const orig=btn.innerHTML;
                            btn.disabled=true;
                            btn.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>Working';
                            setAlert(true,'');
                            try{
                                const out=await jsonFetch('/api/olt/'+encodeURIComponent(devId)+'/onu/provision',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),timeout:35000});
                                setAlert(true,out?.message||'ONU provisioned.');
                                await loadList();
                            }catch(err){
                                setAlert(false,err?.message||'Provisioning failed.');
                                btn.disabled=false;
                                btn.innerHTML=orig;
                            }
                        });
                    });
                }catch(err){
                    if(body)body.innerHTML='<div class="alert alert-danger py-2 small mb-0">'+escapeHtml(err?.message||'Failed to load unconfigured ONUs.')+'</div>';
                }
            };
            document.getElementById('oltUnconfSelect')?.addEventListener('change',()=>void loadList());
            document.getElementById('oltUnconfReloadBtn')?.addEventListener('click',()=>void loadList());
            void loadList();
        }
        function oltRxBadgeHtml(rxPowerDbm,status){
            const info=(window.OltSignalHealth&&typeof window.OltSignalHealth.classifyOpticalSignal==='function')
                ?window.OltSignalHealth.classifyOpticalSignal(rxPowerDbm,status)
                :{label:'No OPM data',hint:'No optical power reading',badgeClass:'text-bg-secondary'};
            const rxNum=rxPowerDbm!==null&&rxPowerDbm!==undefined&&rxPowerDbm!==''?Number(rxPowerDbm):NaN;
            const text=Number.isFinite(rxNum)?(rxNum.toFixed(1)+' dBm · '+info.label):info.label;
            return '<span class="badge '+escapeHtml(info.badgeClass)+'" title="'+escapeHtml(info.hint||info.label)+'">'+escapeHtml(text)+'</span>';
        }
        function oltAutoMatchHtml(d){
            const macSn=onu=>[escapeHtml(onu.onuMac||'—'),onu.onuSerial?' / '+escapeHtml(onu.onuSerial):''].join('');
            const matched=Array.isArray(d.matched)?d.matched:[];
            const unmatched=Array.isArray(d.unmatchedOnus)?d.unmatchedOnus:[];
            const mismatched=Array.isArray(d.mismatched)?d.mismatched:[];
            const table=(head,rows,empty)=>'<div class="table-responsive"><table class="table table-sm align-middle mb-0"><thead><tr>'+head.map(h=>'<th>'+h+'</th>').join('')+'</tr></thead><tbody>'+(rows.length?rows.join(''):'<tr><td colspan="'+head.length+'" class="text-center text-muted py-3">'+empty+'</td></tr>')+'</tbody></table></div>';
            const matchedRows=matched.map(m=>{const o=m.onu||{},c=m.customer||{};return '<tr><td>'+escapeHtml(c.fullName||c.username||'—')+'<div class="small text-muted">'+escapeHtml(c.username||'')+'</div></td><td>'+escapeHtml(m.ponPort||o.ponPort||'—')+'</td><td>'+escapeHtml(m.onuId||o.onuId||'—')+'</td><td>'+macSn(o)+'</td><td>'+oltRxBadgeHtml(o.rxPowerDbm,o.status)+'</td><td class="text-break">'+escapeHtml(m.routerMac||'—')+'</td></tr>';});
            const unmatchedRows=unmatched.map((item,idx)=>{const o=item.onu||item;const key='u'+idx;const onuKey=o.id!=null?String(o.id):'';return '<tr><td>'+escapeHtml(o.ponPort||'—')+'</td><td>'+escapeHtml(o.onuId||'—')+'</td><td>'+macSn(o)+'</td><td>'+escapeHtml(o.status||'—')+'</td><td>'+oltRxBadgeHtml(o.rxPowerDbm,o.status)+'</td><td><button type="button" class="btn btn-sm btn-outline-primary" data-olt-bind-toggle="'+key+'">Bind</button></td></tr><tr id="oltBindPicker-'+key+'" class="d-none"><td colspan="6"><div class="d-flex gap-2 flex-wrap align-items-center"><input class="form-control form-control-sm" style="max-width:260px" placeholder="Customer username or ID" aria-label="Customer username or ID" data-olt-bind-input="'+key+'"><button type="button" class="btn btn-sm btn-success" data-olt-bind-confirm="'+key+'"'+(onuKey?' data-olt-onu-id="'+escapeHtml(onuKey)+'"':' data-olt-onu-mac="'+escapeHtml(o.onuMac||'')+'"')+'>Confirm bind</button><span class="small align-self-center" data-olt-bind-status="'+key+'"></span></div><div class="form-text">Binds this ONU to the customer. The customer must already exist.</div></td></tr>';});
            const mismatchedRows=mismatched.map(m=>{const o=m.onu||{},c=m.customer||{};return '<tr><td>'+escapeHtml(c.fullName||c.username||'—')+'<div class="small text-muted">'+escapeHtml(c.username||'')+'</div></td><td class="text-break">'+escapeHtml(m.savedRouterMac||'—')+'</td><td class="text-break">'+escapeHtml(m.observedRouterMac||'—')+'</td><td>'+escapeHtml(m.onuId||o.onuId||'—')+'</td><td><button type="button" class="btn btn-sm btn-outline-primary" data-olt-rebind data-olt-customer-id="'+escapeHtml(String(c.id||''))+'" data-olt-customer-name="'+escapeHtml(c.username||'')+'"'+(o.id!=null?' data-olt-onu-id="'+escapeHtml(String(o.id))+'"':' data-olt-onu-mac="'+escapeHtml(o.onuMac||'')+'"')+'>Bind</button></td></tr>';});
            return '<h6 class="fw-bold mt-1">Matched Customers</h6>'+table(['Customer','PON Port','ONU ID','ONU MAC / SN','RX dBm','Router MAC'],matchedRows,'No matched customers in this run.')
                +'<h6 class="fw-bold mt-4">Unmatched ONUs</h6>'+table(['PON Port','ONU ID','ONU MAC / SN','Status','RX dBm',''],unmatchedRows,'No unmatched ONUs.')
                +'<h6 class="fw-bold mt-4">Mismatched / Changed Router MACs</h6>'+table(['Customer','Saved Router MAC','Observed Router MAC','ONU ID',''],mismatchedRows,'No mismatched router MACs.');
        }
        async function oltRunAutoMatch(deviceId){
            const wrap=document.getElementById('oltAutoMatchWrap');
            const msg=document.getElementById('oltAutoMatchMessage');
            const body=document.getElementById('oltAutoMatchBody');
            const countsEl=document.getElementById('oltAutoMatchCounts');
            if(!wrap)return;
            wrap.classList.remove('d-none');
            if(countsEl)countsEl.textContent='';
            if(msg){msg.className='small text-muted';msg.textContent='Running auto-match…';}
            if(body)body.innerHTML='';
            try{wrap.scrollIntoView({behavior:'smooth',block:'start'});}catch(_){}
            try{
                const d=await jsonFetch('/api/olt/'+encodeURIComponent(deviceId)+'/auto-match',{timeout:30000});
                if(!d||d.success===false)throw new Error(d?.message||d?.error||'Auto-match failed.');
                const c=d.counts||{};
                if(countsEl)countsEl.textContent=Number(c.matched||0)+' matched · '+Number(c.unmatched||0)+' unmatched · '+Number(c.mismatched||0)+' mismatched'+(d.checkedAt?' · '+new Date(d.checkedAt).toLocaleString():'');
                if(msg){msg.className='small text-muted';msg.textContent='';}
                if(body)body.innerHTML=oltAutoMatchHtml(d);
            }catch(error){if(msg){msg.className='small text-danger';msg.textContent=error.message||'Auto-match failed.';}}
        }
        async function oltBindOnuRequest(body){
            const d=await jsonFetch('/api/olt/bind',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),timeout:15000});
            if(!d||d.success===false)throw new Error(d?.message||d?.error||'Bind failed.');
            return d;
        }
        async function oltManagementClick(event){
            const target=event.target&&event.target.closest?event.target:null;
            if(!target)return;
            const actionBtn=target.closest('[data-olt-action]');
            if(actionBtn){
                const id=actionBtn.dataset.oltId,action=actionBtn.dataset.oltAction;
                if(!id)return;
                if(action==='test')return void oltTestConnection(id,actionBtn);
                if(action==='sync')return void oltSyncOnus(id,actionBtn);
                if(action==='automatch')return void oltRunAutoMatch(id);
                if(action==='edit')return void oltEditDevice(id);
                if(action==='delete')return void oltDeleteDevice(id);
                if(action==='hub-system'){const dev=oltInventoryCache.find(d=>String(d.id)===String(id))||{id};return void oltOpenSystemInfoModal(dev);}
                if(action==='hub-alarms')return void oltHubLoad(id,'alarms');
                if(action==='hub-pon')return void oltHubLoad(id,'pon');
                if(action==='hub-save')return void oltHubWrite(id,'save-config',{},{title:mt('olt_save_config','Save Config'),message:mt('olt_save_config_msg','Save the running configuration on the OLT?'),button:actionBtn});
                if(action==='hub-reboot')return void oltHubWrite(id,'reboot',{},{title:mt('olt_reboot','Reboot OLT'),message:mt('olt_reboot_msg','All ONUs will disconnect until the OLT restarts.'),typedWord:'REBOOT',button:actionBtn});
                return;
            }
            const viewPonBtn=target.closest('[data-olt-view-pon]');
            if(viewPonBtn){
                window.__oltPresetFilter={oltId:String(viewPonBtn.dataset.oltId||''),ponPort:String(viewPonBtn.dataset.oltViewPon||'')};
                if(window.FazAdminRouter&&typeof window.FazAdminRouter.navigate==='function')window.FazAdminRouter.navigate('/admin/olt/onus');
                else void loadOltManagement('onts');
                return;
            }
            const detailBtn=target.closest('[data-olt-onu-detail]');
            if(detailBtn)return void oltOnuDrawer(detailBtn.dataset.oltId,detailBtn.dataset.oltOnuId,detailBtn.dataset.oltOnuMac,detailBtn.dataset.oltCustomer,detailBtn.dataset.oltCustomerId,detailBtn.dataset.oltCustomerUsername);
            const toggle=target.closest('[data-olt-bind-toggle]');
            if(toggle){const row=document.getElementById('oltBindPicker-'+toggle.dataset.oltBindToggle);if(row)row.classList.toggle('d-none');return;}
            const confirmBtn=target.closest('[data-olt-bind-confirm]');
            if(confirmBtn){
                const key=confirmBtn.dataset.oltBindConfirm;
                const input=document.querySelector('[data-olt-bind-input="'+key+'"]');
                const statusEl=document.querySelector('[data-olt-bind-status="'+key+'"]');
                const customerId=input?input.value.trim():'';
                if(!customerId){if(statusEl){statusEl.className='small text-danger align-self-center';statusEl.textContent='Enter a customer username or ID.';}return;}
                confirmBtn.disabled=true;
                if(statusEl){statusEl.className='small text-muted align-self-center';statusEl.textContent='Binding…';}
                try{
                    const body={customerId};
                    if(confirmBtn.dataset.oltOnuId)body.onuInventoryId=confirmBtn.dataset.oltOnuId;
                    else if(confirmBtn.dataset.oltOnuMac)body.onuMac=confirmBtn.dataset.oltOnuMac;
                    const d=await oltBindOnuRequest(body);
                    if(statusEl){statusEl.className='small text-success align-self-center';statusEl.textContent='Bound to '+(d.customer&&d.customer.username?d.customer.username:customerId)+'.';}
                }catch(error){if(statusEl){statusEl.className='small text-danger align-self-center';statusEl.textContent=error.message||'Bind failed.';}}
                finally{confirmBtn.disabled=false;}
                return;
            }
            const rebindBtn=target.closest('[data-olt-rebind]');
            if(rebindBtn){
                const customerId=rebindBtn.dataset.oltCustomerId;
                if(!customerId||!window.confirm('Re-bind this ONU to '+(rebindBtn.dataset.oltCustomerName||customerId)+'?'))return;
                rebindBtn.disabled=true;
                try{
                    const body={customerId};
                    if(rebindBtn.dataset.oltOnuId)body.onuInventoryId=rebindBtn.dataset.oltOnuId;
                    else if(rebindBtn.dataset.oltOnuMac)body.onuMac=rebindBtn.dataset.oltOnuMac;
                    await oltBindOnuRequest(body);
                    rebindBtn.textContent='Bound';
                }catch(error){alert(error.message||'Re-bind failed.');rebindBtn.disabled=false;}
                return;
            }
        }
        async function refreshOltLiveCounts(){
            const countEl=document.getElementById('oltLiveOnuCount'),subEl=document.getElementById('oltLiveOnuSub');
            try{
                const d=await jsonFetch('/api/olt/status',{timeout:8000});
                if(!d||d.success===false||!Array.isArray(d.devices))throw new Error('status unavailable');
                const total=d.devices.reduce((n,x)=>n+Number(x.onuTotal||0),0);
                const online=d.devices.reduce((n,x)=>n+Number(x.onuOnline||0),0);
                if(countEl)countEl.textContent=String(total);
                if(subEl)subEl.textContent=d.devices.length?online+' online · '+d.devices.length+' OLT'+(d.devices.length===1?'':'s'):'No OLT configured';
                // Populate per-OLT / per-PON-port summary badges on OLT Management cards.
                for(const dev of d.devices){
                    const ponHost=document.getElementById('oltPonSummary-'+dev.id);
                    if(!ponHost)continue;
                    const ports=Array.isArray(dev.ponSummary)?dev.ponSummary:[];
                    if(!ports.length){ponHost.innerHTML='<span class="text-muted small">No PON port readings yet</span>';continue;}
                    ponHost.innerHTML=ports.map(p=>{
                        const off=Number(p.offline||0)+Number(p.los||0);
                        return '<span class="badge text-bg-light border text-dark fw-normal">'
                            +'<strong>'+escapeHtml(p.ponPort)+'</strong>: '+Number(p.total||0)+' ONUs · '
                            +'<span class="text-success">'+Number(p.online||0)+' online</span>'
                            +(off?' · <span class="text-danger">'+off+' offline</span>':'')
                            +'</span>';
                    }).join(' ');
                }
            }catch(e){if(subEl)subEl.textContent='Live readings unavailable';}
        }

        // OLT inventory cache for Edit/Delete (the list is re-fetched on
        // every loadOltManagement call, so the cache is always fresh).
        let oltInventoryCache=[];
        let oltEditingId=null;
        let oltDirtyApi=null;
        function oltSetFormField(id,value){const el=document.getElementById(id);if(el)el.value=value==null?'':String(value);}
        function oltOpenDeviceModal(){
            const el=document.getElementById('oltCreateWrap');
            if(!el)return;
            if(window.bootstrap){
                window.bootstrap.Modal.getOrCreateInstance(el).show();
            }else{
                el.classList.remove('d-none');
            }
        }
        function oltCloseDeviceModal(){
            const el=document.getElementById('oltCreateWrap');
            if(!el)return;
            if(window.bootstrap){
                window.bootstrap.Modal.getInstance(el)?.hide();
            }else{
                el.classList.add('d-none');
            }
        }
        function oltResetForm(){
            oltEditingId=null;
            const title=document.getElementById('oltFormTitle');if(title)title.textContent='Add OLT';
            const submit=document.getElementById('oltFormSubmit');
            const form=document.getElementById('oltCreateForm');if(form)form.reset();
            oltSetFormField('oltRouterId','');
            oltSetFormField('oltPopId','');
            oltSetFormField('oltTechnology','epon');
            oltSetFormField('oltSnmpPort','161');
            oltSetFormField('oltSshPort','22');
            if(typeof window.__oltFilterPopOptions==='function')window.__oltFilterPopOptions('');
            const hint=document.getElementById('oltPasswordHint');if(hint)hint.textContent='Encrypted at rest.';
            const snmpHint=document.getElementById('oltSnmpCommunityHint');if(snmpHint)snmpHint.textContent='Encrypted at rest.';
            const msg=document.getElementById('oltFormMessage');if(msg){msg.className='small';msg.textContent='';}
            if(oltDirtyApi){oltDirtyApi.setMode('create','Save OLT');oltDirtyApi.refreshBaseline();}
            else if(submit)submit.textContent='Save OLT';
        }
        function oltEditDevice(id){
            const device=oltInventoryCache.find(d=>String(d.id)===String(id));
            if(!device){alert('OLT device not found.');return;}
            oltEditingId=device.id;
            const title=document.getElementById('oltFormTitle');if(title)title.textContent='Edit OLT';
            const submit=document.getElementById('oltFormSubmit');
            oltSetFormField('oltName',device.name);
            oltSetFormField('oltRouterId',device.routerId);
            if(typeof window.__oltFilterPopOptions==='function')window.__oltFilterPopOptions(device.routerId);
            oltSetFormField('oltPopId',device.popId||'');
            oltSetFormField('oltVendor',device.vendor||'VSOL');
            oltSetFormField('oltTechnology',(device.technology||'epon').toLowerCase());
            oltSetFormField('oltModel',device.model||'');
            oltSetFormField('oltManagementIp',device.managementIp);
            oltSetFormField('oltSnmpPort',device.snmpPort??device.managementPort??161);
            oltSetFormField('oltSshPort',device.oidOverrides?.sshPort??22);
            oltSetFormField('oltManagementUsername',device.managementUsername);
            oltSetFormField('oltWebuiUrl',device.oidOverrides?.webuiUrl||'');
            // Passwords & communities are never shown back: leaving them blank keeps the
            // stored (encrypted) value; entering a new one replaces it.
            oltSetFormField('oltManagementPassword','');
            oltSetFormField('oltSnmpCommunity','');
            oltSetFormField('oltSerialNumber',device.serialNumber);
            oltSetFormField('oltLocation',device.location);
            const hint=document.getElementById('oltPasswordHint');if(hint)hint.textContent='Leave blank to keep existing.';
            const snmpHint=document.getElementById('oltSnmpCommunityHint');if(snmpHint)snmpHint.textContent='Leave blank to keep existing.';
            const msg=document.getElementById('oltFormMessage');if(msg){msg.className='small';msg.textContent='';}
            if(oltDirtyApi){oltDirtyApi.setMode('edit','Save OLT');oltDirtyApi.refreshBaseline();}
            else if(submit)submit.textContent='Save OLT';
            oltOpenDeviceModal();
            setTimeout(()=>document.getElementById('oltName')?.focus(),150);
        }
        async function oltDeleteDevice(id){
            const btn=document.querySelector('[data-olt-action="delete"][data-olt-id="'+CSS.escape(String(id))+'"]');
            const device=oltInventoryCache.find(d=>String(d.id)===String(id));
            if(!device){alert('OLT device not found.');return;}
            if(!window.confirm('Delete OLT "'+(device.name||id)+'"? This removes the device and its saved ONU inventory.'))return;
            const run=async()=>{
                try{
                    window.assertJsonOk(await jsonFetch('/api/devices/'+encodeURIComponent(id),{method:'DELETE'}));
                    await loadOltManagement('dashboard');
                }catch(error){alert(error.message||'Unable to delete OLT device');}
            };
            if(btn&&window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Deleting…'});
            return run();
        }
        async function fetchAllOltInventories(){
            const status=await jsonFetch('/api/olt/status',{timeout:10000});
            const devices=(status&&Array.isArray(status.devices))?status.devices:[];
            const inventories=await Promise.all(devices.map(async dev=>{
                try{const inv=await jsonFetch('/api/olt/'+encodeURIComponent(dev.id)+'/inventory',{timeout:15000});return {device:inv?.device||dev,onus:Array.isArray(inv?.onus)?inv.onus:[],counts:inv?.counts||{}};}
                catch(_){return {device:dev,onus:[],counts:{}};}
            }));
            return {devices,inventories};
        }

        function oltCustomerProfileLink(customer, inlineUsername) {
            const url = customer360ProfileUrl(customer.id, customer.username);
            const name = escapeHtml(customer.fullName || customer.username || customer.id || 'Customer');
            if (!url) return name;
            const username = escapeHtml(customer.username || '');
            const link = '<a href="' + url + '" class="fw-semibold text-decoration-none">' + name;
            if (!username) return link + '</a>';
            return inlineUsername
                ? link + ' <span class="text-muted small font-monospace">(' + username + ')</span></a>'
                : link + '</a><div class="small text-muted font-monospace">' + username + '</div>';
        }

        async function renderOntInformationView(dynamic){
            const esc=escapeHtml;
            dynamic.innerHTML='<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Loading live ONU / ONT optical inventory…</div></section>';
            const [{devices,inventories}, zonesRes]=await Promise.all([
                fetchAllOltInventories(),
                jsonFetch('/api/zones').catch(()=>({zones:[]}))
            ]);
            const customerZones=Array.isArray(zonesRes?.zones)?zonesRes.zones:[];
            const allOnus=inventories.flatMap(inv=>inv.onus.map(o=>({...o,oltDeviceId:inv.device.id,oltDeviceName:inv.device.name})));
            const classify=(rx,st)=>(window.OltSignalHealth&&typeof window.OltSignalHealth.classifyOpticalSignal==='function')
                ?window.OltSignalHealth.classifyOpticalSignal(rx,st)
                :{tier:'unknown',label:'No OPM data',hint:'',badgeClass:'text-bg-secondary',textClass:'text-muted'};
            const total=allOnus.length;
            const online=allOnus.filter(o=>String(o.status||'').toLowerCase()==='online').length;
            const offline=allOnus.filter(o=>['offline','los','power_off'].includes(String(o.status||'').toLowerCase())).length;
            const goodCount=allOnus.filter(o=>classify(o.rxPowerDbm,o.status).tier==='good').length;
            const warnCount=allOnus.filter(o=>classify(o.rxPowerDbm,o.status).tier==='warning').length;
            const critCount=allOnus.filter(o=>{const t=classify(o.rxPowerDbm,o.status).tier;return t==='critical'||t==='overload';}).length;
            const ponPorts=[...new Set(allOnus.map(o=>o.ponPort).filter(Boolean))].sort((a,b)=>a.localeCompare(b,undefined,{numeric:true}));
            const vlanIds=[...new Set(allOnus.map(o=>o.vlanId).filter(v=>v!=null&&Number(v)>0).map(Number))].sort((a,b)=>a-b);

            dynamic.innerHTML=`<section class="admin-view p-3" id="ontInformationView">
              <div class="d-flex flex-wrap gap-2 align-items-center justify-content-between mb-3">
                <div class="text-muted small">Live ONU / ONT inventory and 3-tier optical signal monitor across all registered OLTs.</div>
                <div class="d-flex flex-wrap gap-2">
                  <button class="btn btn-sm text-white" style="background:#1c1917;border-color:#1c1917" id="ontUnconfiguredBtn"><i class="bi bi-plug me-1"></i>New / Unbound ONUs</button>
                  <button class="btn btn-outline-success btn-sm" id="ontRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh ONTs</button>
                  <button class="btn btn-outline-secondary btn-sm" id="ontGoOltBtn"><i class="bi bi-diagram-3 me-1"></i>OLT Management</button>
                </div>
              </div>
              <div class="row g-3 mb-3">
                <div class="col-6 col-xl-3"><div class="card bg-white border rounded-3 shadow-sm h-100"><div class="card-body py-2.5 px-3"><div class="small text-muted">Total ONUs</div><div class="fs-4 fw-bold text-dark">${total}</div></div></div></div>
                <div class="col-6 col-xl-3"><div class="card bg-white border rounded-3 shadow-sm h-100"><div class="card-body py-2.5 px-3"><div class="small text-muted">Online</div><div class="fs-4 fw-bold text-success">${online}</div></div></div></div>
                <div class="col-6 col-xl-3"><div class="card bg-white border rounded-3 shadow-sm h-100"><div class="card-body py-2.5 px-3"><div class="small text-muted">Weak / High Signal</div><div class="fs-4 fw-bold text-warning-emphasis">${warnCount+critCount}</div></div></div></div>
                <div class="col-6 col-xl-3"><div class="card bg-white border rounded-3 shadow-sm h-100"><div class="card-body py-2.5 px-3"><div class="small text-muted">Offline / LOS</div><div class="fs-4 fw-bold text-danger">${offline}</div></div></div></div>
              </div>
              <div class="d-flex flex-wrap gap-2 mb-3" id="ontTriageChips">
                <button type="button" class="btn btn-sm btn-dark rounded-pill px-3" data-ont-chip="all">All (${total})</button>
                <button type="button" class="btn btn-sm btn-outline-success rounded-pill px-3" data-ont-chip="online">Online (${online})</button>
                <button type="button" class="btn btn-sm btn-outline-warning rounded-pill px-3" data-ont-chip="low_rx">Low RX</button>
                <button type="button" class="btn btn-sm btn-outline-primary rounded-pill px-3" data-ont-chip="high_rx">High RX</button>
                <button type="button" class="btn btn-sm btn-outline-danger rounded-pill px-3" data-ont-chip="offline">Offline / LOS (${offline})</button>
                <button type="button" class="btn btn-sm btn-outline-secondary rounded-pill px-3" data-ont-chip="unbound">Unbound (${allOnus.filter(o=>!o.customer).length})</button>
              </div>
              <div class="card border-0 shadow-sm mb-3"><div class="card-body">
                <div class="row g-2 align-items-end">
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterOlt">OLT</label><select id="ontFilterOlt" class="form-select form-select-sm"><option value="">All OLTs</option>${devices.map(d=>'<option value="'+esc(d.id)+'">'+esc(d.name)+'</option>').join('')}</select></div>
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterPon">PON Port</label><select id="ontFilterPon" class="form-select form-select-sm"><option value="">All PON Ports</option>${ponPorts.map(p=>'<option value="'+esc(p)+'">'+esc(p)+'</option>').join('')}</select></div>
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterStatus">Status</label><select id="ontFilterStatus" class="form-select form-select-sm"><option value="">All</option><option value="online">Online</option><option value="offline">Offline / LOS</option></select></div>
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterHealth">Signal Health</label><select id="ontFilterHealth" class="form-select form-select-sm"><option value="">All</option><option value="good">Good</option><option value="warning">Warning</option><option value="critical">Critical / Loss</option><option value="overload">Overload</option><option value="unknown">No OPM data</option></select></div>
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterZone">Customer Zone</label><select id="ontFilterZone" class="form-select form-select-sm"><option value="">All Zones</option>${customerZones.map(z=>'<option value="'+esc(z.id)+'">'+esc(z.name)+'</option>').join('')}</select></div>
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterSubZone">Sub-Zone</label><select id="ontFilterSubZone" class="form-select form-select-sm"><option value="">All Sub-Zones</option></select></div>
                  <div class="col-6 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontFilterVlan">VLAN</label><select id="ontFilterVlan" class="form-select form-select-sm"><option value="">All VLANs</option>${vlanIds.map(v=>'<option value="'+esc(String(v))+'">VLAN '+esc(String(v))+'</option>').join('')}</select></div>
                  <div class="col-12 col-md-2"><label class="form-label small fw-semibold mb-1" for="ontSearch">Search</label><input id="ontSearch" type="search" class="form-control form-control-sm" placeholder="ONU ID, MAC, Desc, or Customer…"></div>
                </div>
              </div></div>
              <div class="card border-0 shadow-sm"><div class="card-body p-0">
                <div class="d-none d-md-block">
                  <table class="table table-sm table-hover align-middle mb-0 ont-desktop-table">
                    <thead class="table-light"><tr><th>ONU / PON</th><th>MAC / VLAN</th><th>Customer</th><th>Status</th><th>Optical (RX / TX)</th><th>Health / Seen</th><th></th></tr></thead>
                    <tbody id="ontTableBody"></tbody>
                  </table>
                </div>
                <div id="ontMobileCards" class="d-md-none d-flex flex-column gap-2 p-2"></div>
              </div></div>
            </section>`;

            const bucketMeta=(rx,st)=>{
                const key=(window.OltSignalHealth&&typeof window.OltSignalHealth.classifyRxBucket==='function')?window.OltSignalHealth.classifyRxBucket(rx,st):'unknown';
                const list=(window.OltSignalHealth&&Array.isArray(window.OltSignalHealth.RX_BUCKETS))?window.OltSignalHealth.RX_BUCKETS:[];
                const found=list.find(b=>b.key===key)||{key,label:key,color:'#78716c'};
                return {key,label:found.label,color:found.color};
            };
            const ageShort=iso=>{
                if(!iso)return '—';
                const d=new Date(iso);if(Number.isNaN(d.getTime()))return '—';
                const s=Math.max(0,Math.floor((Date.now()-d.getTime())/1000));
                if(s<60)return 'Just now';
                if(s<3600)return Math.floor(s/60)+'m ago';
                if(s<86400)return Math.floor(s/3600)+'h ago';
                return d.toLocaleDateString();
            };
            let activeChip='all';
            const preset=window.__oltPresetFilter||null;
            if(preset){
                window.__oltPresetFilter=null;
                const oltEl=document.getElementById('ontFilterOlt');
                const ponEl=document.getElementById('ontFilterPon');
                if(oltEl&&preset.oltId)oltEl.value=preset.oltId;
                if(ponEl&&preset.ponPort)ponEl.value=preset.ponPort;
            }
            const renderRows=()=>{
                const fOlt=document.getElementById('ontFilterOlt')?.value||'';
                const fPon=document.getElementById('ontFilterPon')?.value||'';
                const fStatus=document.getElementById('ontFilterStatus')?.value||'';
                const fHealth=document.getElementById('ontFilterHealth')?.value||'';
                const fZone=document.getElementById('ontFilterZone')?.value||'';
                const fSubZone=document.getElementById('ontFilterSubZone')?.value||'';
                const fVlan=document.getElementById('ontFilterVlan')?.value||'';
                const q=(document.getElementById('ontSearch')?.value||'').trim().toLowerCase();
                const filtered=allOnus.filter(o=>{
                    if(fOlt&&String(o.oltDeviceId)!==fOlt)return false;
                    if(fPon&&String(o.ponPort||'')!==fPon)return false;
                    if(fZone&&String(o.customer?.zoneId||'')!==fZone)return false;
                    if(fSubZone&&String(o.customer?.subZoneId||'')!==fSubZone)return false;
                    if(fVlan&&String(o.vlanId||'')!==fVlan)return false;
                    const st=String(o.status||'').toLowerCase();
                    if(fStatus==='online'&&st!=='online')return false;
                    if(fStatus==='offline'&&st==='online')return false;
                    const h=classify(o.rxPowerDbm,o.status);
                    if(fHealth&&h.tier!==fHealth)return false;
                    const b=bucketMeta(o.rxPowerDbm,o.status);
                    if(activeChip==='online'&&st!=='online')return false;
                    if(activeChip==='offline'&&st==='online')return false;
                    if(activeChip==='low_rx'&&b.key!=='low_rx')return false;
                    if(activeChip==='high_rx'&&b.key!=='high_rx')return false;
                    if(activeChip==='unbound'&&o.customer)return false;
                    if(q){
                        const hay=[o.onuId,o.onuMac,o.ponPort,o.oltDeviceName,o.description,o.vlanId?'vlan '+o.vlanId:'',o.customer?.fullName,o.customer?.username,o.customer?.id].filter(Boolean).join(' ').toLowerCase();
                        if(!hay.includes(q))return false;
                    }
                    return true;
                });
                const tbody=document.getElementById('ontTableBody');
                const mobileHost=document.getElementById('ontMobileCards');
                if(!tbody)return;
                if(!filtered.length){
                    tbody.innerHTML='<tr><td colspan="7" class="text-center text-muted py-4">No ONUs match the selected filters.</td></tr>';
                    if(mobileHost)mobileHost.innerHTML='<div class="text-center text-muted py-4">No ONUs match the selected filters.</div>';
                    return;
                }
                tbody.innerHTML=filtered.map((o,idx)=>{
                    const h=classify(o.rxPowerDbm,o.status);
                    const key='ont'+idx;
                    const st=String(o.status||'unknown').toLowerCase();
                    const stCls=st==='online'?'text-bg-success':(st==='los'||st==='offline'||st==='power_off')?'text-bg-danger':'text-bg-secondary';
                    const custHtml=o.customer
                        ?oltCustomerProfileLink(o.customer, false)
                        :'<button type="button" class="btn btn-sm btn-outline-primary py-0 px-2" data-olt-bind-toggle="'+key+'">Bind</button>';
                    const rxText=o.rxPowerDbm!=null?Number(o.rxPowerDbm).toFixed(1)+' dBm':'—';
                    const txText=o.txPowerDbm!=null?Number(o.txPowerDbm).toFixed(1)+' dBm':'—';
                    const seen=o.observedAt?new Date(o.observedAt).toLocaleString():'—';
                    const bm=bucketMeta(o.rxPowerDbm,o.status);
                    const rxPill='<span class="badge rounded-pill border text-dark bg-white"><span class="rounded-circle d-inline-block me-1" style="width:7px;height:7px;background:'+bm.color+'"></span>'+esc(rxText)+'</span>';
                    const vlanBadge=o.vlanId?'<span class="badge bg-secondary-subtle text-secondary-emphasis border ms-1">VLAN '+esc(String(o.vlanId))+'</span>':'';
                    const descLine=o.description?'<div class="small text-muted text-truncate" style="max-width:200px" title="'+esc(o.description)+'">'+esc(o.description)+'</div>':'';
                    return '<tr>'
                        +'<td class="ont-wrap-cell"><span class="font-monospace fw-semibold">'+esc(o.onuId||'—')+'</span><div class="small text-muted">'+esc([o.ponPort,o.oltDeviceName].filter(Boolean).join(' · '))+'</div>'+descLine+'</td>'
                        +'<td class="font-monospace small">'+esc(o.onuMac||'—')+(vlanBadge?'<div class="mt-0.5">'+vlanBadge+'</div>':'<div class="small text-muted">—</div>')+'</td>'
                        +'<td class="ont-wrap-cell">'+custHtml+'</td>'
                        +'<td>'+oltOfflineBadgeHtml(o.offlineReason||o.offline_reason,o.status)+'</td>'
                        +'<td>'+rxPill+'<div class="small text-muted mt-0.5">TX: '+esc(txText)+'</div></td>'
                        +'<td><span class="badge '+esc(h.badgeClass)+'" title="'+esc(h.hint||h.label)+'">'+esc(h.label)+'</span><div class="small text-muted mt-0.5" title="'+esc(o.observedAt?new Date(o.observedAt).toLocaleString():'')+'">'+esc(ageShort(o.observedAt))+'</div></td>'
                        +'<td class="text-end"><button type="button" class="btn btn-sm btn-outline-primary py-0 px-2" data-olt-onu-detail data-olt-id="'+esc(String(o.oltDeviceId||''))+'" data-olt-onu-id="'+esc(o.onuId||'')+'" data-olt-onu-mac="'+esc(o.onuMac||'')+'" data-olt-customer="'+esc(o.customer?(o.customer.fullName||o.customer.username||''):'')+'" data-olt-customer-id="'+esc(o.customer?String(o.customer.id||''):'')+'" data-olt-customer-username="'+esc(o.customer?(o.customer.username||''):'')+'">'+esc(mt('olt_details','Details'))+'</button></td>'
                        +'</tr>'
                        +(o.customer?'':'<tr id="oltBindPicker-'+key+'" class="d-none table-light"><td colspan="10"><div class="d-flex gap-2 flex-wrap align-items-center"><input class="form-control form-control-sm" style="max-width:260px" placeholder="Customer username or ID" data-olt-bind-input="'+key+'"><button type="button" class="btn btn-sm btn-success" data-olt-bind-confirm="'+key+'" data-olt-onu-id="'+esc(String(o.id||''))+'" data-olt-onu-mac="'+esc(o.onuMac||'')+'">Confirm bind</button><span class="small align-self-center" data-olt-bind-status="'+key+'"></span></div></td></tr>');
                }).join('');
                if(mobileHost){
                    mobileHost.innerHTML=filtered.map((o)=>{
                        const h=classify(o.rxPowerDbm,o.status);
                        const st=String(o.status||'unknown').toLowerCase();
                        const dotCls=st==='online'?'#10b981':(st==='los'||st==='offline'||st==='power_off')?'#ef4444':'#78716c';
                        const rxText=o.rxPowerDbm!=null?Number(o.rxPowerDbm).toFixed(1)+' dBm':'—';
                        const txText=o.txPowerDbm!=null?Number(o.txPowerDbm).toFixed(1)+' dBm':'—';
                        const custLine=o.customer?oltCustomerProfileLink(o.customer,true):'<span class="text-muted small">Unbound ONU</span>';
                        return '<div class="ont-mobile-card p-2.5">'
                            +'<div class="d-flex align-items-center justify-content-between gap-2 mb-1">'
                            +'<div class="d-flex align-items-center gap-1.5 min-w-0 flex-wrap"><span class="rounded-circle flex-shrink-0" style="width:8px;height:8px;background:'+dotCls+'"></span><code class="fw-bold text-dark">'+esc(o.onuId||'—')+'</code><span class="badge bg-light text-dark border">'+esc(o.ponPort||'—')+'</span>'+(o.vlanId?'<span class="badge bg-secondary-subtle text-secondary-emphasis border">VLAN '+esc(String(o.vlanId))+'</span>':'')+oltOfflineBadgeHtml(o.offlineReason||o.offline_reason,o.status)+'</div>'
                            +'<span class="small text-muted flex-shrink-0">'+esc(ageShort(o.observedAt))+'</span>'
                            +'</div>'
                            +(o.description?'<div class="small fw-semibold mb-1 text-break">'+esc(o.description)+'</div>':'')
                            +'<div class="small mb-1 text-break">'+custLine+'</div>'
                            +'<div class="small font-monospace text-muted mb-2">'+esc(o.onuMac||'—')+'</div>'
                            +'<div class="d-flex align-items-center justify-content-between gap-2 flex-wrap">'
                            +'<div class="d-flex align-items-center gap-1.5 flex-wrap"><span class="badge '+esc(h.badgeClass)+'">'+esc(rxText)+' · '+esc(h.label)+'</span><span class="small text-muted">TX '+esc(txText)+'</span></div>'
                            +'<button type="button" class="btn btn-sm btn-outline-primary py-0 px-2" data-olt-onu-detail data-olt-id="'+esc(String(o.oltDeviceId||''))+'" data-olt-onu-id="'+esc(o.onuId||'')+'" data-olt-onu-mac="'+esc(o.onuMac||'')+'" data-olt-customer="'+esc(o.customer?(o.customer.fullName||o.customer.username||''):'')+'" data-olt-customer-id="'+esc(o.customer?String(o.customer.id||''):'')+'" data-olt-customer-username="'+esc(o.customer?(o.customer.username||''):'')+'">'+esc(mt('olt_details','Details'))+' ›</button>'
                            +'</div></div>';
                    }).join('');
                }
            };

            document.getElementById('ontTriageChips')?.addEventListener('click',ev=>{
                const chip=ev.target.closest('[data-ont-chip]');
                if(!chip)return;
                activeChip=chip.dataset.ontChip||'all';
                document.querySelectorAll('#ontTriageChips [data-ont-chip]').forEach(btn=>{
                    const on=btn===chip;
                    btn.classList.toggle('btn-dark',on);
                    btn.classList.toggle('text-white',on);
                });
                renderRows();
            });
            const syncOntSubZoneFilter=()=>{
                const zId=document.getElementById('ontFilterZone')?.value||'';
                const szSel=document.getElementById('ontFilterSubZone');
                if(!szSel)return;
                const z=customerZones.find(x=>String(x.id)===String(zId));
                const list=(z&&Array.isArray(z.sub_zones)?z.sub_zones:[]).filter(s=>s.is_active!==false);
                szSel.innerHTML='<option value="">All Sub-Zones</option>'+list.map(s=>'<option value="'+esc(s.id)+'">'+esc(s.name)+'</option>').join('');
            };
            document.getElementById('ontFilterZone')?.addEventListener('change',()=>{syncOntSubZoneFilter();renderRows();});
            ['ontFilterOlt','ontFilterPon','ontFilterStatus','ontFilterHealth','ontFilterSubZone','ontFilterVlan'].forEach(id=>document.getElementById(id)?.addEventListener('change',renderRows));
            document.getElementById('ontSearch')?.addEventListener('input',renderRows);
            document.getElementById('ontUnconfiguredBtn')?.addEventListener('click',()=>void oltOpenUnconfiguredModal(document.getElementById('ontFilterOlt')?.value||null));
            document.getElementById('ontRefreshBtn')?.addEventListener('click',()=>void loadOltManagement('onts'));
            document.getElementById('ontGoOltBtn')?.addEventListener('click',()=>void loadOltManagement('dashboard'));
            if(!dynamic.dataset.oltBound){dynamic.dataset.oltBound='1';dynamic.addEventListener('click',oltManagementClick);}
            renderRows();
        }

        async function renderFiberTopologyView(dynamic){
            const esc=escapeHtml;
            dynamic.innerHTML='<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Building live optical PON distribution tree…</div></section>';
            const {inventories}=await fetchAllOltInventories();
            const classify=(rx,st)=>(window.OltSignalHealth&&typeof window.OltSignalHealth.classifyOpticalSignal==='function')
                ?window.OltSignalHealth.classifyOpticalSignal(rx,st)
                :{tier:'unknown',label:'No OPM data',hint:'',badgeClass:'text-bg-secondary',textClass:'text-muted'};
            const dotColor=tier=>tier==='good'?'#198754':tier==='warning'?'#f59e0b':(tier==='critical'||tier==='overload')?'#dc3545':'#6c757d';
            const worstRxOf=list=>{
                const nums=list.map(o=>o.rxPowerDbm).filter(v=>v!==null&&v!==undefined&&Number.isFinite(Number(v))).map(Number);
                return nums.length?Math.min(...nums):null;
            };
            const renderOnuLeaf=o=>{
                const h=classify(o.rxPowerDbm,o.status);
                const rxText=o.rxPowerDbm!=null?Number(o.rxPowerDbm).toFixed(1)+' dBm':'No OPM';
                const cust=o.customer
                    ?oltCustomerProfileLink(o.customer, true)
                    :'<span class="text-muted small">Unbound ONU</span>';
                return '<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 py-2 px-3 border-bottom bg-white">'
                    +'<div class="d-flex align-items-center gap-2 flex-wrap">'
                    +'<span style="width:10px;height:10px;border-radius:50%;display:inline-block;background:'+dotColor(h.tier)+'" title="'+esc(h.label)+'"></span>'
                    +'<code class="fw-bold">'+esc(o.onuId||'—')+'</code>'
                    +'<span class="small text-muted font-monospace">'+esc(o.onuMac||'—')+'</span>'
                    +'<span class="text-muted">→</span>'
                    +cust
                    +'</div>'
                    +'<div class="d-flex align-items-center gap-2">'
                    +'<span class="badge '+esc(h.badgeClass)+'" title="'+esc(h.hint||h.label)+'">'+esc(rxText)+' · '+esc(h.label)+'</span>'
                    +'<button type="button" class="btn btn-sm btn-outline-secondary py-0 px-2" data-topology-splitter-id="'+esc(String(o.id||''))+'" data-topology-splitter-current="'+esc(o.splitterLabel||'')+'" title="Assign or edit Splitter / TJ Box label"><i class="bi bi-box-seam me-1"></i>'+(o.splitterLabel?esc(o.splitterLabel):'Set Splitter')+'</button>'
                    +'</div></div>';
            };

            const treeHtml=inventories.length?inventories.map(inv=>{
                const dev=inv.device,onus=inv.onus;
                const byPon=new Map();
                for(const o of onus){
                    const p=o.ponPort||'Unassigned PON';
                    const list=byPon.get(p)||[];list.push(o);byPon.set(p,list);
                }
                const ponBlocks=[...byPon.entries()].sort((a,b)=>a[0].localeCompare(b[0],undefined,{numeric:true})).map(([ponPort,ponOnus])=>{
                    const online=ponOnus.filter(o=>String(o.status||'').toLowerCase()==='online').length;
                    const offline=ponOnus.length-online;
                    const worst=worstRxOf(ponOnus);
                    const worstH=classify(worst,online===0&&ponOnus.length>0?'offline':'online');
                    const bySplitter=new Map();
                    const direct=[];
                    for(const o of ponOnus){
                        const sp=String(o.splitterLabel||'').trim();
                        if(sp){const arr=bySplitter.get(sp)||[];arr.push(o);bySplitter.set(sp,arr);}
                        else direct.push(o);
                    }
                    const splitterBlocks=[...bySplitter.entries()].sort((a,b)=>a[0].localeCompare(b[0],undefined,{numeric:true})).map(([spName,spOnus])=>{
                        const spWorst=worstRxOf(spOnus);
                        const spOnline=spOnus.filter(o=>String(o.status||'').toLowerCase()==='online').length;
                        const spOffline=spOnus.length-spOnline;
                        const spH=classify(spWorst,spOnline===0&&spOnus.length>0?'offline':'online');
                        const branchBorder=(spOffline>0||(spWorst!=null&&spWorst<-24))?'border-danger border-start border-4':(spWorst!=null&&spWorst<-19)?'border-warning border-start border-4':'';
                        return '<details open class="border rounded-3 ms-3 my-2 overflow-hidden '+branchBorder+'">'
                            +'<summary class="px-3 py-2 bg-light d-flex flex-wrap align-items-center justify-content-between gap-2" style="cursor:pointer">'
                            +'<span><i class="bi bi-box-seam text-success me-2"></i><strong>'+esc(spName)+'</strong> <span class="badge text-bg-light border ms-1">'+spOnus.length+' ONUs</span> <span class="badge bg-success-subtle text-success ms-1">'+spOnline+' online</span>'+(spOffline?' <span class="badge bg-danger-subtle text-danger ms-1">'+spOffline+' offline</span>':'')+'</span>'
                            +(spWorst!=null?'<span class="badge '+esc(spH.badgeClass)+'">Worst RX: '+spWorst.toFixed(1)+' dBm</span>':'')
                            +'</summary>'
                            +'<div>'+spOnus.map(renderOnuLeaf).join('')+'</div>'
                            +'</details>';
                    }).join('');
                    const directBlock=direct.length?'<div class="ms-3 my-2 border rounded-3 overflow-hidden">'+direct.map(renderOnuLeaf).join('')+'</div>':'';
                    const ponBorder=(worst!=null&&worst<-24)||offline>0?'border-danger':(worst!=null&&worst<-19)?'border-warning':'border-success';
                    return '<details open class="border rounded-3 mb-3 overflow-hidden bg-white shadow-sm">'
                        +'<summary class="px-3 py-2.5 bg-light border-bottom border-start border-4 '+ponBorder+' d-flex flex-wrap align-items-center justify-content-between gap-2" style="cursor:pointer">'
                        +'<span><i class="bi bi-diagram-2-fill text-primary me-2"></i><strong class="font-monospace text-dark">'+esc(ponPort)+'</strong></span>'
                        +'<span class="d-flex flex-wrap gap-2 align-items-center">'
                        +'<span class="badge bg-light text-dark border">'+ponOnus.length+' ONUs</span>'
                        +'<span class="badge bg-success-subtle text-success border border-success-subtle">'+online+' online</span>'
                        +(offline?'<span class="badge bg-danger-subtle text-danger border border-danger-subtle">'+offline+' offline</span>':'')
                        +(worst!=null?'<span class="badge '+esc(worstH.badgeClass)+'">Worst RX: '+worst.toFixed(1)+' dBm</span>':'')
                        +'</span></summary>'
                        +'<div class="p-2 bg-white">'+splitterBlocks+directBlock+'</div>'
                        +'</details>';
                }).join('');

                return '<div class="card border-0 shadow-sm mb-4"><div class="card-header bg-white d-flex flex-wrap align-items-center justify-content-between gap-2 py-3">'
                    +'<div><i class="bi bi-hdd-network text-success me-2"></i><strong>'+esc(dev.name||'OLT')+'</strong> <code class="ms-2">'+esc(dev.managementIp||'')+'</code></div>'
                    +'<div class="small text-muted">'+onus.length+' ONUs across '+byPon.size+' PON port'+(byPon.size===1?'':'s')+'</div>'
                    +'</div><div class="card-body">'+(ponBlocks||'<div class="text-muted text-center py-4">No ONU telemetry collected for this OLT yet.</div>')+'</div></div>';
            }).join(''):'<div class="card border-0 shadow-sm"><div class="card-body text-center text-muted py-5">No registered OLTs found.</div></div>';

            dynamic.innerHTML=`<section class="admin-view p-3" id="fiberTopologyView">
              <div class="d-flex flex-wrap gap-2 align-items-center justify-content-between mb-3">
                <div class="text-muted small">Live optical PON distribution tree (OLT → PON Port → Splitter / TJ Box → ONU → Customer) with port health rollups.</div>
                <div class="d-flex flex-wrap gap-2">
                  <button class="btn btn-outline-success btn-sm" id="topoRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>Refresh Tree</button>
                  <button class="btn btn-outline-secondary btn-sm" id="topoGoOntBtn"><i class="bi bi-hdd-stack me-1"></i>ONU / ONT List</button>
                </div>
              </div>
              <div id="topoOutageBannerHost" class="mb-3"></div>
              ${treeHtml}
            </section>`;

            void loadOltOutageBanner('topoOutageBannerHost');
            document.getElementById('topoRefreshBtn')?.addEventListener('click',()=>void loadOltManagement('topology'));
            document.getElementById('topoGoOntBtn')?.addEventListener('click',()=>void loadOltManagement('onts'));
            dynamic.querySelectorAll('[data-topology-splitter-id]').forEach(btn=>{
                btn.addEventListener('click',async()=>{
                    const onuId=btn.dataset.topologySplitterId;
                    const current=btn.dataset.topologySplitterCurrent||'';
                    const next=window.prompt('Enter Splitter / TJ Box label (e.g. TJ-01 (1:8)). Leave blank to unassign:',current);
                    if(next===null)return;
                    btn.disabled=true;
                    try{
                        const r=await jsonFetch('/api/olt/inventory/'+encodeURIComponent(onuId)+'/splitter',{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({splitterLabel:next.trim()})});
                        if(!r||r.success===false)throw new Error(r?.message||'Failed to save splitter label.');
                        await loadOltManagement('topology');
                    }catch(err){alert(err.message||'Could not update splitter label.');btn.disabled=false;}
                });
            });
        }

        async function loadOltOutageBanner(hostId){
            const host=document.getElementById(hostId);
            if(!host)return;
            try{
                const res=await jsonFetch('/api/olt/outages?limit=8');
                if(!res||res.success===false)return;
                const active=Array.isArray(res.active)?res.active:[];
                const recent=Array.isArray(res.recent)?res.recent:[];
                const esc=escapeHtml;
                const fmt=v=>v?new Date(v).toLocaleString():'—';
                if(!active.length && !recent.length){
                    host.innerHTML=`<div class="alert alert-success py-2 px-3 d-flex align-items-center justify-content-between flex-wrap gap-2 mb-0 small"><div><i class="bi bi-shield-check me-2"></i><strong>Fiber Outage Monitor Active:</strong> All PON ports &amp; splitters are healthy (threshold ≥ ${esc(res.config?.minOfflineCount||3)} offline ONUs).</div><span class="badge text-bg-success">0 Active Outages</span></div>`;
                    return;
                }
                const activeHtml=active.map(ev=>`<div class="d-flex flex-wrap align-items-center justify-content-between gap-2 p-2 rounded border border-danger-subtle bg-danger-subtle text-danger-emphasis mb-2">
                  <div>
                    <span class="badge text-bg-danger me-1">${ev.scope_type==='splitter'?'SPLITTER':'PON'} OUTAGE</span>
                    <strong>${esc(ev.olt_name||'OLT')}</strong> · <code>${esc(ev.scope_key)}</code> —
                    <strong>${esc(ev.offline_count)} / ${esc(ev.total_count)}</strong> ONUs offline
                    ${ev.affected_customers_summary?`<div class="small mt-1">Affected: ${esc(ev.affected_customers_summary)}</div>`:''}
                    <div class="small text-muted">Started: ${esc(fmt(ev.created_at))}${ev.last_alerted_at?' · Last alert: '+esc(fmt(ev.last_alerted_at)):''}</div>
                  </div>
                  <button type="button" class="btn btn-sm btn-outline-danger" data-olt-resolve-outage="${esc(ev.id)}"><i class="bi bi-check2-circle me-1"></i>Acknowledge / Resolve</button>
                </div>`).join('');
                const recentHtml=recent.length?`<details class="small mt-2"><summary class="text-muted" style="cursor:pointer">Recent resolved outages (${recent.length})</summary><div class="mt-2 d-flex flex-column gap-1">${recent.map(ev=>`<div class="d-flex flex-wrap justify-content-between gap-2 px-2 py-1 rounded bg-light border"><span><span class="badge text-bg-success me-1">Resolved</span><strong>${esc(ev.olt_name||'OLT')}</strong> · <code>${esc(ev.scope_key)}</code> (${esc(ev.scope_type)})</span><span class="text-muted">Resolved ${esc(fmt(ev.resolved_at||ev.updated_at))}</span></div>`).join('')}</div></details>`:'';
                host.innerHTML=`<div class="card border ${active.length?'border-danger':'border-success-subtle'} shadow-sm"><div class="card-body py-2 px-3">
                  <div class="d-flex align-items-center justify-content-between gap-2 mb-2">
                    <div class="fw-bold small ${active.length?'text-danger':'text-success'}"><i class="bi ${active.length?'bi-exclamation-octagon-fill':'bi-shield-check'} me-1"></i>${active.length?`Active Fiber Outages (${active.length})`:'No Active Fiber Outages'}</div>
                    <span class="small text-muted">Auto-alert threshold: ≥ ${esc(res.config?.minOfflineCount||3)} offline ONUs</span>
                  </div>
                  ${activeHtml}${recentHtml}
                </div></div>`;
                host.querySelectorAll('[data-olt-resolve-outage]').forEach(btn=>{
                    btn.addEventListener('click',async()=>{
                        const id=btn.dataset.oltResolveOutage;
                        btn.disabled=true;
                        try{
                            const r=await jsonFetch('/api/olt/outages/'+encodeURIComponent(id)+'/resolve',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
                            if(!r||r.success===false)throw new Error(r?.message||'Could not resolve outage.');
                            await loadOltOutageBanner(hostId);
                        }catch(err){alert(err.message||'Resolve failed');btn.disabled=false;}
                    });
                });
            }catch(_){}
        }
        window.loadOltDevicesList = loadOltDevicesList;
        async function loadOltDevicesList(){
            purgeStuckBackdrops();
            setPageTitleSafe(mt('olt_devices','OLT Devices'));
            if(typeof restoreActiveSidebarMenu==='function')restoreActiveSidebarMenu();
            hideAdminViews();
            removeHotspotView();
            const dynamic=document.getElementById('dynamicPageContent');
            if(!dynamic)return;
            dynamic.style.display='block';
            const esc=escapeHtml;
            dynamic.innerHTML='<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>Loading OLT devices…</div></section>';
            try{
                const [ovRes, devRes, rRes, pRes]=await Promise.all([
                    jsonFetch('/api/olt/overview'),
                    jsonFetch('/api/devices?type=olt'),
                    jsonFetch('/api/mikrotik/devices').catch(()=>({devices:[]})),
                    jsonFetch('/api/pops').catch(()=>({pops:[]}))
                ]);
                const rawOlts=Array.isArray(devRes?.devices)?devRes.devices:[];
                oltInventoryCache=rawOlts;
                const ovById=new Map((Array.isArray(ovRes?.devices)?ovRes.devices:[]).map(d=>[String(d.id),d]));
                const routers=Array.isArray(rRes?.devices)?rRes.devices:[];
                const pops=Array.isArray(pRes?.pops)?pRes.pops:[];
                dynamic.innerHTML=`<section class="admin-view p-3" id="oltDevicesListView">
                  <div class="d-flex flex-wrap gap-2 align-items-center mb-3">
                    <div class="me-auto"><div class="small text-primary fw-bold">${esc(mt('device_list','Device List'))}</div><h3 class="mb-0">${esc(mt('olt_devices','OLT Devices'))}</h3></div>
                    <a href="/admin/olt/dashboard" class="btn btn-outline-primary btn-sm"><i class="bi bi-grid-1x2 me-1"></i>${esc(mt('olt_dashboard','OLT Dashboard'))}</a>
                    <button type="button" class="btn btn-primary btn-sm" id="oltDevicesAddBtn"><i class="bi bi-plus-lg me-1"></i>Add OLT</button>
                  </div>
                  <div class="row g-3">${rawOlts.length?rawOlts.map(d=>{
                    const ov=ovById.get(String(d.id))||{};
                    const rName=ov.router_name||'Unassigned';
                    const pName=ov.pop_name||'';
                    return `<div class="col-12 col-md-6 col-xl-4"><div class="card bg-white border rounded-3 shadow-sm h-100"><div class="card-body">
                      <div class="d-flex align-items-start justify-content-between gap-2 mb-2">
                        <div><div class="fw-bold text-dark">${esc(d.name||'Unnamed OLT')}</div><div class="small text-muted font-monospace">${esc(d.managementIp||'IP not set')}${d.managementPort?':'+esc(d.managementPort):''}</div></div>
                        <span class="badge text-bg-light border">${esc(d.vendor||'OLT')}</span>
                      </div>
                      <div class="d-flex flex-wrap gap-1.5 mb-3">
                        <span class="badge bg-primary-subtle text-primary border border-primary-subtle"><i class="bi bi-router me-1"></i>${esc(rName)}</span>
                        ${pName?`<span class="badge bg-light text-dark border"><i class="bi bi-geo-alt me-1"></i>POP · ${esc(pName)}</span>`:''}
                        <span class="badge bg-light text-secondary border">${Number(ov.total_onus||0)} ONUs</span>
                      </div>
                      <div class="d-flex gap-2">
                        <button type="button" class="btn btn-sm btn-outline-secondary" data-olt-action="edit" data-olt-id="${esc(d.id)}"><i class="bi bi-pencil me-1"></i>Edit</button>
                        <button type="button" class="btn btn-sm btn-outline-danger" data-olt-action="delete" data-olt-id="${esc(d.id)}"><i class="bi bi-trash me-1"></i>Delete</button>
                      </div>
                    </div></div></div>`;
                  }).join(''):'<div class="col-12"><div class="card bg-white border rounded-3 shadow-sm"><div class="card-body text-center text-muted py-5">No OLT devices registered yet.</div></div></div>'}</div>
                  ${oltDrawerHtml({routers,pops})}
                </section>`;
                mountOltDrawer();
                document.getElementById('oltDevicesAddBtn')?.addEventListener('click',()=>{oltResetForm();oltOpenDeviceModal();setTimeout(()=>document.getElementById('oltName')?.focus(),150);});
                if(!dynamic.dataset.oltBound){dynamic.dataset.oltBound='1';dynamic.addEventListener('click',oltManagementClick);}
            }catch(err){
                dynamic.innerHTML=`<section class="admin-view p-3"><div class="alert alert-danger">${esc(err.message||'Unable to load OLT devices.')}</div></section>`;
            }
        }

        window.loadOltManagement = loadOltManagement;
        function openOltDetail(device){
            const panel=document.getElementById('oltDetailPanel');
            if(!panel)return;
            const esc=escapeHtml;
            const stamp=value=>value?new Date(value).toLocaleString():'—';
            const isOnline=String(device.lastTestStatus||'').toLowerCase()==='ok'||String(device.lastTestStatus||'').toLowerCase()==='success'||Boolean(device.lastSeenAt&&(Date.now()-new Date(device.lastSeenAt).getTime()<15*60*1000));
            const ipLabel=(device.managementIp||'Management IP not set')+(device.managementPort?':'+device.managementPort:'');
            panel.innerHTML=`<div class="card bg-white border rounded-3 shadow-sm">
                  <div class="card-header bg-white border-bottom py-3 px-3 px-md-4 d-flex flex-wrap align-items-center justify-content-between gap-3">
                    <div class="d-flex align-items-center gap-3 min-w-0">
                      <div class="rounded-3 bg-success-subtle text-success d-inline-flex align-items-center justify-content-center flex-shrink-0" style="width:44px;height:44px"><i class="bi bi-hdd-network fs-4"></i></div>
                      <div class="min-w-0">
                        <div class="d-flex flex-wrap align-items-center gap-2">
                          <span class="fw-bold fs-5 text-dark">${esc(device.name||'Unnamed OLT')}</span>
                          ${device.vendor?`<span class="badge text-bg-light border text-dark">${esc(device.vendor)}</span>`:''}
                          ${device.technology?`<span class="badge text-bg-light border text-secondary">${esc(String(device.technology).toUpperCase())}</span>`:''}
                          <code class="small bg-light border rounded px-2 py-0.5 text-dark">${esc(ipLabel)}</code>
                        </div>
                        <div class="d-flex flex-wrap align-items-center gap-2 small text-muted mt-1">
                          <span class="d-inline-flex align-items-center gap-1 fw-semibold ${isOnline?'text-success':'text-secondary'}"><i class="bi bi-circle-fill" style="font-size:7px"></i>${isOnline?'Connected':'Standby'}</span>
                          <span>· Last synced: ${esc(stamp(device.lastSeenAt))}</span>
                          ${device.routerName?`· <span class="badge bg-primary-subtle text-primary-emphasis border border-primary-subtle"><i class="bi bi-router me-1"></i>${esc(device.routerName)}</span>`:''}
                          ${device.zoneName?`<span class="badge bg-secondary-subtle text-secondary-emphasis border"><i class="bi bi-geo-alt me-1"></i>${esc(device.zoneName)}</span>`:''}
                        </div>
                      </div>
                    </div>
                    <div class="d-flex flex-wrap align-items-center gap-2">
                      <div class="d-flex flex-wrap align-items-center gap-1.5">
                        <button type="button" class="btn btn-sm btn-success rounded-pill px-3" data-olt-action="sync" data-olt-id="${esc(device.id)}"><i class="bi bi-arrow-repeat me-1"></i>Sync ONUs</button>
                        <button type="button" class="btn btn-sm btn-light border text-dark rounded-pill px-3" data-olt-action="test" data-olt-id="${esc(device.id)}"><i class="bi bi-plug me-1"></i>Test OLT Connection</button>
                        <button type="button" class="btn btn-sm btn-light border text-dark rounded-pill px-3" data-olt-action="automatch" data-olt-id="${esc(device.id)}"><i class="bi bi-link-45deg me-1"></i>Auto-Match</button>
                        <button type="button" class="btn btn-sm btn-light border text-dark rounded-pill px-3" data-olt-action="edit" data-olt-id="${esc(device.id)}"><i class="bi bi-pencil me-1"></i>Edit</button>
                      </div>
                      <div class="vr d-none d-md-inline-block mx-1"></div>
                      <div class="d-flex flex-wrap align-items-center gap-1.5">
                        <button type="button" class="btn btn-sm btn-light border text-dark rounded-pill px-3" data-olt-action="hub-save" data-olt-id="${esc(device.id)}"><i class="bi bi-save me-1"></i>${esc(mt('olt_save_config','Save Config'))}</button>
                        <button type="button" class="btn btn-sm bg-warning-subtle text-warning-emphasis border border-warning-subtle rounded-pill px-3" data-olt-action="hub-reboot" data-olt-id="${esc(device.id)}"><i class="bi bi-bootstrap-reboot me-1"></i>${esc(mt('olt_reboot','Reboot OLT'))}</button>
                        <button type="button" class="btn btn-sm bg-danger-subtle text-danger border border-danger-subtle rounded-pill px-3" data-olt-action="delete" data-olt-id="${esc(device.id)}"><i class="bi bi-trash me-1"></i>Delete</button>
                      </div>
                    </div>
                  </div>
                  <div class="card-body p-3 p-md-4">
                    <div class="row g-3">
                      <div class="col-12 col-lg-5">
                        <div class="border rounded-3 p-3 h-100 bg-light-subtle">
                          <div class="small fw-bold text-uppercase text-muted mb-2">Device &amp; Access Specs</div>
                          <div class="row g-2 small">
                            <div class="col-6"><div class="text-muted">Model</div><div class="fw-semibold text-dark" id="oltSpecModel-${esc(device.id)}">${esc(device.model||'—')}</div></div>
                            <div class="col-6"><div class="text-muted">Firmware</div><div class="fw-semibold text-dark" id="oltSpecFirmware-${esc(device.id)}">—</div></div>
                            <div class="col-6"><div class="text-muted">Hardware</div><div class="fw-semibold text-dark" id="oltSpecHardware-${esc(device.id)}">—</div></div>
                            <div class="col-6"><div class="text-muted">Serial</div><div class="fw-semibold text-dark font-monospace" id="oltSpecSerial-${esc(device.id)}">${esc(device.serialNumber||'—')}</div></div>
                            <div class="col-6"><div class="text-muted">Location</div><div class="fw-semibold text-dark">${esc(device.location||'—')}</div></div>
                            <div class="col-6"><div class="text-muted">Login User</div><div class="fw-semibold text-dark">${esc(device.managementUsername||'—')}</div></div>
                            <div class="col-6"><div class="text-muted">Credentials</div><div><span class="badge ${device.hasManagementPassword?'bg-success-subtle text-success border border-success-subtle':'text-bg-secondary'}">${device.hasManagementPassword?'Encrypted':'Not set'}</span></div></div>
                            <div class="col-6"><div class="text-muted">Last Test</div><div class="fw-semibold text-dark">${esc(device.lastTestStatus||'Not tested')}</div></div>
                          </div>
                          ${device.notes?'<div class="small text-muted mt-2 pt-2 border-top">Notes: '+esc(device.notes)+'</div>':''}
                        </div>
                      </div>
                      <div class="col-12 col-lg-7">
                        <div class="border rounded-3 p-3 h-100 bg-white">
                          <div class="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
                            <div class="small fw-bold text-uppercase text-muted">PON Summary</div>
                            <div class="btn-group btn-group-sm" role="group" data-olt-tabs="${esc(device.id)}">
                              <button type="button" class="btn btn-outline-secondary active btn-primary text-white" data-olt-action="hub-system" data-olt-id="${esc(device.id)}">${esc(mt('olt_system_info','OLT System Info'))}</button>
                              <button type="button" class="btn btn-outline-secondary" data-olt-action="hub-pon" data-olt-id="${esc(device.id)}">${esc(mt('olt_pon_ports','PON Ports'))}</button>
                              <button type="button" class="btn btn-outline-secondary" data-olt-action="hub-alarms" data-olt-id="${esc(device.id)}">${esc(mt('olt_alarms','Alarms'))}</button>
                            </div>
                          </div>
                          <div class="d-flex flex-wrap gap-2 mb-3" id="oltPonSummary-${esc(device.id)}"><span class="small text-muted">Loading PON summary…</span></div>
                          <div id="oltHub-${esc(device.id)}"></div>
                          <div id="oltDiag-${esc(device.id)}" class="small mt-2" role="status" aria-live="polite"></div>
                        </div>
                      </div>
                    </div>
                  <div id="oltAutoMatchWrap" class="d-none mt-4"><div class="card border"><div class="card-header d-flex flex-wrap justify-content-between align-items-center gap-2"><strong>Auto-Match results</strong><span id="oltAutoMatchCounts" class="small text-muted"></span><button class="btn btn-sm btn-outline-secondary" id="oltAutoMatchClose" type="button">Close</button></div>
                    <div class="card-body"><div id="oltAutoMatchMessage" class="small" role="status"></div><div id="oltAutoMatchBody"></div></div>
                  </div></div>
                </div></div>`;
            panel.dataset.oltId=device.id;
            panel.classList.remove('d-none');
            document.getElementById('oltAutoMatchClose')?.addEventListener('click',()=>document.getElementById('oltAutoMatchWrap')?.classList.add('d-none'));
            void refreshOltLiveCounts();
            panel.scrollIntoView({behavior:'smooth',block:'start'});
        }

        function oltDrawerHtml({routers,pops}){
            const options=(items,label)=>items.map(item=>`<option value="${escapeHtml(String(item.id))}">${escapeHtml(item[label]||String(item.id))}</option>`).join('');
            const popOptions=(pops||[]).map(p=>`<option value="${escapeHtml(String(p.id))}" data-router-id="${escapeHtml(String(p.router_id||''))}">${escapeHtml(p.name||String(p.id))}</option>`).join('');
            return `
                  <div class="modal fade" id="oltCreateWrap" tabindex="-1" aria-labelledby="oltFormTitle" aria-hidden="true"><div class="modal-dialog modal-dialog-centered modal-lg modal-dialog-scrollable"><div class="modal-content">
                    <div class="modal-header"><h5 class="modal-title" id="oltFormTitle">Add OLT</h5><button class="btn-close" id="oltFormClose" type="button" data-bs-dismiss="modal" aria-label="Close"></button></div>
                    <div class="modal-body"><form id="oltCreateForm">
                      <div class="small fw-semibold text-uppercase text-muted mb-2">Identity &amp; Assignment</div>
                      <div class="row g-2.5 mb-3">
                        <div class="col-md-6"><label class="form-label small fw-semibold mb-1" for="oltName">Device Name *</label><input id="oltName" name="name" class="form-control form-control-sm" required maxlength="120" placeholder="e.g. V-SOL Core"></div>
                        <div class="col-6 col-md-3"><label class="form-label small fw-semibold mb-1" for="oltVendor">Vendor</label><select id="oltVendor" name="vendor" class="form-select form-select-sm"><option value="VSOL" selected>VSOL</option><option value="BDCOM">BDCOM</option><option value="C-Data">C-Data</option><option value="Huawei">Huawei</option><option value="ZTE">ZTE</option></select></div>
                        <div class="col-6 col-md-3"><label class="form-label small fw-semibold mb-1" for="oltTechnology">Technology</label><select id="oltTechnology" name="technology" class="form-select form-select-sm"><option value="epon" selected>EPON</option><option value="gpon">GPON</option></select></div>
                        <div class="col-md-4"><label class="form-label small fw-semibold mb-1" for="oltModel">Model</label><input id="oltModel" name="model" class="form-control form-control-sm" maxlength="120" placeholder="V1601E04-DP"></div>
                        <div class="col-md-4"><label class="form-label small fw-semibold mb-1" for="oltRouterId">MikroTik Router *</label>
                          <select id="oltRouterId" name="routerId" class="form-select form-select-sm" required>
                            <option value="">${routers?'Select MikroTik router':'Router list unavailable'}</option>${options(routers||[],'router_name')}
                          </select></div>
                        <div class="col-md-4"><label class="form-label small fw-semibold mb-1" for="oltPopId">POP (optional)</label>
                          <select id="oltPopId" name="popId" class="form-select form-select-sm" ${pops?'':'disabled'}>
                            <option value="">${pops?'No POP assigned':'POP list unavailable'}</option>${popOptions}
                          </select></div>
                      </div>
                      <div class="small fw-semibold text-uppercase text-muted mb-2">Connection &amp; Credentials</div>
                      <div class="row g-2.5 mb-3">
                        <div class="col-md-6"><label class="form-label small fw-semibold mb-1" for="oltManagementIp">Management IP *</label><input id="oltManagementIp" name="managementIp" class="form-control form-control-sm" required placeholder="10.200.x.x"></div>
                        <div class="col-6 col-md-3"><label class="form-label small fw-semibold mb-1" for="oltSnmpPort">SNMP Port</label><input id="oltSnmpPort" name="snmpPort" type="number" min="1" max="65535" class="form-control form-control-sm" value="161" placeholder="161"></div>
                        <div class="col-6 col-md-3"><label class="form-label small fw-semibold mb-1" for="oltSshPort">SSH Port</label><input id="oltSshPort" name="sshPort" type="number" min="1" max="65535" class="form-control form-control-sm" value="22" placeholder="22"></div>
                        <div class="col-md-4"><label class="form-label small fw-semibold mb-1" for="oltSnmpCommunity">SNMP Community</label><input id="oltSnmpCommunity" name="snmpCommunity" type="password" class="form-control form-control-sm" maxlength="160" autocomplete="new-password"><div class="form-text" id="oltSnmpCommunityHint">Encrypted at rest.</div></div>
                        <div class="col-md-4"><label class="form-label small fw-semibold mb-1" for="oltManagementUsername">Management Username</label><input id="oltManagementUsername" name="managementUsername" class="form-control form-control-sm" maxlength="160" autocomplete="off"></div>
                        <div class="col-md-4"><label class="form-label small fw-semibold mb-1" for="oltManagementPassword">Management Password</label><input id="oltManagementPassword" name="managementPassword" type="password" class="form-control form-control-sm" maxlength="1024" autocomplete="new-password"><div class="form-text" id="oltPasswordHint">Encrypted at rest.</div></div>
                        <div class="col-12"><label class="form-label small fw-semibold mb-1" for="oltWebuiUrl">Web UI URL (optional)</label><input id="oltWebuiUrl" name="webuiUrl" type="url" class="form-control form-control-sm" maxlength="256" placeholder="https://10.200.x.x"></div>
                      </div>
                      <details class="border rounded-3 px-2.5 py-2 bg-light-subtle">
                        <summary class="small fw-semibold text-muted" style="cursor:pointer">Optional Metadata (Serial &amp; Location)</summary>
                        <div class="row g-2.5 mt-1">
                          <div class="col-md-6"><label class="form-label small fw-semibold mb-1" for="oltSerialNumber">Serial Number</label><input id="oltSerialNumber" name="serialNumber" class="form-control form-control-sm" maxlength="160"></div>
                          <div class="col-md-6"><label class="form-label small fw-semibold mb-1" for="oltLocation">Location</label><input id="oltLocation" name="location" class="form-control form-control-sm" maxlength="240"></div>
                        </div>
                      </details>
                      <div id="oltFormMessage" class="small mt-3" role="status"></div>
                      <div class="d-flex justify-content-end gap-2 mt-3"><button class="btn btn-outline-secondary btn-sm" id="oltFormCancel" type="button" data-bs-dismiss="modal">Cancel</button><button class="btn btn-olt-stone btn-sm" id="oltFormSubmit" type="submit">Save OLT</button></div>
                    </form></div>
                  </div></div></div>`;
        }

        function mountOltDrawer(){
            oltDirtyApi=null;
            oltEditingId=null;
            const closeDrawer=()=>oltCloseDeviceModal();
            document.getElementById('oltFormClose')?.addEventListener('click',closeDrawer);
            document.getElementById('oltFormCancel')?.addEventListener('click',closeDrawer);
            const routerSel=document.getElementById('oltRouterId');
            const popSel=document.getElementById('oltPopId');
            window.__oltFilterPopOptions=(rid)=>{
                if(!popSel)return;
                const target=rid==null?'':String(rid);
                let currentValid=false;
                Array.from(popSel.options).forEach(opt=>{
                    if(!opt.value){opt.hidden=false;return;}
                    const pRid=String(opt.dataset.routerId||'');
                    const show=!target||!pRid||pRid===target;
                    opt.hidden=!show;
                    if(show&&opt.value===popSel.value)currentValid=true;
                });
                if(!currentValid)popSel.value='';
            };
            routerSel?.addEventListener('change',()=>window.__oltFilterPopOptions(routerSel.value));
            const oltForm=document.getElementById('oltCreateForm'),oltSubmitBtn=document.getElementById('oltFormSubmit');
            const submitOltForm=async()=>{
                const msg=document.getElementById('oltFormMessage');
                if(!oltForm.reportValidity())throw new Error('Please fill required OLT fields.');
                const payload=Object.fromEntries(new FormData(oltForm).entries());
                payload.deviceType='olt';
                if(oltEditingId&&!String(payload.managementPassword||'').trim())delete payload.managementPassword;
                if(oltEditingId&&!String(payload.snmpCommunity||'').trim())delete payload.snmpCommunity;
                if(msg){msg.className='small text-muted';msg.textContent='Saving OLT…';}
                const url=oltEditingId?'/api/devices/'+encodeURIComponent(oltEditingId):'/api/devices';
                const method=oltEditingId?'PUT':'POST';
                await window.jsonFetchStrict(url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
                oltResetForm();closeDrawer();
                await loadOltManagement('dashboard');
            };
            if(oltForm&&oltSubmitBtn&&window.FazDirtySave){
                oltDirtyApi=window.FazDirtySave.attach({container:oltForm,button:oltSubmitBtn,mode:'create',createLabel:'Save OLT',errorElement:'#oltFormMessage',onSave:submitOltForm});
            }else if(oltForm){
                oltForm.addEventListener('submit',async event=>{
                    event.preventDefault();
                    const msg=document.getElementById('oltFormMessage');
                    if(oltSubmitBtn)oltSubmitBtn.disabled=true;
                    try{await submitOltForm();}
                    catch(error){console.error('[OLT inventory] Save failed:',error);if(msg){msg.className='small text-danger';msg.textContent=error.message||'Unable to save OLT inventory';}}
                    finally{if(oltSubmitBtn)oltSubmitBtn.disabled=false;}
                });
            }
        }

        async function loadOltManagement(mode='dashboard'){
            purgeStuckBackdrops();
            currentCustomerTitleKey='';
            currentPaymentTitleKey='';
            const activeMode=['dashboard','pon-ports','onts','alarms','topology'].includes(mode)?mode:'dashboard';
            setPageTitleSafe(activeMode==='dashboard'?mt('olt_dashboard','OLT Dashboard'):activeMode==='onts'?mt('olt_onu_list','ONU / ONT List'):activeMode==='topology'?mt('fiber_topology','Fiber Topology'):activeMode==='pon-ports'?mt('olt_pon_ports','PON Ports'):mt('olt_alarms_logs','Alarms & Logs'));
            if(typeof restoreActiveSidebarMenu==='function')restoreActiveSidebarMenu();
            hideAdminViews();
            removeHotspotView();
            const dynamic=document.getElementById('dynamicPageContent');
            if(!dynamic)return;
            dynamic.style.display='block';
            const esc=escapeHtml;
            try{
                if(activeMode==='onts'){
                    await renderOntInformationView(dynamic);
                    if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
                    return;
                }
                if(activeMode==='topology'){
                    await renderFiberTopologyView(dynamic);
                    if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
                    return;
                }
                if(activeMode==='pon-ports'||activeMode==='alarms'){
                    await renderOltHubListView(dynamic,activeMode);
                    if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
                    return;
                }
                if(!window.OltMonitor?.renderOverview)throw new Error('OLT dashboard script unavailable. Refresh the page.');
                await window.OltMonitor.renderOverview(dynamic,{
                    jsonFetch,
                    drawerHtml:oltDrawerHtml,
                    onCacheOlts:list=>{oltInventoryCache=list;},
                    onOpenDetail:openOltDetail,
                    onOpenSystemInfo:oltOpenSystemInfoModal,
                    onEditOlt:id=>oltEditDevice(id),
                    onOpenUnconfigured:id=>void oltOpenUnconfiguredModal(id),
                    onDeleteOlt:id=>void oltDeleteDevice(id),
                    onAddOlt:()=>{
                        const drawer=document.getElementById('oltCreateWrap');
                        oltResetForm();drawer&&oltOpenDeviceModal();
                        setTimeout(()=>document.getElementById('oltName')?.focus(),150);
                    },
                    onOpenMikrotik:()=>{if(typeof window.loadDevices==='function')window.loadDevices();},
                    onRefresh:()=>loadOltManagement('dashboard'),
                    onAfterRender:()=>{
                        mountOltDrawer();
                        void loadOltOutageBanner('oltOutageBannerHost');
                    }
                });
                if(!dynamic.dataset.oltBound){dynamic.dataset.oltBound='1';dynamic.addEventListener('click',oltManagementClick);}
                if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
            }catch(error){
                console.error('[OLT inventory] Load failed:',error);
                dynamic.innerHTML='<section class="admin-view p-3"><div class="alert alert-danger">'+esc(error.message||'Unable to load OLT inventory')+'</div></section>';
            }
        }

        async function renderOltHubListView(dynamic,mode){
            const esc=escapeHtml;
            const kind=mode==='alarms'?'alarms':'pon';
            const title=mode==='alarms'?mt('olt_alarms_logs','Alarms & Logs'):mt('olt_pon_ports','PON Ports');
            dynamic.innerHTML='<section class="admin-view p-3"><div class="text-muted"><span class="spinner-border spinner-border-sm me-2"></span>'+esc(mt('olt_loading','Loading from OLT…'))+'</div></section>';
            const response=await jsonFetch('/api/devices');
            if(response?.success===false)throw new Error(response.message||'Unable to load device inventory');
            const devices=(Array.isArray(response)?response:(Array.isArray(response?.devices)?response.devices:[]))
                .filter(device=>String(device.deviceType||'').toLowerCase()==='olt');
            let ponSummaryByDevice={};
            if(kind==='pon'){
                try{
                    const st=await jsonFetch('/api/olt/status',{timeout:8000});
                    for(const d of (st.devices||[]))ponSummaryByDevice[d.id]=Array.isArray(d.ponSummary)?d.ponSummary:[];
                }catch(_){/* counts are best-effort */}
            }
            dynamic.innerHTML='<section class="admin-view p-3" id="oltHubListView">'
                +'<div class="d-flex flex-wrap gap-2 align-items-center justify-content-between mb-3">'
                +'<div class="small text-muted">'+(kind==='alarms'?'Live OLT event &amp; alarm history':'Live PON port optics &amp; VLAN configuration')+'</div>'
                +'<button class="btn btn-outline-secondary btn-sm" id="oltHubListRefreshBtn"><i class="bi bi-arrow-clockwise me-1"></i>'+esc(mt('refresh','Refresh'))+'</button></div>'
                +(devices.length?devices.map(device=>{
                    const ports=ponSummaryByDevice[device.id]||[];
                    const ponCards=ports.length?'<div class="d-flex flex-wrap gap-2 mb-3">'
                        +ports.map(p=>{
                            const tot=Number(p.total||0),on=Number(p.online||0),off=Number(p.offline||0)+Number(p.los||0);
                            const pct=tot>0?Math.round((on/tot)*100):0;
                            return '<div class="border rounded-3 bg-light-subtle px-2.5 py-1.5" style="min-width:190px"><div class="d-flex align-items-center justify-content-between gap-2 small"><strong class="font-monospace">'+esc(p.ponPort)+'</strong><span class="text-muted">'+tot+' ONUs · <span class="text-success fw-semibold">'+on+' online</span>'+(off?' · <span class="text-danger fw-semibold">'+off+' offline</span>':'')+'</span></div><div class="progress mt-1" style="height:4px;background:#fee2e2"><div class="progress-bar bg-success" style="width:'+pct+'%"></div></div></div>';
                        }).join('')+'</div>':'';
                    return '<div class="card bg-white border rounded-3 shadow-sm mb-3">'
                        +'<div class="card-header bg-white border-bottom py-2.5 px-3 d-flex flex-wrap align-items-center justify-content-between gap-2">'
                        +'<div class="d-flex align-items-center gap-2"><div class="rounded-3 bg-success-subtle text-success d-inline-flex align-items-center justify-content-center" style="width:36px;height:36px"><i class="bi bi-hdd-network"></i></div><div><div class="fw-bold text-dark">'+esc(device.name||'OLT')+'</div><div class="small text-muted font-monospace">'+esc([device.vendor,device.model,device.managementIp].filter(Boolean).join(' · '))+'</div></div></div>'
                        +'</div>'
                        +'<div class="card-body p-3">'
                        +ponCards
                        +'<div id="oltHub-'+esc(device.id)+'"></div>'
                        +'<div id="oltDiag-'+esc(device.id)+'" class="small mt-2" role="status" aria-live="polite"></div>'
                        +'</div></div>';
                }).join('')
                    :'<div class="card bg-white border rounded-3 shadow-sm"><div class="card-body text-center text-muted py-5">No OLT inventory records are registered yet.</div></div>')
                +'</section>';
            if(!dynamic.dataset.oltBound){dynamic.dataset.oltBound='1';dynamic.addEventListener('click',oltManagementClick);}
            document.getElementById('oltHubListRefreshBtn')?.addEventListener('click',()=>void loadOltManagement(mode));
            devices.forEach(device=>void oltHubLoad(device.id,kind));
        }
