        async function fetchPayments(channel = '') {
            const body = document.getElementById('paymentsBody');
            if (!body) return;
            try {
                const gateway = channel || 'all';
                const data = await jsonFetch('/api/payments/transactions?gateway=' + encodeURIComponent(gateway));
                const rows = (data.transactions || []).slice(0, 500);
                safeSetText('paymentFilterLabel', gateway.toUpperCase());
                body.innerHTML = rows.length ? rows.map(t =>
                    '<tr><td><strong>' + escapeHtml(t.trx_id) + '</strong></td>' +
                    '<td>' + escapeHtml(t.channel || '-') + '</td>' +
                    '<td>৳' + Number(t.amount || 0).toFixed(2) + '</td>' +
                    '<td>' + escapeHtml(t.sender_phone || '-') + '</td>' +
                    '<td><span class="badge ' + (String(t.status || '').toLowerCase() === 'processed' || String(t.status || '').toUpperCase() === 'PAID' ? 'bg-success' : 'bg-secondary') + '">' + escapeHtml(t.status || 'unknown') + '</span></td>' +
                    '<td>' + escapeHtml(t.created_at ? FazDate.formatDateTime(t.created_at) : '-') + '</td></tr>'
                ).join('') : '<tr><td colspan="6" class="text-center py-3 text-muted">No payment records found.</td></tr>';
            } catch (error) {
                body.innerHTML = '<tr><td colspan="6" class="text-center py-3 text-danger">' + escapeHtml(error.message) + '</td></tr>';
            }
        }

        function isAdminDashboardRoute() {
            const path = String(window.location.pathname || '').replace(/\/$/, '') || '/';
            return path === '/admin' || path === '/admin/dashboard';
        }

        async function ensureActiveGatewayVerified() {
            const now = Date.now();
            if (now < Number(window.__fazGatewayCheckUntil || 0)) return window.__fazGatewayVerified;
            if (window.__fazGatewayCheckPromise) return window.__fazGatewayCheckPromise;
            window.__fazGatewayCheckPromise = (async () => {
                const result = await jsonFetch('/api/router/test', { cache: 'no-store', timeout: 12000, silent: true });
                if (result?.checking === true) {
                    window.__fazGatewayVerified = null;
                    window.__fazGatewayCheckUntil = Date.now() + 5000;
                    return null;
                }
                const verified = result?.success === true && result?.degraded !== true;
                window.__fazGatewayVerified = verified;
                window.__fazGatewayCheckUntil = Date.now() + (verified ? 15000 : 5000);
                return verified;
            })();
            try {
                return await window.__fazGatewayCheckPromise;
            } catch (_) {
                window.__fazGatewayVerified = false;
                window.__fazGatewayCheckUntil = Date.now() + 5000;
                return false;
            } finally {
                window.__fazGatewayCheckPromise = null;
            }
        }

        async function refreshDashboard() {
            const dashboard = document.getElementById('view-main-dashboard');
            if (!dashboard || dashboard.style.display === 'none') return;
            if (!isAdminDashboardRoute()) return;
            await Promise.all([pollNocStats(), pollBusinessOverview()]);
        }

        async function loadRouterMetrics() {
            const dashboard = document.getElementById('view-main-dashboard');
            if (!dashboard || dashboard.style.display === 'none' || !isAdminDashboardRoute()) return;
            const gatewayVerified = await ensureActiveGatewayVerified();
            if (gatewayVerified === null) {
                renderRouterLoad({});
                safeSetText('dashboardRoundRouterStatus', 'Checking…');
                const status = document.getElementById('dashboardRouterStatus');
                if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'Checking…'; }
                return;
            }
            if (!gatewayVerified) {
                renderRouterLoad({});
                safeSetText('dashboardRoundRouterStatus', 'Unavailable');
                const status = document.getElementById('dashboardRouterStatus');
                if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'Unavailable'; }
                return;
            }
            try {
                const data = await jsonFetch('/api/router/resources', { cache: 'no-store', timeout: 10000, silent: true });
                if (!data || data.success === false || !data.resources) {
                    renderRouterLoad({});
                    safeSetText('dashboardRoundRouterStatus', 'Metrics unavailable');
                    return;
                }
                const r = data.resources;
                const cpu = Number(r.cpuLoad || 0);
                const ram = Number(r.memoryUsagePercent || 0);
                renderRouterLoad(r);
                const cpuBar = document.getElementById('cpuBar');
                const ramBar = document.getElementById('ramBar');
                if (cpuBar) cpuBar.style.width = Math.min(cpu,100) + '%';
                if (ramBar) ramBar.style.width = Math.min(ram,100) + '%';
                const status = document.getElementById('dashboardRouterStatus');
                if (status) status.className = 'badge bg-success ms-auto';
                safeSetText('dashboardRouterStatus', 'Online');
                safeSetText('dashboardRoundRouterStatus', 'Online');
            } catch (error) {
                renderRouterLoad({});
                safeSetText('dashboardRoundRouterStatus', 'Metrics unavailable');
            }
        }

        function trafficInterfaceRole(item) {
            const signature = [item && item.name, item && item.type, item && item.comment].filter(Boolean).join(' ').toLowerCase();
            if (/(wan|ether|sfp|starlink|pppoe-out|eoip|wireguard|l2tp|sstp|ovpn|openvpn|gre|ipip|ipsec|lte|tunnel|(^|[\s_-])wg(?:\d|[\s_-]|$))/i.test(signature)) return 'wan';
            if (/(bridge|lan|wlan|wifi|wireless)/i.test(signature)) return 'lan';
            return 'wan';
        }

        async function loadInterfaces() {
            if (!(await ensureActiveGatewayVerified())) {
                const status = document.getElementById('dashboardTrafficStatus');
                if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'UNAVAILABLE'; }
                return;
            }
            try {
                const data = await jsonFetch('/api/router/interfaces', { cache: 'no-store', timeout: 12000, silent: true });
                const interfaces = Array.isArray(data.interfaces) ? data.interfaces.filter(item => item && item.name) : [];
                const select = document.getElementById('dashboardInterface');
                if (!select) return;

                const current = select.value;
                const usable = interfaces.map(item => ({
                    ...item,
                    role: trafficInterfaceRole(item),
                    isRunning: item.running === true || String(item.running).toLowerCase() === 'true',
                    isDisabled: item.disabled === true || String(item.disabled).toLowerCase() === 'true'
                }));
                select.innerHTML = usable.map(item =>
                    '<option value="' + escapeHtml(item.name) + '" data-role="' + item.role + '" data-running="' + (item.isRunning ? '1' : '0') + '">' +
                    escapeHtml(item.name) + ' · ' + item.role.toUpperCase() + (item.isRunning ? ' · RUNNING' : '') +
                    (item.isDisabled ? ' · DISABLED' : '') + '</option>'
                ).join('');

                const isPreferredWan = item => /(starlink|pppoe-out|wireguard|eoip|(^|[\s_-])wg(?:\d|[\s_-]|$))/i.test([item.name, item.type, item.comment].join(' '));
                const isPhysicalWan = item => /(ether|sfp)/i.test([item.name, item.type].join(' '));
                const running = usable.filter(item => item.isRunning && !item.isDisabled);
                const candidates = [
                    usable.find(item => item.name === current && !item.isDisabled),
                    running.filter(item => item.role === 'wan').sort((a, b) =>
                        (isPreferredWan(a) ? 0 : isPhysicalWan(a) ? 1 : 2) -
                        (isPreferredWan(b) ? 0 : isPhysicalWan(b) ? 1 : 2)
                    )[0],
                    running.find(isPhysicalWan),
                    running[0],
                    usable.find(item => !item.isDisabled),
                    usable[0]
                ].filter(Boolean);
                const selected = candidates[0];
                if (!selected) {
                    select.innerHTML = '<option value="">No interfaces returned by MikroTik</option>';
                    safeSetText('nocInterfacePill', 'No interfaces detected');
                    const status = document.getElementById('dashboardTrafficStatus');
                    if (status) { status.className = 'badge bg-warning text-dark'; status.textContent = 'NO INTERFACES'; }
                    return;
                }

                select.value = selected.name;
                select.dataset.nocOptionsLoaded = '1';
                safeSetText('nocInterfacePill', 'Interface: ' + selected.name);
                void pollTraffic();
            } catch (error) {
                console.error('[Traffic] Interface inventory unavailable:', error);
                const status = document.getElementById('dashboardTrafficStatus');
                if (status) { status.className = 'badge bg-warning text-dark'; status.textContent = 'RETRYING'; }
            }
        }

        async function pollTraffic() {
            if (trafficPollInFlight) return;
            const dashboard = document.getElementById('view-main-dashboard');
            if (!dashboard || dashboard.style.display === 'none' || !isAdminDashboardRoute()) return;
            if (!(await ensureActiveGatewayVerified())) {
                const status = document.getElementById('dashboardTrafficStatus');
                if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'UNAVAILABLE'; }
                return;
            }
            const select = document.getElementById('dashboardInterface');
            if (!select || !select.value) return;

            trafficPollInFlight = true;
            try {
                const selectedOption = select.options[select.selectedIndex];
                const role = selectedOption && selectedOption.dataset.role || trafficInterfaceRole({ name: select.value });
                safeSetText('nocInterfacePill', 'Interface: ' + select.value);
                const data = await jsonFetch('/api/router/traffic?interface=' + encodeURIComponent(select.value) + '&role=' + encodeURIComponent(role), { cache: 'no-store', timeout: 8000, silent: true });
                const downloadBps = Number(data.downloadBps);
                const uploadBps = Number(data.uploadBps);
                if (!Number.isFinite(downloadBps) || downloadBps < 0 || !Number.isFinite(uploadBps) || uploadBps < 0) {
                    throw new Error('Traffic response did not include valid numeric downloadBps/uploadBps.');
                }

                const downloadMbps = downloadBps / 1000000;
                const uploadMbps = uploadBps / 1000000;
                safeSetText('dashboardTrafficRx', downloadMbps.toFixed(2));
                safeSetText('dashboardTrafficTx', uploadMbps.toFixed(2));
                if (typeof nocTrafficHistory !== 'undefined') {
                    nocTrafficHistory.push({ rx: downloadMbps, tx: uploadMbps });
                    if (nocTrafficHistory.length > 60) nocTrafficHistory.shift();
                    nocChart();
                }
                const trafficStatus = document.getElementById('dashboardTrafficStatus');
                if (trafficStatus) { trafficStatus.className = 'badge bg-success ms-auto'; trafficStatus.textContent = 'LIVE'; }
            } catch (error) {
                console.warn('[Traffic] sample failed; retaining last good values:', error.message || error);
                const trafficStatus = document.getElementById('dashboardTrafficStatus');
                if (trafficStatus) { trafficStatus.className = 'badge bg-warning text-dark ms-auto'; trafficStatus.textContent = 'RETRYING'; }
            } finally {
                trafficPollInFlight = false;
            }
        }


        let trafficInterfaceRetryTimer = null;
        let trafficInterfaceLoadInFlight = false;
        async function retryLoadTrafficInterfaces() {
            const select = document.getElementById('dashboardInterface');
            if (trafficInterfaceLoadInFlight || (select && select.value && select.dataset.nocOptionsLoaded === '1')) return;
            trafficInterfaceLoadInFlight = true;
            try { await loadInterfaces(); }
            catch (error) { console.warn('[Traffic] interface retry failed:', error && error.message || error); }
            finally { trafficInterfaceLoadInFlight = false; }
        }

        function startTrafficPolling() {
            if (trafficTimer) clearInterval(trafficTimer);
            if (trafficInterfaceRetryTimer) clearInterval(trafficInterfaceRetryTimer);
            const status = document.getElementById('dashboardTrafficStatus');
            if (status) { status.className = 'badge bg-secondary ms-auto'; status.textContent = 'CONNECTING'; }
            // Keep interface discovery retries independent from traffic samples. A transient
            // router/API failure during initial inventory must not permanently stop telemetry.
            void retryLoadTrafficInterfaces();
            trafficTimer = setInterval(() => { void pollTraffic(); }, 1000);
            trafficInterfaceRetryTimer = setInterval(() => {
                const dashboard = document.getElementById('view-main-dashboard');
                const select = document.getElementById('dashboardInterface');
                if (dashboard && dashboard.style.display !== 'none' && (!select || !select.value || select.dataset.nocOptionsLoaded !== '1')) {
                    void retryLoadTrafficInterfaces();
                }
            }, 5000);
        }

