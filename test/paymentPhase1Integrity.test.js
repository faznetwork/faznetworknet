"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const tenants = require("../services/tenantContext");
const payments = require("../controllers/paymentController");
const direct = require("../services/directRenewal");
const provisioning = require("../services/pgwProvisioning");
const customers = require("../controllers/customerController");
const wallet = require("../services/customerWalletService");
const finance = require("../services/resellerFinanceService");
const {reconciles} = require("../services/pgw/settlement");
const scoped = fn => tenants.runWithTenant(7,fn);
const customer = {id:9,tenant_id:7,username:"subscriber",profile:"ACTIVE",package_name:"Plan",
  price:"500.00",plan_price:"500.00",monthly_bill:"500.00",expiration_date:"2096-01-31"};
const rows = (...rows) => ({rows,rowCount:rows.length});

test("direct cash renewal commits ledger and pending marker before provisioning, replays original expiry", async t => {
  let receipt, token, committed=false, attempts=0;
  const input = {id:9,method:"cash",amount:500,key:"request-91"};
  t.mock.method(db,"withTransaction",async work=>{
    const result=await work({async query(sql,args){
      if (sql.includes("FROM customers c")) {
        assert.match(sql,/FOR UPDATE OF c/);
        return rows(customer);
      }
      if (sql.includes("FROM transactions")) return receipt ? rows(receipt) : rows();
      if (sql.includes("INSERT INTO transactions")) {
        assert.equal(receipt,undefined);
        receipt={renewal_customer_id:9,amount:args[3],trx_id:args[2],channel:args[1],expiry:args[9]};
      } else if (sql.includes("UPDATE customers")) {
        assert.match(sql,/pending_pgw_sync/);
        token=args[6];
      } else assert.match(sql,/UPDATE pppoe_users/);
      return rows({});
    }});
    committed=true;
    return result;
  });
  t.mock.method(provisioning,"attempt",async (id,value)=>{
    assert.ok(committed && token && receipt);
    assert.equal(value,token);
    assert.equal(id,9);
    attempts++;
    return false;
  });
  const first=await scoped(()=>direct.record(input));
  const replay=await scoped(()=>direct.record(input));
  assert.equal(first.provisioningPending,true);
  assert.equal(first.newExpDate,"2096-02-29");
  assert.equal(replay.newExpDate,first.newExpDate);
  assert.equal(replay.trxId,first.trxId);
  assert.ok(replay.replayed);
  assert.equal(attempts,1);
  await assert.rejects(scoped(()=>direct.record({...input,amount:501})),/different payment/);
});

test("payment write failure leaves the customer and router untouched",async t=>{
  t.mock.method(db,"withTransaction",async work=>work({async query(sql){
    if(sql.includes("FOR UPDATE OF c"))return rows(customer);
    if(sql.includes("FROM transactions"))return rows();
    assert.match(sql,/INSERT INTO transactions/);
    throw Object.assign(new Error("conflict"),{code:"23505"});
  }}));
  const sync=t.mock.method(provisioning,"attempt",async()=>false);
  await assert.rejects(scoped(()=>direct.record({id:9,method:"cash",amount:500,key:"collision"})),{statusCode:409});
  assert.equal(sync.mock.callCount(),0);
});

test("MFS renewal computes successive expiries from locked state, not stale package reads",async()=>{
  let expiry=customer.expiration_date;
  const transaction={async query(sql,args){
    if(sql.includes("FROM customers c")){
      assert.match(sql,/FOR UPDATE OF c/);
      assert.equal(args[1],7);
      return rows({...customer,expiration_date:expiry});
    }
    if(sql.startsWith("UPDATE customers")){
      assert.match(sql,/pgw_retry_at/);
      assert.ok(args[6]);
      expiry=args[3];
    }
    return rows({});
  }};
  for(const token of ["first","second"])await scoped(()=>payments.renewCustomer(customer,{transaction,token}));
  assert.equal(expiry,"2096-03-29");
});

test("assigned router sync retains failed work, ignores superseded tokens and acknowledges only after kick",async t=>{
  const calls=[];
  let fail=true;
  const database={withTransaction:work=>work({async query(sql,args){
    if(sql.includes("FOR UPDATE OF c")){
      assert.match(sql,/p.tenant_id=\$1/);
      return args[2]==="old" ? rows() : rows({...customer,target_router_id:"35",pending_pgw_sync:"new"});
    }
    assert.match(sql,/pending_pgw_sync=NULL/);
    assert.deepEqual(args,[7,9,"new"]);
    calls.push("ack");
  }})};
  t.mock.method(customers,"getCustomerRouterService",async row=>{
    assert.equal(row.router_id,"35");
    return {updateSecret:async()=>calls.push("profile"),kickActiveUser:async()=>{
      calls.push("kick");
      if(fail)throw Error("offline");
    }};
  });
  await scoped(()=>provisioning.syncPending(9,"old",database));
  await assert.rejects(scoped(()=>provisioning.syncPending(9,"new",database)),/offline/);
  fail=false;
  await scoped(()=>provisioning.syncPending(9,"new",database));
  assert.deepEqual(calls,["profile","kick","profile","kick","ack"]);
});

