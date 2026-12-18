'use strict';
const db=require('../db');
function validId(v){const id=Number(v);return Number.isSafeInteger(id)&&id>0?id:null;}
function fail(res,e,op){console.error('[RESELLER API] '+op+':',e.message);return res.status(e.statusCode||503).json({success:false,message:e.statusCode?e.message:'Reseller operation failed.'});}
async function list(req,res){
 try{
  const r=await db.query(
   `SELECT
      r.id,
      r.name,
      r.email,
      r.username,
      r.phone,
      r.status,
      r.created_at,
      r.updated_at,
      COUNT(DISTINCT p.id)::int AS pop_count,
      COUNT(DISTINCT c.id)::int AS customer_count,
      COALESCE(ba.billing_mode,'prepaid') AS billing_mode,
      COALESCE(ba.wallet_balance,0)::numeric(14,2) AS wallet_balance,
      COALESCE(ba.receivable_balance,0)::numeric(14,2) AS receivable_balance,
      COALESCE(ba.credit_limit,0)::numeric(14,2) AS credit_limit,
      COALESCE(ba.account_status,'active') AS billing_account_status,
      COALESCE(tr_counts.pending_topup_count,0)::int AS pending_topup_count,
      COALESCE(
        jsonb_agg(
          DISTINCT jsonb_build_object('id',p.id,'name',p.name)
        ) FILTER (WHERE p.id IS NOT NULL),
        '[]'::jsonb
      ) AS assigned_pops,
      CASE
        WHEN r.status='active' THEN 'active'
        WHEN r.invite_token_hash IS NOT NULL AND r.invite_expires_at > NOW() THEN 'pending'
        WHEN r.invite_token_hash IS NOT NULL AND r.invite_expires_at <= NOW() THEN 'expired'
        ELSE 'inactive'
      END AS invite_status
    FROM resellers r
    LEFT JOIN pops p ON p.reseller_id=r.id
    LEFT JOIN customers c ON c.pop_id=p.id
    LEFT JOIN public.reseller_billing_accounts ba ON ba.reseller_id=r.id
    LEFT JOIN LATERAL (
      SELECT COUNT(*)::int AS pending_topup_count
      FROM public.reseller_topup_requests tr
      WHERE tr.reseller_id=r.id AND tr.status='pending'
    ) tr_counts ON TRUE
    WHERE r.deleted_at IS NULL
    GROUP BY r.id, ba.id, tr_counts.pending_topup_count
    ORDER BY r.name ASC,r.id ASC`
  );
  return res.json({success:true,resellers:r.rows});
 }
 catch(e){return fail(res,e,'List');}
}
async function update(req,res){
 const id=validId(req.params.id);if(!id)return res.status(400).json({success:false,message:'Invalid reseller ID.'});
 const b=req.body||{},d={};
 for(const k of ['name','username','email','phone','status'])if(Object.prototype.hasOwnProperty.call(b,k))d[k]=String(b[k]||'').trim();
 const keys=Object.keys(d);if(!keys.length)return res.status(400).json({success:false,message:'Provide at least one profile/contact field.'});
 if(d.name!==undefined&&(!d.name||d.name.length>100))return res.status(400).json({success:false,message:'Name is required and limited to 100 characters.'});
 if(d.username!==undefined){
  if(d.username===''){d.username=null;}
  else if(!/^[A-Za-z0-9._-]{3,50}$/.test(d.username))return res.status(400).json({success:false,message:'Username must be 3-50 valid characters.'});
 }
 if(d.email!==undefined){
  if(d.email===''){d.email=null;}
  else if(d.email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email))return res.status(400).json({success:false,message:'Enter a valid email address.'});
  else d.email=d.email.toLowerCase();
 }
 if(d.phone!==undefined&&(!d.phone||d.phone.length>40))return res.status(400).json({success:false,message:'Phone is required and limited to 40 characters.'});
 if(d.status!==undefined){
  d.status=d.status.toLowerCase();
  if(!['active','inactive'].includes(d.status))return res.status(400).json({success:false,message:'Status must be active or inactive.'});
 }
 try{
  const cols={name:'name',username:'username',email:'email',phone:'phone',status:'status'},values=keys.map(k=>d[k]),sets=keys.map((k,i)=>cols[k]+'=$'+(i+1));values.push(id);
  const r=await db.query('UPDATE resellers SET '+sets.join(',')+',updated_at=NOW() WHERE id=$'+values.length+' AND deleted_at IS NULL RETURNING id,name,email,username,phone,status,updated_at',values);
  if(!r.rows.length)return res.status(404).json({success:false,message:'Reseller not found.'});
  return res.json({success:true,reseller:r.rows[0]});
 }catch(e){if(e.code==='23505')return res.status(409).json({success:false,message:'This reseller email or username is already in use.'});return fail(res,e,'Update');}
}
async function updateStatus(req,res){
 const id=validId(req.params.id),status=String(req.body?.status||'').toLowerCase();
 if(!id)return res.status(400).json({success:false,message:'Invalid reseller ID.'});
 if(!['active','inactive'].includes(status))return res.status(400).json({success:false,message:'Status must be active or inactive.'});
 try{
  const r=await db.query(
   "UPDATE resellers SET status=$1,updated_at=NOW() WHERE id=$2 AND deleted_at IS NULL AND ($1 <> 'active' OR password_hash IS NOT NULL) RETURNING id,name,status",
   [status,id]
  );
  if(!r.rows.length){
   const existing=await db.query('SELECT id,password_hash FROM resellers WHERE id=$1 AND deleted_at IS NULL LIMIT 1',[id]);
   if(!existing.rows.length)return res.status(404).json({success:false,message:'Reseller not found.'});
   if(status==='active'&&!existing.rows[0].password_hash)return res.status(409).json({success:false,message:'This reseller must accept the email invitation and set a password before activation.'});
   return res.status(404).json({success:false,message:'Reseller not found or status was not changed.'});
  }
  return res.json({success:true,reseller:r.rows[0],message:'Reseller status updated; POP and customer records were preserved.'});
 }catch(e){return fail(res,e,'Status update');}
}
const bcrypt=require('bcryptjs');
const resellerAuthController=require('./resellerAuthController');
const tenantContext=require('../services/tenantContext');

