'use strict';
// Self-Care support tickets (Feature 2): a logged-in PPPoE customer reports an
// issue in one of 5 categories and follows its status; an admin moves the
// ticket forward (open -> in_progress -> resolved, or closed), writes an
// admin note, and the customer gets a WhatsApp status update.
//
// Harness: db.query is stubbed per test (substring-matched SQL, like
// test/customerWalletTopupCheckout.test.js / test/walletAutoRenew.test.js);
// whatsappService.sendMessage is stubbed by direct property assignment on
// the cached module object. No live rows are written.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.CUSTOMER_SESSION_SECRET = process.env.CUSTOMER_SESSION_SECRET || 'test-support-tickets-secret';

const db = require('../db');
const whatsappService = require('../services/whatsappService');
const selfCare = require('../controllers/customerSelfCareController');
const adminSecurity = require('../controllers/adminSecurityController');

const CUSTOMER_ID = 9002;
const OTHER_CUSTOMER_ID = 9003;
const USERNAME = 'ticket-user';
const PHONE = '01700000001';
const TICKET_ID = 42;

function mockRes() {
  return {
    statusCode: 200, payload: null,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; }
  };
}

function sessionReq(username, phone) {
  const token = selfCare.issueToken({ sub: username, type: 'pppoe', name: username, phone });
  return { headers: { cookie: 'faz_customer_session=' + encodeURIComponent(token) }, body: {} };
}

function selfCareCustomerRow(overrides = {}) {
  return {
    id: CUSTOMER_ID, tenant_id: 1,
    username: USERNAME,
    phone: PHONE,
    whatsapp_phone: PHONE,
    wallet_balance: '0.00',
    wallet_auto_renew: false,
    ...overrides
  };
}

// Stubs db.query for the self-care ticket endpoints: the resolveWalletCustomer
// lookup returns the logged-in customer; the ticket INSERT returns the new
// row; the ticket list returns only rows owned by the queried customer id.
function mockSelfCareDb(t, customer, ticketsByCustomerId) {
  const seen = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    if (String(sql).includes('FROM customers WHERE LOWER(username)=LOWER($1)')) {
      return { rows: [customer] };
    }
    if (String(sql).includes('INSERT INTO support_tickets')) {
      return { rows: [{ id: TICKET_ID, category: params[5], status: 'open', created_at: '2026-12-07T00:00:00.000Z' }] };
    }
    if (String(sql).includes('FROM support_tickets WHERE customer_id=$1')) {
      return { rows: (ticketsByCustomerId && ticketsByCustomerId[params[0]]) || [] };
    }
    return { rows: [], rowCount: 1 };
  });
  return seen;
}

function stubWhatsApp(t) {
  const calls = [];
  t.mock.method(whatsappService, 'sendMessage', async (args) => {
    calls.push(args);
    return { success: true, messageId: 'test-msg-1' };
  });
  return calls;
}

// Stubs db.query for the admin PATCH endpoint: the ticket lookup returns the
// given ticket row; the UPDATE echoes the new values; the phone lookup
// returns the given customer phone row (or none).
function mockAdminDb(t, ticket, phoneRow) {
  const seen = [];
  t.mock.method(db, 'query', async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    if (String(sql).includes('FROM support_tickets WHERE id=$1')) return { rows: ticket && params[0] === ticket.id ? [ticket] : [] };
    if (String(sql).includes('UPDATE support_tickets SET status=$1')) {
      return { rows: [{ id: ticket.id, title: ticket.title, category: ticket.category, status: params[0], admin_note: params[1], assigned_to_user_id: params[2], updated_at: '2026-12-07T00:00:00.000Z' }] };
    }
    if (String(sql).includes('FROM customers WHERE id=$1')) return { rows: phoneRow ? [phoneRow] : [] };
    if (String(sql).includes('FROM customers WHERE LOWER(username)=LOWER($1)')) return { rows: phoneRow ? [phoneRow] : [] };
    if (String(sql).includes("FROM admin_users WHERE id=$1")) return { rows: [{ id: 7 }] };
    return { rows: [], rowCount: 1 };
  });
  return seen;
}

function adminReq(id, body) {
  return {
    params: { id: String(id) },
    body,
    session: { userId: 1, adminUser: 'admin', tenantId: 1 },
    auth: { role: 'admin' },
    ip: '127.0.0.1'
  };
}