const nocTrafficHistory=[];let nocStatsBusy=false;function nocEsc(v){return String(v==null?'':v).replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));}function nocMoney(v){return '৳'+Number(v||0).toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2});}
function nocChart(){const a=nocTrafficHistory.map(x=>x.rx),b=nocTrafficHistory.map(x=>x.tx),max=Math.max(1,...a,...b)*1.15,pts=v=>v.map((n,i)=>[48+836*(v.length<2?1:i/(v.length-1)),230-Math.max(0,n)/max*200]),path=v=>pts(v).map((p,i)=>(i?'L':'M')+p[0]+' '+p[1]).join(' '),area=v=>{const p=pts(v);return p.length?path(v)+' L '+p[p.length-1][0]+' 230 L '+p[0][0]+' 230 Z':'';};[['nocRxLine',path(a)],['nocTxLine',path(b)],['nocRxArea',area(a)],['nocTxArea',area(b)]].forEach(([id,d])=>document.getElementById(id)?.setAttribute('d',d));const e=document.getElementById('nocChartEmpty');if(e)e.style.display=a.length?'none':'block';safeSetText('nocPeakRx',a.length?Math.max(...a).toFixed(2)+' Mbps':'— Mbps');safeSetText('nocAvgRx',a.length?(a.reduce((x,y)=>x+y,0)/a.length).toFixed(2)+' Mbps':'— Mbps');}
function nocUrgent(rows){const b=document.getElementById('nocUrgentBody');if(!b)return;safeSetText('nocUrgentCount',rows.length+' alerts');b.innerHTML=rows.length?rows.slice(0,30).map(r=>{const st=String(r.status||'').toLowerCase(),rx=r.rxPowerDbm==null?'RX unavailable':Number(r.rxPowerDbm).toFixed(2)+' dBm',cl=['offline','los'].includes(st)?'noc-signal-offline':r.rxPowerDbm==null?'noc-signal-offline':Number(r.rxPowerDbm)<-27?'noc-signal-critical':Number(r.rxPowerDbm)<=-25?'noc-signal-warning':'noc-signal-normal',act=r.customerId?'<a class="btn btn-outline-success btn-sm" href="/admin/customers/'+encodeURIComponent(r.customerId)+'">Customer 360</a>':'<button disabled class="btn btn-sm">Unmapped</button>';return '<tr><td><strong>'+nocEsc(r.customerName||r.pppoeUsername||'Unmapped ONU')+'</strong><span class="noc-subline">'+nocEsc(r.pppoeUsername||'PPPoE mapping unavailable')+'</span></td><td>'+nocEsc((r.ponPort||'PON —')+' / '+(r.onuId||'ONU —'))+'</td><td><span class="noc-signal '+cl+'">'+nocEsc(rx)+'</span></td><td>'+act+'</td></tr>';}).join(''):'<tr><td colspan="4" class="noc-empty">No urgent optical alerts.</td></tr>';}
function nocExpiring(rows){const b=document.getElementById('nocExpiringBody');if(!b)return;safeSetText('nocExpiringCount',rows.length+' due');b.innerHTML=rows.length?rows.slice(0,30).map(r=>{const h=Number(r.hoursRemaining||0),left=h<1?'Due now':h<24?Math.max(1,Math.round(h))+'h left':Math.ceil(h/24)+'d left';return '<tr><td><strong>'+nocEsc(r.fullName||r.username)+'</strong><span class="noc-subline">'+nocEsc(r.username)+' · '+nocEsc(r.phone||'No phone')+'</span></td><td>'+nocEsc(r.packageName||'Package')+'<span class="noc-subline">'+nocMoney(r.price)+'</span></td><td>'+nocEsc(left)+'</td><td><button class="btn btn-success btn-sm" data-noc-renew="'+nocEsc(r.id)+'" data-price="'+nocEsc(r.price)+'" data-name="'+nocEsc(r.fullName||r.username)+'">Renew + SMS</button></td></tr>';}).join(''):'<tr><td colspan="4" class="noc-empty">No renewals due in the next 48 hours.</td></tr>';b.querySelectorAll('[data-noc-renew]').forEach(btn=>btn.addEventListener('click',async()=>{const amount=Number(btn.dataset.price);if(!confirm('Renew '+btn.dataset.name+' for '+nocMoney(amount)+'? This records cash collection and queues SMS if configured.'))return;btn.disabled=true;try{const d=await jsonFetch('/api/customers/'+encodeURIComponent(btn.dataset.nocRenew)+'/renew',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({amount,method:'cash',paymentMethod:'cash'}),timeout:120000});if(d.success===false)throw Error(d.message||'Renewal failed');btn.textContent='Renewed · SMS queued';void pollNocStats();}catch(e){alert(e.message||'Renewal failed');btn.disabled=false;btn.textContent='Renew + SMS';}}));}

