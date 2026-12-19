(function(){
'use strict';
const api='/api/reseller-portal';
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const money=value=>'৳'+Number(value||0).toLocaleString('en-BD',{minimumFractionDigits:2,maximumFractionDigits:2});
const date=value=>{if(!value)return'—';const raw=String(value).slice(0,10),m=raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);return m?m[3]+'/'+m[2]+'/'+m[1]:escapeHtml(raw);};
function bangladeshToday(){const p=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()),get=t=>p.find(x=>x.type===t)?.value;return get('year')+'-'+get('month')+'-'+get('day');}
function addCalendarMonths(value,monthsValue){const m=String(value||'').match(/^(\d{4})-(\d{2})-(\d{2})$/),months=Number(monthsValue);if(!m||!Number.isSafeInteger(months)||months<1||months>120)return'';const y=Number(m[1]),mo=Number(m[2]),day=Number(m[3]),source=new Date(Date.UTC(y,mo-1,day));if(source.getUTCFullYear()!==y||source.getUTCMonth()!==mo-1||source.getUTCDate()!==day)return'';const target=new Date(Date.UTC(y,mo-1+months,1)),last=new Date(Date.UTC(target.getUTCFullYear(),target.getUTCMonth()+1,0)).getUTCDate();target.setUTCDate(Math.min(day,last));return target.toISOString().slice(0,10);}
function formatDate(value){const m=String(value||'').match(/^(\d{4})-(\d{2})-(\d{2})$/);return m?m[3]+'/'+m[2]+'/'+m[1]:'';}
async function getJson(url){const response=await fetch(url,{headers:{Accept:'application/json'},cache:'no-store'});const raw=await response.text();if(!response.ok&&window.isCloudflareChallenge&&window.isCloudflareChallenge(response.status,raw)){if(window.handleCloudflareChallenge)window.handleCloudflareChallenge();throw new Error(window.cfChallengeMessage||'Connection check in progress. Reloading…');}let data;try{data=JSON.parse(raw);}catch(error){throw new Error('The server returned an invalid response.');}if(!response.ok||!data.success){const failure=new Error(data.message||'Unable to load reseller data.');failure.code=data.code||'RESELLER_REQUEST_FAILED';failure.status=response.status;throw failure;}return data;}
function showError(message){const box=document.getElementById('workspaceError');if(!box)return;box.textContent=String(message||'An unexpected error occurred.');box.classList.remove('d-none');}
function clearError(){const box=document.getElementById('workspaceError');if(box){box.textContent='';box.classList.add('d-none');}}
async function signOut(){const button=document.getElementById('logoutButton');if(!button)return;button.disabled=true;try{const response=await fetch('/api/resellers/logout',{method:'POST',headers:{Accept:'application/json'}});let result;try{result=await response.json();}catch(error){throw new Error('The server returned an invalid sign-out response.');}if(!response.ok||!result.success)throw new Error(result.message||'Sign out failed.');window.location.assign('/reseller/login');}catch(error){showError(error.message);button.disabled=false;}}
function initializeSidebar(){
 const toggle=document.getElementById('resellerSidebarToggle'),backdrop=document.getElementById('resellerSidebarBackdrop'),sidebar=document.getElementById('resellerSidebar');let lockedScrollY=0,isOpen=false;
 const lock=()=>{lockedScrollY=window.scrollY||window.pageYOffset||0;Object.assign(document.body.style,{position:'fixed',top:'-'+lockedScrollY+'px',left:'0',right:'0',width:'100%'});};
 const unlock=()=>{Object.assign(document.body.style,{position:'',top:'',left:'',right:'',width:''});window.scrollTo(0,lockedScrollY);};
 const close=()=>{if(!isOpen)return;isOpen=false;document.body.classList.remove('reseller-sidebar-open');backdrop?.classList.remove('show');toggle?.setAttribute('aria-expanded','false');toggle?.setAttribute('aria-label','Open navigation');unlock();};
 const open=()=>{if(!toggle||isOpen)return;isOpen=true;lock();document.body.classList.add('reseller-sidebar-open');backdrop?.classList.add('show');toggle?.setAttribute('aria-expanded','true');toggle?.setAttribute('aria-label','Close navigation');sidebar?.querySelector('a,button')?.focus({preventScroll:true});};
 toggle?.addEventListener('click',()=>isOpen?close():open());backdrop?.addEventListener('click',close);document.querySelectorAll('.reseller-nav a').forEach(link=>link.addEventListener('click',close));document.addEventListener('keydown',event=>{if(event.key==='Escape')close();});window.addEventListener('resize',()=>{if(window.innerWidth>991.98)close();});
}
function initializePasswordChange(){
 const form=document.getElementById('resellerChangePasswordForm');
 if(!form)return;
 const feedback=document.getElementById('resellerPasswordFeedback');
 const submitBtn=document.getElementById('resellerPasswordSubmitBtn');
 const setFeedback=(msg,ok)=>{
  if(!feedback)return;
  feedback.className='alert py-2 px-3 small mt-3 mb-0 '+(ok?'alert-success':'alert-danger');
  feedback.textContent=msg;
 };
 form.addEventListener('submit',async event=>{
  event.preventDefault();
  const currentPassword=String(document.getElementById('resellerCurrentPassword')?.value||'');
  const newPassword=String(document.getElementById('resellerNewPassword')?.value||'');
  const confirmPassword=String(document.getElementById('resellerConfirmPassword')?.value||'');
  if(!currentPassword||!newPassword){setFeedback('Enter your current password and a new password.',false);return;}
  if(newPassword.length<8){setFeedback('New password must be at least 8 characters.',false);return;}
  if(newPassword!==confirmPassword){setFeedback('New password and confirmation do not match.',false);return;}
  if(submitBtn)submitBtn.disabled=true;
  try{
   const response=await fetch('/api/reseller/change-password',{
    method:'POST',
    headers:{'Content-Type':'application/json',Accept:'application/json'},
    credentials:'same-origin',
    body:JSON.stringify({current_password:currentPassword,new_password:newPassword,confirm_password:confirmPassword})
   });
   const data=await response.json().catch(()=>({}));
   if(!response.ok||!data.success)throw new Error(data.message||'Password could not be updated.');
   form.reset();
   setFeedback(data.message||'Password updated successfully.',true);
  }catch(err){
   setFeedback(err.message||'Password could not be updated.',false);
  }finally{
   if(submitBtn)submitBtn.disabled=false;
  }
 });
}
window.ResellerWorkspace={api,escapeHtml,money,date,getJson,showError,clearError,bangladeshToday,addCalendarMonths,formatDate};
document.addEventListener('DOMContentLoaded',()=>{initializeSidebar();initializePasswordChange();document.getElementById('logoutButton')?.addEventListener('click',signOut);});
})();
