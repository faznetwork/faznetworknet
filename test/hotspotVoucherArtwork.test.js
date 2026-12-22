const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('public/js/admin-app-early.js','utf8');
const renderer = source.slice(source.indexOf('const voucherDesigns ='), source.indexOf('function renderVoucherCards('));

for (const design of ['basic','standard','pro']) {
  test('Hotspot '+design+' uses the issued PIN, voucher limits and tenant brand',()=>{
    const context = vm.createContext({
      currentVoucherBranding:{name:'Acme',logoUrl:'/logo.png',site:'isp.example',phone:'123'},
      currentVoucherTemplate:design,escapeHtml:s=>String(s).replaceAll('<','&lt;').replaceAll('"','&quot;')
    });
    vm.runInContext(renderer+"voucherPlans.set('Weekly',{rateLimit:'10M/10M'});",context);
    const html=context.voucherCardHtml({username:'ABC123',profile:'Weekly',validity:'7d',data_limit:'5368709120',price:120},0);
    for(const text of ['ABC123','Weekly','7 Days','5 GB','10 Mbps','isp.example','/logo.png','123','&quot;pin&quot;:&quot;ABC123&quot;'])assert.ok(html.includes(text),text);
    assert.doesNotMatch(html,/Acme|hs-ticket-tier|Basic|Standard|Premium|Pro/);
    for(const profile of ['Basic','Standard','Premium','Pro']){
      assert.ok(!context.voucherCardHtml({username:'ABC123',profile},0).includes(profile));
    }
    const path='/img/voucher-'+design+'.webp';
    assert.ok(html.includes(path)&&fs.existsSync('public'+path));
    assert.equal(context.voucherDuration('4w2d'),'30 Days');
    assert.equal(context.voucherDuration('1w'),'7 Days');
    assert.equal(context.voucherDuration('0m'),'Unlimited');
    assert.equal(context.voucherQuota(524288000),'500 MB');
    assert.equal(context.voucherQuota(1610612736),'1.5 GB');
    assert.equal(context.voucherQuota(0),'Unlimited');
    assert.doesNotMatch(context.voucherCardHtml({username:'<svg>',profile:'<script>'},0),/<svg>|<script>/);
  });
}
