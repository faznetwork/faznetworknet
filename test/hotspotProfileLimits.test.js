const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const {getPackageDuration} = require("../controllers/hotspotAuthController");
const {profileFields,resolveHotspotPackage} = require("../services/hotspotProfileConfig");
const GB = 1024 ** 3, MB = 1024 ** 2;

function setup() {
  let metadata = {};
  const calls = [];
  const router = {
    getHotspotProfiles: async () => Object.keys(metadata).map(name => ({name,sessionTimeout:"48h"})),
    createHotspotProfile: async data => calls.push(data),
    updateHotspotProfile: async data => calls.push(data)
  };
  const db = {async query(sql, params) {
    if (sql.includes("INSERT INTO app_settings")) metadata = JSON.parse(params[0]);
    return {rows:[{value:JSON.stringify(metadata)}]};
  }};
  const file = require.resolve("../controllers/hotspotController");
  const load = Module._load;
  delete require.cache[file];
  let controller;
  try {
    Module._load = function(id,parent,...rest) {
      if(parent?.filename === file && id === "../db") return db;
      if(parent?.filename === file && id === "../services/mikrotikService") return router;
      return load.call(this,id,parent,...rest);
    };
    controller = require(file);
  } finally { Module._load = load; delete require.cache[file]; }
  async function run(method,body) {
    const res = {code:200,set(){return this;},status(code){this.code=code;return this;},json(data){this.data=data;}};
    await controller[method]({body,params:{id:"sample"}},res);
    return res;
  }
  return {run,calls,stored:()=>metadata.sample};
}

for(const [n,unit,q,qu,duration,bytes,ms] of [
  [30,"minutes",0,"unlimited","30m",0,1800000],
  [2,"hours",0,"unlimited","2h",0,7200000],
  ...[1,3,7,15,30].map(d=>[d,"days",0,"unlimited",d+"d",0,d*86400000]),
  [1,"months",0,"unlimited","30d",0,30*86400000],
  [0,"unlimited",500,"mb","",500*MB,0],
  ...[1.5,5].map(q=>[0,"unlimited",q,"gb","",q*GB,0]),
  [7,"days",5,"gb","7d",5*GB,7*86400000],
  [1,"months",20,"gb","30d",20*GB,30*86400000],
  [0,"unlimited",0,"unlimited","",0,0]
]) test("create, list, edit and resolve "+[n,unit,q,qu].join(" "),async()=>{
  const {run,calls,stored}=setup();
  const body={name:"sample",validityValue:n,validityUnit:unit,quotaUnit:qu,quotaValue:q};
  assert.equal((await run("createProfile",body)).code,200);
  const row=(await run("profiles")).data.profiles[0];
  for(const key of Object.keys(body)) assert.equal(row[key],body[key]);
  assert.equal(row.limitBytesTotal,bytes);
  assert.equal((await run("updateProfile",row)).code,200);
  assert.equal(stored().limitBytesTotal,bytes);
  assert.equal(calls.length,2);
  for(const call of calls){
    assert.equal(call.sessionTimeout,duration);
    assert.equal(call.clearSessionTimeout,!duration);
  }
  const pkg=getPackageDuration({},stored(),{sessionTimeout:"48h"});
  assert.equal(pkg.duration,ms);
  assert.equal(pkg.quota,bytes);
  if(!ms&&!bytes) assert.equal(pkg.unlimited,true);
  assert.equal(resolveHotspotPackage({},stored()).type,ms?(bytes?"COMBO":"TIME_ONLY"):(bytes?"DATA_ONLY":"UNLIMITED"));
});

test("legacy GB and byte recovery",async()=>{
  const {run,stored}=setup();
  await run("createProfile",{name:"sample",validityValue:5,validityUnit:"gb"});
  assert.equal(stored().limitBytesTotal,5*GB);
  assert.equal(profileFields({}, {limitBytesTotal:5*GB}).quotaValue,5);
  assert.equal(profileFields({}, {limitBytesTotal:500*MB}).quotaValue,500);
  assert.equal(getPackageDuration({data_limit:"500 MB"},{},{}).quota,500*MB);
  assert.equal(getPackageDuration({validity:"1 month",data_limit:"1.5 GB"},{},{}).duration,30*86400000);
});

test("invalid limits return 400 before metadata or router writes",async()=>{
  const {run,calls,stored}=setup();
  for(const [validityValue,validityUnit,quotaValue,quotaUnit] of [
    [0,"days"],[-1,"minutes"],[0.5,"hours"],["NaN","days"],[999999999999,"months"],
    [121,"months"],[3651,"days"],[1,"bogus"],[1,"days",0,"mb"],[1,"days",-1,"gb"],
    [1,"days",10241,"gb"],[1,"days",1,"bogus"]
  ]) for(const method of ["createProfile","updateProfile"]){
    assert.equal((await run(method,{name:"sample",validityValue,validityUnit,quotaValue,quotaUnit})).code,400);
  }
  assert.equal(stored(),undefined);
  assert.deepEqual(calls,[]);
});

test("unlimited first login is explicit and cannot erase a voucher quota",()=>{
  assert.equal(getPackageDuration({validity:"unlimited"},{},{sessionTimeout:"7d"}).unlimited,true);
  assert.equal(getPackageDuration({validity:"unlimited",data_limit:"500 MB"},{},{}).quota,500*MB);
  assert.equal(getPackageDuration({},{},{}).unlimited,undefined);
  assert.equal(getPackageDuration({validity:"7d",data_limit:"5 GB"},{},{}).quota,5*GB);
});
