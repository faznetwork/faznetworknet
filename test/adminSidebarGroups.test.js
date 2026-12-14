"use strict";
const test=require("node:test");const assert=require("node:assert/strict");const fs=require("node:fs");const path=require("node:path");
const read=f=>fs.readFileSync(path.join(__dirname,"..",f),"utf8");
test("sidebar 9-group reorganization: groups, POP once, VAT, i18n, RBAC keys",()=>{
 const admin=read("views/admin.ejs");
 const sb=admin.slice(admin.indexOf('class="sidebar-menu"'),admin.indexOf("drawer-account"));
 for(const k of ["dashboard","connection_requests","menu_customers","menu_billing_accounts","hotspot","menu_network_olt","menu_reports","menu_support_operations","menu_resellers","menu_settings"])
   assert.ok(sb.includes('data-key="'+k+'"'),k);
 assert.equal((sb.match(/\/admin\/network\/pop-management/g)||[]).length,1,"POP once");
 assert.ok(sb.indexOf("menu_resellers")<sb.indexOf("/admin/network/pop-management"));
 assert.ok(sb.indexOf("/admin/network/pop-management")<sb.indexOf("menu_settings"));
 assert.ok(sb.includes('href="/admin/reports/vat-return"'));
 const en=JSON.parse(read("public/locales/en.json")),bn=JSON.parse(read("public/locales/bn.json"));
 for(const k of ["menu_customers","menu_billing_accounts","menu_network_olt","menu_reports","menu_support_operations","menu_resellers","menu_settings"]){
   assert.ok(en[k]&&bn[k],k);
 }
 assert.deepEqual(Object.keys(en).sort(),Object.keys(bn).sort());
 const rbac=read("public/js/rbac-sidebar.js");
 for(const k of ["menu_customers","menu_billing_accounts","menu_reports","menu_support_operations"]) assert.ok(rbac.includes(k),k);
 assert.ok(admin.includes("rbac-sidebar.js?v=sidebar-groups-20261215"));
});
