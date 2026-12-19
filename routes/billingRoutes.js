'use strict';
const express=require('express');
const {runBillingExpiration}=require('../jobs/billingCron');
const router=express.Router();
router.post('/reconcile-expired',async(req,res)=>{
  try{
    const tenantId=Number(req.tenantId||req.tenant?.id||req.tenantScope?.tenantId||require('../services/tenantContext').getCurrentTenantId()||0);
    if(!Number.isInteger(tenantId)||tenantId<=0)return res.status(403).json({success:false,message:'Tenant context required.'});
    const result=await runBillingExpiration();
    return res.json({success:true,...result});
  }catch(error){
    console.error('[BILLING RECONCILE] Failed:',error.message);
    return res.status(500).json({success:false,message:'Expired reconciliation failed: '+error.message});
  }
});
module.exports=router;
