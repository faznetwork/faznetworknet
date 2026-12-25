        let currentPaymentChannel = '';
        let currentPaymentGateway = 'all';
        let currentPaymentServiceType = '';
        let currentPaymentTitleKey = '';
        let currentPaymentPage = 1;
        let currentPaymentUsers = [];
        let currentPaymentRows = [];
        let currentCustomerTitleKey = '';
        let currentCustomerFilter = 'all';
        let currentCustomerUsers = [];
        let trafficChart = null;
        let trafficTimer = null;
        let metricsTimer = null;
        let trafficPollInFlight = false;
        let metricsPollInFlight = false;


        let generalSettingsLoaded=false;
        function generalSettingsResult(id,message,ok=true){const el=document.getElementById(id);if(el){el.className='small mt-3 '+(ok?'text-success':'text-danger')+' fw-semibold';el.textContent=message;}}
        function generalWebhookRenderUrl(){const input=document.getElementById('generalWebhookPath'),out=document.getElementById('generalWebhookFullUrl');if(!input||!out)return;const value=input.value.trim();if(!value){out.textContent='Enter an endpoint path';return;}try{out.textContent=value.startsWith('/')?location.origin+value:new URL(value,location.origin).href;}catch(_){out.textContent=value;}}
        async function loadGeneralSettings(force=false){
          if(generalSettingsLoaded&&!force)return;
          try{
            const response=await jsonFetch('/api/settings/general'),s=response.settings||response.data||response,r=s.router||{},w=s.webhook||{},m=s.mfs||{};
            const rawEnabled=w.enabled??w.webhookEnabled??s.webhookEnabled??s.personal_payment_webhook_enabled;const webhookEnabled=rawEnabled===true||String(rawEnabled).trim().toLowerCase()==='true'||rawEnabled===1||rawEnabled==='1';
            const webhookUrl=w.url??w.webhookUrl??s.webhookUrl??s.personal_payment_webhook_url;
            document.getElementById('generalRouterHost').value=r.host||'';document.getElementById('generalRouterPort').value=r.port||8728;document.getElementById('generalRouterUser').value=r.user||'';document.getElementById('generalRouterPassword').value='';
            document.getElementById('generalRouterPasswordHint').textContent=r.passwordConfigured?'Password saved ('+(r.passwordSource==='environment'?'environment fallback':'database')+'). Leave blank to retain it.':'No password configured yet.';
            document.getElementById('generalWebhookPath').value=webhookUrl==null||String(webhookUrl)===''?'/api/webhooks/macrodroid-sms':String(webhookUrl);document.getElementById('generalWebhookEnabled').checked=webhookEnabled;document.getElementById('generalWebhookSecret').value='';
            document.getElementById('generalWebhookSecretHint').textContent=w.secretConfigured?'Secret is already saved. Leave blank to keep it unchanged.':'No secret configured yet.';
            document.getElementById('generalWebhookBadge').textContent=webhookEnabled?'Enabled':'Disabled';document.getElementById('generalWebhookBadge').className='badge ms-auto '+(webhookEnabled?'bg-success':'bg-secondary');
            document.getElementById('generalMfsBkash').value=String(m.bkash??m.mfs_bkash_number??s.mfs_bkash_number??'');document.getElementById('generalMfsNagad').value=String(m.nagad??m.mfs_nagad_number??s.mfs_nagad_number??'');document.getElementById('generalMfsRocket').value=String(m.rocket??m.mfs_rocket_number??s.mfs_rocket_number??'');document.getElementById('generalMfsUpay').value=String(m.upay??m.mfs_upay_number??s.mfs_upay_number??'');
            generalWebhookRenderUrl();generalSettingsLoaded=true;['router','generalWebhook','mfs'].forEach(k=>fazDirtySaveApis[k]?.refreshBaseline());
          }catch(error){generalSettingsResult('generalRouterResult',error.message||'Unable to load settings.',false);}
        }
        async function loadWebhookQuarantineLogs() {
          const tbody = document.getElementById('webhookLogsBody');
          const statusEl = document.getElementById('webhookLogsStatus');
          if (!tbody) return;
          tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted py-4">Loading webhook logs…</td></tr>';
          if (statusEl) statusEl.textContent = '';
          try {
            const res = await jsonFetch('/api/admin/webhook-settings/logs?limit=100');
            const rows = Array.isArray(res.logs) ? res.logs : [];
            if (statusEl) statusEl.textContent = rows.length ? (rows.length + ' recent quarantined webhook event(s)') : '';
            tbody.innerHTML = rows.length ? rows.map(row => {
              const dt = row.received_at ? new Date(row.received_at).toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' }) : '—';
              const payloadStr = typeof row.raw_payload === 'string' ? row.raw_payload : JSON.stringify(row.raw_payload || {});
              const preview = payloadStr.length > 220 ? payloadStr.slice(0, 220) + '…' : payloadStr;
              return '<tr>' +
                '<td class="text-nowrap small">' + escapeHtml(dt) + '</td>' +
                '<td><span class="badge text-bg-warning">' + escapeHtml(row.status || 'unmatched') + '</span></td>' +
                '<td><code class="small">' + escapeHtml(row.rejection_code || '—') + '</code></td>' +
                '<td><code class="small text-break">' + escapeHtml(preview) + '</code></td>' +
              '</tr>';
            }).join('') : '<tr><td colspan="4" class="text-center text-muted py-4">No quarantined webhook events recorded for this tenant.</td></tr>';
          } catch (error) {
            tbody.innerHTML = '<tr><td colspan="4" class="text-center text-danger py-4">' + escapeHtml(error.message || 'Unable to load webhook logs.') + '</td></tr>';
          }
        }
        document.getElementById('webhookLogsRefreshBtn')?.addEventListener('click', () => { loadWebhookQuarantineLogs(); });
        function showGeneralSettingsSection(target) {
          const validTargets = ['brand', 'billing', 'payments', 'sms', 'hotspot-portal', 'webhooks', 'webhook-logs', 'automation-call'];
          if (!validTargets.includes(target)) return false;
          document.querySelectorAll('.general-settings-panel').forEach(panel => {
            const key = panel.id.replace('general-settings-panel-', '');
            const visible = key === target || (target === 'payments' && (key === 'pgw' || key === 'webhook' || key === 'mfs'));
            panel.style.display = visible ? 'block' : 'none';
          });
          if (['brand', 'billing', 'sms', 'payments'].includes(target)) loadSystemSettings();
          if (target === 'sms') refreshWhatsAppStatus().catch(()=>{});
          if (target === 'webhooks') loadWebhookApiSettings();
          if (target === 'webhook-logs') loadWebhookQuarantineLogs();
          if (target === 'payments') {
            loadHotspotWebhookSettings();
            loadGeneralSettings(true);
          }
          if (target === 'automation-call' && typeof window.initAndroidGatewayAdminPanel === 'function') window.initAndroidGatewayAdminPanel();
          return true;
        }
        window.showGeneralSettingsSection = showGeneralSettingsSection;
        function syncGeneralSettingsSidebar(target) {
          const isApiWebhook = ['payments', 'webhooks', 'webhook-logs'].includes(target);
          const parent = document.querySelector(isApiWebhook ? '#sidebar .api-webhooks-toggle' : '#sidebar .general-settings-toggle');
          const submenu = document.getElementById(isApiWebhook ? 'api-webhooks-submenu' : 'general-settings-submenu');
          if (parent && submenu) {
            submenu.classList.add('show');
            parent.setAttribute('aria-expanded', 'true');
            const arrow = parent.querySelector('.arrow-icon');
            if (arrow) {
              arrow.classList.add('bi-chevron-up');
              arrow.classList.remove('bi-chevron-down');
            }
          }
          document.querySelectorAll('#sidebar [data-settings-nav]').forEach(item => {
            const active = item.dataset.settingsNav === target;
            item.classList.toggle('active', active);
            if (active) item.setAttribute('aria-current', 'page');
            else item.removeAttribute('aria-current');
          });
        }
        window.syncGeneralSettingsSidebar = syncGeneralSettingsSidebar;
        document.getElementById('generalWebhookPath')?.addEventListener('input',generalWebhookRenderUrl);
        document.getElementById('generalWebhookCopyBtn')?.addEventListener('click',async()=>{const value=document.getElementById('generalWebhookFullUrl')?.textContent||'';try{await navigator.clipboard.writeText(value);generalSettingsResult('generalWebhookResult','Full webhook URL copied.');}catch(_){generalSettingsResult('generalWebhookResult','Copy failed. Select and copy the URL manually.',false);}});
        const fazDirtySaveApis={};
        function attachDirtySave(key,formId,buttonId,onSave,extra={}){
          const form=document.getElementById(formId),button=document.getElementById(buttonId);
          if(!form||!button)return;
          if(window.FazDirtySave){fazDirtySaveApis[key]=window.FazDirtySave.attach({container:form,button:button,onSave:onSave,...extra});}
          else form.addEventListener('submit',async e=>{e.preventDefault();try{await onSave();}catch(_){}});
        }
        async function generalSettingsPost(url,payload,buttonId,resultId,loadingText){
          const btn=document.getElementById(buttonId),original=btn?.innerHTML,helperOwned=Boolean(btn?.dataset?.fazDirtySave);if(btn&&!helperOwned){btn.disabled=true;btn.innerHTML='<span class="spinner-border spinner-border-sm me-2"></span>'+loadingText;}
          try{const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify(payload),cache:'no-store'});const d=await response.json().catch(()=>({}));if(!response.ok||d.success===false)throw new Error(d.message||d.error||'Settings request failed.');generalSettingsResult(resultId,d.message||'Settings saved successfully.');return d;}
          catch(error){generalSettingsResult(resultId,error.message||'Settings request failed.',false);throw error;}
          finally{if(btn&&!helperOwned){btn.disabled=false;btn.innerHTML=original;}}
        }
        document.getElementById('adminDiagnosticTestBtn')?.addEventListener('click',e=>{const btn=e.currentTarget;const run=async()=>{try{const d=await generalSettingsPost('/api/admin/diagnostics/mikrotik-test',{},'adminDiagnosticTestBtn','generalRouterResult','Checking database & router…');const r=d.router&&typeof d.router==='object'?d.router:{};generalSettingsResult('generalRouterResult','Database '+(d.db||'unknown')+' · Router '+(d.routerStatus||'unknown')+' · '+(d.board||r.boardName||r.model||'MikroTik')+' · RouterOS '+(d.version||r.version||'unknown')+' · Uptime '+(d.uptime||r.uptime||'unknown'),Boolean(d.success));}catch(_){}};if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Testing…'});return run();});
        document.getElementById('generalRouterTestBtn')?.addEventListener('click',e=>{const btn=e.currentTarget;const run=async()=>{const badge=document.getElementById('generalRouterBadge');if(badge){badge.textContent='Testing…';badge.className='badge bg-info ms-auto';}try{const d=await generalSettingsPost('/api/settings/mikrotik/test',{host:document.getElementById('generalRouterHost').value.trim(),port:Number(document.getElementById('generalRouterPort').value),user:document.getElementById('generalRouterUser').value.trim(),password:document.getElementById('generalRouterPassword').value},'generalRouterTestBtn','generalRouterResult','Testing connection…');if(badge){badge.textContent='Connected · '+(d.router?.version||'RouterOS');badge.className='badge bg-success ms-auto';}generalSettingsResult('generalRouterResult','Connected to '+(d.router?.routerName||'MikroTik')+' · RouterOS '+(d.router?.version||'unknown')+' · '+(d.router?.model||'RouterOS device'));}catch(_){if(badge){badge.textContent='Connection failed';badge.className='badge bg-danger ms-auto';}}};if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Testing…'});return run();});
        attachDirtySave('router','generalRouterForm','generalRouterSaveBtn',async()=>{await generalSettingsPost('/api/settings/mikrotik',{host:document.getElementById('generalRouterHost').value.trim(),port:Number(document.getElementById('generalRouterPort').value),user:document.getElementById('generalRouterUser').value.trim(),password:document.getElementById('generalRouterPassword').value},'generalRouterSaveBtn','generalRouterResult','Saving & syncing…');document.getElementById('generalRouterPassword').value='';generalSettingsLoaded=false;await loadGeneralSettings(true);});
        document.getElementById('generalRouterSyncBtn')?.addEventListener('click',e=>{const btn=e.currentTarget;const run=async()=>{try{const d=await generalSettingsPost('/api/settings/mikrotik/sync',{},'generalRouterSyncBtn','generalRouterResult','Syncing profiles…');const v=d.sync||{};generalSettingsResult('generalRouterResult','Synced '+(v.pppoeProfiles||0)+' PPPoE profiles and '+(v.hotspotProfiles||0)+' Hotspot profiles. Existing customer and price records preserved.');}catch(_){}};if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(btn,run,{busyLabel:'Syncing…'});return run();});
        attachDirtySave('generalWebhook','generalWebhookForm','generalWebhookSaveBtn',async()=>{await generalSettingsPost('/api/settings/hotspot-webhook',{webhookUrl:document.getElementById('generalWebhookPath').value.trim(),webhookSecret:document.getElementById('generalWebhookSecret').value,webhookEnabled:document.getElementById('generalWebhookEnabled').checked},'generalWebhookSaveBtn','generalWebhookResult','Saving webhook…');document.getElementById('generalWebhookSecret').value='';generalSettingsLoaded=false;await loadGeneralSettings(true);});
        attachDirtySave('mfs','generalMfsForm','generalMfsSaveBtn',async()=>{const saved=await generalSettingsPost('/api/settings/general',{mfs:{bkash:document.getElementById('generalMfsBkash').value.trim(),nagad:document.getElementById('generalMfsNagad').value.trim(),rocket:document.getElementById('generalMfsRocket').value.trim(),upay:document.getElementById('generalMfsUpay').value.trim()}},'generalMfsSaveBtn','generalMfsResult','Saving numbers…');const accounts=saved?.data||saved?.accounts||{};if(accounts&&typeof accounts==='object'){for(const [id,key] of [['generalMfsBkash','bkash'],['generalMfsNagad','nagad'],['generalMfsRocket','rocket'],['generalMfsUpay','upay']]){const el=document.getElementById(id);if(el&&Object.prototype.hasOwnProperty.call(accounts,key))el.value=accounts[key]||'';}}generalSettingsLoaded=true;fazDirtySaveApis.mfs?.refreshBaseline();});


        let systemSettingsLoaded=false,systemSettingsCache={};
        let notificationHubTab='sms';
        const notificationEvents=[['payment','Payment'],['recharge','Recharge'],['renewal','Renewal'],['welcome','Welcome'],['expiry_warning','Expiring in 2 days'],['expired','Expired / Disconnection'],['suspension','Suspension']];
        const notificationTypes=[['hotspot','Hotspot'],['pppoe','PPPoE']];
        const notificationChannels=[['sms','SMS'],['whatsapp','WhatsApp'],['email','Email']];
        function parseNotificationMapping(raw,fallback){try{const value=typeof raw==='string'?JSON.parse(raw||'{}'):raw;return value&&typeof value==='object'&&!Array.isArray(value)?value:{...fallback};}catch(_){return {...fallback};}}
        function renderNotificationMapping(containerId,mapping){
          const root=document.getElementById(containerId);if(!root)return;root.replaceChildren();
          const entries=Object.entries(mapping&&typeof mapping==='object'?mapping:{});
          for(const [key,value] of entries.length?entries:[['to','{to}'],['message','{message}']]){
            const row=document.createElement('div');row.className='row g-2 align-items-center';
            const keyCol=document.createElement('div');keyCol.className='col-5 col-md-4';
            const keyInput=document.createElement('input');keyInput.className='form-control form-control-sm notify-map-key';keyInput.maxLength=100;keyInput.placeholder='Provider key';keyInput.value=key;keyInput.setAttribute('aria-label','Provider parameter key');
            const valCol=document.createElement('div');valCol.className='col';
            const valInput=document.createElement('input');valInput.className='form-control form-control-sm notify-map-value';valInput.maxLength=500;valInput.placeholder='{to} / {message} / {token}';valInput.value=String(value??'');valInput.setAttribute('aria-label','Mapped value');
            const delCol=document.createElement('div');delCol.className='col-auto';const del=document.createElement('button');del.type='button';del.className='btn btn-sm btn-outline-danger';del.textContent='×';del.title='Remove parameter';del.addEventListener('click',()=>row.remove());
            keyCol.append(keyInput);valCol.append(valInput);delCol.append(del);row.append(keyCol,valCol,delCol);root.append(row);
          }
        }
        function collectNotificationMapping(containerId){
          const root=document.getElementById(containerId),mapping={};if(!root)return mapping;
          root.querySelectorAll('.row').forEach(row=>{const key=String(row.querySelector('.notify-map-key')?.value||'').trim(),value=String(row.querySelector('.notify-map-value')?.value??'');if(key)mapping[key]=value;});
          return mapping;
        }
        function addNotificationMapping(containerId){const root=document.getElementById(containerId);if(!root)return;const current=collectNotificationMapping(containerId);current['param_'+(Object.keys(current).length+1)]='';renderNotificationMapping(containerId,current);}
        function renderNotificationRules(settings={}){
          const body=document.getElementById('notificationRulesBody');if(!body)return;body.replaceChildren();
          for(const [type,typeLabel] of notificationTypes)for(const [event,eventLabel] of notificationEvents){
            const tr=document.createElement('tr');const tdType=document.createElement('td');tdType.dataset.label='Subscriber Type';tdType.textContent=typeLabel;const tdEvent=document.createElement('td');tdEvent.dataset.label='Trigger';tdEvent.textContent=event==='expired'?(type==='pppoe'?'Expired / Disconnection':'Expired'):eventLabel;tr.append(tdType,tdEvent);
            for(const [channel,label] of notificationChannels){const td=document.createElement('td');td.dataset.label=label;td.className='text-center';const input=document.createElement('input');input.type='checkbox';input.className='form-check-input notify-rule';input.dataset.type=type;input.dataset.event=event;input.dataset.channel=channel;input.setAttribute('aria-label',typeLabel+' '+eventLabel+' '+label);const key='notification_rule_'+type+'_'+event+'_'+channel+'_enabled';input.checked=String(settings[key]??((type==='pppoe'&&channel==='sms'&&['payment','expiry_warning','expired','renewal'].includes(event))||(type==='hotspot'&&channel==='sms'&&['payment','recharge','renewal','welcome'].includes(event))))==='true';td.append(input);tr.append(td);}
            body.append(tr);
          }
          const outageEn=document.getElementById('oltOutageAlertEnabled');
          if(outageEn)outageEn.checked=String(settings.olt_outage_alert_enabled??'true')!=='false';
          const outageMin=document.getElementById('oltOutageMinOfflineCount');
          if(outageMin)outageMin.value=String(settings.olt_outage_min_offline_count||'3');
          const outageCool=document.getElementById('oltOutageCooldownMinutes');
          if(outageCool)outageCool.value=String(settings.olt_outage_cooldown_minutes||'30');
          const outagePhones=document.getElementById('oltOutageAlertPhones');
          if(outagePhones)outagePhones.value=String(settings.olt_outage_alert_phones||'');
          const outageEmails=document.getElementById('oltOutageAlertEmails');
          if(outageEmails)outageEmails.value=String(settings.olt_outage_alert_emails||'');
          const rhEn=document.getElementById('routerHealthAlertEnabled');
          if(rhEn)rhEn.checked=String(settings.router_health_alert_enabled??'true')!=='false';
          const rhCpu=document.getElementById('routerCpuThresholdPct');
          if(rhCpu)rhCpu.value=String(settings.router_cpu_threshold_pct||'85');
          const rhRam=document.getElementById('routerRamThresholdPct');
          if(rhRam)rhRam.value=String(settings.router_ram_threshold_pct||'90');
          const rhWan=document.getElementById('routerWanThresholdPct');
          if(rhWan)rhWan.value=String(settings.router_wan_threshold_pct||'90');
          const rhCool=document.getElementById('routerHealthCooldownMinutes');
          if(rhCool)rhCool.value=String(settings.router_health_cooldown_minutes||'30');
        }
        function toggleSmsProviderFields(){
          let mode=document.getElementById('setSmsMode')?.value||'disabled';
          if(mode==='bulk_sms')mode='custom_http';
          const preset=document.getElementById('smsPresetWrap'),http=document.getElementById('smsHttpFields'),android=document.getElementById('smsAndroidFields'),note=document.getElementById('smsModeNote');
          if(preset)preset.style.display=mode==='provider_preset'?'block':'none';
          if(http)http.style.display=['provider_preset','custom_http'].includes(mode)?'block':'none';
          if(android)android.style.display=mode==='personal_device'?'block':'none';
          if(note){note.textContent=mode==='disabled'?'SMS delivery is disabled. No outbound SMS will be sent.':mode==='personal_device'?'SMS will be sent through your Android phone gateway and physical SIM.':'Provider-specific fields and parameter mapping are used to build the outbound HTTP request.';}
        }
        function setNotificationTab(tab){
          notificationHubTab=tab;
          document.querySelectorAll('[data-notify-tab]').forEach(button=>button.classList.toggle('active',button.dataset.notifyTab===tab));
          document.querySelectorAll('[data-notify-panel]').forEach(panel=>panel.style.display=panel.dataset.notifyPanel===tab?'block':'none');
          const saveButton=document.getElementById('systemSmsSaveBtn'),saveResult=document.getElementById('systemSmsResult');
          if(saveButton)saveButton.style.display=['templates','broadcast','sms-history'].includes(tab)?'none':'';
          if(saveResult)saveResult.style.display=['templates','broadcast'].includes(tab)?'none':'';
          if(tab==='whatsapp')refreshWhatsAppStatus();
          if(tab==='templates')loadNotificationTemplates();
          if(tab==='broadcast'){populateBroadcastPopZoneFilters().finally(()=>{loadBroadcastAudienceCount();loadBroadcastHistory();});}
          if(tab==='sms-history'){smsHistoryPage=0;loadSmsHistory();}
        }
        let notificationTemplateCache=[];
        let activeBroadcastId=null;
        let broadcastPollTimer=null;
        const notificationTemplateDefaults={
          pppoe_expired:'প্রিয় {name}, আপনার {company_name} সংযোগের মেয়াদ আজ শেষ হয়েছে এবং সংযোগটি সাময়িকভাবে বন্ধ রয়েছে। সংযোগটি পুনরায় চালু করতে রিচার্জ করুন। ধন্যবাদ।',
          hotspot_expired:'প্রিয় {name}, আপনার হটস্পট প্যাকেজের মেয়াদ শেষ হয়েছে। ইন্টারনেট সেবা পেতে নতুন প্যাকেজ ক্রয় করুন।',
          pppoe_renewal:'Dear {name}, your {company_name} service renewal is complete. New expiry: {expiry_date}.',
          pppoe_payment:'Dear {name}, payment of Tk {amount} received. Your service is active until {expiry_date}. Thank you, {company_name}.',
          pppoe_expiry_warning:'Dear {name}, your internet package expires on {expiry_date}. Please renew to avoid interruption. {company_name}.',
          hotspot_purchase:'Dear {name}, your Hotspot package {package} purchase is confirmed for Tk {amount}.',
          hotspot_renewal:'Dear {name}, your Hotspot package {package} has been renewed. Valid until {expiry_date}.',
          hotspot_expiry_warning:'Dear {name}, your Hotspot package expires on {expiry_date}. Please recharge to continue.',
          welcome_message:'Welcome to {company_name}, {name}! Your account {username} is ready.'
        };
        function notificationTemplatePreview(){
          const body=document.getElementById('notifyTemplateBody'),preview=document.getElementById('notifyTemplatePreview'),length=document.getElementById('notifyTemplatePreviewLength'),count=document.getElementById('notifyTemplateCharCount');
          if(!body||!preview)return;
          const sample={name:'Alex Rahman',username:'alex017',package:'30 Mbps Package',amount:'525',expiry_date:'31/10/2026',company_name:(document.body.dataset.voucherBrand||'ISP Portal')};
          const rendered=body.value.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g,(all,key)=>Object.prototype.hasOwnProperty.call(sample,key)?sample[key]:all);
          preview.textContent=rendered||'Your message preview will appear here.';
          if(length)length.textContent=rendered.length+' characters';
          if(count)count.textContent=body.value.length+' / 4000';
        }
        function selectedNotificationTemplate(){
          const event=document.getElementById('notifyTemplateEvent')?.value||'pppoe_renewal',channel=document.getElementById('notifyTemplateChannel')?.value||'whatsapp';
          const saved=notificationTemplateCache.find(t=>t.event_key===event&&t.channel===channel);
          const body=document.getElementById('notifyTemplateBody'),active=document.getElementById('notifyTemplateActive'),subject=document.getElementById('notifyTemplateSubject'),subjectWrap=document.getElementById('notifyTemplateSubjectWrap');
          if(body)body.value=saved?(channel==='email'?(saved.email_body||saved.template_body):saved.template_body):(notificationTemplateDefaults[event]||'Dear {name}, {company_name} notification.');
          const subjectDefaults={pppoe_renewal:'Service renewal confirmed - {company_name}',pppoe_payment:'Payment confirmation - {company_name}',pppoe_expiry_warning:'Service expiry reminder - {company_name}',pppoe_expired:'Internet service expired - {company_name}',hotspot_purchase:'Hotspot purchase confirmed - {company_name}',hotspot_renewal:'Recharge confirmation - {company_name}',hotspot_expiry_warning:'Hotspot expiry reminder - {company_name}',hotspot_expired:'Hotspot package expired - {company_name}',welcome_message:'Welcome to {company_name}'};
          if(subject)subject.value=saved&&saved.email_subject?saved.email_subject:(subjectDefaults[event]||'Notification from {company_name}');
          if(subjectWrap)subjectWrap.style.display=channel==='email'?'block':'none';
          if(active)active.checked=saved?Boolean(saved.is_active):true;
          notificationTemplatePreview();
        }
        async function loadNotificationTemplates(){
          const result=document.getElementById('notifyTemplateResult');
          try{
            const response=await fetch('/api/settings/notifications/templates',{credentials:'same-origin',cache:'no-store'}),data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||'Unable to load templates.');
            notificationTemplateCache=Array.isArray(data.templates)?data.templates:[];
            selectedNotificationTemplate();
            if(result){result.className='small mt-3 text-muted';result.textContent='Loaded '+notificationTemplateCache.length+' saved template(s). Unsaved events use the default message until saved.';}
          }catch(error){if(result){result.className='small mt-3 text-danger';result.textContent=error.message||'Unable to load templates.';}}
        }
        async function saveNotificationTemplate(){
          const button=document.getElementById('notifyTemplateSaveBtn'),result=document.getElementById('notifyTemplateResult');
          const payload={event_key:document.getElementById('notifyTemplateEvent').value,channel:document.getElementById('notifyTemplateChannel').value,template_body:document.getElementById('notifyTemplateBody').value,email_body:document.getElementById('notifyTemplateBody').value,email_subject:document.getElementById('notifyTemplateSubject').value,is_active:document.getElementById('notifyTemplateActive').checked};
          if(button)button.disabled=true;
          try{
            const response=await fetch('/api/settings/notifications/templates',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify(payload),cache:'no-store'}),data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||'Unable to save template.');
            notificationTemplateCache=notificationTemplateCache.filter(t=>!(t.event_key===payload.event_key&&t.channel===payload.channel));notificationTemplateCache.push(data.template);
            if(result){result.className='small mt-3 text-success fw-semibold';result.textContent=data.message||'Template saved.';}
          }catch(error){if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=error.message||'Unable to save template.';}}
          finally{if(button)button.disabled=false;}
        }
        function broadcastEscape(value){const node=document.createElement('span');node.textContent=value==null?'':String(value);return node.innerHTML;}
        function broadcastPreview(){
          const message=document.getElementById('broadcastMessage'),preview=document.getElementById('broadcastPreview'),count=document.getElementById('broadcastMessageCount');
          if(!message||!preview)return;
          const sample={name:'Alex Rahman',username:'alex017',package:'30 Mbps Package',amount:'525',expiry_date:'31/10/2026',company_name:(document.body.dataset.voucherBrand||'ISP Portal')};
          preview.textContent=message.value.replace(/\{([a-zA-Z][a-zA-Z0-9_]*)\}/g,(all,key)=>Object.prototype.hasOwnProperty.call(sample,key)?sample[key]:all)||'Your broadcast preview will appear here.';
          if(count)count.textContent=message.value.length+' / 4000';
        }
        async function populateBroadcastPopZoneFilters(){
          const popSel=document.getElementById('broadcastPopFilter'),zoneSel=document.getElementById('broadcastZoneFilter');
          if(!popSel&&!zoneSel)return;
          try{
            const [pops,zones]=await Promise.all([
              ensureCustomerFilterPopOptions().catch(()=>[]),
              ensureCustomerZoneOptions().catch(()=>[])
            ]);
            if(popSel&&popSel.tagName==='SELECT'){
              const prev=popSel.value;
              popSel.innerHTML='<option value="">All POPs</option><option value="direct">Direct Only</option>'+pops.map(p=>'<option value="'+broadcastEscape(p.id)+'">'+broadcastEscape(p.name||('POP #'+p.id))+'</option>').join('');
              if(prev)popSel.value=prev;
            }
            if(zoneSel&&zoneSel.tagName==='SELECT'){
              const prevZ=zoneSel.value,selectedPop=String(popSel?.value||'');
              const visibleZones=selectedPop?zones.filter(z=>!z.pop_id||String(z.pop_id)===selectedPop):zones;
              zoneSel.innerHTML='<option value="">All Zones</option>'+visibleZones.filter(z=>z.is_active!==false).map(z=>'<option value="'+broadcastEscape(z.id)+'">'+broadcastEscape(z.name)+(z.pop_name?' ('+broadcastEscape(z.pop_name)+')':'')+'</option>').join('');
              const presetZone=new URLSearchParams(window.location.search).get('zone_id')||'';
              if(presetZone&&Array.from(zoneSel.options).some(o=>o.value===presetZone))zoneSel.value=presetZone;
              else if(prevZ)zoneSel.value=prevZ;
            }
          }catch(_){}
        }
        async function loadBroadcastAudienceCount(){
          const group=document.getElementById('broadcastAudience')?.value||'all',count=document.getElementById('broadcastRecipientCount'),note=document.getElementById('broadcastRecipientNote');
          if(count)count.textContent='…';if(note)note.textContent='Counting unique valid phone numbers…';
          try{const bq=new URLSearchParams({group,cooldownDays:document.getElementById('broadcastCooldown')?.value||'',package:document.getElementById('broadcastPackageFilter')?.value.trim()||'',popId:document.getElementById('broadcastPopFilter')?.value||'',zoneId:document.getElementById('broadcastZoneFilter')?.value||''});const response=await fetch('/api/notifications/audience-count?'+bq,{credentials:'same-origin',cache:'no-store'}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Unable to count recipients.');if(count)count.textContent=Number(data.count||0).toLocaleString();if(note)note.textContent='Unique recipients with valid Bangladesh mobile numbers.';}
          catch(error){if(count)count.textContent='—';if(note)note.textContent=error.message||'Unable to count recipients.';}
        }
        function renderBroadcastHistory(rows){
          const box=document.getElementById('broadcastHistory');if(!box)return;
          if(!rows||!rows.length){box.textContent='No broadcasts recorded yet.';return;}
          box.innerHTML='<div class="table-responsive"><table class="table table-sm align-middle"><thead><tr><th>Created</th><th>Title</th><th>Audience</th><th>Delivery</th><th>Status</th></tr></thead><tbody>'+rows.map(row=>'<tr><td>'+broadcastEscape(row.created_at?new Date(row.created_at).toLocaleString():'—')+'</td><td>'+broadcastEscape(row.title)+'</td><td>'+broadcastEscape(row.audience)+'</td><td>'+Number(row.success_count||0)+' / '+Number(row.total_recipients||0)+' <span class="text-danger">('+Number(row.failed_count||0)+' failed)</span></td><td>'+broadcastEscape(row.status)+'</td></tr>').join('')+'</tbody></table></div>';
        }
        async function loadBroadcastHistory(){
          try{const response=await fetch('/api/notifications/broadcast/history',{credentials:'same-origin',cache:'no-store'}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Unable to load history.');renderBroadcastHistory(data.broadcasts||[]);}
          catch(error){const box=document.getElementById('broadcastHistory');if(box)box.textContent=error.message||'Unable to load broadcast history.';}
        }
        let smsHistoryPage=0,smsHistoryPageSize=25,smsHistoryRowsCache=[],smsHistoryTotalRows=0,smsHistoryDebounce=null;
        function smsHistoryEscape(value){const node=document.createElement('span');node.textContent=value==null?'':String(value);return node.innerHTML;}
        function smsHistoryFilters(){return {userType:document.getElementById('smsHistoryUserType')?.value||'all',search:document.getElementById('smsHistorySearch')?.value.trim()||'',channel:document.getElementById('smsHistoryChannel')?.value||'',status:document.getElementById('smsHistoryStatus')?.value||'',event:document.getElementById('smsHistoryEvent')?.value||'',from:document.getElementById('smsHistoryFrom')?.value||'',to:document.getElementById('smsHistoryTo')?.value||'',limit:smsHistoryPageSize,offset:smsHistoryPage*smsHistoryPageSize};}
        function smsHistoryQueryString(filters){return new URLSearchParams(Object.entries(filters).filter(([,v])=>v!==''&&v!==null&&v!==undefined)).toString();}
        function smsHistoryDate(value){if(!value)return '—';const date=new Date(value);return Number.isNaN(date.getTime())?String(value):date.toLocaleString();}
        function renderSmsHistory(data){
          const rows=Array.isArray(data.logs)?data.logs:[],body=document.getElementById('smsHistoryRows');smsHistoryRowsCache=rows;smsHistoryTotalRows=Number(data.total||0);
          const stats=data.stats||{};[['smsHistoryTotal',stats.total],['smsHistorySent',stats.sent],['smsHistoryFailed',stats.failed],['smsHistorySkipped',stats.skipped]].forEach(([id,value])=>{const el=document.getElementById(id);if(el)el.textContent=Number(value||0).toLocaleString();});
          if(body)body.innerHTML=rows.length?rows.map(row=>{const status=String(row.status||'failed'),channel=String(row.channel||'sms'),recipient=String(row.recipient_address||row.recipient_phone||''),badge=status==='sent'?'text-bg-success':status==='failed'?'text-bg-danger':'text-bg-secondary',details=row.error||(row.http_status?'HTTP '+row.http_status:status==='sent'?'Accepted by provider':status==='skipped'?'Skipped':'No provider details'),gateway=row.gateway_mode||(channel==='whatsapp'?'Baileys':channel==='email'?'Email provider':'SMS gateway'),canResend=status==='failed'||(status==='skipped'&&/not linked|disconnected/i.test(String(row.error||'')));return '<tr><td data-label="Select"><input type="checkbox" class="form-check-input sms-history-select sms-history-select-control" value="'+Number(row.id)+'" aria-label="Select history record"></td><td data-label="Time" class="text-nowrap">'+smsHistoryEscape(smsHistoryDate(row.created_at))+'</td><td data-label="Channel"><span class="badge '+(channel==='sms'?'text-bg-primary':channel==='whatsapp'?'text-bg-success':'text-bg-info')+'">'+smsHistoryEscape(channel.toUpperCase())+'</span></td><td data-label="Recipient" class="text-nowrap"><span class="font-monospace">'+smsHistoryEscape(recipient)+'</span><button type="button" class="btn btn-link btn-sm p-0 ms-1 sms-history-copy" data-recipient="'+smsHistoryEscape(recipient)+'" aria-label="Copy recipient"><i class="bi bi-copy"></i></button></td><td data-label="Message" class="sms-history-msg-cell"><div class="text-break">'+smsHistoryEscape(row.message)+'</div></td><td data-label="Event">'+smsHistoryEscape(row.event_key)+'</td><td data-label="Gateway">'+smsHistoryEscape(gateway)+'</td><td data-label="Status"><span class="badge '+badge+'">'+smsHistoryEscape(status==='sent'?'Accepted':status)+'</span></td><td data-label="Details" class="sms-history-detail-cell"><span class="small text-break">'+smsHistoryEscape(details)+'</span>'+(canResend?'<div class="mt-1"><button type="button" class="btn btn-sm btn-outline-danger sms-history-retry" data-id="'+Number(row.id)+'"><i class="bi bi-arrow-repeat me-1"></i>Resend</button></div>':'')+'</td></tr>';}).join(''):'<tr><td colspan="9" class="text-center text-muted py-4">No message history matches these filters.</td></tr>';
          const start=smsHistoryTotalRows? smsHistoryPage*smsHistoryPageSize+1:0,end=Math.min((smsHistoryPage+1)*smsHistoryPageSize,smsHistoryTotalRows),info=document.getElementById('smsHistoryPageInfo');if(info)info.textContent='Showing '+start+'–'+end+' of '+smsHistoryTotalRows.toLocaleString()+' matching attempts';
          const prev=document.getElementById('smsHistoryPrev'),next=document.getElementById('smsHistoryNext');if(prev)prev.disabled=smsHistoryPage<=0;if(next)next.disabled=(smsHistoryPage+1)*smsHistoryPageSize>=smsHistoryTotalRows;const master=document.getElementById('smsHistorySelectPage');if(master){master.checked=false;master.indeterminate=false;master.disabled=!rows.length;}smsHistoryUpdateSelection();
        }
        async function loadSmsHistory(){
          const result=document.getElementById('smsHistoryResult'),body=document.getElementById('smsHistoryRows');if(result){result.className='small mt-2 text-muted';result.textContent='Loading SMS delivery history…';}
          try{const response=await fetch('/api/settings/sms-history?'+smsHistoryQueryString(smsHistoryFilters()),{credentials:'same-origin',cache:'no-store'}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Unable to load SMS history.');renderSmsHistory(data);if(result){result.className='small mt-2 text-muted';result.textContent='History refreshed. Provider acceptance is not handset delivery confirmation.';}}
          catch(error){if(body)body.innerHTML='<tr><td colspan="8" class="text-center text-danger py-4">'+smsHistoryEscape(error.message||'Unable to load SMS history.')+'</td></tr>';if(result){result.className='small mt-2 text-danger';result.textContent=error.message||'Unable to load SMS history.';}}
        }
        async function exportSmsHistoryCsv(){
          const result=document.getElementById('smsHistoryResult'),filters=smsHistoryFilters(),allRows=[];
          if(result){result.className='small mt-2 text-muted';result.textContent='Preparing CSV export…';}
          try{
            const exportLimit=100,maxRows=10000;
            for(let offset=0;offset<maxRows;offset+=exportLimit){
              const pageFilters={...filters,limit:exportLimit,offset};
              const response=await fetch('/api/settings/sms-history?'+smsHistoryQueryString(pageFilters),{credentials:'same-origin',cache:'no-store'}),data=await response.json();
              if(!response.ok||!data.success)throw new Error(data.message||'Unable to export SMS history.');
              allRows.push(...(data.logs||[]));
              if(allRows.length>=Number(data.total||0)||allRows.length>=maxRows)break;
            }
            if(!allRows.length)throw new Error('No SMS records match the current filters.');
            const csvCellSafe=(value)=>{const raw=String(value??'');const s=/^[\s]*[=+\-@\t\r]/.test(raw)&&!/^-\d+(\.\d+)?$/.test(raw.trim())?("'"+raw):raw;return '"'+s.replace(/"/g,'""')+'"';};
            const columns=[['Time','created_at'],['Channel','channel'],['Recipient','recipient_address'],['Message','message'],['Event','event_key'],['Gateway','gateway_mode'],['HTTP Status','http_status'],['Status','status'],['Error','error']];
            const csv=[columns.map(([label])=>label),...allRows.map(row=>columns.map(([,key])=>row[key]??''))].map(line=>line.map(csvCellSafe).join(',')).join('\\r\\n');
            const url=URL.createObjectURL(new Blob(['\\uFEFF'+csv],{type:'text/csv;charset=utf-8;'})),link=document.createElement('a');link.href=url;link.download='message-history.csv';document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url);
            if(result){result.className='small mt-2 text-success';result.textContent='Exported '+allRows.length+' filtered SMS records'+(allRows.length>=maxRows?' (export safety limit: 10,000 rows).':'.');}
          }catch(error){if(result){result.className='small mt-2 text-danger';result.textContent=error.message||'Unable to export SMS history.';}}
        }

        function smsHistorySelectedIds(){return Array.from(document.querySelectorAll('#smsHistoryRows .sms-history-select:checked')).map(el=>Number(el.value)).filter(id=>Number.isSafeInteger(id)&&id>0);}
        function smsHistoryUpdateSelection(){const ids=smsHistorySelectedIds(),boxes=document.querySelectorAll('#smsHistoryRows .sms-history-select'),master=document.getElementById('smsHistorySelectPage'),button=document.getElementById('smsHistoryDeleteSelectedBtn'),count=document.getElementById('smsHistorySelectedCount');if(button)button.disabled=ids.length===0;if(count)count.textContent=String(ids.length);if(master){master.checked=boxes.length>0&&ids.length===boxes.length;master.indeterminate=ids.length>0&&ids.length<boxes.length;master.disabled=boxes.length===0;}}
        document.getElementById('smsHistorySelectPage')?.addEventListener('change',event=>{document.querySelectorAll('#smsHistoryRows .sms-history-select').forEach(box=>{box.checked=event.target.checked;});smsHistoryUpdateSelection();});
        document.getElementById('smsHistoryRows')?.addEventListener('change',event=>{if(event.target.matches('.sms-history-select'))smsHistoryUpdateSelection();});
        document.getElementById('smsHistoryDeleteSelectedBtn')?.addEventListener('click',async()=>{const ids=smsHistorySelectedIds();if(!ids.length){smsHistoryUpdateSelection();return;}if(!window.confirm('Delete '+ids.length+' selected history record(s)? This action cannot be undone.'))return;const button=document.getElementById('smsHistoryDeleteSelectedBtn'),result=document.getElementById('smsHistoryResult');button.disabled=true;if(result){result.className='small mt-2 text-muted';result.textContent='Deleting selected history…';}try{const response=await fetch('/api/settings/sms-history/delete-selected',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json',Accept:'application/json'},body:JSON.stringify({ids})}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Unable to delete selected history.');if(result){result.className='small mt-2 text-success';result.textContent='Deleted '+Number(data.deleted||0)+' selected history record(s).';}smsHistoryPage=0;await loadSmsHistory();}catch(error){if(result){result.className='small mt-2 text-danger';result.textContent=error.message||'Unable to delete selected history.';}}finally{smsHistoryUpdateSelection();}});
        document.getElementById('smsHistoryRefreshBtn')?.addEventListener('click',()=>{smsHistoryPage=0;loadSmsHistory();});
        document.getElementById('smsHistoryExportBtn')?.addEventListener('click',exportSmsHistoryCsv);
        ['smsHistoryUserType','smsHistoryChannel','smsHistoryStatus','smsHistoryEvent','smsHistoryFrom','smsHistoryTo'].forEach(id=>document.getElementById(id)?.addEventListener('change',()=>{smsHistoryPage=0;loadSmsHistory();}));
        document.getElementById('smsHistorySearch')?.addEventListener('input',()=>{if(smsHistoryDebounce)window.clearTimeout(smsHistoryDebounce);smsHistoryDebounce=window.setTimeout(()=>{smsHistoryPage=0;loadSmsHistory();},300);});
        document.getElementById('smsHistoryPrev')?.addEventListener('click',()=>{if(smsHistoryPage>0){smsHistoryPage--;loadSmsHistory();}});
        document.getElementById('smsHistoryNext')?.addEventListener('click',()=>{if((smsHistoryPage+1)*smsHistoryPageSize<smsHistoryTotalRows){smsHistoryPage++;loadSmsHistory();}});
        document.getElementById('smsHistoryRows')?.addEventListener('click',async event=>{const copy=event.target.closest('.sms-history-copy');if(copy){try{await navigator.clipboard.writeText(copy.dataset.recipient||'');}catch(_){ }return;}const retry=event.target.closest('.sms-history-retry');if(retry){const origHtml=retry.innerHTML;retry.disabled=true;retry.innerHTML='<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>Sending…';const result=document.getElementById('smsHistoryResult');try{const response=await fetch('/api/settings/message-history/'+encodeURIComponent(retry.dataset.id)+'/retry',{method:'POST',credentials:'same-origin',headers:{Accept:'application/json'}}),data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||'Resend failed');if(result){result.className='small mt-2 text-success';result.textContent=data.message||'Message resent.';}if(typeof window.showToast==='function')window.showToast(data.message||'Message resent.');await loadSmsHistory();}catch(error){const errText=error.message||'Resend failed.';if(result){result.className='small mt-2 text-danger';result.textContent=errText;}if(typeof window.showToast==='function')window.showToast(errText,'danger');retry.disabled=false;retry.innerHTML=origHtml;}}});
        function renderBroadcastProgress(data){
          const job=data.broadcast||{},card=document.getElementById('broadcastProgressCard'),bar=document.getElementById('broadcastProgressBar'),pill=document.getElementById('broadcastStatusPill'),summary=document.getElementById('broadcastProgressSummary'),failed=document.getElementById('broadcastProgressFailures'),log=document.getElementById('broadcastDeliveryLog');
          if(card)card.style.display='block';
          const percent=Number(job.progress||0);if(bar){bar.style.width=percent+'%';bar.textContent=percent+'%';bar.setAttribute('aria-valuenow',String(percent));bar.classList.toggle('progress-bar-animated',['queued','running'].includes(job.status));}
          if(pill){pill.textContent=String(job.status||'queued').toUpperCase();pill.className='badge '+(job.status==='completed'?'text-bg-success':job.status==='failed'?'text-bg-danger':'text-bg-primary');}
          if(summary)summary.textContent='Sent: '+Number(job.sent_count||0)+' / '+Number(job.total_recipients||0);
          if(failed)failed.textContent='Failed: '+Number(job.failed_count||0);
          if(log){const rows=data.recipients||[];log.innerHTML=rows.length?rows.map(row=>{const errors=Object.values(row.results||{}).filter(v=>v&&v.success===false).map(v=>v.error).join('; ')||row.error||'—';return '<tr><td>'+broadcastEscape(row.recipient_name||row.username||'—')+'</td><td>'+broadcastEscape(row.phone)+'</td><td>'+broadcastEscape(row.status)+'</td><td class="small text-break">'+broadcastEscape(errors)+'</td></tr>';}).join(''):'<tr><td colspan="4" class="text-muted small">Waiting for the first delivery result…</td></tr>';}
        }
        async function pollBroadcastProgress(id){
          try{
            const response=await fetch('/api/notifications/broadcast/'+encodeURIComponent(id),{credentials:'same-origin',cache:'no-store'}),data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||'Unable to read delivery progress.');
            renderBroadcastProgress(data);
            const status=data.broadcast?.status;
            if(['completed','failed','cancelled'].includes(status)){activeBroadcastId=null;await loadBroadcastHistory();return;}
            broadcastPollTimer=window.setTimeout(()=>pollBroadcastProgress(id),2200);
          }catch(error){const result=document.getElementById('broadcastResult');if(result){result.className='small mt-3 text-danger';result.textContent=error.message||'Progress polling failed.';}broadcastPollTimer=window.setTimeout(()=>pollBroadcastProgress(id),5000);}
        }
        async function startBulkBroadcast(){
          const button=document.getElementById('broadcastStartBtn'),result=document.getElementById('broadcastResult');
          const channels=[];if(document.getElementById('broadcastWhatsApp').checked)channels.push('whatsapp');if(document.getElementById('broadcastSms').checked)channels.push('sms');
          const title=document.getElementById('broadcastTitle').value.trim(),message=document.getElementById('broadcastMessage').value;
          const count=Number(String(document.getElementById('broadcastRecipientCount').textContent||'').replace(/,/g,''));
          if(!title||!message.trim()){if(result){result.className='small mt-3 text-danger';result.textContent='Enter a title and message before sending.';}return;}
          if(!channels.length){if(result){result.className='small mt-3 text-danger';result.textContent='Select WhatsApp, SMS, or both.';}return;}
          if(!Number.isFinite(count)||count<1){if(result){result.className='small mt-3 text-danger';result.textContent='No eligible recipients are available. Refresh the audience count.';}return;}
          if(!window.confirm('Send this message to '+count+' unique recipients via '+channels.join(' + ').toUpperCase()+'? Delivery will be paced at 1.5–3 seconds between recipients. This may send real customer messages.'))return;
          if(button)button.disabled=true;
          if(result){result.className='small mt-3 text-muted';result.textContent='Creating broadcast queue…';}
          try{
            const response=await fetch('/api/notifications/broadcast',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({title,message,audience:document.getElementById('broadcastAudience').value,channels,cooldownDays:document.getElementById('broadcastCooldown')?.value,package:document.getElementById('broadcastPackageFilter')?.value.trim()||undefined,popId:document.getElementById('broadcastPopFilter')?.value||undefined,zoneId:document.getElementById('broadcastZoneFilter')?.value||undefined}),cache:'no-store'}),data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||'Unable to queue broadcast.');
            activeBroadcastId=data.broadcast.id;
            if(result){result.className='small mt-3 text-success fw-semibold';result.textContent=data.message||'Broadcast queued.';}
            if(broadcastPollTimer)window.clearTimeout(broadcastPollTimer);
            await pollBroadcastProgress(activeBroadcastId);
          }catch(error){if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=error.message||'Unable to start broadcast.';}}
          finally{if(button)button.disabled=false;}
        }
        document.getElementById('notifyTemplateEvent')?.addEventListener('change',selectedNotificationTemplate);
        document.getElementById('notifyTemplateChannel')?.addEventListener('change',selectedNotificationTemplate);
        document.getElementById('notifyTemplateBody')?.addEventListener('input',notificationTemplatePreview);
        document.querySelectorAll('[data-template-variable]').forEach(button=>button.addEventListener('click',()=>{const area=document.getElementById('notifyTemplateBody');if(!area)return;const value=button.dataset.templateVariable||'';area.setRangeText(value,area.selectionStart,area.selectionEnd,'end');area.dispatchEvent(new Event('input',{bubbles:true}));area.focus();}));
        document.getElementById('notifyTemplateSaveBtn')?.addEventListener('click',saveNotificationTemplate);
        document.getElementById('broadcastAudience')?.addEventListener('change',loadBroadcastAudienceCount);['broadcastCooldown','broadcastPackageFilter','broadcastZoneFilter'].forEach(id=>document.getElementById(id)?.addEventListener('change',loadBroadcastAudienceCount));document.getElementById('broadcastPopFilter')?.addEventListener('change',()=>{populateBroadcastPopZoneFilters().finally(loadBroadcastAudienceCount);});
        document.getElementById('broadcastRefreshCount')?.addEventListener('click',loadBroadcastAudienceCount);
        document.getElementById('broadcastHistoryRefresh')?.addEventListener('click',loadBroadcastHistory);
        document.getElementById('broadcastMessage')?.addEventListener('input',broadcastPreview);
        document.getElementById('broadcastStartBtn')?.addEventListener('click',startBulkBroadcast);
        let webhookApiSettingsLoaded=false;
        async function loadWebhookApiSettings(force=false){if(webhookApiSettingsLoaded&&!force)return;const st=document.getElementById('webhookApiSaveStatus');try{const r=await fetch('/api/admin/webhook-settings',{credentials:'same-origin',headers:{Accept:'application/json'},cache:'no-store'});const d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'Load failed');const s=d.settings||{};for(const [id,v] of Object.entries({whbKashSenders:s.senders?.bkash,whbKashNumber:s.recipients?.bkash,whNagadSenders:s.senders?.nagad,whNagadNumber:s.recipients?.nagad,whRocketSenders:s.senders?.rocket,whRocketNumber:s.recipients?.rocket,whUpaySenders:s.senders?.upay,whUpayNumber:s.recipients?.upay})){const e=document.getElementById(id);if(e)e.value=v||'';}const secretEl=document.getElementById('whSecret');if(secretEl){secretEl.value=s.secret||'';secretEl.placeholder=s.secretMasked?('Configured ('+s.secretMasked+') — click Regenerate to issue a new key'):'Click Regenerate to issue a secret key';}webhookApiSettingsLoaded=true;fazDirtySaveApis.webhooks?.refreshBaseline();}catch(e){if(st){st.className='small text-danger align-self-center';st.textContent=e.message||'Load failed';}}}
        document.getElementById('whSecretToggle')?.addEventListener('click',()=>{const e=document.getElementById('whSecret'),b=document.getElementById('whSecretToggle');if(!e||!b)return;e.type=e.type==='password'?'text':'password';b.innerHTML=e.type==='password'?'<i class="bi bi-eye"></i>':'<i class="bi bi-eye-slash"></i>';});
        document.getElementById('whSecretRegenerate')?.addEventListener('click',()=>{if(!confirm('Regenerate secret? Existing forwarders using the old key will stop working.'))return;const b=document.getElementById('whSecretRegenerate'),st=document.getElementById('webhookApiSaveStatus');const run=async()=>{try{const r=await fetch('/api/admin/webhook-settings/regenerate',{method:'POST',credentials:'same-origin',headers:{Accept:'application/json','Content-Type':'application/json'},body:'{}'});const d=await r.json().catch(()=>({}));if(!r.ok||!d.success)throw new Error(d.message||'Regenerate failed');document.getElementById('whSecret').value=d.secret;document.getElementById('whSecret').type='text';webhookApiSettingsLoaded=false;if(st){st.className='small text-success align-self-center';st.textContent='New secret generated. Update your forwarder.';}if(window.showToast)window.showToast('Webhook secret regenerated.');}catch(e){if(st){st.className='small text-danger align-self-center';st.textContent=e.message||'Regenerate failed';}}};if(window.FazDirtySave&&window.FazDirtySave.runAction)return window.FazDirtySave.runAction(b,run,{busyLabel:'Regenerating…'});return run();});
        attachDirtySave('webhooks','webhookApiSettingsForm','webhookApiSave',async()=>{const v=id=>document.getElementById(id)?.value||'';const payload={senders:{bkash:v('whbKashSenders')||v('whbKashSenders'),nagad:v('whNagadSenders'),rocket:v('whRocketSenders'),upay:v('whUpaySenders')},recipients:{bkash:v('whbKashNumber'),nagad:v('whNagadNumber'),rocket:v('whRocketNumber'),upay:v('whUpayNumber')}};payload.senders.bkash=v('whbKashSenders')||v('whBkashSenders');payload.recipients.bkash=v('whBkashNumber')||v('whbKashNumber');const r=await fetch('/api/admin/webhook-settings',{method:'PUT',credentials:'same-origin',headers:{Accept:'application/json','Content-Type':'application/json'},body:JSON.stringify(payload)});const d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'Save failed');webhookApiSettingsLoaded=false;await loadWebhookApiSettings(true);},{excludeIds:['whSecret']});
        async function loadSystemSettings(force=false){
          if(systemSettingsLoaded&&!force)return;
          try{
            const d=await jsonFetch('/api/settings/all'),s=d.settings||{};systemSettingsCache=s;
            const mode=['bulk_sms'].includes(s.sms_provider_mode||s.sms_gateway_mode)?'custom_http':(s.sms_provider_mode||s.sms_gateway_mode||'disabled');
            const emailMode=(s.email_provider_mode==='smtp'&&!s.resend_api_key_configured&&!s.resend_env_configured)?'smtp':(s.email_provider_mode==='smtp'?'smtp':'resend');
            const values={setCompanyName:s.company_name||'ISP Portal',setCompanyTagline:s.company_tagline||'',setPublicBaseUrl:s.public_base_url,setLogoUrl:s.logo_url,setFaviconUrl:s.favicon_url,setAvatarUrl:s.admin_avatar_url,setSupportPhone:s.support_phone,setWhatsapp:s.whatsapp_number,setOfficeAddress:s.office_address,setSupportHours:s.support_hours,setBtrcLicense:s.btrc_license_number,setCopyright:s.footer_copyright,setThemeColor:s.theme_color||'',setThemeColorPicker:/^#[0-9a-fA-F]{6}$/.test(String(s.theme_color||''))?s.theme_color:'#ffffff',setGraceDays:s.grace_period_days||'0',setReferralBonus:s.referral_bonus_amount||'200',setReferralMinPayment:s.referral_min_first_payment||'0',setSmsMode:mode,smsProviderPreset:s.sms_provider_preset||'greenweb',setSmsSender:s.sms_sender_id,setSmsApiUrl:s.sms_api_url,setSmsApiMethod:['POST','POST_JSON','POST_FORM','GET'].includes(s.sms_api_method)?(s.sms_api_method==='POST'?'POST_JSON':s.sms_api_method):'POST_JSON',setSmsDeviceUrl:s.sms_device_webhook_url||s.sms_device_url,smsDeviceMethod:s.sms_device_http_method||'POST_JSON',emailProviderMode:emailMode,smtpHost:s.smtp_host,smtpPort:s.smtp_port||"587",smtpUsername:s.smtp_username,emailFromName:s.email_from_name||s.company_name||"ISP Portal",emailFromAddress:s.email_from_address,emailReplyTo:s.email_reply_to};
          const refEnEl=document.getElementById('setReferralEnabled');if(refEnEl)refEnEl.checked=String(s.referral_enabled??'true')!=='false';
            for(const [id,value] of Object.entries(values)){const el=document.getElementById(id);if(el)el.value=value||'';}
            const checkValues={notifySmsEnabled:s.notification_channel_sms_enabled??'true',notifyWhatsappEnabled:s.notification_channel_whatsapp_enabled??'false',notifyEmailEnabled:s.notification_channel_email_enabled??'false',smtpSecure:s.smtp_secure??'false'};
            for(const [id,value] of Object.entries(checkValues)){const el=document.getElementById(id);if(el)el.checked=String(value)==='true';}
            for(const [id] of [['setSmsApiKey'],['setSmsDeviceToken'],['smtpPassword'],['resendApiKey']]){const el=document.getElementById(id);if(el)el.value='';}
            document.getElementById('setSmsApiKeyHint').textContent=s.sms_api_key_configured?'API key saved. Leave blank to retain it.':'No API key configured.';
            document.getElementById('setSmsDeviceTokenHint').textContent=s.sms_device_token_configured?'Gateway token saved. Leave blank to retain it.':'No gateway token configured.';
            const resendHint=document.getElementById('resendApiKeyHint');
            if(resendHint){
              if(s.resend_api_key_configured){resendHint.className='form-text text-success fw-semibold';resendHint.textContent='Configured ('+(s.resend_api_key_masked||'encrypted')+') — leave blank to keep saved key.';}
              else if(s.resend_env_configured){resendHint.className='form-text text-success fw-semibold';resendHint.textContent='Using server env fallback (RESEND_API_KEY). Enter a key above to override per-panel.';}
              else{resendHint.className='form-text text-warning';resendHint.textContent='Not configured yet. Paste your Resend API key (re_...) above and save.';}
            }
            document.getElementById('smtpPasswordHint').textContent=s.smtp_password_configured?'SMTP password saved. Leave blank to retain it.':'No SMTP password configured.';
            renderNotificationMapping('smsMappingRows',parseNotificationMapping(s.sms_http_param_mapping,{to:'{to}',message:'{message}',token:'{token}',sender_id:'{sender_id}'}));
            renderNotificationMapping('smsDeviceMappingRows',parseNotificationMapping(s.sms_device_param_mapping,{to:'{to}',message:'{message}',token:'{token}'}));
            renderNotificationRules(s);
            hydratePgwAdminFields(s);
            toggleSmsProviderFields();toggleEmailProviderFields();togglePgwProviderFields();systemSettingsLoaded=true;window.updateGracePreview&&window.updateGracePreview();['brand','billing','sms','pgw'].forEach(k=>fazDirtySaveApis[k]?.refreshBaseline());
            refreshWhatsAppStatus().catch(()=>{});
          }catch(e){generalSettingsResult('systemBrandResult',e.message||'Unable to load system settings.',false);}
        }
        async function saveSystemSettings(payload,buttonId,resultId){const d=await generalSettingsPost('/api/settings/update',payload,buttonId,resultId,'Saving settings…');systemSettingsLoaded=false;generalSettingsLoaded=false;await loadSystemSettings(true);return d;}
        document.getElementById('setSmsMode')?.addEventListener('change',()=>{toggleSmsProviderFields();if(document.getElementById('setSmsMode').value==='provider_preset')document.getElementById('smsProviderPreset')?.dispatchEvent(new Event('change'));});
        function toggleEmailProviderFields(){
          const mode=document.getElementById('emailProviderMode')?.value||'resend';
          const resendEl=document.getElementById('emailResendFields');
          const smtpEl=document.getElementById('emailSmtpFields');
          if(resendEl)resendEl.style.display=mode==='resend'?'':'none';
          if(smtpEl)smtpEl.style.display=mode==='smtp'?'':'none';
        }
        document.getElementById('emailProviderMode')?.addEventListener('change',toggleEmailProviderFields);
        function togglePgwProviderFields(){
          const provider=document.getElementById('pgwActiveProvider')?.value||'none';
          const bk=document.getElementById('pgwFieldsBkash'),ssl=document.getElementById('pgwFieldsSslcommerz'),aa=document.getElementById('pgwFieldsAamarpay');
          if(bk)bk.style.display=provider==='bkash_tokenized'?'':'none';
          if(ssl)ssl.style.display=provider==='sslcommerz'?'':'none';
          if(aa)aa.style.display=provider==='aamarpay'?'':'none';
        }
        function hydratePgwAdminFields(s={}){
          const en=String(s.pgw_enabled??'false')==='true';
          const prov=['bkash_tokenized','sslcommerz','aamarpay'].includes(s.pgw_active_provider)?s.pgw_active_provider:'none';
          const sb=String(s.pgw_sandbox_mode??'true')!=='false';
          const fb=String(s.pgw_allow_personal_mfs_fallback??'true')!=='false';
          const setVal=(id,val)=>{const el=document.getElementById(id);if(el)el.value=val||'';};
          const setChk=(id,val)=>{const el=document.getElementById(id);if(el)el.checked=Boolean(val);};
          setChk('pgwEnabled',en);setVal('pgwActiveProvider',prov);setChk('pgwSandboxMode',sb);setChk('pgwAllowPersonalFallback',fb);
          setVal('pgwBkashUsername',s.pgw_bkash_username);setVal('pgwSslStoreId',s.pgw_sslcommerz_store_id);setVal('pgwAamarpayStoreId',s.pgw_aamarpay_store_id);
          for(const id of ['pgwBkashPassword','pgwBkashAppKey','pgwBkashAppSecret','pgwSslStorePasswd','pgwAamarpaySignatureKey']){setVal(id,'');}
          const setSecretHint=(hintId,cfgKey,maskKey)=>{
            const el=document.getElementById(hintId);if(!el)return;
            if(s[cfgKey]){el.className='form-text text-success fw-semibold';el.textContent='Configured ('+(s[maskKey]||'encrypted')+') — leave blank to keep saved value.';}
            else{el.className='form-text text-muted';el.textContent='Not configured yet.';}
          };
          setSecretHint('pgwBkashPasswordHint','pgw_bkash_password_configured','pgw_bkash_password_masked');
          setSecretHint('pgwBkashAppKeyHint','pgw_bkash_app_key_configured','pgw_bkash_app_key_masked');
          setSecretHint('pgwBkashAppSecretHint','pgw_bkash_app_secret_configured','pgw_bkash_app_secret_masked');
          setSecretHint('pgwSslStorePasswdHint','pgw_sslcommerz_store_passwd_configured','pgw_sslcommerz_store_passwd_masked');
          setSecretHint('pgwAamarpaySignatureKeyHint','pgw_aamarpay_signature_key_configured','pgw_aamarpay_signature_key_masked');
          const badge=document.getElementById('pgwStatusBadge');
          if(badge){
            const labels={bkash_tokenized:'bKash Official',sslcommerz:'SSLCommerz',aamarpay:'aamarpay'};
            if(en&&prov!=='none'){badge.className='badge ms-auto '+(sb?'bg-warning text-dark':'bg-success');badge.textContent=(labels[prov]||prov)+' · '+(sb?'Sandbox':'Live');}
            else{badge.className='badge bg-secondary ms-auto';badge.textContent='Disabled';}
          }
        }
        document.getElementById('pgwActiveProvider')?.addEventListener('change',togglePgwProviderFields);
        attachDirtySave('pgw','generalPgwForm','generalPgwSaveBtn',async()=>{
          const payload={
            pgw_enabled:document.getElementById('pgwEnabled')?.checked??false,
            pgw_active_provider:document.getElementById('pgwActiveProvider')?.value||'none',
            pgw_sandbox_mode:document.getElementById('pgwSandboxMode')?.checked??true,
            pgw_allow_personal_mfs_fallback:document.getElementById('pgwAllowPersonalFallback')?.checked??true,
            pgw_bkash_username:document.getElementById('pgwBkashUsername')?.value.trim()||'',
            pgw_sslcommerz_store_id:document.getElementById('pgwSslStoreId')?.value.trim()||'',
            pgw_aamarpay_store_id:document.getElementById('pgwAamarpayStoreId')?.value.trim()||''
          };
          const secretPairs=[['pgwBkashPassword','pgw_bkash_password'],['pgwBkashAppKey','pgw_bkash_app_key'],['pgwBkashAppSecret','pgw_bkash_app_secret'],['pgwSslStorePasswd','pgw_sslcommerz_store_passwd'],['pgwAamarpaySignatureKey','pgw_aamarpay_signature_key']];
          for(const [inputId,key] of secretPairs){const val=document.getElementById(inputId)?.value||'';if(val)payload[key]=val;}
          await saveSystemSettings(payload,'generalPgwSaveBtn','generalPgwResult');
        });
        async function uploadBrandImage(kind,inputId,previewId){const file=document.getElementById(inputId)?.files?.[0];if(!file)return generalSettingsResult('systemBrandResult','Choose an image first.',false);const fd=new FormData();fd.append('image',file);try{const response=await fetch('/api/settings/brand-assets/'+kind,{method:'POST',body:fd,credentials:'same-origin'});const data=await response.json();if(!response.ok||!data.success)throw new Error(data.error||'Upload failed.');const field=document.getElementById(kind==='logo'?'setLogoUrl':kind==='favicon'?'setFaviconUrl':kind==='avatar'?'setAvatarUrl':null);if(field){field.value=data.url;field.dispatchEvent(new Event('input',{bubbles:true}));}const preview=document.getElementById(previewId);if(preview){preview.src=data.url+'?v='+Date.now();preview.style.display='';}if(kind==='logo'){const brandSpan=document.querySelector('.sidebar-header .brand-lockup');if(brandSpan){brandSpan.classList.add('brand-has-logo');let img=brandSpan.querySelector('img');if(!img){img=document.createElement('img');img.alt='';brandSpan.prepend(img);}img.className='brand-logo-img';img.style.cssText='';img.onerror=function(){this.style.display='none';brandSpan.classList.remove('brand-has-logo');};img.src=data.url;const tn=[...brandSpan.childNodes].find(n=>n.nodeType===3&&n.textContent.trim());if(tn){const s=document.createElement('span');s.className='brand-name-text';s.textContent=tn.textContent;tn.replaceWith(s);}}}if(kind==='avatar'){const user=document.querySelector('.admin-topbar-user');if(user){const old=user.querySelector('img');if(old)old.src=data.url;else{const img=document.createElement('img');img.src=data.url;img.alt='Admin profile';img.className='rounded-circle';img.style.cssText='width:30px;height:30px;object-fit:cover';user.querySelector('.small')?.prepend(img);}}}generalSettingsResult('systemBrandResult','Image uploaded. Save brand settings to apply it throughout the website.',true);}catch(error){generalSettingsResult('systemBrandResult',error.message||'Image upload failed.',false);}}
document.getElementById('setLogoUpload')?.addEventListener('click',()=>uploadBrandImage('logo','setLogoFile','setLogoPreview'));document.getElementById('setAvatarUpload')?.addEventListener('click',()=>uploadBrandImage('avatar','setAvatarFile','setAvatarPreview'));
document.getElementById('setFaviconUpload')?.addEventListener('click',()=>uploadBrandImage('favicon','setFaviconFile','setFaviconPreview'));
document.getElementById('setThemeColorPicker')?.addEventListener('input',e=>{const t=document.getElementById('setThemeColor');if(t)t.value=e.target.value;});
document.getElementById('setThemeColor')?.addEventListener('input',e=>{const p=document.getElementById('setThemeColorPicker');if(p&&/^#[0-9a-fA-F]{6}$/.test(e.target.value))p.value=e.target.value;});
        attachDirtySave('brand','systemBrandForm','systemBrandSaveBtn',async()=>{await saveSystemSettings({company_name:document.getElementById('setCompanyName').value,company_tagline:document.getElementById('setCompanyTagline').value,public_base_url:document.getElementById('setPublicBaseUrl').value,logo_url:document.getElementById('setLogoUrl').value,favicon_url:document.getElementById('setFaviconUrl').value,admin_avatar_url:document.getElementById('setAvatarUrl').value,support_phone:document.getElementById('setSupportPhone').value,whatsapp_number:document.getElementById('setWhatsapp').value,office_address:document.getElementById('setOfficeAddress').value,support_hours:document.getElementById('setSupportHours').value,btrc_license_number:document.getElementById('setBtrcLicense').value,footer_copyright:document.getElementById('setCopyright').value,theme_color:document.getElementById('setThemeColor').value},'systemBrandSaveBtn',null);});
        attachDirtySave('billing','systemBillingForm','systemBillingSaveBtn',async()=>{await saveSystemSettings({grace_period_days:document.getElementById('setGraceDays').value,referral_enabled:document.getElementById('setReferralEnabled')?.checked??true,referral_bonus_amount:document.getElementById('setReferralBonus')?.value||'200',referral_min_first_payment:document.getElementById('setReferralMinPayment')?.value||'0'},'systemBillingSaveBtn',null);});
        (function(){var input=document.getElementById('setGraceDays'),minus=document.getElementById('graceMinus'),plus=document.getElementById('gracePlus'),preview=document.getElementById('gracePreviewText');if(!input||!minus||!plus||!preview)return;function clamp(v){v=parseInt(v,10);if(isNaN(v))v=0;return Math.max(0,Math.min(7,v));}function dhakaToday(){var p=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Dhaka',day:'2-digit',month:'2-digit',year:'numeric'}).formatToParts(new Date()),o={};p.forEach(function(x){o[x.type]=x.value;});return new Date(Date.UTC(+o.year,+o.month-1,+o.day));}function fmt(d){return new Intl.DateTimeFormat('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'}).format(d);}window.updateGracePreview=function(){var g=clamp(input.value);input.value=g;minus.disabled=g<=0;plus.disabled=g>=7;var start=dhakaToday(),cut=new Date(start.getTime()+g*86400000);preview.innerHTML=g===0?'Example &mdash; validity ends <strong>'+fmt(start)+'</strong> &rarr; line cut <strong>'+fmt(cut)+'</strong> at 12:00 AM (Asia/Dhaka).':'Example &mdash; validity ends <strong>'+fmt(start)+'</strong> &rarr; line stays on for <strong>'+g+' day'+(g>1?'s':'')+'</strong>, cut <strong>'+fmt(cut)+'</strong> at 12:00 AM (Asia/Dhaka).';};minus.addEventListener('click',function(){input.value=clamp(input.value)-1;window.updateGracePreview();});plus.addEventListener('click',function(){input.value=clamp(input.value)+1;window.updateGracePreview();});input.addEventListener('input',window.updateGracePreview);input.addEventListener('change',window.updateGracePreview);window.updateGracePreview();})();
        function collectNotificationPayload(){
          const mode=document.getElementById('setSmsMode').value;
          const payload={
            sms_provider_mode:mode,sms_gateway_mode:mode,sms_provider_preset:document.getElementById('smsProviderPreset').value,
            sms_sender_id:document.getElementById('setSmsSender').value,sms_api_url:document.getElementById('setSmsApiUrl').value,sms_api_method:document.getElementById('setSmsApiMethod').value,
            sms_http_param_mapping:JSON.stringify(collectNotificationMapping('smsMappingRows')),
            sms_device_webhook_url:document.getElementById('setSmsDeviceUrl').value,sms_device_url:document.getElementById('setSmsDeviceUrl').value,
            sms_device_http_method:document.getElementById('smsDeviceMethod').value,sms_device_param_mapping:JSON.stringify(collectNotificationMapping('smsDeviceMappingRows')),
            notification_channel_sms_enabled:document.getElementById('notifySmsEnabled').checked,
            notification_channel_whatsapp_enabled:document.getElementById('notifyWhatsappEnabled').checked,


            notification_channel_email_enabled:document.getElementById('notifyEmailEnabled').checked,
            email_provider_mode:document.getElementById('emailProviderMode')?.value||'resend',
            email_from_name:document.getElementById('emailFromName').value,
            email_from_address:document.getElementById('emailFromAddress').value,
            email_reply_to:document.getElementById('emailReplyTo')?.value||'',
            smtp_host:document.getElementById('smtpHost').value,smtp_port:document.getElementById('smtpPort').value,smtp_secure:document.getElementById('smtpSecure').checked,smtp_username:document.getElementById('smtpUsername').value,

          };
          document.querySelectorAll('.notify-rule').forEach(el=>{payload['notification_rule_'+el.dataset.type+'_'+el.dataset.event+'_'+el.dataset.channel+'_enabled']=el.checked;});
          if(document.getElementById('oltOutageAlertEnabled'))payload.olt_outage_alert_enabled=document.getElementById('oltOutageAlertEnabled').checked;
          if(document.getElementById('oltOutageMinOfflineCount'))payload.olt_outage_min_offline_count=document.getElementById('oltOutageMinOfflineCount').value;
          if(document.getElementById('oltOutageCooldownMinutes'))payload.olt_outage_cooldown_minutes=document.getElementById('oltOutageCooldownMinutes').value;
          if(document.getElementById('oltOutageAlertPhones'))payload.olt_outage_alert_phones=document.getElementById('oltOutageAlertPhones').value;
          if(document.getElementById('oltOutageAlertEmails'))payload.olt_outage_alert_emails=document.getElementById('oltOutageAlertEmails').value;
          if(document.getElementById('routerHealthAlertEnabled'))payload.router_health_alert_enabled=document.getElementById('routerHealthAlertEnabled').checked;
          if(document.getElementById('routerCpuThresholdPct'))payload.router_cpu_threshold_pct=document.getElementById('routerCpuThresholdPct').value;
          if(document.getElementById('routerRamThresholdPct'))payload.router_ram_threshold_pct=document.getElementById('routerRamThresholdPct').value;
          if(document.getElementById('routerWanThresholdPct'))payload.router_wan_threshold_pct=document.getElementById('routerWanThresholdPct').value;
          if(document.getElementById('routerHealthCooldownMinutes'))payload.router_health_cooldown_minutes=document.getElementById('routerHealthCooldownMinutes').value;
          const apiKey=document.getElementById('setSmsApiKey').value,deviceToken=document.getElementById('setSmsDeviceToken').value,smtpPassword=document.getElementById('smtpPassword').value,resendApiKey=document.getElementById('resendApiKey')?.value||'';
          if(apiKey)payload.sms_api_key=apiKey;if(deviceToken)payload.sms_device_token=deviceToken;if(smtpPassword)payload.smtp_password=smtpPassword;if(resendApiKey)payload.resend_api_key=resendApiKey;
          return payload;
        }
        async function saveNotificationHub(){
          await saveSystemSettings(collectNotificationPayload(),'systemSmsSaveBtn',null);

        }
        async function runEmailTest(){
          const button=document.getElementById("emailTestBtn"),result=document.getElementById("emailTestResult");
          const to=document.getElementById("emailTestRecipient").value.trim(),subject=document.getElementById("emailTestSubject").value.trim();
          if(!to||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)){result.className="alert alert-warning py-2 small mb-0";result.textContent="Enter a valid recipient email address.";return;}
          if(!subject){result.className="alert alert-warning py-2 small mb-0";result.textContent="Enter a test email subject.";return;}
          const run=async()=>{
            result.className="alert alert-info py-2 small mb-0";result.textContent="Sending test email via active provider…";
            try{
              const response=await fetch("/api/settings/notifications/email/test",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify({to,subject}),cache:"no-store"});
              const data=await response.json().catch(()=>({message:"Invalid server response"}));
              if(!response.ok||!data.success)throw new Error(data.message||data.error||data.details?.error||"Email provider test failed.");
              result.className="alert alert-success py-2 small mb-0";result.textContent=data.message||"Test email sent successfully.";
            }catch(error){result.className="alert alert-danger py-2 small mb-0";result.textContent=error.message||"Email provider test failed.";}
          };
          if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:"Sending…"});
          return run();
        }
        document.getElementById("resendApiKeyToggle")?.addEventListener("click",()=>{
          const input=document.getElementById("resendApiKey"),button=document.getElementById("resendApiKeyToggle"),show=input.type==="password";
          input.type=show?"text":"password";button.innerHTML=show?'<i class="bi bi-eye-slash"></i>':'<i class="bi bi-eye"></i>';button.setAttribute("aria-label",show?"Hide Resend API key":"Show Resend API key");
        });
        document.getElementById("smtpPasswordToggle")?.addEventListener("click",()=>{
          const input=document.getElementById("smtpPassword"),button=document.getElementById("smtpPasswordToggle"),show=input.type==="password";
          input.type=show?"text":"password";button.innerHTML=show?'<i class="bi bi-eye-slash"></i>':'<i class="bi bi-eye"></i>';button.setAttribute("aria-label",show?"Hide SMTP password":"Show SMTP password");
        });
        document.getElementById("emailTestBtn")?.addEventListener("click",runEmailTest);
        async function showNotificationTestLog(title,data){
          const modal=document.getElementById('notificationTestLogModal'),heading=document.getElementById('notificationTestLogTitle'),pre=document.getElementById('notificationTestLogBody');
          if(!modal||!heading||!pre){window.alert(title+'\n'+JSON.stringify(data,null,2));return;}
          heading.textContent=title;pre.textContent=JSON.stringify(data,null,2);
          if(window.bootstrap?.Modal)window.bootstrap.Modal.getOrCreateInstance(modal).show();else window.alert(title+'\n'+pre.textContent);
        }
        async function runNotificationTest(channel,extra={}){
          const button=document.getElementById('notifySmsTestBtn');
          const resultEl=document.getElementById('systemSmsResult');
          const run=async()=>{
            try{
              await saveNotificationHub();
              const to=channel==='sms'?document.getElementById('notifySmsTestTo').value:channel==='whatsapp'?document.getElementById('notifySmsTestTo').value:'';
              const message=channel==='sms'?document.getElementById('notifySmsTestMessage').value:((document.body.dataset.voucherBrand||'')+' test notification').trim()||'Test notification';
              const response=await fetch('/api/settings/notifications/test',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({channel,to,message,...extra}),cache:'no-store'});
              const data=await response.json().catch(()=>({}));if(!response.ok||!data.success)throw new Error(data.message||data.error||'Test notification failed.');
              if(resultEl)resultEl.textContent='Test request completed.';await showNotificationTestLog(channel.toUpperCase()+' test response',data);
            }catch(error){if(resultEl)resultEl.textContent=error.message||'Test notification failed.';await showNotificationTestLog(channel.toUpperCase()+' test error',{success:false,error:error.message||String(error)});}
          };
          if(window.FazDirtySave&&window.FazDirtySave.runAction&&button)return window.FazDirtySave.runAction(button,run,{busyLabel:'Testing…'});
          return run();
        }
        let whatsappStatusPollTimer=null;
        let whatsappPairingPending=false;
        let whatsappConnectedToastShown=false;
        let whatsappStatusPollInFlight=false;
        function stopWhatsAppStatusPolling(){
          if(whatsappStatusPollTimer!==null){window.clearInterval(whatsappStatusPollTimer);whatsappStatusPollTimer=null;}
          whatsappStatusPollInFlight=false;
        }
        function startWhatsAppStatusPolling(){
          if(whatsappStatusPollTimer!==null)return;
          whatsappStatusPollTimer=window.setInterval(async()=>{
            if(whatsappStatusPollInFlight)return;
            whatsappStatusPollInFlight=true;
            try{await refreshWhatsAppStatus();}catch(_){}finally{whatsappStatusPollInFlight=false;}
          },2000);
        }
        function notifyWhatsAppConnected(){
          const text='🎉 WhatsApp Device Connected Successfully!';
          if(typeof showCustomerActionToast==='function')showCustomerActionToast(text);
          else if(typeof window.toast==='function')window.toast(text);
          else window.alert(text);
        }
        async function refreshWhatsAppStatus(){
          const pill=document.getElementById('whatsappStatusPill'),wrap=document.getElementById('whatsappQrWrap'),message=document.getElementById('whatsappStatusMessage');
          try{
            const response=await fetch('/api/settings/notifications/whatsapp/status',{credentials:'same-origin',cache:'no-store',headers:{'Accept':'application/json'}});
            const data=await response.json();
            if(!response.ok||!data.success)throw new Error(data.message||data.error||'Unable to read WhatsApp status (HTTP '+response.status+').');
            const s=data.status||{};
            const banner=document.getElementById('whatsappDisconnectedBanner');
            const waEnabled=Boolean(document.getElementById('notifyWhatsappEnabled')?.checked);
            if(banner){
              const showBanner=waEnabled&&!s.connected&&s.connection!=='owned_elsewhere';
              banner.classList.toggle('d-none',!showBanner);
              banner.classList.toggle('d-flex',showBanner);
            }
            const wasPairing=whatsappPairingPending||Boolean(wrap?.querySelector('img'))||s.connection==='connecting';
            if(pill){pill.textContent=s.connected?'Active & Ready':(s.connection==='owned_elsewhere'?'Connected on other server':(s.connection||'Disconnected'));pill.className='badge '+(s.connected?'text-bg-success':(['error','reconnect_required'].includes(s.connection)?'text-bg-danger':'text-bg-secondary'));if(s.connected){pill.style.boxShadow='0 0 0 .2rem rgba(25,135,84,.18)';}else{pill.style.boxShadow='none';}}
            const account=s.account||null,accountCard=document.getElementById('whatsappAccountCard');
            if(accountCard){accountCard.style.display=s.connected?'block':'none';}const unlinkBtn=document.getElementById('whatsappUnlinkBtn');if(unlinkBtn)unlinkBtn.style.display=account?'':'none';
            const phoneEl=document.getElementById('whatsappAccountPhone'),nameEl=document.getElementById('whatsappAccountName'),linkedEl=document.getElementById('whatsappLinkedSince'),readyEl=document.getElementById('whatsappSocketReady');
            if(phoneEl)phoneEl.textContent=account?.phone||'Unavailable';
            if(nameEl)nameEl.textContent=account?.name||'Name not provided by WhatsApp';
            if(linkedEl){const d=account?.linkedSince?new Date(account.linkedSince):null;linkedEl.textContent=d&&!Number.isNaN(d.getTime())?new Intl.DateTimeFormat('en-GB',{dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Dhaka'}).format(d)+' (BDT)':'Unavailable';}
            if(readyEl){readyEl.textContent=s.connected?(s.socketStatus||'Active & Ready'):(s.socketStatus||s.connection||'Not ready');readyEl.className='badge '+(s.connected?'text-bg-success':'text-bg-secondary');}
            const testBtn=document.getElementById('whatsappTestBtn');if(testBtn)testBtn.disabled=!s.connected;
            if(wrap){wrap.replaceChildren();if(s.qrDataUrl){const img=document.createElement('img');img.src=s.qrDataUrl;img.alt='Scan this QR code with WhatsApp Linked Devices';img.width=280;img.height=280;img.className='img-fluid';wrap.append(img);const p=document.createElement('p');p.className='small text-muted mt-2 mb-0';p.textContent='WhatsApp → Linked devices → Link a device';wrap.append(p);}else{const p=document.createElement('p');p.className='small text-muted mb-0';p.textContent=s.connected?'WhatsApp device is linked and ready.':(!account?'No WhatsApp device is linked. Press Connect / Reconnect and scan the QR code to link a device.':(s.connection==='owned_elsewhere'?'WhatsApp is connected on the other server and working. No action is needed here.':(s.lastError||('WhatsApp status: '+(s.connection||'disconnected')+'. Press Connect / Reconnect if pairing is needed.'))));wrap.append(p);}}
            if(message){message.className='small mt-2 '+(s.connected?'text-success':(s.connection==='owned_elsewhere'?'text-muted':(s.lastError?'text-danger':'text-muted')));message.textContent=s.connected?'🎉 WhatsApp Device Connected Successfully!':(s.connection==='owned_elsewhere'?'WhatsApp is connected on the other server and working. No action is needed here.':(s.lastError||('WhatsApp status refreshed: '+(s.connection||'disconnected')+'.')));}
            if(s.connected){
              stopWhatsAppStatusPolling();
              whatsappPairingPending=false;
              if(wrap)wrap.replaceChildren();
              if(wasPairing&&!whatsappConnectedToastShown){whatsappConnectedToastShown=true;notifyWhatsAppConnected();}
            }else if(s.qrDataUrl||s.connection==='connecting'){
              whatsappPairingPending=true;
              startWhatsAppStatusPolling();
            }else if(['error','owned_elsewhere','reconnect_required','disconnected'].includes(s.connection)&&!s.qrDataUrl){
              stopWhatsAppStatusPolling();
            }
            return s;
          }catch(error){if(message){message.className='small mt-2 text-danger';message.textContent='Status refresh failed: '+(error.message||'WhatsApp status unavailable.');}throw error;}
        }
        document.getElementById('whatsappBannerReconnectBtn')?.addEventListener('click',()=>setNotificationTab('whatsapp'));
        document.querySelectorAll('[data-notify-tab]').forEach(button=>button.addEventListener('click',()=>setNotificationTab(button.dataset.notifyTab)));
        document.getElementById('setSmsMode')?.addEventListener('change',toggleSmsProviderFields);
        document.getElementById('smsProviderPreset')?.addEventListener('change',()=>{const p=document.getElementById('smsProviderPreset').value;const url=document.getElementById('setSmsApiUrl'),method=document.getElementById('setSmsApiMethod');const presetUrls=['https://api.greenweb.com.bd/api.php','https://api.sms.net.bd/sendsms','https://msg.elitbuzz-bd.com/smsapi'];const defaults={greenweb:'https://api.greenweb.com.bd/api.php',alpha_sms:'https://api.sms.net.bd/sendsms',elitbuzz:'https://msg.elitbuzz-bd.com/smsapi',custom:''};if(url&&(!url.value||presetUrls.includes(url.value)))url.value=defaults[p]||'';if(method&&p!=='custom')method.value='POST_FORM';const mapping=p==='greenweb'?{token:'{token}',to:'{to}',message:'{message}',senderid:'{sender_id}'}:p==='alpha_sms'?{api_key:'{token}',to:'{to}',msg:'{message}',sender_id:'{sender_id}'}:p==='elitbuzz'?{api_key:'{token}',type:'text',contacts:'{to}',msg:'{message}',senderid:'{sender_id}'}:{to:'{to}',message:'{message}',token:'{token}',sender_id:'{sender_id}'};renderNotificationMapping('smsMappingRows',mapping);});
        document.getElementById('smsMappingAdd')?.addEventListener('click',()=>addNotificationMapping('smsMappingRows'));
        document.getElementById('smsDeviceMappingAdd')?.addEventListener('click',()=>addNotificationMapping('smsDeviceMappingRows'));
        attachDirtySave('sms','systemSmsForm','systemSmsSaveBtn',async()=>{await saveNotificationHub();},{excludeIds:['notifySmsTestTo','notifySmsTestMessage','smsHistoryUserType','smsHistorySearch','smsHistoryChannel','smsHistoryStatus','smsHistoryEvent','smsHistoryFrom','smsHistoryTo','smsHistorySelectPage','whatsappTestTo','whatsappTestMessage','emailTestRecipient','emailTestSubject'],excludeSelector:'.sms-history-select'});
        document.getElementById('notifySmsTestBtn')?.addEventListener('click',()=>runNotificationTest('sms'));
        document.getElementById('whatsappConnectBtn')?.addEventListener('click',async e=>{const b=e.currentTarget;b.disabled=true;whatsappPairingPending=true;whatsappConnectedToastShown=false;startWhatsAppStatusPolling();try{const r=await fetch('/api/settings/notifications/whatsapp/connect',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:'{}',cache:'no-store'}),d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'WhatsApp connection failed.');await refreshWhatsAppStatus();}catch(error){stopWhatsAppStatusPolling();document.getElementById('whatsappStatusMessage').textContent=error.message||'WhatsApp connection failed.';}finally{b.disabled=false;}});
        document.getElementById('whatsappStatusBtn')?.addEventListener('click',async e=>{
          const button=e.currentTarget,originalText=button.dataset.originalText||button.textContent;
          button.dataset.originalText=originalText;button.disabled=true;button.innerHTML='<span class="spinner-border spinner-border-sm me-1" role="status" aria-hidden="true"></span>Checking…';
          const message=document.getElementById('whatsappStatusMessage');
          if(message){message.className='small mt-2 text-muted';message.textContent='Checking WhatsApp gateway status…';}
          try{await refreshWhatsAppStatus();}
          catch(_){}
          finally{button.disabled=false;button.textContent=originalText;}
        });
        document.getElementById('whatsappTestBtn')?.addEventListener('click',async e=>{
          const button=e.currentTarget,resultEl=document.getElementById('whatsappTestResult');
          const to=String(document.getElementById('whatsappTestTo')?.value||'').trim();
          const message=String(document.getElementById('whatsappTestMessage')?.value||'').trim();
          if(!to||!message){if(resultEl)resultEl.textContent='Enter a recipient number and test message first.';return;}
          button.disabled=true;if(resultEl)resultEl.textContent='Sending test message…';
          try{
            const response=await fetch('/api/settings/notifications/whatsapp/test',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify({to,message}),cache:'no-store'});
            const data=await response.json();if(!response.ok||!data.success)throw new Error(data.message||data.error||'WhatsApp test failed.');
            if(resultEl)resultEl.textContent='Gateway accepted the test message. Message ID: '+(data.result?.messageId||'not returned');
            await showNotificationTestLog('WhatsApp test response',data);
          }catch(error){if(resultEl)resultEl.textContent=error.message||'WhatsApp test failed.';await showNotificationTestLog('WhatsApp test error',{success:false,error:error.message||String(error)});}
          finally{button.disabled=false;await refreshWhatsAppStatus();}
        });
        document.getElementById('whatsappUnlinkBtn')?.addEventListener('click',async e=>{if(!window.confirm('Unlink WhatsApp? This deletes the saved WhatsApp login. Notifications will stop until you scan the QR code again to re-link the device.'))return;const b=e.currentTarget;b.disabled=true;try{const r=await fetch('/api/settings/notifications/whatsapp/unlink',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:'{}',cache:'no-store'}),d=await r.json();if(!r.ok||!d.success)throw new Error(d.message||'Unable to unlink WhatsApp.');await refreshWhatsAppStatus();}catch(error){document.getElementById('whatsappStatusMessage').textContent=error.message||'Unlink failed.';}finally{b.disabled=false;}});


        let hotspotWebhookSettingsLoaded=false;
        function renderWebhookEndpointDisplay(){
            const input=document.getElementById('paymentWebhookUrl'),display=document.getElementById('webhookEndpointDisplay');
            if(!input||!display)return;
            const value=String(input.value||'').trim();
            display.textContent=!value?'Enter a custom path or full URL':(value.startsWith('/')?(window.location.origin||'')+value:value);
        }
        async function loadHotspotWebhookSettings(){
            const form=document.getElementById('paymentWebhookSettingsForm');if(!form||hotspotWebhookSettingsLoaded)return;
            const result=document.getElementById('paymentWebhookSettingsResult');
            try{const response=await jsonFetch('/api/settings/hotspot-webhook'),s=response.settings||response.data||response;const url=document.getElementById('paymentWebhookUrl'),secret=document.getElementById('paymentWebhookSecret'),enabled=document.getElementById('paymentWebhookEnabled');const savedUrl=s.webhookUrl??s.personal_payment_webhook_url??s.url;const rawEnabled=s.webhookEnabled??s.personal_payment_webhook_enabled??s.enabled;const isEnabled=rawEnabled===true||String(rawEnabled).trim().toLowerCase()==='true'||rawEnabled===1||rawEnabled==='1';if(url)url.value=savedUrl==null||String(savedUrl)===''?'/api/webhooks/macrodroid-sms':String(savedUrl);if(enabled)enabled.checked=isEnabled;if(secret)secret.value='';renderWebhookEndpointDisplay();const status=document.getElementById('paymentWebhookStatus');if(status){status.textContent=isEnabled?'Enabled':'Disabled';status.className='badge ms-auto '+(isEnabled?'bg-success':'bg-secondary');}const hint=document.getElementById('paymentWebhookSecretHint');if(hint)hint.textContent=s.secretConfigured?'A secret is already saved. Leave this field blank to keep it unchanged.':'No secret is saved yet.';hotspotWebhookSettingsLoaded=true;}catch(error){if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=error.message||'Unable to load Hotspot Webhook settings.';}}
        }
        // Hydrate persisted payment settings on initial page load and whenever the Payments tab is opened.
        // This script is inline near the end of the document, so handle both loading states.
        function hydratePaymentSettingsOnReady(){
            loadHotspotWebhookSettings();
            loadGeneralSettings(true);
        }
        if(document.readyState==='loading'){
            document.addEventListener('DOMContentLoaded',hydratePaymentSettingsOnReady,{once:true});
        }else{
            hydratePaymentSettingsOnReady();
        }
        document.querySelectorAll('[data-settings-tab="payments"]').forEach(tab=>tab.addEventListener('click',()=>{
            loadHotspotWebhookSettings();
            loadGeneralSettings(true);
        }));
        document.getElementById('paymentWebhookUrl')?.addEventListener('input',renderWebhookEndpointDisplay);
        document.getElementById('copyWebhookEndpointBtn')?.addEventListener('click',async function(){
            const endpoint=document.getElementById('webhookEndpointDisplay')?.textContent||'';
            const result=document.getElementById('paymentWebhookSettingsResult');
            try{await navigator.clipboard.writeText(endpoint);if(result){result.className='small mt-3 text-success fw-semibold';result.textContent='Full webhook endpoint copied.';}}
            catch(_){if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent='Copy failed. Select and copy the endpoint shown above.';}}
        });
        let liveHotspotProfiles=[];
        async function loadHotspotProfileSettings(){
            const status=document.getElementById('hotspotProfileSyncStatus'),result=document.getElementById('hotspotProfileSettingsResult');
            try{
                if(status){status.textContent='Syncing…';status.className='badge bg-info ms-auto';}
                const response=await jsonFetch('/api/settings/hotspot-profiles');
                liveHotspotProfiles=Array.isArray(response.profiles)?response.profiles:[];
                const rows=document.getElementById('hotspotPriceProfileRows');
                if(!liveHotspotProfiles.length)throw new Error('No Hotspot profiles were returned by MikroTik.');
                if(rows)rows.innerHTML=liveHotspotProfiles.map(p=>{
                    const quota=Number(p.limitBytesTotal||0);
                    const quotaLabel=quota>0?(quota/1073741824).toLocaleString(undefined,{maximumFractionDigits:2})+' GB':'—';
                    const validity=p.validityLabel||p.sessionTimeout||'Not configured';
                    return '<tr><td class="fw-semibold">'+escapeHtml(p.name)+'</td><td><span class="badge text-bg-light border">৳'+Number(p.price||0).toFixed(2)+'</span></td><td>'+escapeHtml(validity)+'</td><td>'+escapeHtml(p.rateLimit||'Not set')+'</td><td>'+escapeHtml(quotaLabel)+'</td></tr>';
                }).join('');
                const source=document.getElementById('hotspotProfileSource');if(source)source.textContent='Live MikroTik profiles + database metadata · '+liveHotspotProfiles.length+' profiles · Last synced '+new Date().toLocaleTimeString();
                if(status){status.textContent='Synced';status.className='badge bg-success ms-auto';}
                if(result){result.className='small mt-3 text-muted';result.textContent='Automatically refreshed. Profile price or validity edits are used by the next payment verification.';}
            }catch(error){if(status){status.textContent='Unavailable';status.className='badge bg-danger ms-auto';}if(result){result.className='small mt-3 text-danger fw-semibold';result.textContent=error.message||'Unable to load live Hotspot profiles.';}}
        }
        function escapeHtml(value){return String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));}
        document.getElementById('hotspotProfilesRefreshBtn')?.addEventListener('click',loadHotspotProfileSettings);