/* Read-only Hotspot billing snapshot. It uses PostgreSQL-backed voucher/payment records
   and intentionally does not call RouterOS or mutate subscriber/payment records. */
const dashboardKpiConfig = [
  {id:'total-users',title:'Active Subscribers',gradientClass:'kpi-gradient-violet',icon:'bi-people-fill',apiEndpoint:'/api/hotspot/voucher-records?status=subscribers',targetRoute:'/users',subtitle:'Valid active subscribers'},
  {id:'active-users',title:'Online Now',gradientClass:'kpi-gradient-cyan',icon:'bi-wifi',apiEndpoint:'/api/hotspot/voucher-records?status=online',targetRoute:'/users?status=online',subtitle:'Live MikroTik sessions'},
  {id:'expired-users',title:'Unused Vouchers',gradientClass:'kpi-gradient-crimson',icon:'bi-ticket-perforated',apiEndpoint:'/api/hotspot/voucher-records?status=unused',targetRoute:'/vouchers',subtitle:'Unclaimed scratch vouchers'},
  {id:'recharge-today',title:'Today Recharge',gradientClass:'kpi-gradient-amber',icon:'bi-lightning-charge-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=today',targetRoute:'/recharges?filter=today',period:'today',subtitle:'Successful Hotspot recharges'},
  {id:'recharge-yesterday',title:'Yesterday Recharge',gradientClass:'kpi-gradient-pink',icon:'bi-calendar-minus-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=yesterday',targetRoute:'/recharges?filter=yesterday',period:'yesterday',subtitle:'Successful Hotspot recharges'},
  {id:'recharge-last7days',title:'Last 7 Days Recharge',gradientClass:'kpi-gradient-emerald',icon:'bi-calendar-week-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=last7days',targetRoute:'/recharges?filter=last7days',period:'last7days',subtitle:'Rolling 7-day total'},
  {id:'recharge-thismonth',title:'This Month Recharge',gradientClass:'kpi-gradient-indigo',icon:'bi-calendar2-check-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=thismonth',targetRoute:'/recharges?filter=thismonth',period:'thismonth',subtitle:'Current calendar month'},
  {id:'recharge-last30days',title:'Last 30 Days Recharge',gradientClass:'kpi-gradient-teal',icon:'bi-calendar-range-fill',apiEndpoint:'/api/dashboard/hotspot-overview?filter=last30days',targetRoute:'/recharges?filter=last30days',period:'last30days',subtitle:'Rolling 30-day total'},
  {id:'recharge-thisyear',title:'This Year Recharge',gradientClass:'kpi-gradient-purple',icon:'bi-graph-up-arrow',apiEndpoint:'/api/dashboard/hotspot-overview?filter=thisyear',targetRoute:'/recharges?filter=thisyear',period:'thisyear',subtitle:'Current calendar year'}
];
const dashboardKpiPeriods = [
  {id:'today',label:'Today'},{id:'yesterday',label:'Yesterday'},{id:'last7days',label:'Last 7 days'},
  {id:'thismonth',label:'This month'},{id:'last30days',label:'Last 30 days'},{id:'thisyear',label:'This year'}
];
let dashboardOverviewBusy=false;
let dashboardOverviewData=null;
function dashboardMoney(value){return '৳'+Number(value||0).toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2});}
function dashboardOverviewDate(value){
  if(!value)return '—';
  try{return window.FazDate&&typeof window.FazDate.formatDateTime==='function'?window.FazDate.formatDateTime(value):new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Dhaka',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit'}).format(new Date(value));}
  catch(_){return String(value);}
}
function dashboardOverviewEmpty(icon,title,detail){
  return '<div class="dashboard-activity-empty" role="status"><i class="bi '+icon+'" aria-hidden="true"></i><strong>'+escapeHtml(title)+'</strong><span>'+escapeHtml(detail||'')+'</span></div>';
}
const hotspotCharts = [];
let hotspotChartKey = '';
window.clearHotspotCharts = function(){
  while(hotspotCharts.length) hotspotCharts.pop().destroy();
  hotspotChartKey = '';
};
function renderDashboardKpiCards(){
  const grid=document.getElementById('dashboardKpiGrid');
  if(grid) grid.setAttribute('aria-busy','true');
}
function updateDashboardKpiValues(payload){
  const grid=document.getElementById('dashboardKpiGrid');
  if(!grid)return;
  const counts=payload.counts||{},totals=payload.rechargeTotals||{},v=payload.voucherSummary||{};
  const metrics={
    'active-users':{value:counts.onlineNow??counts.activeUsers},
    'total-users':{value:counts.activeSubscribers??counts.totalUsers},
    'expired-users':{value:counts.unusedVouchers??0}
  };
  const signature=JSON.stringify([metrics,v,totals,payload.routerAvailable]);
  if(signature===hotspotChartKey && hotspotCharts.length===4)return;
  window.clearHotspotCharts();
  const green='#10b981',red='#ef4444',blue='#3b82f6',purple='#8b5cf6',amber='#f59e0b';
  const subscribers=metrics['total-users'].value;
  const available=payload.routerAvailable!==false && v.online!=null;
  const online=available?v.online:null;
  const packages=(v.packages||[]).map(({label,count},i)=>[
    label,count,[blue,purple,green,amber,red][i]||'hsl('+((i*137)%360)+' 65% 44%)'
  ]);
  const earlier=Math.round((totals.thismonth-totals.today)*100)/100;
  const cards=[
    ['Voucher status','ticket-perforated',[
      ['Active',v.active,green,'total-users'],['Unused',metrics['expired-users'].value,blue,'expired-users'],
      ['Archived',v.archived,'#78716c']
    ],null,'Vouchers'],
    ['Subscribers','people',[
      ['Online',online,green,'active-users'],['Offline',available?subscribers-online:null,red]
    ],available?(subscribers?Math.round(100*online/subscribers):0)+'%':'Unknown','Online','Active subscribers',subscribers],
    ['Monthly recharge','wallet2',[
      ['Today',totals.today,green,'recharge-today'],['Earlier this month',earlier,blue]
    ],totals.thismonth?Math.round(100*totals.today/totals.thismonth)+'%':'0%','Today','This month',totals.thismonth,'recharge-thismonth'],
    ['Active packages','layers',packages,null,'Active']
  ];
  const fragment=document.createDocumentFragment();
  for(const [title,icon,rows,center,caption,footer,amount,action] of cards){
    const money=icon==='wallet2';
    const format=n=>n==null?'Unknown':money?dashboardMoney(n):Number(n).toLocaleString('en-BD');
    const valid=rows.every(r=>r[1]!=null && Number.isFinite(r[1]) && r[1]>=0);
    const total=valid?rows.reduce((sum,r)=>sum+r[1],0):0;
    const colors=rows.map(r=>r[2]);
    const details=[];
    const card=document.createElement('article');
    card.className='hs-ring-card';
    card.style.setProperty('--tone',colors[0]||blue);
    const legend=rows.map(([label,n,color,id])=>{
      const percent=valid?'('+(total?100*n/total:0).toFixed(1)+'%)':'';
      details.push(label+': '+format(n)+' '+percent);
      const tag=id?'button':'div';
      return '<'+tag+' class="hs-slice" '+(id?'type="button" data-kpi-id="'+id+'"':'')+'>'+
        '<span><i style="background:'+color+'"></i>'+escapeHtml(label)+'</span><b>'+format(n)+' <small>'+percent+'</small></b></'+tag+'>';
    }).join('');
    card.innerHTML='<h3><i class="bi bi-'+icon+'"></i>'+title+'</h3>'+
      '<div class="hs-ring-body"><div class="hs-ring"><canvas width="120" height="120" aria-label="'+title+'"></canvas>'+
      '<strong>'+(center??(valid?total:'Unknown'))+'</strong><span>'+caption+'</span><div class="ring-tip" hidden></div></div>'+
      '<div class="hs-legend">'+(legend||'No active packages')+'</div></div>'+
      (footer?'<footer><button type="button" '+(action?'data-kpi-id="'+action+'"':'data-kpi-id="total-users"')+'>'+footer+'<b>'+format(amount)+'</b></button></footer>':'');
    fragment.append(card);
    if(window.Chart)hotspotCharts.push(new Chart(card.querySelector('canvas'),{
      type:'doughnut',
      data:{labels:total?rows.map(r=>r[0]):['No data'],datasets:[{
        data:total?rows.map(r=>r[1]):[1],backgroundColor:total?colors:['#d6d3d1'],
        hoverBackgroundColor:total?colors:['#d6d3d1'],borderWidth:0,details:total?details:[]
      }]},
      options:{responsive:false,animation:false,cutout:'68%',events:['mousemove','mouseout','click','touchstart','touchmove'],
        plugins:{legend:{display:false},tooltip:{enabled:false,external:dashboardRingTooltip}}}
    }));
  }
  grid.replaceChildren(fragment);
  grid.setAttribute('aria-busy','false');
  hotspotChartKey=signature;
}
function renderDashboardRecentCustomers(rows){
  const root=document.getElementById('dashboardRecentCustomers');if(!root)return;
  if(!Array.isArray(rows)||!rows.length){root.innerHTML=dashboardOverviewEmpty('bi-people','No Hotspot customers yet','Newly saved Hotspot accounts will appear here.');return;}
  root.innerHTML='<table class="dashboard-activity-table"><thead><tr><th>Username</th><th>Phone</th><th>Profile</th><th>Status</th></tr></thead><tbody>'+rows.map(row=>{
    const status=String(row.status||'unused').toLowerCase(),statusClass=status==='active'?'status-active':status==='expired'?'status-expired':'status-unused';
    return '<tr><td><span class="dashboard-user-cell">'+escapeHtml(row.username||'—')+'</span><div class="dashboard-secondary-cell">'+escapeHtml(dashboardOverviewDate(row.created_at))+'</div></td><td>'+escapeHtml(row.phone||'—')+'</td><td>'+escapeHtml(row.profile||'—')+'</td><td><span class="dashboard-activity-status '+statusClass+'">'+escapeHtml(status.charAt(0).toUpperCase()+status.slice(1))+'</span></td></tr>';
  }).join('')+'</tbody></table>';
}
function renderDashboardRecentRecharges(rows){
  const root=document.getElementById('dashboardRecentRecharges');if(!root)return;
  if(!Array.isArray(rows)||!rows.length){root.innerHTML=dashboardOverviewEmpty('bi-receipt','No successful Hotspot recharges yet','Successful Hotspot payments will appear here.');return;}
  root.innerHTML='<table class="dashboard-activity-table"><thead><tr><th>User</th><th>Profile</th><th>Amount</th><th>Date &amp; Time</th></tr></thead><tbody>'+rows.map(row=>'<tr><td><span class="dashboard-user-cell">'+escapeHtml(row.matched_username||'—')+'</span><div class="dashboard-secondary-cell">'+escapeHtml(row.channel||'')+(row.trx_id?' · '+escapeHtml(row.trx_id):'')+'</div></td><td>'+escapeHtml(row.profile||'—')+'</td><td><strong>'+escapeHtml(dashboardMoney(row.amount))+'</strong></td><td>'+escapeHtml(dashboardOverviewDate(row.created_at))+'</td></tr>').join('')+'</tbody></table>';
}
async function pollHotspotOverview(){
  if(dashboardOverviewBusy||document.hidden)return;
  const view=document.getElementById('view-hotspot-dashboard');if(!view||view.style.display==='none'||view.classList.contains('hidden'))return;
  if(dashboardOverviewData)updateDashboardKpiValues(dashboardOverviewData);
  dashboardOverviewBusy=true;
  try{
    const data=await jsonFetch('/api/dashboard/hotspot-overview',{cache:'no-store',timeout:10000});
    if(!data||data.success===false)throw new Error(data?.message||'Dashboard overview unavailable');
    if(view.style.display==='none'||view.classList.contains('hidden'))return;
    dashboardOverviewData=data;updateDashboardKpiValues(data);
    renderDashboardRecentCustomers(data.recentCustomers||[]);renderDashboardRecentRecharges(data.recentRecharges||[]);
  }catch(error){
    console.warn('[Dashboard Overview]',error.message||error);
    const grid=document.getElementById('dashboardKpiGrid');
    if(grid&&!grid.children.length)grid.textContent='Overview unavailable';
    if(grid&&grid.getAttribute('aria-busy')==='true'){grid.querySelectorAll('.dashboard-kpi-card').forEach(card=>{card.classList.remove('is-loading');card.querySelector('.dashboard-kpi-value').textContent='Unavailable';card.setAttribute('aria-busy','false');});grid.setAttribute('aria-busy','false');}
    const c=document.getElementById('dashboardRecentCustomers'),r=document.getElementById('dashboardRecentRecharges');
    if(c&&c.querySelector('.dashboard-activity-empty'))c.innerHTML=dashboardOverviewEmpty('bi-exclamation-circle','Unable to load customers','Refresh to retry.');
    if(r&&r.querySelector('.dashboard-activity-empty'))r.innerHTML=dashboardOverviewEmpty('bi-exclamation-circle','Unable to load recharges','Refresh to retry.');
  }finally{dashboardOverviewBusy=false;}
}
async function loadDashboardRechargeFilter(period,configuredEndpoint){
  const allowed=new Set(['all','today','yesterday','last7days','thismonth','last30days','thisyear']);
  const filter=allowed.has(String(period||'all'))?String(period||'all'):'all';
  const content=document.getElementById('dynamicPageContent');if(!content)return;
  document.querySelectorAll('.admin-view').forEach(view=>view.style.display='none');
  content.style.display='block';content.hidden=false;
  if(window.innerWidth<=768&&typeof closeSidebarMobile==='function')closeSidebarMobile();
  safeSetText('pageTitle','Hotspot Recharges · '+(dashboardKpiPeriods.find(x=>x.id===filter)?.label||'All recent'));
  content.innerHTML='<section class="hotspot-dynamic-view admin-view"><div class="card card-custom"><div class="card-custom-header"><i class="bi bi-hourglass-split text-success me-2"></i>Loading filtered Hotspot recharges…</div><div class="card-body text-center py-5"><div class="spinner-border text-success" role="status" aria-label="Loading"></div></div></div></section>';
  try{
    const expectedEndpoint='/api/dashboard/hotspot-overview'+(filter==='all'?'':'?filter='+encodeURIComponent(filter));const endpoint=configuredEndpoint===expectedEndpoint?configuredEndpoint:expectedEndpoint;
    const data=await jsonFetch(endpoint,{cache:'no-store',timeout:10000});
    if(!data||data.success===false)throw new Error(data?.message||'Could not load recharges');
    const rows=Array.isArray(data.filteredRecharges)?data.filteredRecharges:[];
    const title=filter==='all'?'Recent Hotspot Recharges':(dashboardKpiPeriods.find(x=>x.id===filter)?.label||filter)+' Hotspot Recharges';
    const filters='<div class="d-flex flex-wrap gap-2 mb-3">'+dashboardKpiPeriods.map(p=>'<button type="button" class="btn btn-sm '+(p.id===filter?'btn-success':'btn-outline-success')+'" data-recharge-filter="'+p.id+'">'+p.label+'</button>').join('')+'<button type="button" class="btn btn-sm '+(filter==='all'?'btn-success':'btn-outline-secondary')+'" data-recharge-filter="all">All recent</button></div>';
    const table=rows.length?'<div class="table-responsive dashboard-activity-table-wrap"><table class="table table-hover align-middle mb-0"><thead class="table-light" style="position:sticky;top:0;z-index:2"><tr><th>User</th><th>Profile</th><th>Amount</th><th>Gateway</th><th>Transaction ID</th><th>Date &amp; Time</th></tr></thead><tbody>'+rows.map(row=>'<tr><td>'+escapeHtml(row.matched_username||'—')+'</td><td>'+escapeHtml(row.profile||'—')+'</td><td><strong>'+escapeHtml(dashboardMoney(row.amount))+'</strong></td><td>'+escapeHtml(row.channel||'—')+'</td><td>'+escapeHtml(row.trx_id||'—')+'</td><td>'+escapeHtml(dashboardOverviewDate(row.created_at))+'</td></tr>').join('')+'</tbody></table></div>':dashboardOverviewEmpty('bi-receipt','No recharges found','No successful Hotspot recharge transactions match this period.');
    content.innerHTML='<section class="hotspot-dynamic-view admin-view"><div class="card card-custom border-0 shadow-sm rounded-4"><div class="card-body p-3 p-md-4"><div class="d-flex flex-wrap justify-content-between align-items-center gap-3 mb-3"><div><div class="small text-success fw-bold text-uppercase">' + (document.body.dataset.voucherBrand || 'FAZ NETWORK') + ' · Read-only ledger</div><h2 class="h5 fw-bold mb-1">'+escapeHtml(title)+'</h2><p class="small text-muted mb-0">Database-backed successful Hotspot recharge records · '+rows.length+' shown</p></div><button type="button" class="btn btn-outline-secondary btn-sm" id="dashboardRechargeBack"><i class="bi bi-arrow-left me-1"></i>Back to Dashboard</button></div>'+filters+'<div class="border rounded-3 overflow-hidden">'+table+'</div></div></div></section>';
    content.querySelectorAll('[data-recharge-filter]').forEach(button=>button.addEventListener('click',()=>void loadDashboardRechargeFilter(button.dataset.rechargeFilter)));
    const back=document.getElementById('dashboardRechargeBack');if(back)back.addEventListener('click',()=>{if(typeof switchView==='function')switchView('hotspot-dashboard');});
  }catch(error){content.innerHTML='<section class="hotspot-dynamic-view admin-view"><div class="alert alert-danger">'+escapeHtml(error.message||'Unable to load filtered recharges.')+'</div><button type="button" class="btn btn-outline-success" onclick="switchView(\'dashboard\')">Back to Dashboard</button></section>';}
}
window.loadDashboardRechargeFilter=loadDashboardRechargeFilter;
function dashboardKpiRipple(button,event){
  const rect=button.getBoundingClientRect(),ripple=document.createElement('span');
  ripple.className='dashboard-kpi-ripple';ripple.style.left=((event.clientX||rect.width/2)-rect.left)+'px';ripple.style.top=((event.clientY||rect.height/2)-rect.top)+'px';button.appendChild(ripple);
  window.setTimeout(()=>ripple.remove(),650);
}
async function loadDashboardKpiTarget(card){
  if(!card)return;
  const button=document.querySelector('[data-kpi-id="'+card.id+'"]');if(button){button.classList.add('is-navigating');button.setAttribute('aria-busy','true');}
  try{
    if(card.id==='total-users'){
      if(typeof window.loadHotspotSection==='function') await window.loadHotspotSection('all','all_user');
      else if(typeof window.openHotspotKpiUsers==='function') await window.openHotspotKpiUsers('all');
    }else if(card.id==='active-users'){
      if(typeof window.loadHotspotSection==='function') await window.loadHotspotSection('active','active_user');
      else if(typeof window.openHotspotKpiUsers==='function') await window.openHotspotKpiUsers('active');
    }else if(card.id==='expired-users'){
      if(typeof window.loadHotspotVoucherRecords==='function') await window.loadHotspotVoucherRecords('unused','Unused Vouchers');
      else if(typeof window.openHotspotKpiUsers==='function') await window.openHotspotKpiUsers('expired');
    }else if(card.id.startsWith('recharge-')){
      await loadDashboardRechargeFilter(card.period,card.apiEndpoint);
    }
  }catch(error){
    // Navigation failures must not block the panel with a placeholder alert.
    console.error('[Dashboard KPI navigation]',error);
  }
  finally{if(button){button.classList.remove('is-navigating');button.setAttribute('aria-busy','false');}}
}
function bindDashboardKpiEvents(){
  const grid=document.getElementById('dashboardKpiGrid');if(!grid||grid.dataset.bound==='1')return;grid.dataset.bound='1';
  grid.addEventListener('click',event=>{const button=event.target.closest('[data-kpi-id]');if(!button)return;const card=dashboardKpiConfig.find(item=>item.id===button.dataset.kpiId);if(card)void loadDashboardKpiTarget(card);});
  const refresh=document.getElementById('refreshDashboardOverview');if(refresh)refresh.addEventListener('click',()=>void pollHotspotOverview());
  const allCustomers=document.getElementById('viewAllDashboardCustomers');if(allCustomers)allCustomers.addEventListener('click',()=>void window.loadHotspotVoucherRecords('all','All Hotspot Users'));
  const allRecharges=document.getElementById('viewAllDashboardRecharges');if(allRecharges)allRecharges.addEventListener('click',()=>void loadDashboardRechargeFilter('all'));
}
renderDashboardKpiCards();
bindDashboardKpiEvents();

