/* Router onboarding block: originally after its modal markup, so defer until DOM ready. */
document.addEventListener('DOMContentLoaded', function () {
(function(){
      const form=document.getElementById('mikrotikAddRouterForm');
      if(!form || form.dataset.initialized==='1') return;
      form.dataset.initialized='1';
      const $=id=>document.getElementById(id);
      const modalElement=$('mikrotikAddRouterModal');
      const vpn=$('routerVpnClient'),host=$('routerDeviceHost'),port=$('routerDevicePort'),ssl=$('routerDeviceSsl');
      const endpoint=()=>JSON.stringify([host.value.trim().toLowerCase(),Number(port.value),$('routerDeviceUsername').value.trim(),ssl.checked]);
      let originalEndpoint='', vpnRequest=0;
      function updatePassword(){
        const keep=form.dataset.routerId && endpoint()===originalEndpoint;
        $('routerDevicePassword').required=!keep;
        $('routerPasswordHint').textContent=keep?'Leave blank to keep the existing password.':
          form.dataset.routerId?'Enter a new password for the changed endpoint.':'Password required.';
        $('routerDevicePassword').placeholder=keep?'Keep existing password':'RouterOS API password';
      }
      form.addEventListener('input',updatePassword);
      ssl.addEventListener('change',()=>{
        if(!port.value || [8728,8729].includes(Number(port.value))) port.value=ssl.checked?'8729':'8728';
        updatePassword();
        invalidateTest();
      });
      host.addEventListener('input',()=>{ if(vpn.selectedOptions[0]?.dataset.ip!==host.value.trim()) vpn.value=''; });
      vpn.addEventListener('change',()=>{
        if(!vpn.value) return;
        host.value=vpn.selectedOptions[0].dataset.ip;
        host.dispatchEvent(new Event('input',{bubbles:true}));
      });
      async function loadVpnClients(){
        const seq=++vpnRequest;
        vpn.replaceChildren(new Option('Manual host',''));
        if(!vpn.dataset.tenant) return;
        try{
          const response=await fetch('/api/vpn/clients?provider=linux_hybrid',{cache:'no-store'});
          if(!response.ok) throw new Error();
          const data=await response.json();
          if(seq!==vpnRequest) return;
          for(const c of data.clients||[]){
            if(String(c.tenantId)!==vpn.dataset.tenant || !c.staticIp?.startsWith('10.190.') || c.deletePending ||
              !['provisioned','online','offline'].includes(c.dbStatus) || (c.autoSuspend && Date.parse(c.expiresAt)<=Date.now())) continue;
            const option=new Option(c.label+' - '+c.staticIp,String(c.id));
            option.dataset.ip=c.staticIp;
            vpn.add(option);
          }
          const saved=Array.from(vpn.options).find(o=>o.value===form.dataset.vpnClientId && o.dataset.ip===host.value.trim());
          vpn.value=saved?.value || '';
        }catch{if(seq===vpnRequest) vpn.options[0].text='Manual host (VPN list unavailable)';}
      }
      let modalOpener=null;
      modalElement?.addEventListener('show.bs.modal',()=>{
        modalOpener=document.activeElement;
        originalEndpoint=endpoint();
        updatePassword();
        loadVpnClients();
      });
      modalElement?.addEventListener('hide.bs.modal',()=>{
        if(modalElement.contains(document.activeElement)) document.activeElement.blur();
      });
      let testedFingerprint='',testedVerificationToken='',routerDirtyApi=null;
      const fields=['routerDeviceName','routerDeviceHost','routerDevicePort','routerDeviceUsername','routerDevicePassword','routerDeviceTimeout','routerDeviceSsl'];
      function fingerprint(){return fields.map(id=>$(id).type==='checkbox'?String($(id).checked):String($(id).value||'')).join('|');}
      function isTestVerified(){return Boolean(testedFingerprint&&testedFingerprint===fingerprint()&&testedVerificationToken);}
      function invalidateTest(){testedFingerprint='';testedVerificationToken='';$('routerDeviceSaveBtn').disabled=true;$('routerDeviceTestDetails').classList.add('d-none');if(routerDirtyApi)routerDirtyApi.check();}
      function result(message,kind,icon){const el=$('routerDeviceTestResult');el.className='alert alert-'+kind+' mb-0 py-2';el.textContent='';const i=document.createElement('i');i.className='bi '+icon+' me-1';el.appendChild(i);el.appendChild(document.createTextNode(message));}
      fields.forEach(id=>$(id).addEventListener('input',invalidateTest));
      $('routerDeviceTogglePassword').addEventListener('click',()=>{const p=$('routerDevicePassword'),show=p.type==='password';p.type=show?'text':'password';$('routerDeviceTogglePassword').innerHTML='<i class="bi '+(show?'bi-eye-slash':'bi-eye')+'"></i>';$('routerDeviceTogglePassword').setAttribute('aria-label',show?'Hide password':'Show password');});
      function validHost(value){const h=String(value||'').trim();if(!h||/[\s/@?#]/.test(h)||h.includes('://'))return false;const ipv4=/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h);if(ipv4)return h.split('.').every(x=>Number(x)<=255);return /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/.test(h);}
      $('routerDevicePort').addEventListener('change',()=>{
        const port=Number($('routerDevicePort').value);
        if(port===8728 || port===8729) $('routerDeviceSsl').checked=port===8729;
        updatePassword();
        invalidateTest();
      });
      function payload(){return {router_id:form.dataset.routerId||undefined,vpn_client_id:vpn.value||undefined,use_ssl:$('routerDeviceSsl').checked,router_name:$('routerDeviceName').value.trim(),host:$('routerDeviceHost').value.trim(),api_port:Number($('routerDevicePort').value),username:$('routerDeviceUsername').value.trim(),password:$('routerDevicePassword').value,timeout:Math.min(Number($('routerDeviceTimeout').value)||30000,30000)};}
      $('routerDeviceTestBtn').addEventListener('click',async()=>{
        invalidateTest();
        const data=payload();
        if(!data.router_name||!validHost(data.host)||!data.username||($('routerDevicePassword').required&&!data.password)){result('Enter a router name, valid IPv4/hostname, username and password.','warning','bi-exclamation-triangle');return;}
        if(!Number.isInteger(data.api_port)||data.api_port<1||data.api_port>65535){result('API port must be between 1 and 65535.','warning','bi-exclamation-triangle');return;}
        const button=$('routerDeviceTestBtn');
        const run=async()=>{
          result('Connecting to RouterOS and reading identity/resources…','info','bi-arrow-repeat');
          const requestController=new AbortController();
          const requestTimeout=setTimeout(()=>requestController.abort(),120000);
          try{
            const response=await fetch('/api/mikrotik/test-connection',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',cache:'no-store',signal:requestController.signal,body:JSON.stringify(data)});
            const body=await response.json().catch(()=>({message:'Invalid server response'}));
            if(!response.ok||!body.success){const message=body.message||'Connection failed.';result(((body.status==='unreachable'||body.code==='CONNECTION_REFUSED'||body.errorCode==='PORT_UNREACHABLE'||body.errorCode==='TIMEOUT')?'Router unreachable: ':(body.status==='auth_failed'||body.code==='AUTH_FAILED'||body.errorCode==='INVALID_CREDENTIALS')?'Invalid credentials: ':'')+message,body.status==='auth_failed'?'danger':'warning',body.status==='auth_failed'?'bi-shield-x':'bi-exclamation-triangle');return;}
            if(!body.verification_token){result('Connection succeeded but the save verification token was missing. Test again.','danger','bi-x-circle');return;}
            if(JSON.stringify(payload())!==JSON.stringify(data) || !modalElement.classList.contains('show')) return;
            testedFingerprint=fingerprint();
            testedVerificationToken=body.verification_token;
            $('routerDeviceLatency').textContent=body.latency_ms+' ms';
            $('routerDeviceBoard').textContent=body.board_model||'Unknown';
            $('routerDeviceVersion').textContent=body.ros_version||'Unknown';
            $('routerDeviceCpu').textContent=body.cpu_load===null?'N/A':body.cpu_load+'%';
            $('routerDeviceArchitecture').textContent=body.architecture||'Unknown';
            $('routerDeviceUptime').textContent=body.uptime||'Unknown';
            $('routerDeviceTestDetails').classList.remove('d-none');
            $('routerDeviceSaveBtn').disabled=false;
            if(routerDirtyApi)routerDirtyApi.check();
            result('Connected to '+(body.identity||'MikroTik')+' successfully. Save is enabled.','success','bi-check-circle-fill');
          }catch(error){
            result(error.name==='AbortError'?'Connection test timed out. Please retry.':(error.message||'Could not reach the server.'),'danger','bi-x-circle');
          }finally{
            clearTimeout(requestTimeout);
          }
        };
        if(window.FazDirtySave&&window.FazDirtySave.runAction)await window.FazDirtySave.runAction(button,run,{busyLabel:'Testing…'});
        else await run();
      });
      const saveRouterDevice=async()=>{
        if(!isTestVerified()){invalidateTest();const msg='Test the current settings successfully before saving.';result(msg,'warning','bi-exclamation-triangle');throw new Error(msg);}
        const routerId=String(form.dataset.routerId||'').trim();
        const editing=Boolean(routerId);
        const url=editing?'/api/mikrotik/devices/'+encodeURIComponent(routerId):'/api/mikrotik/add-device';
        const response=await fetch(url,{method:editing?'PUT':'POST',headers:{'Content-Type':'application/json'},credentials:'same-origin',cache:'no-store',body:JSON.stringify({...payload(),verification_token:testedVerificationToken,public_access_host:$('routerPublicAccessHost').value.trim(),temp_forward_port_range:$('routerTempForwardRange').value.trim()})});
        const body=await response.json().catch(()=>({message:'Invalid server response'}));
        if(response.status===409){
          invalidateTest();
          throw new Error(body.message || 'Router conflict. Check the name and host, then test again.');
        }
        if(!response.ok||!body.success)throw new Error(body.message||'Router could not be saved.');
        result(editing?'Router updated successfully. Its current Active / Inactive state was preserved.':'Router saved successfully as Inactive. The live gateway was not changed.','success','bi-check-circle-fill');
        const modal=bootstrap.Modal.getInstance($('mikrotikAddRouterModal'));
        if(modal)modal.hide();
        form.reset();
        delete form.dataset.routerId;
        invalidateTest();
        if(typeof window.loadDevices==='function')await window.loadDevices();

      };
      if(window.FazDirtySave&&window.FazDirtySave.attach&&$('routerDeviceSaveBtn')){
        routerDirtyApi=window.FazDirtySave.attach({
          container:form,
          button:$('routerDeviceSaveBtn'),
          mode:'create',
          createLabel:'<i class="bi bi-check2-circle me-1"></i>Save Router',
          isDisabled:()=>!isTestVerified(),
          onSave:async()=>{
            try{await saveRouterDevice();}
            catch(error){result(error.message||'Router could not be saved.','danger','bi-x-circle');throw error;}
          }
        });
      }else{
        form.addEventListener('submit',async event=>{
          event.preventDefault();
          const button=$('routerDeviceSaveBtn');
          button.disabled=true;
          button.innerHTML='<span class="spinner-border spinner-border-sm me-1"></span>Saving…';
          let savedOk=false;
          try{
            await saveRouterDevice();
            savedOk=true;
          }catch(error){
            result(error.message||'Router could not be saved.','danger','bi-x-circle');
          }finally{
            button.innerHTML='<i class="bi bi-check2-circle me-1"></i>Save Router';
            button.disabled=savedOk||!isTestVerified();
          }
        });
      }
      $('mikrotikAddRouterModal').addEventListener('hidden.bs.modal',()=>{
        if(modalOpener?.isConnected) modalOpener.focus({preventScroll:true});
        modalOpener=null;
        ++vpnRequest;
        delete form.dataset.vpnClientId;
        form.reset();
        delete form.dataset.routerId;
        const title=$('mikrotikAddRouterTitle');
        if(title)title.textContent='Add MikroTik Router';
        $('routerDevicePassword').type='password';
        $('routerDevicePassword').required=true;
        $('routerDevicePassword').placeholder='RouterOS API password';
        if(routerDirtyApi)routerDirtyApi.setMode('create','<i class="bi bi-check2-circle me-1"></i>Save Router');
        invalidateTest();
        result('Enter the connection details, then test the connection before saving.','secondary','bi-info-circle');
      });
    })();
});

/* FAZ theme toggle (P0-2) */
(function () {
  function syncIcon() {
    var btn = document.getElementById('fazThemeToggle');
    if (!btn) return;
    var dark = document.documentElement.dataset.theme === 'dark';
    btn.innerHTML = '<i class="bi ' + (dark ? 'bi-sun' : 'bi-moon-stars') + '" aria-hidden="true"></i>';
    btn.setAttribute('aria-pressed', dark ? 'true' : 'false');
  }
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function (e) {
      var saved = null;
      try { saved = localStorage.getItem('faz-theme'); } catch (err) {}
      if (saved === 'dark' || saved === 'light') return;
      var next = e.matches ? 'dark' : 'light';
      document.documentElement.dataset.theme = next;
      document.documentElement.setAttribute('data-bs-theme', next);
      syncIcon();
    });
  } catch (e) {}
  document.addEventListener('DOMContentLoaded', function () {
    syncIcon();
    var btn = document.getElementById('fazThemeToggle');
    if (!btn || btn.dataset.fazBound === '1') return;
    btn.dataset.fazBound = '1';
    btn.addEventListener('click', function () {
      var next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      document.documentElement.setAttribute('data-bs-theme', next);
      try { localStorage.setItem('faz-theme', next); } catch (e) {}
      syncIcon();
    });
  });
})();
// Static IP: Pin All Active + individual pin
window.setStaticIp=async function(id,ip,kick){var r=await fetch('/api/customers/'+id+'/static-ip',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ip:ip,kick:!!kick})});var d=await r.json().catch(function(){return {};});if(!r.ok||d.success===false)throw new Error(d.message||'Failed');return d;};

// Global Save feedback for all Save/Update/Submit buttons

// Collapse blank gap above customer toolbar
(function(){var st=document.createElement('style');st.textContent='.customer-toolbar{margin-top:0!important;padding-top:0!important}.customer-toolbar-actions{margin-top:0!important}';document.head.appendChild(st);})();

        // Support Desk 2-column NOC: diagnosis tiles + lineman closeout
        window.loadTicketDiagnosis = async function(id){ return window.jsonFetch('/api/admin/security/tickets/'+id+'/diagnosis'); };
        window.fieldUpdateTicket = async function(id,status,note){ return window.jsonFetch('/api/admin/security/tickets/'+id+'/field-update',{method:'PATCH',body:JSON.stringify({dispatch_status:status,completion_note:note})}); };
