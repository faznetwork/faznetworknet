const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../db');
const resellerAuthController = require('../controllers/resellerAuthController');
const popController = require('../controllers/popController');
const invitationService = require('../services/resellerInvitationService');

const root = path.join(__dirname, '..');

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    set(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
}

test('2-step POP -> Reseller UI: Create POP omits reseller dropdown & keeps Network & Hardware open; Reseller modals require Assigned POP *', () => {
  const ui = fs.readFileSync(path.join(root, 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  assert.ok(ui.includes('<div class="col-12 col-md-6 d-none" id="fprPopResellerWrap">'));
  assert.ok(ui.includes('<div class="collapse show mt-2" id="fprPopAdvancedCollapse">'));
  assert.ok(ui.includes('Assigned POP <span class="text-danger">*</span>'));
  assert.ok(ui.includes('<option value="">Select a POP</option>'));
  assert.ok(!ui.includes('fprDirectAutoPop'));
  assert.ok(!ui.includes('auto_create_pop'));
  assert.ok(!ui.includes('None / Assign Later'));
  assert.ok(!ui.includes('Unassigned / Assign Later'));
});

test('POST /api/resellers/invite requires tenantId and assigned_pop_ids, inserts explicit tenant_id on resellers & billing accounts', async (t) => {
  const seenSql = [];
  t.mock.method(invitationService, 'queueInvitation', async ({ reseller, token }) => ({
    inviteUrl: 'http://localhost:3000/reseller/accept-invite?token=' + token,
    resellerId: reseller.id
  }));
  t.mock.method(db, 'withTransaction', async (fn) => {
    const client = {
      query: async (sql, params = []) => {
        seenSql.push({ sql: String(sql), params });
        if (/INSERT INTO resellers/i.test(sql)) {
          return { rows: [{ id: 88, name: params[1], email: params[2], phone: params[3], status: 'inactive' }] };
        }
        if (/INSERT INTO public\.reseller_billing_accounts/i.test(sql)) {
          return { rows: [{ reseller_id: params[1] }] };
        }
        if (/FROM pops p/i.test(sql)) {
          return { rows: [{ id: 12, name: 'Test POP', reseller_id: null, status: 'active', has_customers: false }] };
        }
        if (/UPDATE pops SET reseller_id/i.test(sql)) {
          return { rows: [{ id: 12, name: 'Test POP' }] };
        }
        return { rows: [] };
      }
    };
    return fn(client);
  });

  // Missing tenant fails closed
  const noTenantRes = mockRes();
  await resellerAuthController.invite({
    body: { name: 'Reseller A', email: 'a@example.com', phone: '01711111111', assigned_pop_ids: [12] },
    headers: {},
    get: () => ''
  }, noTenantRes);
  assert.equal(noTenantRes.statusCode, 400);

  // Missing assigned_pop_ids rejected
  const noPopRes = mockRes();
  await resellerAuthController.invite({
    tenantId: 5,
    body: { name: 'Reseller A', email: 'a@example.com', phone: '01711111111', assigned_pop_ids: [] },
    headers: {},
    get: () => ''
  }, noPopRes);
  assert.equal(noPopRes.statusCode, 400);
  assert.match(noPopRes.body.message, /Assigned POP is required/i);

  // Valid invite inserts explicit tenant_id and filters POP by tenant_id
  const okRes = mockRes();
  await resellerAuthController.invite({
    tenantId: 5,
    body: { name: 'Reseller A', email: 'a@example.com', phone: '01711111111', assigned_pop_ids: [12], send_whatsapp: false },
    headers: { host: 'localhost:3000' },
    protocol: 'http',
    get: () => 'localhost:3000'
  }, okRes);
  assert.equal(okRes.statusCode, 201);
  const resellerInsert = seenSql.find((q) => /INSERT INTO resellers/i.test(q.sql));
  assert.ok(resellerInsert && resellerInsert.sql.includes('tenant_id'));
  assert.equal(resellerInsert.params[0], 5);
  const billingInsert = seenSql.find((q) => /INSERT INTO public\.reseller_billing_accounts/i.test(q.sql));
  assert.ok(billingInsert && billingInsert.sql.includes('tenant_id'));
  assert.equal(billingInsert.params[0], 5);
  const popSelect = seenSql.find((q) => /FROM pops p/i.test(q.sql));
  assert.ok(popSelect && popSelect.sql.includes('p.tenant_id = $2'));
  assert.equal(popSelect.params[1], 5);
});

test('resendInvite and acceptInvite reject already-activated or suspended resellers (activated_at IS NOT NULL)', async (t) => {
  t.mock.method(db, 'withTransaction', async (fn) => {
    const client = {
      query: async (sql) => {
        if (/FROM resellers WHERE id=\$1/i.test(sql)) {
          return {
            rows: [{ id: 10, name: 'Suspended', email: 's@example.com', phone: '017', status: 'inactive', activated_at: new Date('2026-10-01'), cooldown_remaining: 0 }]
          };
        }
        if (/FROM resellers WHERE invite_token_hash=\$1/i.test(sql)) {
          // SQL itself filters activated_at IS NULL, so DB returns 0 rows
          assert.ok(sql.includes('activated_at IS NULL'));
          return { rows: [] };
        }
        return { rows: [] };
      }
    };
    return fn(client);
  });

  const resendRes = mockRes();
  await resellerAuthController.resendInvite({ tenantId: 5, params: { id: '10' }, body: {} }, resendRes);
  assert.equal(resendRes.statusCode, 409);

  const acceptRes = mockRes();
  await resellerAuthController.acceptInvite({
    body: {
      token: 'A'.repeat(48),
      password: 'Password123',
      confirm_password: 'Password123'
    }
  }, acceptRes);
  assert.equal(acceptRes.statusCode, 410);
});

test('popController.list and overview strip owner_income, wholesale, router_host, and olt_ip for reseller role', async (t) => {
  t.mock.method(db, 'query', async (sql) => {
    if (/to_regclass/i.test(sql)) return { rows: [{ available: true }] };
    if (/FROM public\.pops p/i.test(sql)) {
      return {
        rows: [{
          id: 4,
          name: 'Reseller POP',
          reseller_id: 9,
          olt_ip: '10.0.0.2',
          router_host: '103.10.10.1',
          voucher_owner_income: '500.00',
          voucher_owner_income_month: '200.00',
          voucher_owner_income_week: '100.00',
          voucher_reseller_commission: '50.00',
          wholesale_total: '500.00',
          customer_usernames: [],
          online_count: 0
        }]
      };
    }
    return { rows: [] };
  });

  const listRes = mockRes();
  await popController.list({ tenantId: 5, auth: { role: 'reseller', resellerId: 9 } }, listRes);
  assert.equal(listRes.statusCode, 200);
  const listed = listRes.body.pops[0];
  assert.equal(listed.olt_ip, undefined);
  assert.equal(listed.router_host, undefined);
  assert.equal(listed.voucher_owner_income, undefined);
  assert.equal(listed.voucher_owner_income_month, undefined);
  assert.equal(listed.voucher_owner_income_week, undefined);
  assert.equal(listed.wholesale_total, undefined);
  assert.equal(listed.voucher_reseller_commission, '50.00');

  const ovRes = mockRes();
  await popController.overview({ tenantId: 5, params: { id: '4' }, auth: { role: 'reseller', resellerId: 9 } }, ovRes);
  assert.equal(ovRes.statusCode, 200);
  assert.equal(ovRes.body.pop.olt_ip, undefined);
  assert.equal(ovRes.body.pop.router_host, undefined);
});

test('popController.update blocks changing reseller_id with 409 when active customers exist on POP', async (t) => {
  t.mock.method(db, 'query', async (sql) => {
    if (/FROM public\.resellers/i.test(sql)) return { rows: [{ id: 15 }] };
    return { rows: [] };
  });
  t.mock.method(db, 'withTransaction', async (fn) => {
    const client = {
      query: async (sql) => {
        if (/SELECT \* FROM public\.pops/i.test(sql)) {
          return { rows: [{ id: 4, tenant_id: 5, reseller_id: 9, router_id: 1, olt_id: 1 }] };
        }
        if (/FROM public\.customers/i.test(sql)) {
          return { rows: [{ cnt: 3 }] };
        }
        return { rows: [] };
      }
    };
    return fn(client);
  });

  const res = mockRes();
  await popController.update({
    tenantId: 5,
    params: { id: '4' },
    body: { reseller_id: 15 }
  }, res);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.message, /Cannot change POP reseller/i);
});

test('Invite Reseller UI exposes Send Invite Via dropdown (both, email, whatsapp) without legacy switch', () => {
  const ui = fs.readFileSync(path.join(root, 'public', 'js', 'pop-reseller-admin.js'), 'utf8');
  assert.ok(ui.includes('id="fprInviteChannel"'));
  assert.ok(ui.includes('<option value="both" selected>Both (Email &amp; WhatsApp)</option>'));
  assert.ok(ui.includes('<option value="email">Email Only</option>'));
  assert.ok(ui.includes('<option value="whatsapp">WhatsApp Only</option>'));
  assert.ok(ui.includes('invite_channel: inviteChannel'));
  assert.ok(!ui.includes('id="fprInviteWhatsapp"'));
});

test('POST /api/resellers/invite routes delivery by invite_channel (both, email, whatsapp)', async (t) => {
  let emailCalls = 0;
  let waCalls = 0;
  t.mock.method(invitationService, 'queueInvitation', async ({ reseller, token, skipEmail }) => {
    assert.notEqual(skipEmail, true);
    emailCalls += 1;
    return {
      queued: true,
      inviteUrl: 'http://localhost:3000/reseller/accept-invite?token=' + token,
      resellerId: reseller.id
    };
  });
  t.mock.method(invitationService, 'sendWhatsAppInvite', async () => {
    waCalls += 1;
    return { sent: true };
  });
  t.mock.method(db, 'withTransaction', async (fn) => {
    const client = {
      query: async (sql, params = []) => {
        if (/INSERT INTO resellers/i.test(sql)) {
          return { rows: [{ id: 91, name: params[1], email: params[2], phone: params[3], status: 'inactive' }] };
        }
        if (/INSERT INTO public\.reseller_billing_accounts/i.test(sql)) return { rows: [] };
        if (/FROM pops p/i.test(sql)) {
          return { rows: [{ id: 12, name: 'Test POP', reseller_id: null, status: 'active', has_customers: false }] };
        }
        if (/UPDATE pops SET reseller_id/i.test(sql)) return { rows: [{ id: 12, name: 'Test POP' }] };
        return { rows: [] };
      }
    };
    return fn(client);
  });

  // Invalid channel -> 400
  const badRes = mockRes();
  await resellerAuthController.invite({
    tenantId: 5,
    body: { name: 'R', email: 'r@example.com', phone: '017', assigned_pop_ids: [12], invite_channel: 'sms' }
  }, badRes);
  assert.equal(badRes.statusCode, 400);

  // email only -> skips WhatsApp
  emailCalls = 0; waCalls = 0;
  const emailRes = mockRes();
  await resellerAuthController.invite({
    tenantId: 5,
    body: { name: 'R', email: 'r@example.com', phone: '017', assigned_pop_ids: [12], invite_channel: 'email' },
    headers: { host: 'localhost:3000' }, protocol: 'http', get: () => 'localhost:3000'
  }, emailRes);
  assert.equal(emailRes.statusCode, 201);
  assert.equal(emailCalls, 1);
  assert.equal(waCalls, 0);
  assert.equal(emailRes.body.invite_channel, 'email');
  assert.equal(emailRes.body.email_queued, true);
  assert.equal(emailRes.body.whatsapp_sent, false);
  assert.ok(emailRes.body.inviteUrl);

  // whatsapp only -> skips email completely
  emailCalls = 0; waCalls = 0;
  const waRes = mockRes();
  await resellerAuthController.invite({
    tenantId: 5,
    body: { name: 'R', email: 'r@example.com', phone: '017', assigned_pop_ids: [12], invite_channel: 'whatsapp' },
    headers: { host: 'localhost:3000' }, protocol: 'http', get: () => 'localhost:3000'
  }, waRes);
  assert.equal(waRes.statusCode, 201);
  assert.equal(emailCalls, 0);
  assert.equal(waCalls, 1);
  assert.equal(waRes.body.invite_channel, 'whatsapp');
  assert.equal(waRes.body.email_queued, false);
  assert.equal(waRes.body.whatsapp_sent, true);
  assert.ok(waRes.body.inviteUrl);

  // both -> sends both email and WhatsApp
  emailCalls = 0; waCalls = 0;
  const bothRes = mockRes();
  await resellerAuthController.invite({
    tenantId: 5,
    body: { name: 'R', email: 'r@example.com', phone: '017', assigned_pop_ids: [12], invite_channel: 'both' },
    headers: { host: 'localhost:3000' }, protocol: 'http', get: () => 'localhost:3000'
  }, bothRes);
  assert.equal(bothRes.statusCode, 201);
  assert.equal(emailCalls, 1);
  assert.equal(waCalls, 1);
  assert.equal(bothRes.body.invite_channel, 'both');
  assert.equal(bothRes.body.email_queued, true);
  assert.equal(bothRes.body.whatsapp_sent, true);
});

test('POP validation SQL is flat (no nested EXISTS) and survives tenant SQL rewriter', () => {
  const { scopeSqlForTenant } = require('../services/tenantSqlScope');
  const src = fs.readFileSync(path.join(root, 'controllers', 'resellerAuthController.js'), 'utf8');
  assert.doesNotMatch(src, /EXISTS\(\s*SELECT 1 FROM customers/i);
  const popSql = `SELECT p.id, p.name, p.reseller_id, p.status
     FROM pops p
     WHERE p.id = ANY($1::bigint[]) AND p.tenant_id = $2
     FOR UPDATE`;
  const customerSql = `SELECT DISTINCT pop_id FROM customers
     WHERE pop_id = ANY($1::bigint[]) AND tenant_id = $2
       AND LOWER(COALESCE(status,'active')) NOT IN ('inactive','left','deleted','archived')`;
  for (const sql of [popSql, customerSql]) {
    const scoped = scopeSqlForTenant(sql, 5);
    const opens = (scoped.match(/\(/g) || []).length;
    const closes = (scoped.match(/\)/g) || []).length;
    assert.equal(opens, closes, 'balanced parentheses after tenant scoping: ' + scoped);
    assert.doesNotMatch(scoped, /\(\s*\)|WHERE\s+AND|AND\s+AND/i);
  }
  assert.match(src, /SELECT DISTINCT pop_id FROM customers/);
});

test('WhatsApp invite: phone normalized to 880, explicit tenant_id, clear reason on failure', async (t) => {
  const whatsappService = require('../services/whatsappService');
  const invitationService = require('../services/resellerInvitationService');
  let seen = null;
  t.mock.method(whatsappService, 'sendMessage', async (args) => { seen = args; return { success: false, skipped: true, reason: 'WhatsApp is not linked for this tenant.' }; });
  const result = await invitationService.sendWhatsAppInvite({
    reseller: { name: 'R', phone: '01710415717' },
    inviteUrl: 'https://example.com/reseller/accept-invite?token=x',
    expiresAt: new Date(Date.now() + 3600000),
    tenantId: 5
  });
  assert.equal(seen.to, '8801710415717');
  assert.equal(seen.tenantId, 5);
  assert.equal(result.sent, false);
  assert.match(result.reason, /not linked/i);
  const ctrl = fs.readFileSync(path.join(root, 'controllers', 'resellerAuthController.js'), 'utf8');
  assert.match(ctrl, /whatsapp_reason: whatsappReason/);
  assert.match(ctrl, /sendWhatsAppInvite\(\{[^}]*tenantId \}\)/);
});