const businessCardActions={monthlyIncome:'collection',yearlyIncome:'collection',todayCollection:'collection',outstandingDue:'due',activeHotspot:'hotspot',activePppoe:'pppoe',activePops:'pops',activeResellers:'resellers',activeStaff:'staff',expiringSoon:'expiring',openTickets:'support'};
const businessCardLabels={collection:'Open collections',due:'Open unpaid customers',hotspot:'Open active Hotspot users',pppoe:'Open PPPoE customers',pops:'Open POP management',resellers:'Open reseller accounts',staff:'Open employee directory',expiring:'View subscribers expiring soon',support:'Open support tickets',online:'View online subscribers',throughput:'Refresh network telemetry',fiber:'Open OLT status'};
function bindDashboardBusinessCardActions(){
  const root=document.getElementById('view-main-dashboard');
  if(!root)return;
  root.querySelectorAll('.business-kpi').forEach(card=>{
    const key=card.querySelector('[data-business-kpi]')?.dataset.businessKpi;
    const action=businessCardActions[key];
    if(!action)return;
    card.dataset.dashboardAction=action;
    card.setAttribute('role',key==='activePppoe'?'group':'button');
    card.tabIndex=0;
    card.setAttribute('aria-label',(businessCardLabels[action]||'Open dashboard details')+'. '+(card.querySelector('.business-kpi-label')?.textContent||'')+' '+(card.querySelector('.business-kpi-value')?.textContent||''));
  });
  const nocActions=['collection','fiber'];
  const nocIcons=['bi-cash-stack','bi-hdd-network'];
  root.querySelectorAll('.noc-kpi').forEach((card,index)=>{
    const top=card.querySelector('.noc-kpi-top');
    if(top&&!top.querySelector('.noc-kpi-icon')){
      const icon=document.createElement('span');
      icon.className='noc-kpi-icon';
      icon.setAttribute('aria-hidden','true');
      icon.innerHTML='<i class="bi '+nocIcons[index]+'"></i>';
      top.appendChild(icon);
    }
    const action=nocActions[index];
    if(!action)return;
    card.dataset.dashboardAction=action;
    card.setAttribute('role','button');
    card.tabIndex=0;
    card.setAttribute('aria-label',(businessCardLabels[action]||'Open dashboard details')+'. '+(top?.textContent||''));
  });
  if(root.dataset.businessActionsBound==='1')return;
  root.dataset.businessActionsBound='1';
  const run=async action=>{
    const role=String(document.body?.dataset?.userRole||'super_admin').toLowerCase();
    if(role==='staff'&&['collection','due','resellers','staff','fiber'].includes(action))return false;
    switch(action){
      case'collection':return window.loadPaymentsSection?.('all','all_payments');
      case'due':return window.loadCustomerSection?.('due','due_customer');
      case'hotspot':return window.loadHotspotSection?.('active','active_user');
      case'pppoe':return window.loadCustomerSection?.('active','active_customer');
      case'pops':return window.loadPopManagement?.();
      case'resellers':return window.loadResellerAccess?.();
      case'staff':return window.loadHRModule?.('employees');
      case'expiring':await pollNocStats();document.querySelector('#nocExpiringBody')?.closest('.noc-panel')?.scrollIntoView({behavior:'smooth',block:'center'});return true;
      case'support':return window.loadSupportTickets?.('all');
      case'fiber':return window.loadOltManagement?.('dashboard');
      default:return false;
    }
  };
  root.addEventListener('click',event=>{
    if(event.target.closest('button,a,input,select,textarea,.overview-ring'))return;
    const card=event.target.closest('[data-dashboard-action]');
    if(card&&root.contains(card))void run(card.dataset.dashboardAction).catch(error=>console.warn('[Dashboard card action]',error?.message||error));
  });
  root.addEventListener('keydown',event=>{
    if(event.key!=='Enter'&&event.key!==' ')return;
    const card=event.target.closest('[data-dashboard-action]');
    if(!card||!root.contains(card)||event.target.closest('button,a,input,select,textarea,.overview-ring'))return;
    event.preventDefault();
    void run(card.dataset.dashboardAction).catch(error=>console.warn('[Dashboard card action]',error?.message||error));
  });
}

