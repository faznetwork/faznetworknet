'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const ejs=require('ejs');

const read=name=>fs.readFileSync(path.join(__dirname,'..',name),'utf8');

test('reseller voucher print view supports readable localized templates and global logo',()=>{
 const view=read('views/reseller-voucher-print.ejs');
 const script=read('public/js/reseller-voucher-print.js');
 ejs.compile(view,{filename:'reseller-voucher-print.ejs'});
 const rendered=ejs.render(view,{title:'Preview',resellerName:'Reseller',brandSettings:{company_name:'FAZ Preview',logo_url:'/uploads/branding/logo.png'},portalBranding:{banner_url:'/uploads/branding/desktop.png',mobile_banner_url:'/uploads/branding/mobile.png'},batch:{batchKey:'batch-1',dnsName:'login.example',createdAt:'2026-01-01',packageName:'Package',quantity:1,validity:'1 day',retailTotal:20},vouchers:[{username:'DEMO123',password:'DEMO123',validity:'1 day',qrDataUrl:'data:image/png;base64,cXRlc3Q='}],voucherSite:'ridingisp.faznetwork.com',supportPhone:'01339-932887'});
 for(const template of ['basic','standard','pro']){
  assert.match(view,new RegExp('<option value="'+template+'">'));
  assert.match(view,new RegExp('voucher-'+template));
 }
 assert.match(view,/brandName/);
 assert.match(view,/<img src="<%= brandLogo %>" alt="<%= brandName %>" onerror="this\.replaceWith\(document\.createTextNode\(this\.alt\)\)">/);
 assert.doesNotMatch(view,/voucher-banner|portalBranding/);
 assert.match(view,/@media print/);
 assert.match(view,/break-inside:avoid/);
 assert.match(rendered,/FAZ Preview/);
 assert.match(rendered,/<img src="\/uploads\/branding\/logo\.png" alt="FAZ Preview" onerror="this\.replaceWith\(document\.createTextNode\(this\.alt\)\)">/);
 assert.match(rendered,/<img src="data:image\/png;base64,cXRlc3Q=" alt="ভাউচার QR কোড">/);
 assert.match(rendered,/৳ 20\.00/);
 assert.match(rendered,/voucher-band/);
 assert.match(rendered,/ridingisp\.faznetwork\.com/);
 assert.match(rendered,/CP: 01339-932887/);
 const renderedBare=ejs.render(view,{title:'Preview',resellerName:'Reseller',brandSettings:{company_name:'FAZ Preview',logo_url:'/uploads/branding/logo.png'},portalBranding:{banner_url:'/uploads/branding/desktop.png',mobile_banner_url:'/uploads/branding/mobile.png'},batch:{batchKey:'batch-1',dnsName:'login.example',createdAt:'2026-01-01',packageName:'Package',quantity:1,validity:'1 day',retailTotal:20},vouchers:[{username:'DEMO123',password:'DEMO123',validity:'1 day',qrDataUrl:'data:image/png;base64,cXRlc3Q='}]});
 assert.match(rendered,/First login/);
 assert.doesNotMatch(renderedBare,/faznetwork\.com/,"with no voucher site configured the card must not show the root domain");
 assert.doesNotMatch(renderedBare,/CP: /,"with no support phone configured the card must not show a CP line");
 assert.doesNotMatch(view,/cdnjs\.cloudflare\.com/);
 for(const label of ['ভাউচার পিন','Package','Duration','Validation','Quota','Shared','First login','1 User','FAZ Preview ওয়াই-ফাই কানেক্ট করে QR স্ক্যান করুন অথবা পিন দিন।'])assert.match(rendered,new RegExp(label));
 assert.doesNotMatch(rendered,/পাসওয়ার্ড/,"a PIN-only card must not show a password line");
 assert.match(view,/\.voucher-body\{[^}]*grid-template-columns:minmax\(0,1fr\) minmax\(0,1\.25fr\)/);
 assert.match(view,/\.voucher-standard\{[^}]*background:linear-gradient\(135deg,#0f3d2e,#0a2e22\)!important;color:#fff!important/);
 assert.match(view,/\.voucher-pro\{[^}]*background:#14181d!important;color:#fff!important/);
 assert.match(view,/\.voucher-pro\{[^}]*border-color:#c8a969/);
 assert.doesNotMatch(view,/\.voucher-pro:before\{/);
 assert.match(view,/\.voucher-pro \.voucher-band\{[^}]*background:linear-gradient\(135deg,#e8c97a,#c8a969 55%,#a8873f\)/);
 assert.match(view,/\.voucher:after\{[^}]*clip-path:polygon\(100% 0,100% 100%,0 100%\)/);
 assert.doesNotMatch(view,/সবচেয়ে জনপ্রিয়/);
 assert.match(view,/\.voucher-basic \.voucher-band\{[^}]*background:linear-gradient\(135deg,#0d9488,#0f766e\)/);
 assert.match(view,/\.voucher-standard \.voucher-band\{[^}]*background:linear-gradient\(135deg,#22c55e,#16a34a\)/);
 assert.doesNotMatch(view,/\.voucher-topline/);
 assert.match(view,/onerror="this\.replaceWith\(document\.createTextNode\(this\.alt\)\)"/);
 assert.match(script,/document\.body\.dataset\.template=template/);
 assert.match(script,/getElementById\('voucherTemplate'\)/);
 assert.match(script,/window\.print\(\)/);
});

test('admin voucher generator exposes persistent template selection and logo branding',()=>{
 const admin=(read('views/admin.ejs') + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
 assert.match(admin,/id="adminVoucherTemplate"/);
 assert.match(admin,/id="saveVoucherTemplate"/);
 assert.match(admin,/voucher_template:currentVoucherTemplate/);
 assert.match(admin,/currentVoucherBranding\.logoUrl/);
 assert.match(admin,/data-voucher-logo=/);
 assert.match(admin,/voucher_template/);
 assert.match(admin,/#voucherPrintArea \.voucher-card\.template-standard\{background:linear-gradient\(135deg,#0f3d2e,#0a2e22\)!important;color:#fff!important/);
 assert.match(admin,/print-color-adjust:exact/);
 assert.match(admin,/\.voucher-body\{[^}]*grid-template-columns:minmax\(0,1fr\) minmax\(0,1\.25fr\)/);
 assert.match(admin,/data-voucher-site=/);
 assert.match(admin,/data-voucher-phone=/);
 assert.match(admin,/currentVoucherBranding\.site\?/);
 assert.match(admin,/currentVoucherBranding\.phone\?/);
 assert.doesNotMatch(admin,/faznetwork\.com/,"admin voucher cards must never hardcode the root domain");
 assert.doesNotMatch(admin,/01339-932887/,"admin voucher cards must never hardcode the root support phone");
 assert.match(admin,/First login/);
 assert.match(admin,/voucher-wifi/);
 assert.match(admin,/\.voucher-card\.template-pro\{[^}]*border:2px solid #c8a969/);
 assert.doesNotMatch(admin,/\.template-pro:before\{/);
 assert.match(admin,/\.template-pro \.voucher-band\{[^}]*background:linear-gradient\(135deg,#e8c97a,#c8a969 55%,#a8873f\)/);
 assert.match(admin,/\.voucher-card:after\{[^}]*clip-path:polygon\(100% 0,100% 100%,0 100%\)/);
 assert.doesNotMatch(admin,/সবচেয়ে জনপ্রিয়/);
 assert.match(admin,/\.template-basic \.voucher-band\{[^}]*background:linear-gradient\(135deg,#0d9488,#0f766e\)/);
 assert.match(admin,/\.template-standard \.voucher-band\{[^}]*background:linear-gradient\(135deg,#22c55e,#16a34a\)/);
 assert.doesNotMatch(admin,/\.voucher-topline\{/);
 assert.match(admin,/onerror="this\.replaceWith\(document\.createTextNode\(this\.alt\)\)"/);
});

test('voucher preferred template is validated and included in centralized brand settings',()=>{
 const settingsController=read('controllers/settingsController.js');
 const appSettings=read('services/appSettings.js');
 assert.match(settingsController,/voucher_template:\{oneOf:\["basic","standard","pro"\]\}/);
 assert.match(appSettings,/voucher_template:"standard"/);
 assert.match(appSettings,/voucher_template:s\.voucher_template/);
});

test('reseller print controller passes text brand settings to the EJS voucher sheet',()=>{
 const controller=read('controllers/resellerHotspotController.js');
 assert.match(controller,/appSettingsService\.getBrandSettings\(\)/);
 assert.match(controller,/QRCode\.toDataURL\(loginUrl\.toString\(\)/);
 assert.match(controller,/brandSettings,/);
 assert.doesNotMatch(controller,/portalBranding|hotspot_portal_settings/);
});
