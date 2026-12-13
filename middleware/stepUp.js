'use strict';
// Step-up verification for high-risk actions. Passes when: user has no 2FA
// enabled (nothing to step up with), session verified within 10 minutes, or a
// valid code is supplied in body.stepUpCode / x-step-up-code header.
const totp=require('../services/totpService');
const MAX_AGE_MS=10*60*1000;
function requireStepUp(req,res,next){(async()=>{const userId=Number(req.session?.userId);if(!userId)return next();if(Date.now()-Number(req.session.stepUpVerifiedAt||0)<MAX_AGE_MS)return next();const db=require('../db');let user;try{user=(await db.query('SELECT id,totp_enabled,totp_secret_encrypted,totp_backup_code_hashes,totp_last_used_step FROM admin_users WHERE id=$1 LIMIT 1',[userId])).rows[0];}catch(_){return next();}if(!user||!user.totp_enabled)return next();const code=req.body?.stepUpCode||req.headers['x-step-up-code'];if(code){const result=await totp.verifyUserCode(user,code).catch(()=>({ok:false}));if(result.ok){req.session.stepUpVerifiedAt=Date.now();return next();}}return res.status(403).json({success:false,code:'STEP_UP_REQUIRED',message:'Enter your authenticator code to confirm this high-risk action.'});})().catch(next);}
module.exports={requireStepUp,MAX_AGE_MS};