// A single slice definition drives the legend, arc and external tooltip.
const dashboardSliceColors = {
  todayCollection: '#14b8a6', earlier: '#10b981', outstandingDue: '#ef4444',
  online: '#10b981', offline: '#ef4444', activeHotspot: '#8b5cf6', expired: '#f59e0b',
  activePops: '#3b82f6', activeResellers: '#8b5cf6', activeStaff: '#10b981',
  expiringSoon: '#f59e0b', openTickets: '#ef4444', clear: '#10b981',
  collected: '#10b981', mtdEarlier: '#3b82f6',
  onuOnline: '#10b981', onuAlert: '#ef4444', onuOffline: '#ef4444',
  cpu: '#3b82f6', ram: '#f59e0b', capacity: '#10b981'
};

function dashboardRingTooltip({chart, tooltip}) {
  const tip = chart.canvas.parentElement.querySelector('.ring-tip');
  const index = tooltip.dataPoints?.[0]?.dataIndex;
  const detail = chart.data.datasets[0].details[index];
  tip.hidden = !tooltip.opacity || !detail;
  if (!tip.hidden) tip.textContent = detail;
}

document.addEventListener('pointerdown', event => {
  document.querySelectorAll('#view-main-dashboard .ring-tip:not([hidden]), #dashboardKpiGrid .ring-tip:not([hidden])').forEach(tip => {
    if (!tip.parentElement.contains(event.target)) tip.hidden = true;
  });
}, true);

