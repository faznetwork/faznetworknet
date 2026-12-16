"use strict";
const db=require("../db");
const tenantContext=require("../services/tenantContext");
const settings=require("../services/webhookSettingsService");
function actor(req){return req.session?.adminUser||req.session?.username||"admin";}
function requireTenantId(req){const raw=req?.tenantId!==undefined?req.tenantId:(req?.tenant?.id!==undefined?req.tenant.id:tenantContext.getCurrentTenantId());const id=Number(raw);if(!Number.isSafeInteger(id)||id<1){const err=new Error("tenant_id is required.");err.status=400;throw err;}return id;}
function error(res,err,status=400){return res.status(err?.status||status).set("Cache-Control","no-store").json({success:false,message:String(err?.message||"Webhook settings operation failed.")});}
async function get(req,res){try{requireTenantId(req);const s=await settings.get();return res.set("Cache-Control","no-store").json({success:true,settings:settings.sanitize(s)});}catch(e){return error(res,e,503);}}
async function save(req,res){try{requireTenantId(req);const s=await settings.save(req.body||{},actor(req));return res.set("Cache-Control","no-store").json({success:true,message:"Webhook settings saved.",settings:settings.sanitize(s)});}catch(e){return error(res,e,400);}}
async function regenerate(req,res){try{requireTenantId(req);const secret=await settings.regenerate(actor(req));return res.set("Cache-Control","no-store").json({success:true,secret});}catch(e){return error(res,e,503);}}
async function logs(req,res){try{const tid=requireTenantId(req);const limit=Math.max(1,Math.min(200,Number(req.query?.limit)||50));const r=await db.query("SELECT id,status,rejection_code,raw_payload,received_at FROM payment_webhook_quarantine WHERE tenant_id=$1 ORDER BY received_at DESC,id DESC LIMIT $2",[tid,limit]);return res.set("Cache-Control","no-store").json({success:true,logs:r.rows||[]});}catch(e){return error(res,e,503);}}
module.exports={get,save,regenerate,logs};
