"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {normalizeCustomerStatuses}=require("../db/init");

test("normalizeCustomerStatuses maps legacy/mixed-case/NULL before CHECK",async()=>{
  const seen=[];
  await normalizeCustomerStatuses({query:async sql=>{seen.push(sql);return {rows:[]};}});
  assert.equal(seen.length,1);
  assert.match(seen[0],/UPDATE customers SET status=CASE/);
  for(const status of ['active','inactive','left','expired','suspended'])assert.ok(seen[0].includes("'"+status+"'"));
  assert.match(seen[0],/ELSE 'inactive'/);
});

test("normalizeCustomerStatuses tolerates missing customers table",async()=>{
  await normalizeCustomerStatuses({query:async()=>{const e=new Error('missing');e.code='42P01';throw e;}});
});

test("schema customers_status_check allows suspended everywhere; init normalizes first; no Sync Expired button",()=>{
  const schema=fs.readFileSync(path.join(__dirname,'..','db','schema.sql'),'utf8');
  const checks=schema.match(/customers_status_check CHECK\(status IN \([^)]+\)\)/g)||[];
  assert.ok(checks.length>=2);
  for(const check of checks)assert.ok(check.includes("'suspended'"),check);
  const init=fs.readFileSync(path.join(__dirname,'..','db','init.js'),'utf8');
  assert.ok(init.indexOf('await normalizeCustomerStatuses();')<init.indexOf('await db.query(schema);'));
  const app=fs.readFileSync(path.join(__dirname,'..','public','js','admin-app.js'),'utf8');
  assert.doesNotMatch(app,/Sync Expired Now|syncExpiredNow/);
});

test("schema creates customers.static_ip used by billing quarantine",()=>{
  const schema=fs.readFileSync(path.join(__dirname,'..','db','schema.sql'),'utf8');
  assert.match(schema,/ALTER TABLE customers ADD COLUMN IF NOT EXISTS static_ip VARCHAR\(45\)/);
});