function updateOverviewRing(name, values, center, caption) {
  const ring = document.querySelector('#view-main-dashboard [data-ring="' + name + '"]');
  if (!ring) return;
  const canvas = ring.querySelector('canvas');
  const legend = ring.nextElementSibling;
  const clear = name === 'operations' && values.expiringSoon === 0 && values.openTickets === 0;
  if (name === 'operations') {
    legend.querySelector('[data-slice="clear"]').hidden = !clear;
    caption = clear ? 'All clear' : 'Attention';
  }
  const slices = [];
  for (const row of legend.querySelectorAll('[data-slice]')) {
    const key = row.dataset.slice;
    const color = dashboardSliceColors[key];
    row.style.setProperty('--slice', color);
    const output = row.querySelector('strong');
    const raw = key === 'clear' ? 1 : values[key];
    const weight = Number(raw);
    if (row.hidden || row.classList.contains('d-none') || row.style.display === 'none' ||
        raw == null || !Number.isFinite(weight) || weight < 0) {
      output.textContent = '—';
      continue;
    }
    const label = row.querySelector('span').textContent;
    let value = weight.toLocaleString('en-BD');
    if (name === 'revenue' || name === 'billing') value = nocMoney(weight);
    if (name === 'router') value = (key === 'capacity' ? weight / 2 : weight).toLocaleString('en-BD') + '%';
    if (key === 'clear') value = '0 alerts';
    slices.push({label, value, weight, color, output});
  }
  const total = slices.reduce((sum, slice) => sum + slice.weight, 0);
  const details = slices.map(({label, value, weight, output}) => {
    const share = '(' + (total ? weight * 100 / total : 0).toFixed(1) + '%)';
    const small = document.createElement('small');
    small.textContent = share;
    output.replaceChildren(value + ' ', small);
    return label + ': ' + value + ' ' + share;
  });
  if (name === 'network' || name === 'operations') center = clear ? '100%' : total.toLocaleString('en-BD');
  if (center == null) center = total ? Math.round(slices[0].weight * 100 / total) + '%' : '—';
  ring.querySelector('strong').textContent = slices.length ? center : '—';
  if (caption) ring.querySelector('span').textContent = caption;
  if (!window.Chart) return;
  const colors = total ? slices.map(s => s.color) : ['#d6d3d1'];
  const data = {
    labels: total ? slices.map(s => s.label) : ['No data'],
    datasets: [{
      data: total ? slices.map(s => s.weight) : [1],
      backgroundColor: colors, hoverBackgroundColor: colors, borderWidth: 0,
      details: total ? details : []
    }]
  };
  const chart = Chart.getChart(canvas);
  if (chart) {
    const tip = ring.querySelector('.ring-tip');
    if (!tip.hidden) {
      const current = details[chart.tooltip.dataPoints?.[0]?.dataIndex];
      if (current) tip.textContent = current;
      else tip.hidden = true;
    }
    Object.assign(chart.data.datasets[0], data.datasets[0]);
    chart.data.labels = data.labels;
    chart.update('none');
    return;
  }
  new Chart(canvas, {
    type: 'doughnut', data,
    options: {
      responsive: false, animation: false, cutout: '68%',
      events: ['mousemove', 'mouseout', 'click', 'touchstart', 'touchmove'],
      plugins: {
        legend: { display: false },
        tooltip: { enabled: false, external: dashboardRingTooltip }
      }
    }
  });
}