async function adminResetPassword(req,res){
 const id=validId(req.params.id);
 if(!id)return res.status(400).json({success:false,message:'Invalid reseller ID.'});
 const mode=String(req.body?.mode||(req.body?.password?'direct':'email')).trim().toLowerCase();
 const newPassword=String(req.body?.password||'');
 try{
  const found=await db.query('SELECT id,name,email,username,status FROM resellers WHERE id=$1 AND deleted_at IS NULL LIMIT 1',[id]);
  const reseller=found.rows?.[0];
  if(!reseller)return res.status(404).json({success:false,message:'Reseller not found.'});

  if(mode==='direct'){
   if(newPassword.length<8||newPassword.length>128){
    return res.status(400).json({success:false,message:'Password must be between 8 and 128 characters.'});
   }
   const hash=await bcrypt.hash(newPassword,12);
   await db.query('UPDATE resellers SET password_hash=$1,updated_at=NOW() WHERE id=$2 AND deleted_at IS NULL',[hash,id]);
   try{
    await db.query('INSERT INTO audit_logs(customer_id,admin_id,action,details,ip_address) VALUES($1,$2,$3,$4,$5)',[
     null,String(req.session?.adminUser||req.session?.userId||'admin').slice(0,100),'RESELLER_PASSWORD_RESET_DIRECT',JSON.stringify({resellerId:id,resellerName:reseller.name,mode:'direct'}),String((req.headers?.['x-forwarded-for']||'').split(',')[0].trim()||req.ip||'').slice(0,50)||null
    ]);
   }catch(_){}
   return res.json({success:true,mode:'direct',message:'Reseller password updated successfully.'});
  }

  if(!reseller.email){
   return res.status(400).json({success:false,message:'This reseller has no email address on file. Set a temporary password directly instead.'});
  }
  const delivery=await resellerAuthController.issueResellerResetToken({reseller,req});
  try{
   await db.query('INSERT INTO audit_logs(customer_id,admin_id,action,details,ip_address) VALUES($1,$2,$3,$4,$5)',[
    null,String(req.session?.adminUser||req.session?.userId||'admin').slice(0,100),'RESELLER_PASSWORD_RESET_EMAIL',JSON.stringify({resellerId:id,resellerName:reseller.name,email:reseller.email,emailSent:delivery.emailSent}),String((req.headers?.['x-forwarded-for']||'').split(',')[0].trim()||req.ip||'').slice(0,50)||null
   ]);
  }catch(_){}
  return res.json({
   success:true,
   mode:'email',
   emailSent:delivery.emailSent,
   resetUrl:delivery.emailSent?undefined:delivery.resetUrl,
   message:delivery.emailSent
    ? 'Password reset link and username emailed to '+reseller.email+'.'
    : 'Reset link generated, but email delivery failed ('+(delivery.emailError||'check email settings')+'). Share the reset link manually.'
  });
 }catch(e){return fail(res,e,'Admin password reset');}
}

