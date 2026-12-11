process.env.CUSTOMER_SESSION_SECRET="self-care-test-secret-only";
const test=require("node:test");
const assert=require("node:assert/strict");
const {issueToken,readToken}=require("../controllers/customerSelfCareController");
function requestWithCookie(token, tenantId){return {headers:{cookie:"faz_customer_session="+encodeURIComponent(token)},...(tenantId?{tenantId}:{})};}
test("customer session token carries subscriber identity and account type",()=>{
 const token=issueToken({sub:"pppoe-user-1",type:"pppoe",name:"Test Customer"});
 const decoded=readToken(requestWithCookie(token));
 assert.equal(decoded.sub,"pppoe-user-1");
 assert.equal(decoded.type,"pppoe");
 assert.ok(decoded.exp>decoded.iat);
});
test("tampered customer session token is rejected",()=>{
 const token=issueToken({sub:"subscriber-1",type:"hotspot"});
 const parts=token.split(".");
 parts[1]=Buffer.from(JSON.stringify({sub:"other-subscriber",type:"hotspot",exp:9999999999})).toString("base64url");
 assert.equal(readToken(requestWithCookie(parts.join("."))),null);
});
test("customer cookie does not accept an admin session cookie",()=>{
 const decoded=readToken({headers:{cookie:"connect.sid=s%3Aadmin-session; other=value"}});
 assert.equal(decoded,null);
});

test("customer session token is bound to its tenant: accepted on its own tenant, rejected on another",()=>{
 const token=issueToken({sub:"pppoe-user-2",type:"pppoe",name:"Tenant Two Customer",tenantId:2});
 assert.equal(readToken(requestWithCookie(token,2)).sub,"pppoe-user-2");
 assert.equal(readToken(requestWithCookie(token,1)),null);
 assert.equal(readToken(requestWithCookie(token)),null);
});
test("legacy customer session token without a tenant is only valid on the root tenant",()=>{
 const token=issueToken({sub:"pppoe-user-1",type:"pppoe",name:"Legacy Customer"});
 assert.equal(readToken(requestWithCookie(token,1)).sub,"pppoe-user-1");
 assert.equal(readToken(requestWithCookie(token,2)),null);
});

function responseRecorder() {
  return {
    statusCode: 200,
    payload: null,
    headers: {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
    set(name, value) { this.headers[name] = value; return this; },
    setHeader(name, value) { this.headers[name] = value; return this; }
  };
}

// P2-19: hotspot self-care login/profile must filter by tenant explicitly
// (mirroring the PPPoE branch), not rely solely on ALS rewriting.
test("hotspot login filters by tenant and rejects another tenant's voucher row", async (t) => {
  const db = require("../db");
  const controller = require("../controllers/customerSelfCareController");
  const seen = [];
  t.mock.method(db, "query", async (sql, values) => {
    seen.push({ sql, values });
    return { rows: [{
      id: 55, phone: "01712345678", password: "01712345678",
      status: "active", expires_at: null, tenant_id: 1
    }] };
  });
  const res = responseRecorder();
  await controller.login({
    body: { type: "hotspot", identifier: "01712345678", password: "01712345678" },
    tenantId: 2, ip: "127.0.0.9"
  }, res);
  assert.equal(res.statusCode, 401, "a tenant-1 voucher must not log in on tenant 2");
  assert.ok(seen.length >= 1);
  assert.match(seen[0].sql, /tenant_id=\$2/, "hotspot login must filter by tenant_id");
  assert.equal(seen[0].values[1], 2);
});

test("hotspot profile filters by tenant and 404s another tenant's voucher row", async (t) => {
  const db = require("../db");
  const controller = require("../controllers/customerSelfCareController");
  const token = controller.issueToken({ sub: "01712345678", type: "hotspot", name: "01712345678", phone: "01712345678", tenantId: 2 });
  const seen = [];
  t.mock.method(db, "query", async (sql, values) => {
    seen.push({ sql, values });
    return { rows: [{
      id: 55, phone: "01712345678", password: "01712345678",
      status: "active", expires_at: null, tenant_id: 1
    }] };
  });
  const res = responseRecorder();
  await controller.profile(requestWithCookie(token, 2), res);
  assert.equal(res.statusCode, 404, "a tenant-1 voucher must not load on tenant 2");
  assert.ok(seen.some((call) => /tenant_id=\$2/.test(call.sql) && call.values[1] === 2));
});