// Business metrics and live sessions arrive independently.
let dashboardCustomerStatus = null;
let dashboardLiveSessions = null;
let dashboardHotspot = null;
function renderSubscriberRing() {
  const status = dashboardCustomerStatus;
  const [online, offline] = dashboardLiveSessions || [];
  const total = online + offline;
  updateOverviewRing('subscribers', {
    online, offline, activeHotspot: dashboardHotspot, expired: status?.expired
  }, total ? Math.round(online * 100 / total) + '%' : '—', 'PPPoE online');
  safeSetText('businessPppoeLive', dashboardLiveSessions ?
    online.toLocaleString('en-BD') + ' online · ' + offline.toLocaleString('en-BD') + ' offline' :
    'Live sessions unavailable');
  safeSetText('subscriberShareBasis', dashboardLiveSessions ?
    'Slice shares include Hotspot and expired accounts.' : 'Shares use available counts only.');
}

function renderRouterLoad(router) {
  // Both resources contribute 100 units to the combined capacity.
  const loads = [router.cpuLoad, router.memoryUsagePercent];
  if (loads.some(value => value == null || !Number.isFinite(Number(value)))) {
    updateOverviewRing('router', {});
    return;
  }
  const [cpu, ram] = loads.map(value => Math.min(100, Math.max(0, Number(value))));
  updateOverviewRing('router', {cpu, ram, capacity: 200 - cpu - ram}, Math.round((cpu + ram) / 2) + '%');
}

async function pollBusinessOverview(){const view=document.getElementById('view-main-dashboard');if(document.hidden||!view||view.style.display==='none')return;const grid=document.getElementById('businessOverviewGrid');if(!grid)return;try{const d=await jsonFetch('/api/dashboard/business-overview',{cache:'no-store',timeout:10000});if(!d||d.success===false)throw new Error(d?.message||'Business metrics unavailable');const f=d.financial||{},c=d.customers||{},i=d.infrastructure||{},o=d.operations||{},money=v=>'৳ '+Number(v||0).toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2}),count=v=>Number(v||0).toLocaleString('en-BD');const values={monthlyIncome:money(f.monthlyIncome),yearlyIncome:money(f.yearlyIncome),todayCollection:money(f.todayCollection),outstandingDue:money(f.outstandingDue),activeHotspot:count(c.activeHotspot),activePppoe:count(c.activePppoe),activePops:count(i.activePops),activeResellers:count(i.activeResellers),activeStaff:count(i.activeStaff),expiringSoon:count(o.expiringSoon),openTickets:count(o.openTickets)};Object.entries(values).forEach(([key,value])=>{const node=grid.querySelector('[data-business-kpi="'+key+'"]');if(node)node.textContent=value;});const dueBadge=grid.querySelector('[data-business-badge="outstandingDue"]');if(dueBadge)dueBadge.textContent=count(f.dueAccounts)+' unpaid accounts';const hotspotBadge=grid.querySelector('[data-business-badge="activeHotspot"]');if(hotspotBadge)hotspotBadge.textContent=count(c.activeHotspot)+' active · '+count(c.totalHotspot)+' total';const pppoeBadge=grid.querySelector('[data-business-badge="activePppoe"]');if(pppoeBadge)pppoeBadge.textContent=count(c.activePppoe)+' active · '+count(c.totalPppoe)+' total';
  dashboardCustomerStatus = d.customerStatus || null;
  dashboardHotspot = c.activeHotspot;
  const status = dashboardCustomerStatus;
  const accounts = status ? status.paid + status.dueUnpaid + status.expired : 0;
  for (const key of ['active', 'paid', 'dueUnpaid', 'expired']) {
    const id = 'status' + key[0].toUpperCase() + key.slice(1);
    const percent = accounts ? status[key] * 100 / accounts : 0;
    safeSetText(id, status ? count(status[key]) + ' (' + percent.toFixed(1) + '%)' : '—');
  }
  renderSubscriberRing();
  const billed = f.monthlyIncome + f.outstandingDue;
  updateOverviewRing('revenue', f.redacted ? {} : {
    todayCollection: f.todayCollection,
    earlier: Math.max(0, f.monthlyIncome - f.todayCollection),
    outstandingDue: f.outstandingDue
  }, (billed ? Math.round(f.monthlyIncome * 100 / billed) : 0) + '%');
  updateOverviewRing('network', i);
  updateOverviewRing('operations', o);
  safeSetText('businessOverviewUpdated','Updated '+new Date(d.generatedAt||Date.now()).toLocaleTimeString());grid.setAttribute('aria-busy','false');}catch(error){safeSetText('businessOverviewUpdated','Metrics temporarily unavailable');console.warn('[Business Overview]',error.message||error);}}