async function deleteReseller(req,res){
 const id=validId(req.params.id);
 if(!id)return res.status(400).json({success:false,message:'Invalid reseller ID.'});
 const tenantId=tenantContext.getCurrentTenantId();
 try{
  const deleted=await db.withTransaction(async client=>{
   const adminId=String(req.session?.adminUser||req.session?.userId||'admin').slice(0,100);
   const ip=String((req.headers?.['x-forwarded-for']||'').split(',')[0].trim()||req.ip||'').slice(0,50)||null;
   const writeAudit=async details=>{
    await client.query(
     'INSERT INTO audit_logs(customer_id,admin_id,action,details,ip_address) VALUES($1,$2,$3,$4,$5)',
     [null,adminId,'DELETE_RESELLER',JSON.stringify(details),ip]
    ).catch(()=>{});
   };
   const endSessions=async ()=>{
    await client.query("DELETE FROM session WHERE (sess->'auth'->>'resellerId')=$1 OR (sess->>'resellerId')=$1",[String(id)]).catch(()=>{});
   };

   // Tenant-scoped lock: a reseller from another tenant is invisible here.
   const found=await client.query('SELECT id,name,email,username,status FROM resellers WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE',[id,tenantId]);
   const reseller=found.rows?.[0];
   if(!reseller)return null;

   // 1. Preserve all POPs & customers by unassigning the reseller (tenant-scoped).
   //    Unassigned POPs are deactivated: POP Management hides reseller-less
   //    POPs, so leaving them 'active' made deleted resellers' POPs resurface
   //    in other dropdowns (e.g. Usage Analytics) as if never deleted.
   const unassigned=await client.query("UPDATE pops SET reseller_id=NULL,status='inactive',updated_at=NOW() WHERE reseller_id=$1 AND tenant_id=$2 RETURNING id",[id,tenantId]);

   // 2. The financial ledger is append-only: trigger trg_reseller_ledger_no_update
   //    rejects every UPDATE/DELETE on reseller_ledger_entries, and its
   //    reseller_id is NOT NULL, so a reseller WITH ledger rows can never be
   //    hard-deleted. Detect any ledger row touching this reseller, its billing
   //    accounts, or its voucher batches before deleting anything.
   const ledger=await client.query(
    'SELECT COUNT(*)::int AS n FROM reseller_ledger_entries WHERE tenant_id=$2 AND (reseller_id=$1 OR account_id IN (SELECT id FROM reseller_billing_accounts WHERE reseller_id=$1 AND tenant_id=$2) OR batch_id IN (SELECT id FROM reseller_voucher_batches WHERE reseller_id=$1 AND tenant_id=$2))',
    [id,tenantId]
   );
   const hasLedger=ledger.rows[0].n>0;

   if(hasLedger){
    // Safe removal: keep every financial row (ledger, settlements, batches,
    // billing accounts) and strip operational access instead.
    await client.query('DELETE FROM reseller_password_resets WHERE reseller_id=$1 AND tenant_id=$2',[id,tenantId]).catch(()=>{});
    await endSessions();
    // Soft-delete: deleted_at hides the reseller from the directory, dropdowns
    // and login at once. status stays 'inactive' (the CHECK constraint only
    // allows 'active'/'inactive'). The username/email are released to a
    // tombstone so the same identity can be re-invited later.
    await client.query(
     "UPDATE resellers SET status='inactive',deleted_at=NOW(),invite_token_hash=NULL,invite_expires_at=NULL," +
     "username=CASE WHEN username IS NULL THEN NULL ELSE '__deleted_'||id||'_'||to_char(NOW(),'YYYYMMDDHH24MISS') END," +
     "email=CASE WHEN email IS NULL THEN NULL ELSE '__deleted_'||id||'_'||to_char(NOW(),'YYYYMMDDHH24MISS')||'@deleted.invalid' END," +
     "updated_at=NOW() WHERE id=$1 AND tenant_id=$2",
     [id,tenantId]
    );
    await writeAudit({resellerId:id,name:reseller.name,email:reseller.email,username:reseller.username,unassignedPops:unassigned.rows.length,tenantId,financialHistoryPreserved:true,reason:'append-only reseller ledger'});
    return {reseller,unassignedPops:unassigned.rows.length,preserved:true};
   }

   // 3. No ledger rows: hard delete in strict FK order.
   //    issuance items (→ batches) → settlements (→ reseller, account) →
   //    voucher batches (→ reseller) → billing accounts (→ reseller) →
   //    password resets (→ reseller, CASCADE) → reseller.
   await client.query('DELETE FROM reseller_voucher_issuance_items WHERE tenant_id=$2 AND batch_id IN (SELECT id FROM reseller_voucher_batches WHERE reseller_id=$1 AND tenant_id=$2)',[id,tenantId]);
   await client.query('DELETE FROM reseller_settlements WHERE reseller_id=$1 AND tenant_id=$2',[id,tenantId]);
   await client.query('DELETE FROM reseller_voucher_batches WHERE reseller_id=$1 AND tenant_id=$2',[id,tenantId]);
   await client.query('DELETE FROM reseller_billing_accounts WHERE reseller_id=$1 AND tenant_id=$2',[id,tenantId]);
   await client.query('DELETE FROM reseller_password_resets WHERE reseller_id=$1 AND tenant_id=$2',[id,tenantId]).catch(()=>{});
   await client.query('DELETE FROM resellers WHERE id=$1 AND tenant_id=$2',[id,tenantId]);
   await endSessions();
   await writeAudit({resellerId:id,name:reseller.name,email:reseller.email,username:reseller.username,unassignedPops:unassigned.rows.length,tenantId});
   return {reseller,unassignedPops:unassigned.rows.length,preserved:false};
  });

  if(!deleted)return res.status(404).json({success:false,message:'Reseller not found.'});
  if(deleted.preserved){
   return res.json({
    success:true,
    deleted:deleted.reseller,
    unassignedPops:deleted.unassignedPops,
    preservedFinancialHistory:true,
    message:`Reseller "${deleted.reseller.name}" was removed and deactivated. ${deleted.unassignedPops} POP(s) were unassigned and preserved. Its financial history (ledger, settlements, billing) was kept because the reseller ledger is append-only.`
   });
  }
  return res.json({
   success:true,
   deleted:deleted.reseller,
   unassignedPops:deleted.unassignedPops,
   message:`Reseller "${deleted.reseller.name}" deleted cleanly. ${deleted.unassignedPops} POP(s) were unassigned and preserved.`
  });
 }catch(e){return fail(res,e,'Delete');}
}