test("wallet approval checks the locked SMS and rejects previously consumed or incompatible claims before credit",async t=>{
  let sms;
  t.mock.method(db,"withTransaction",async work=>work({async query(sql){
    if(sql.includes("FROM wallet_topup_requests"))return rows({id:8,customer_id:9,amount:500,status:"pending",channel:"cash_in",method:"nagad",trx_id:"ABCD1234"});
    if(sql.includes("FROM customers"))return rows(customer);
    if(sql.includes("FROM mfs_sms_inbox")){assert.match(sql,/FOR UPDATE/);return rows(sms);}
    if(sql.startsWith("INSERT INTO transactions"))return rows();
    assert.match(sql,/pg_advisory|FROM customer_wallet_transactions/);
    return rows();
  }}));
  for(const override of [{claimed_at:new Date()},{transaction_id:1},{amount:300},{reference_user:"different"},{channel:"rocket"},{}]){
    sms={channel:"nagad",raw_sms:"Cash In Tk 500.00",amount:500,...override};
    await assert.rejects(scoped(()=>wallet.approveTopupRequest({customerId:9,requestId:8,adminId:5})),
      err=>["TRX_ALREADY_USED","TRX_NOT_ELIGIBLE","TRX_AMOUNT_MISMATCH"].includes(err.code));
  }
});

test("provider proof requires exact amount, currency, merchant reference and provider identities",()=>{
  const session={provider:"bkash_tokenized",amount:"100.00",currency:"BDT",gateway_payment_id:"PAY",tran_id:"ORDER"};
  const raw={transactionStatus:"Completed",amount:"100.00",currency:"BDT",merchantInvoiceNumber:"ORDER",trxID:"BANK",paymentID:"PAY"};
  const proof={verified:true,raw,gatewayPaymentId:"PAY",gatewayTrxId:"BANK"};
  assert.ok(reconciles(session,proof));
  for(const patch of [{currency:"USD"},{currency:undefined},{amount:"100.001"},{merchantInvoiceNumber:"other"},{trxID:"OTHER"},{paymentID:"other"}])
    assert.equal(reconciles(session,{...proof,raw:{...raw,...patch}}),false);
  for(const [provider,extra] of [["sslcommerz",{status:"VALID",bank_tran_id:"BANK",tran_id:"ORDER"}],["aamarpay",{pay_status:"SUCCESSFUL",mer_txnid:"ORDER",pg_txnid:"BANK"}]]){
    const data={amount:"100.00",currency:"BDT",...extra};
    assert.ok(reconciles({...session,provider},{...proof,raw:data}));
    assert.equal(reconciles({...session,provider},{...proof,raw:{...data,currency:"USD"}}),false);
  }
});

test("failed processing is flagged for reconciliation without changing a settled row",async()=>{
  const inbox=require("../services/rawSmsInbox");
  await inbox.flagIntermediateTransaction(async(sql,args)=>{
    assert.match(sql,/UPDATE transactions SET needs_reconciliation=true/);
    assert.match(sql,/status='processing'/);
    assert.deepEqual(args,[3]);
    return rows();
  },3);
});

test("reseller approval uses one locked transaction, rolling back when final transition fails",async t=>{
  let writes=0;
  const tx=t.mock.method(db,"withTransaction",async work=>work({async query(sql){
    if(sql.includes("FROM public.reseller_topup_requests")){
      assert.match(sql,/FOR UPDATE/);
      return rows({id:11,reseller_id:4,amount:"10.00",payment_method:"cash",request_type:"wallet_topup",status:"pending"});
    }
    if(sql.includes("FROM public.reseller_billing_accounts"))return rows({id:2,billing_mode:"prepaid",account_status:"active",currency:"BDT"});
    if(sql.includes("INSERT INTO public.reseller_ledger_entries")){writes++;return rows({id:9});}
    if(sql.includes("INSERT INTO public.reseller_settlements")||sql.includes("UPDATE public.reseller_billing_accounts"))return rows({id:2});
    return rows();
  }}));
  await assert.rejects(scoped(()=>finance.approveTopupRequest({tenantId:7,requestId:11,actorUserId:5})),/changed during approval/);
  assert.equal(tx.mock.callCount(),1);
  assert.equal(writes,1);
});

test("financial services reject missing or mismatched tenant context before posting",async()=>{
  await assert.rejects(require("../services/webhookSettingsService").get(),{code:"TENANT_CONTEXT_REQUIRED"});
  await assert.rejects(direct.record({}),{code:"TENANT_CONTEXT_REQUIRED"});
  await assert.rejects(scoped(()=>finance.approveTopupRequest({tenantId:8,requestId:2,actorUserId:7})),{code:"INVALID_TENANT_ID"});
  const links=await require("../services/invoicePdfNotification").prepareInvoicePdfLinks({customer:{id:9}});
  assert.equal(links.pdfLink,"");
});