function oltRelativeTime(value){const ms=Date.parse(String(value||''));if(!Number.isFinite(ms))return '';const diff=Date.now()-ms;if(diff<0)return 'just now';const mins=Math.floor(diff/60000);if(mins<1)return 'just now';const days=Math.floor(mins/1440),hours=Math.floor((mins%1440)/60),rest=mins%60;if(days>0)return days+'d '+hours+'h ago';if(hours>0)return hours+'h '+rest+'m ago';return mins+' min ago';}
// Live OLT status for the NOC dashboard. Non-blocking: on any failure the
// dashboard-stats placeholders stay in place and the panel is untouched.
async function refreshNocOltStatus(){
    const role=String(document.body?.dataset?.userRole||'super_admin').toLowerCase();
    if(role==='staff')return;
    try{
        const d=await jsonFetch('/api/olt/status',{timeout:8000});
        if(!d||d.success===false||!Array.isArray(d.devices))return;
        const devices=d.devices;
        const ob=document.getElementById('nocOltStatus');
        if(!devices.length){
            if(ob){ob.className='badge bg-secondary';ob.textContent='Not configured';}
            safeSetText('nocOltName','No OLT configured');
            safeSetText('nocOltAddress','Add an OLT in OLT Management to enable live fiber telemetry');
            safeSetText('nocOnuTotal','—');safeSetText('nocPonActive','—');
            safeSetText('nocOltSeen','No telemetry yet');
            updateOverviewRing('fiber', {});
            updateOverviewRing('olt', {});
            safeSetText('nocPonSummary', 'PON unavailable');
            safeSetText('nocFiberSub','Direct OLT polling not configured');
            return;
        }
        const totalOnline=devices.reduce((n,x)=>n+Number(x.onuOnline||0),0);
        const totalLos=devices.reduce((n,x)=>n+Number(x.onuLos||0),0);
        const totalOffline=devices.reduce((n,x)=>n+Number(x.onuOffline||0),0);
        const totalOnu=devices.reduce((n,x)=>n+Number(x.onuTotal||0),0);
        const totalPon=devices.reduce((n,x)=>n+Number(x.ponActive||0),0);
        updateOverviewRing('fiber', {onuOnline: totalOnline, onuAlert: totalLos + totalOffline});
        updateOverviewRing('olt', {onuOnline: totalOnline, onuOffline: totalLos + totalOffline}, totalOnu.toLocaleString('en-BD'));
        safeSetText('nocFiberSub',totalOnu+' ONUs registered'+(totalLos?' · '+totalLos+' LOS':'')+(totalOffline?' · '+totalOffline+' offline':''));
        safeSetText('nocPonSummary','PON '+totalPon+' active');
        const first=devices[0];
        const testStatus=String(first.lastTestStatus||'').toLowerCase();
        const ok=testStatus==='ok'||testStatus==='success'||testStatus==='reachable';
        const bad=testStatus==='failed'||testStatus==='error'||testStatus==='unreachable';
        if(ob){ob.className='badge '+(ok?'bg-success':bad?'bg-danger':'bg-secondary');ob.textContent=ok?'Online':bad?'Unreachable':'Checking…';}
        safeSetText('nocOltName',[first.name,first.model].filter(Boolean).join(' · ')||'OLT device');
        safeSetText('nocOltAddress',first.managementIp?String(first.managementIp):'IP not configured');
        safeSetText('nocOnuTotal',String(totalOnu));
        safeSetText('nocPonActive',String(totalPon));
        const seenAt=first.lastObservedAt||first.lastTestAt;
        const seenAgo=seenAt?oltRelativeTime(seenAt):'';
        safeSetText('nocOltSeen',seenAt ? (seenAgo || new Date(seenAt).toLocaleString()) : 'No telemetry yet');
    }catch(e){console.warn('[NOC OLT status]',e.message||e);}
}
async function pollNocStats(){if(nocStatsBusy||document.hidden||!isAdminDashboardRoute())return;const v=document.getElementById('view-main-dashboard');if(!v||v.style.display==='none')return;nocStatsBusy=true;try{const sel=document.getElementById('dashboardInterface'),iface=sel&&sel.value||'aggregate',d=await jsonFetch('/api/dashboard/stats?interface='+encodeURIComponent(iface)),s=d.subscribers||{},t=d.traffic||{},b=d.billing||{},f=d.fiber||{},r=d.router||{},rs=d.routerStatus||{};const subscriberMetricsAvailable=s.available!==false;safeSetText('nocSubscriberValue',subscriberMetricsAvailable?Number(s.online||0)+' / '+Number(s.total||0)+' Online':'Subscriber status unavailable');safeSetText('nocAvailability',subscriberMetricsAvailable&&Number(s.total)>0?Number(s.availability||0).toFixed(1)+'% Network Availability':'Network Availability unavailable');
  dashboardLiveSessions = subscriberMetricsAvailable && s.online != null && s.offline != null
    ? [Number(s.online), Number(s.offline)] : null;
  renderSubscriberRing();
  renderRouterLoad(r);
  safeSetText('nocInterfacePill','Interface: '+(t.interface||iface));if (!b.redacted) {
    // MTD already includes today.
    updateOverviewRing('billing', {collected: b.todayAmount, mtdEarlier: Math.max(0, b.mtdAmount - b.todayAmount)});
    safeSetText('nocBillingMtd', nocMoney(b.mtdAmount));
    safeSetText('nocBillingSub', Number(b.todayTransactions || 0).toLocaleString('en-BD'));
  }
  safeSetText('nocRouterModel',r.model||'RouterOS device');safeSetText('nocRouterUptime',r.uptime||'Unavailable');const cpu=document.getElementById('cpuBar'),ram=document.getElementById('ramBar');if(cpu)cpu.style.width=Math.max(0,Math.min(100,Number(r.cpuLoad)||0))+'%';if(ram)ram.style.width=Math.max(0,Math.min(100,Number(r.memoryUsagePercent)||0))+'%';const rb=document.getElementById('dashboardRouterStatus');if(rb){const isChecking=r.online===null||rs.state==='checking';rb.className='badge '+(isChecking?'bg-secondary':r.online?'bg-success':'bg-danger');rb.textContent=isChecking?'Checking…':r.online?'Online':'Unavailable';}refreshNocOltStatus();nocUrgent(f.urgent||[]);nocExpiring(d.expiring||[]);safeSetText('nocTransferred',t.transferredTodayLabel||'Not available');safeSetText('nocLastUpdated','Updated '+new Date(d.generatedAt||Date.now()).toLocaleTimeString());if(Array.isArray(d.recentPayments)){const body=document.getElementById('recentPaymentsBody');if(body)body.innerHTML=d.recentPayments.map(p=>'<tr><td>'+nocEsc(p.trx_id)+'</td><td>'+nocEsc(p.channel)+'</td><td>'+nocMoney(p.amount)+'</td><td>'+nocEsc(p.status)+'</td><td>'+nocEsc(p.created_at?FazDate.formatDateTime(p.created_at):'—')+'</td></tr>').join('')||'<tr><td colspan="5" class="text-center py-3 text-muted">No recent payments.</td></tr>';}}catch(e){console.warn('[NOC Dashboard]',e.message||e);}finally{nocStatsBusy=false;}}
function startNocPolling(){if(window.nocStatsTimer)clearInterval(window.nocStatsTimer);if(window.hotspotOverviewTimer)clearInterval(window.hotspotOverviewTimer);if(window.businessOverviewTimer)clearInterval(window.businessOverviewTimer);bindDashboardBusinessCardActions();void pollNocStats();void pollHotspotOverview();void pollBusinessOverview();window.nocStatsTimer=setInterval(()=>void pollNocStats(),15000);window.hotspotOverviewTimer=setInterval(()=>void pollHotspotOverview(),30000);window.businessOverviewTimer=setInterval(()=>void pollBusinessOverview(),30000);}document.addEventListener('visibilitychange',()=>{if(!document.hidden){void pollNocStats();void pollBusinessOverview();}});

        async function safeAdminBootStep(label, task) {
            try { return await Promise.resolve().then(task); }
            catch (error) { console.error('[Admin Boot] ' + label + ' failed:', error); return null; }
        }

        // Defensive guard: customer date fields use text + Flatpickr, never native date controls.
        function enforceCustomerDateDisplay(root) {
            const scope = root && root.querySelectorAll ? root : document;
            const selector = '#connectionDate, #activationDate, #expirationDate, #cpExpiration, #editCustomerModal input[type="date"], #customerEditFormModal input[type="date"], #customerProfileModal input[type="date"]';
            const candidates = [];
            if (scope.matches && scope.matches(selector)) candidates.push(scope);
            if (scope.querySelectorAll) scope.querySelectorAll(selector).forEach(input => candidates.push(input));
            candidates.forEach(input => {
                if (!(input instanceof HTMLInputElement)) return;
                const previousValue = String(input.value || '').trim();
                if (input.type === 'date') input.type = 'text';
                if (!['connectionDate', 'activationDate', 'expirationDate', 'cpExpiration'].includes(input.id) && !previousValue) return;
                input.placeholder = 'DD/MM/YYYY';
                input.inputMode = 'numeric';
                input.autocomplete = 'off';
                input.maxLength = 10;
                input.setAttribute('pattern', '\\d{2}/\\d{2}/\\d{4}');
                input.dataset.dateFormat = 'DD/MM/YYYY';
                const iso = dateInputToIso(previousValue);
                if (iso) input.value = formatDateForInput(iso);
            });
            initializeCustomerDatePickers(scope);
        }

        function initializeCustomerDateFormatGuard() {
            enforceCustomerDateDisplay(document);
            if (document.documentElement.dataset.customerDateGuardBound === '1') return;
            document.documentElement.dataset.customerDateGuardBound = '1';
            document.addEventListener('show.bs.modal', event => enforceCustomerDateDisplay(event.target), true);
            document.addEventListener('shown.bs.modal', event => enforceCustomerDateDisplay(event.target), true);
            const observer = new MutationObserver(records => {
                records.forEach(record => {
                    // Catch scripts that change an existing date field back to type="date".
                    if (record.type === 'attributes' && record.target instanceof HTMLInputElement) {
                        enforceCustomerDateDisplay(record.target);
                        return;
                    }
                    record.addedNodes?.forEach(node => {
                        if (node.nodeType === Node.ELEMENT_NODE) enforceCustomerDateDisplay(node);
                    });
                });
            });
            observer.observe(document.documentElement, {
                childList: true, subtree: true, attributes: true, attributeFilter: ['type']
            });
        }

