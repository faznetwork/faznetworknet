"use strict";
const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const path=require("node:path");
const read=f=>fs.readFileSync(path.join(__dirname,"..",f),"utf8");
const sidebarOf=s=>s.slice(s.indexOf('class="sidebar-menu"'),s.indexOf("drawer-account"));
test("sidebar strictly 2 levels: flat top groups, no nested dropdown, POP once, VAT, i18n, RBAC",()=>{
 for(const file of ["views/admin.ejs","views/partials/admin-shell-open.ejs"]){
  const sb=sidebarOf(read(file));
  for(const k of ["dashboard","connection_requests","menu_customers","payments","menu_accounts","hotspot","device_list","menu_reports","support","menu_stock_hr","menu_resellers","menu_settings"])
    assert.ok(sb.includes('data-key="'+k+'"'),file+" "+k);
  // No 3rd level: a submenu <ul> never contains another <ul> or dropdown-toggle button.
  for(const m of sb.matchAll(/<ul[^>]*class="submenu[^"]*"[^>]*>([\s\S]*?)<\/ul>/g)){
    assert.ok(!m[1].includes("<ul"),file+" nested ul");
    assert.ok(!m[1].includes("dropdown-toggle"),file+" nested toggle");
  }
  assert.equal((sb.match(/\/admin\/network\/pop-management/g)||[]).length,1,file+" POP once");
  assert.ok(sb.indexOf("menu_resellers")<sb.indexOf("/admin/network/pop-management"),file+" POP under Resellers");
  assert.ok(sb.indexOf("/admin/network/pop-management")<sb.indexOf("menu_settings"),file+" POP before Settings");
  assert.ok(sb.includes('href="/admin/accounts#vat-return"'),file+" VAT");
  assert.ok(sb.includes('id="device-list-submenu"'),file+" Device List submenu id");
  assert.ok(sb.includes('href="/admin/network/mikrotik-devices"'),file+" MikroTik Routers");
  assert.ok(sb.includes('href="/admin/olt/dashboard"'),file+" OLT Devices");
  assert.ok(sb.includes('id="general-settings-submenu"'),file+" settings submenu id");
  const hrefs=[...sb.matchAll(/href="([^"]+)"/g)].map(m=>m[1]);
  const dupes=hrefs.filter((h,i)=>hrefs.indexOf(h)!==i);assert.deepEqual(dupes,["/admin/account/manage","/admin/billing-plan"],file+" only expected duplicate hrefs");
 }
 const en=JSON.parse(read("public/locales/en.json")),bn=JSON.parse(read("public/locales/bn.json"));
 for(const k of ["menu_customers","payments","menu_accounts","device_list","mikrotik_routers","olt_devices","menu_reports","support","menu_stock_hr","menu_resellers","menu_settings"]){
   assert.ok(en[k]&&bn[k],k);
 }
 assert.deepEqual(Object.keys(en).sort(),Object.keys(bn).sort());
 const rbac=read("public/js/rbac-sidebar.js");
 for(const k of ["menu_customers","payments","menu_accounts","menu_reports","support","menu_stock_hr"]) assert.ok(rbac.includes(k),k);
 assert.ok(read("views/admin.ejs").includes("rbac-sidebar.js?v=hotspot-hardening-20261217"));
 assert.ok(read("views/partials/admin-shell-close.ejs").includes("rbac-sidebar.js?v=hotspot-hardening-20261217"));
});
