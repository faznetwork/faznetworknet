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
    GROUP BY r.id
    ORDER BY r.name ASC,r.id ASC`
  );
  return res.json({success:true,resellers:r.rows});
 }
 catch(e){return fail(res,e,'List');}
}
async function update(req,res){
 const id=validId(req.params.id);if(!id)return res.status(400).json({success:false,message:'Invalid reseller ID.'});
 const b=req.body||{},d={};for(const k of ['name','username','phone'])if(Object.prototype.hasOwnProperty.call(b,k))d[k]=String(b[k]||'').trim();
 const keys=Object.keys(d);if(!keys.length)return res.status(400).json({success:false,message:'Provide at least one profile/contact field.'});
 if(d.name!==undefined&&(!d.name||d.name.length>100))return res.status(400).json({success:false,message:'Name is required and limited to 100 characters.'});
 if(d.username!==undefined&&!/^[A-Za-z0-9._-]{3,50}$/.test(d.username))return res.status(400).json({success:false,message:'Username must be 3-50 valid characters.'});
 if(d.phone!==undefined&&(!d.phone||d.phone.length>40))return res.status(400).json({success:false,message:'Phone is required and limited to 40 characters.'});
 try{
  const cols={name:'name',username:'username',phone:'phone'},values=keys.map(k=>d[k]),sets=keys.map((k,i)=>cols[k]+'=$'+(i+1));values.push(id);
  const r=await db.query('UPDATE resellers SET '+sets.join(',')+',updated_at=NOW() WHERE id=$'+values.length+' RETURNING id,name,username,phone,status,updated_at',values);
  if(!r.rows.length)return res.status(404).json({success:false,message:'Reseller not found.'});
  return res.json({success:true,reseller:r.rows[0]});
 }catch(e){if(e.code==='23505')return res.status(409).json({success:false,message:'This reseller username is already in use.'});return fail(res,e,'Update');}
}
async function updateStatus(req,res){
 const id=validId(req.params.id),status=String(req.body?.status||'').toLowerCase();
 if(!id)return res.status(400).json({success:false,message:'Invalid reseller ID.'});
 if(!['active','inactive'].includes(status))return res.status(400).json({success:false,message:'Status must be active or inactive.'});
 try{
  const r=await db.query(
   "UPDATE resellers SET status=$1,updated_at=NOW() WHERE id=$2 AND ($1 <> 'active' OR password_hash IS NOT NULL) RETURNING id,name,status",
   [status,id]
  );
  if(!r.rows.length){
   const existing=await db.query('SELECT id,password_hash FROM resellers WHERE id=$1 LIMIT 1',[id]);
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
  const found=await db.query('SELECT id,name,email,username,status FROM resellers WHERE id=$1 LIMIT 1',[id]);
  const reseller=found.rows?.[0];
  if(!reseller)return res.status(404).json({success:false,message:'Reseller not found.'});

  if(mode==='direct'){
   if(newPassword.length<8||newPassword.length>128){
    return res.status(400).json({success:false,message:'Password must be between 8 and 128 characters.'});
   }
   const hash=await bcrypt.hash(newPassword,12);
   await db.query('UPDATE resellers SET password_hash=$1,updated_at=NOW() WHERE id=$2',[hash,id]);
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
   const found=await client.query('SELECT id,name,email,username FROM resellers WHERE id=$1 FOR UPDATE',[id]);
   const reseller=found.rows?.[0];
   if(!reseller)return null;

   // 1. Preserve all POPs & customers by unassigning the reseller
   const unassigned=await client.query('UPDATE pops SET reseller_id=NULL,updated_at=NOW() WHERE reseller_id=$1 RETURNING id',[id]);

   // 2. Clean up dependent reseller records in strict FK order
   await client.query('DELETE FROM reseller_voucher_issuance_items WHERE batch_id IN (SELECT id FROM reseller_voucher_batches WHERE reseller_id=$1)',[id]);
   await client.query('DELETE FROM reseller_ledger_entries WHERE reseller_id=$1',[id]);
   await client.query('DELETE FROM reseller_settlements WHERE reseller_id=$1',[id]);
   await client.query('DELETE FROM reseller_voucher_batches WHERE reseller_id=$1',[id]);
   await client.query('DELETE FROM reseller_billing_accounts WHERE reseller_id=$1',[id]);
   await client.query('DELETE FROM reseller_password_resets WHERE reseller_id=$1',[id]).catch(()=>{});

   // 3. Delete the reseller account itself
   await client.query('DELETE FROM resellers WHERE id=$1',[id]);

   // 4. Invalidate any active sessions for this reseller
   await client.query("DELETE FROM session WHERE (sess->'auth'->>'resellerId')=$1 OR (sess->>'resellerId')=$1",[String(id)]).catch(()=>{});

   // 5. Write audit log
   await client.query(
    'INSERT INTO audit_logs(customer_id,admin_id,action,details,ip_address) VALUES($1,$2,$3,$4,$5)',
    [null,String(req.session?.adminUser||req.session?.userId||'admin').slice(0,100),'DELETE_RESELLER',JSON.stringify({resellerId:id,name:reseller.name,email:reseller.email,username:reseller.username,unassignedPops:unassigned.rows.length,tenantId}),String((req.headers?.['x-forwarded-for']||'').split(',')[0].trim()||req.ip||'').slice(0,50)||null]
   ).catch(()=>{});

   return {reseller,unassignedPops:unassigned.rows.length};
  });

  if(!deleted)return res.status(404).json({success:false,message:'Reseller not found.'});
  return res.json({
   success:true,
   deleted:deleted.reseller,
   unassignedPops:deleted.unassignedPops,
   message:`Reseller "${deleted.reseller.name}" deleted cleanly. ${deleted.unassignedPops} POP(s) were unassigned and preserved.`
  });
 }catch(e){return fail(res,e,'Delete');}
}

module.exports={list,update,updateStatus,adminResetPassword,deleteReseller};
