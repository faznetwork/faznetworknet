const test = require("node:test");
const assert = require("node:assert/strict");
const read = path => require("node:fs").readFileSync(path, "utf8");
const db = require("../db");
const gl = require("../services/glService");
const reports = require("../controllers/reportController");

for (const [method, fail] of [
  ["addExpense","post"], ["updateExpense","reverse"], ["updateExpense","post"],
  ["deleteExpense","reverse"], ["deleteExpense","audit"], ["deleteExpense",null]
]) test(method+" transaction "+(fail || "commit"), async t => {
  const events = [];
  const row = {id:1, tenant_id:7, title:"Rent", amount:50, category:"Office", date:"2026-01-01"};
  let snapshot;
  function step(name) {
    events.push(name);
    if (fail === name) throw new Error("injected failure");
  }
  const client = {async query(sql,args) {
    if (/gl_closed_periods/.test(sql)) return {rows:[]};
    if (/FROM gl_journal_entries/.test(sql)) {
      assert.deepEqual(args,[7,"expense:1","expense:1:%"]);
      return {rows:[{id:42}],rowCount:1};
    }
    if (/INSERT INTO audit_logs/.test(sql)) {
      snapshot = JSON.parse(args[2]);
      step("audit");
    }
    if (/^(INSERT INTO expenses|DELETE FROM expenses|UPDATE expenses)/.test(sql)) step("expense");
    return {rows:[{...row,date_iso:row.date}],rowCount:1};
  }};
  t.mock.method(db,"withTransaction",async fn=>{
    try { const result=await fn(client); step("commit"); return result; }
    catch(e){ step("rollback"); throw e; }
  });
  t.mock.method(gl,"reverseEntry",async (q,tid,id)=>{
    assert.equal(id,42);
    step("reverse");
    return {posted:true};
  });
  t.mock.method(gl,"postEntry",async ()=>{step("post");return {posted:true};});
  const res={status(n){this.code=n;return this;},json(data){this.data=data;}};
  await reports[method]({body:row,params:{id:1},tenantId:7,session:{adminUser:"tester"}},res);
  assert.equal(res.code,fail?500:200);
  assert.equal(res.data.success,!fail);
  assert.equal(events[0],"expense");
  assert.equal(events.at(-1),fail?"rollback":"commit");
  assert.equal(events.at(-2),fail||"audit");
  if (!fail) {
    assert.deepEqual(events,["expense","reverse","audit","commit"]);
    assert.equal(snapshot.actor,"tester");
    assert.equal(snapshot.tenant_id,7);
    assert.equal(snapshot.amount,50);
  }
});

test("expense root matches redirect before SPA",()=>{
  const src=read("server.js");
  const line=src.split("\n").find(l=>l.includes('app.get("/admin/expenses",'));
  assert.ok(line.includes('res.redirect(302,"/admin/accounts#expenses")'));
  assert.ok(src.indexOf(line)<src.indexOf("const adminPath="));
});
test("CSV quotes, formula prefixes and numeric amounts",()=>{
  const src=read("public/js/accounts.js");
  const cell=Function(src.slice(src.indexOf("function csvCell"),src.indexOf("function exportCsv"))+";return csvCell")();
  for(const prefix of ["=","+","-","@","\t","\r"]) assert.equal(cell(prefix+'a"b'),'"'+"'"+prefix+'a""b"');
  assert.equal(cell("-50.25"),'"-50.25"');
  assert.ok(src.includes("csvCell(c.innerText)"));
});