function customerTicket(overrides = {}) {
  return {
    id: TICKET_ID,
    title: 'Red Light (LOS)',
    category: 'red_light_los',
    status: 'open',
    admin_note: null,
    customer_id: CUSTOMER_ID,
    customer_username: USERNAME,
    assigned_to_user_id: null,
    ...overrides
  };
}

test('self-care creates a ticket with the category label as title and returns 201', async (t) => {
  const seen = mockSelfCareDb(t, selfCareCustomerRow());
  const req = sessionReq(USERNAME, PHONE);
  req.body = { category: 'red_light_los', description: 'The red LOS light is on and the internet is down.' };
  const res = mockRes();
  await selfCare.createSupportTicket(req, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.ticket.id, TICKET_ID);
  assert.equal(res.payload.ticket.category, 'red_light_los');
  assert.equal(res.payload.ticket.status, 'open');
  assert.ok(res.payload.ticket.created_at);
  const insert = seen.find((q) => q.sql.includes('INSERT INTO support_tickets'));
  assert.ok(insert);
  assert.deepEqual(insert.params, [1, CUSTOMER_ID, USERNAME, 'Red Light (LOS)', 'The red LOS light is on and the internet is down.', 'red_light_los', USERNAME]);
});

test('self-care rejects an invalid category and a missing or empty description', async (t) => {
  mockSelfCareDb(t, selfCareCustomerRow());

  const badCategoryReq = sessionReq(USERNAME, PHONE);
  badCategoryReq.body = { category: 'general', description: 'Something is wrong.' };
  const badCategoryRes = mockRes();
  await selfCare.createSupportTicket(badCategoryReq, badCategoryRes);
  assert.equal(badCategoryRes.statusCode, 400);
  assert.equal(badCategoryRes.payload.success, false);

  const missingReq = sessionReq(USERNAME, PHONE);
  missingReq.body = { category: 'slow_speed' };
  const missingRes = mockRes();
  await selfCare.createSupportTicket(missingReq, missingRes);
  assert.equal(missingRes.statusCode, 400);

  const emptyReq = sessionReq(USERNAME, PHONE);
  emptyReq.body = { category: 'slow_speed', description: '   ' };
  const emptyRes = mockRes();
  await selfCare.createSupportTicket(emptyReq, emptyRes);
  assert.equal(emptyRes.statusCode, 400);

  const longReq = sessionReq(USERNAME, PHONE);
  longReq.body = { category: 'slow_speed', description: 'x'.repeat(2001) };
  const longRes = mockRes();
  await selfCare.createSupportTicket(longReq, longRes);
  assert.equal(longRes.statusCode, 400);
});

test('self-care ticket creation requires a logged-in PPPoE customer', async (t) => {
  mockSelfCareDb(t, selfCareCustomerRow());
  const res = mockRes();
  await selfCare.createSupportTicket({ headers: {}, body: { category: 'no_internet', description: 'No internet.' } }, res);
  assert.equal(res.statusCode, 401);
});