const allowedPackagesService=require('../services/resellerAllowedPackagesService');

async function getAllowedPackages(req,res){
 const id=validId(req.params.id);if(!id)return res.status(400).json({success:false,message:'Invalid reseller ID.'});
 const tid=tenantContext.parseValidTenantId(req.tenantId??req.tenant?.id??tenantContext.getTenantContext()?.tenantId);
 if(!tid)return res.status(400).json({success:false,message:'Valid tenant context is required.'});
 try{
  const data=await allowedPackagesService.getResellerAllowedPackages(db.query.bind(db),{tenantId:tid,resellerId:id});
  return res.set('Cache-Control','no-store').json({success:true,...data});
 }catch(e){return fail(res,e,'Get allowed packages');}
}

async function saveAllowedPackages(req,res){
 const id=validId(req.params.id);if(!id)return res.status(400).json({success:false,message:'Invalid reseller ID.'});
 const tid=tenantContext.parseValidTenantId(req.tenantId??req.tenant?.id??tenantContext.getTenantContext()?.tenantId);
 if(!tid)return res.status(400).json({success:false,message:'Valid tenant context is required.'});
 try{
  const data=await allowedPackagesService.saveResellerAllowedPackages({tenantId:tid,resellerId:id,items:req.body?.items});
  return res.json({success:true,...data,message:'Reseller allowed packages and wholesale rates saved.'});
 }catch(e){return fail(res,e,'Save allowed packages');}
}

module.exports={list,update,updateStatus,adminResetPassword,deleteReseller,getAllowedPackages,saveAllowedPackages};
