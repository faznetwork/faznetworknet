'use strict';
// Universal audit: record every successful mutating /api request by an admin
// session (money, settings, router, package, reseller, inventory, HR, SaaS...).
const {audit,sanitize}=require('../services/auditService');
const SKIP=/\/(login|logout|verify-otp|verify-2fa|step-up)(\/|$)/;
function resourceFromPath(path){const parts=String(path||'').split('/').filter(Boolean);const seg=parts[0]==='api'?parts.slice(1):parts;return{resourceType:(seg[0]||'api').slice(0,60),resourceId:seg.find(p=>/^\d+$/.test(p))||null,action:(seg.join('_')||'mutation').slice(0,90)};}
function auditMutations(req,res,next){if(!['POST','PUT','PATCH','DELETE'].includes(req.method)||!String(req.path||'').startsWith('/api/')||SKIP.test(req.path))return next();res.on('finish',()=>{if(res.statusCode>=400||!req.session?.adminUser)return;const r=resourceFromPath(req.path);audit(req,{action:`${req.method.toLowerCase()}_${r.action}`,resourceType:r.resourceType,resourceId:r.resourceId,after:sanitize(req.body||{}),details:{path:req.path,status:res.statusCode}});});return next();}
module.exports={auditMutations,resourceFromPath};