test('self-care lists only the logged-in customer tickets, newest first', async (t) => {
  const own = { id: 1, category: 'slow_speed', description: 'Slow since morning.', status: 'in_progress', admin_note: 'Checking your line.', created_at: '2026-12-07T00:00:00.000Z', updated_at: '2026-12-07T01:00:00.000Z' };
  const other = { id: 2, category: 'no_internet', description: 'Not mine.', status: 'open', admin_note: null, created_at: '2026-12-07T00:00:00.000Z', updated_at: '2026-12-07T00:00:00.000Z' };
  const seen = mockSelfCareDb(t, selfCareCustomerRow(), { [CUSTOMER_ID]: [own], [OTHER_CUSTOMER_ID]: [other] });
  const res = mockRes();
  await selfCare.listSupportTickets(sessionReq(USERNAME, PHONE), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.deepEqual(res.payload.tickets, [own]);
  const list = seen.find((q) => q.sql.includes('FROM support_tickets WHERE customer_id=$1'));
  assert.ok(list);
  assert.deepEqual(list.params, [CUSTOMER_ID, 1]);
  assert.match(list.sql, /ORDER BY created_at DESC LIMIT 50/);
});

test('admin moves a customer ticket open -> in_progress and WhatsApps the customer', async (t) => {
  const seen = mockAdminDb(t, customerTicket(), { phone: PHONE, whatsapp_phone: PHONE });
  const waCalls = stubWhatsApp(t);
  const res = mockRes();
  await adminSecurity.updateTicket(adminReq(TICKET_ID, { status: 'in_progress', admin_note: 'A technician is checking your line.', assigned_to_user_id: null }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.ticket.status, 'in_progress');
  assert.equal(res.payload.ticket.admin_note, 'A technician is checking your line.');
  const update = seen.find((q) => q.sql.includes('UPDATE support_tickets SET status=$1'));
  assert.ok(update);
  assert.deepEqual(update.params, ['in_progress', 'A technician is checking your line.', null, TICKET_ID, 1]);
  assert.equal(waCalls.length, 1);
  assert.equal(waCalls[0].to, PHONE);
  assert.match(waCalls[0].message, /FAZ NETWORK: Your support ticket \(Red Light \(LOS\)\) is now In Progress\./);
  assert.match(waCalls[0].message, /A technician is checking your line\./);
  assert.match(waCalls[0].message, /Thank you!/);
});

test('admin moves a customer ticket in_progress -> resolved and WhatsApps without a note', async (t) => {
  mockAdminDb(t, customerTicket({ status: 'in_progress' }), { phone: PHONE, whatsapp_phone: '' });
  const waCalls = stubWhatsApp(t);
  const res = mockRes();
  await adminSecurity.updateTicket(adminReq(TICKET_ID, { status: 'resolved', admin_note: '' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ticket.status, 'resolved');
  assert.equal(res.payload.ticket.admin_note, '');
  assert.equal(waCalls.length, 1);
  assert.equal(waCalls[0].to, PHONE);
  assert.match(waCalls[0].message, /is now Resolved\./);
});

test('admin cannot move a customer ticket backwards and an invalid status is rejected', async (t) => {
  const seen = mockAdminDb(t, customerTicket({ status: 'resolved' }), { phone: PHONE, whatsapp_phone: PHONE });
  const waCalls = stubWhatsApp(t);

  const backRes = mockRes();
  await adminSecurity.updateTicket(adminReq(TICKET_ID, { status: 'open', admin_note: '' }), backRes);
  assert.equal(backRes.statusCode, 400);
  assert.equal(backRes.payload.success, false);

  const bogusRes = mockRes();
  await adminSecurity.updateTicket(adminReq(TICKET_ID, { status: 'bogus', admin_note: '' }), bogusRes);
  assert.equal(bogusRes.statusCode, 400);

  // No UPDATE and no WhatsApp for rejected transitions.
  assert.equal(seen.some((q) => q.sql.includes('UPDATE support_tickets SET status=$1')), false);
  assert.equal(waCalls.length, 0);
});

test('admin can close a customer ticket from open and no WhatsApp is sent for a close', async (t) => {
  mockAdminDb(t, customerTicket(), { phone: PHONE, whatsapp_phone: PHONE });
  const waCalls = stubWhatsApp(t);
  const res = mockRes();
  await adminSecurity.updateTicket(adminReq(TICKET_ID, { status: 'closed', admin_note: 'Duplicate ticket.' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ticket.status, 'closed');
  assert.equal(waCalls.length, 0);
});

test('admin note-only save keeps the status and sends no WhatsApp', async (t) => {
  const seen = mockAdminDb(t, customerTicket({ admin_note: 'Old note.' }), { phone: PHONE, whatsapp_phone: PHONE });
  const waCalls = stubWhatsApp(t);
  const res = mockRes();
  await adminSecurity.updateTicket(adminReq(TICKET_ID, { status: 'open', admin_note: 'Still checking the fibre.' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ticket.status, 'open');
  assert.equal(res.payload.ticket.admin_note, 'Still checking the fibre.');
  const update = seen.find((q) => q.sql.includes('UPDATE support_tickets SET status=$1'));
  assert.ok(update);
  assert.deepEqual(update.params, ['open', 'Still checking the fibre.', null, TICKET_ID, 1]);
  assert.equal(waCalls.length, 0);
});

test('staff tickets keep any-status behaviour and never trigger a customer WhatsApp', async (t) => {
  const staffTicket = customerTicket({ category: 'general', title: 'Panel question', customer_id: null, customer_username: null, status: 'resolved' });
  const seen = mockAdminDb(t, staffTicket, null);
  const waCalls = stubWhatsApp(t);
  const res = mockRes();
  await adminSecurity.updateTicket(adminReq(TICKET_ID, { status: 'open', admin_note: 'Reopening for the team.' }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.ticket.status, 'open');
  assert.equal(res.payload.ticket.admin_note, 'Reopening for the team.');
  assert.equal(seen.some((q) => q.sql.includes('UPDATE support_tickets SET status=$1')), true);
  assert.equal(waCalls.length, 0);
});

test('admin update rejects an over-long admin note and a missing ticket', async (t) => {
  mockAdminDb(t, customerTicket(), { phone: PHONE, whatsapp_phone: PHONE });
  const longRes = mockRes();
  await adminSecurity.updateTicket(adminReq(TICKET_ID, { status: 'in_progress', admin_note: 'x'.repeat(2001) }), longRes);
  assert.equal(longRes.statusCode, 400);

  const notFoundRes = mockRes();
  await adminSecurity.updateTicket(adminReq(999, { status: 'resolved', admin_note: '' }), notFoundRes);
  assert.equal(notFoundRes.statusCode, 404);
});

test('admin list accepts the customer filter and returns customer_id and admin_note', async (t) => {
  const seen = [];
  const rows = [{ id: TICKET_ID, title: 'Red Light (LOS)', category: 'red_light_los', status: 'open', customer_id: CUSTOMER_ID, customer_username: USERNAME, admin_note: null }];
  t.mock.method(db, 'query', async (sql, params = []) => {
    seen.push({ sql: String(sql), params });
    return { rows };
  });
  const res = mockRes();
  await adminSecurity.listTickets({ query: { category: 'customer' }, auth: { role: 'admin' }, session: { userId: 1, tenantId: 1 } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.success, true);
  assert.equal(res.payload.category, 'customer');
  assert.deepEqual(res.payload.tickets, rows);
  const list = seen.find((q) => q.sql.includes('FROM support_tickets'));
  assert.ok(list);
  assert.match(list.sql, /t\.customer_id/);
  assert.match(list.sql, /t\.admin_note/);
  assert.match(list.sql, /t\.category IN \('red_light_los','slow_speed','no_internet','router_wifi_setup','billing_other'\)/);
});

test('dashboard has the ticket card, the 5 categories and the history list', () => {
  const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'customer-dashboard.ejs'), 'utf8');
  assert.match(view, /Report Issue \/ Support Ticket/);
  assert.match(view, /id="ticketDescription"/);
  assert.match(view, /id="ticketSubmitBtn"/);
  assert.match(view, /id="ticketHistoryList"/);
  assert.match(view, /\/api\/customer\/tickets/);
  for (const [value, label] of [['red_light_los', 'Red Light (LOS)'], ['slow_speed', 'Slow Speed'], ['no_internet', 'No Internet'], ['router_wifi_setup', 'Router / Wi-Fi Setup'], ['billing_other', 'Billing / Other']]) {
    assert.match(view, new RegExp(value));
    assert.match(view, new RegExp(label.replace(/[()]/g, '\\$&')));
  }
  // History rows show the category label, a status pill and the admin note.
  assert.match(view, /ticketHistoryHtml/);
  assert.match(view, /Support reply:/);
});

test('customer 360 page has the support tickets section with status and note controls', () => {
  const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'customer-profile.ejs'), 'utf8');
  assert.match(view, /id="supportTicketsBody"/);
  assert.match(view, /id="refreshTickets"/);
  assert.match(view, /\/api\/admin\/security\/tickets\?category=customer&customer_id=/);
  assert.match(view, /data-ticket-status=/);
  assert.match(view, /data-ticket-note=/);
  assert.match(view, /data-ticket-save=/);
});

test('admin tickets view has the customer filter and the admin note field', () => {
  const view = (fs.readFileSync(path.join(__dirname, '..', 'views', 'admin.ejs'), 'utf8') + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/admin-app.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/css/faz-tokens.css"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app-early.js"), "utf8") + "\n" + require("node:fs").readFileSync(require.resolve("../public/js/admin-app.js"), "utf8"));
  assert.match(view, /id="supportTicketCategoryFilter"/);
  assert.match(view, /value="customer">Customer tickets/);
  assert.match(view, /data-ticket-note=/);
  assert.match(view, /admin_note: adminNote/);
});
