'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../db');
const ctl = require('../controllers/reportController');
const ipdrService = require('../services/ipdrService');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
}

test('buildUsageAnalyticsQuery includes p.reseller_id in GROUP BY for both pppoe and hotspot', () => {
  const pppoe = ctl.buildUsageAnalyticsQuery({
    tenantId: 1,
    type: 'pppoe',
    startDate: '2026-12-24',
    endDate: '2026-12-24',
    today: '2026-12-24'
  });
  assert.match(pppoe.sql, /GROUP BY\s+c\.id,\s*p\.name,\s*p\.reseller_id,/);

  const hotspot = ctl.buildUsageAnalyticsQuery({
    tenantId: 1,
    type: 'hotspot',
    startDate: '2026-12-24',
    endDate: '2026-12-24',
    today: '2026-12-24'
  });
  assert.match(hotspot.sql, /GROUP BY\s+v\.id,\s*hb\.pop_id,\s*p\.name,\s*p\.reseller_id\b/);
});

test('server-side report CSV builders neutralize formula-injection cells (= + - @ \\t)', () => {
  const usageCsv = ctl.buildUsageCsv([{
    customer_id: 1,
    full_name: '=CMD("calc")',
    username: '+user1',
    phone: '-cmd',
    package_name: '@evil',
    profile: '\tprof',
    pop_name: 'Main',
    download_bytes: 100,
    upload_bytes: 50,
    total_bytes: 150,
    active_days: 1,
    is_online: true
  }], 'pppoe');
  assert.ok(usageCsv.includes("'=CMD"));
  assert.ok(usageCsv.includes("'+user1"));
  assert.ok(usageCsv.includes("'-cmd"));
  assert.ok(usageCsv.includes("'@evil"));
  assert.ok(usageCsv.includes("'\tprof"));

  const ipdrCsv = ipdrService.buildIpdrCsv([{
    id: 9,
    service_type: 'pppoe',
    username: '=1+1',
    customer_name: '@SUM(A1)',
    rx_bytes: 10,
    tx_bytes: 20,
    total_bytes: 30
  }], { companyName: '+ISP', btrcLicense: 'LIC-1' });
  assert.ok(ipdrCsv.includes("'+ISP"));
  assert.ok(ipdrCsv.includes("'=1+1"));
  assert.ok(ipdrCsv.includes("'@SUM(A1)"));

  const btrcCsv = ipdrService.buildBtrcSummaryCsv({
    byService: [{ service_type: 'PPPoE', total: 5, active: 4, expired: 1, other: 0 }],
    byPackage: [{ package_name: '=Package', rate_limit: '10M', price: 500, total: 5, active: 4, expired: 1 }],
    byArea: [{ area_zone: '@Zone', total: 5, active: 4, expired: 1 }]
  }, { companyName: 'Test ISP', btrcLicense: 'BTRC-99' });
  assert.ok(btrcCsv.includes("'=Package"));
  assert.ok(btrcCsv.includes("'@Zone"));
});

test('computeBtrcSummary enforces explicit tenant_id across all queries and joins', async (t) => {
  const calls = [];
  t.mock.method(db, 'query', async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [] };
  });

  await ctl.computeBtrcSummary(7);
  assert.equal(calls.length, 5);
  for (const c of calls) {
    assert.deepEqual(c.params, [7]);
    assert.match(c.sql, /\btenant_id\s*=\s*\$1\b/i);
  }
  const pkgJoin = calls.find((c) => c.sql.includes('LEFT JOIN packages p'));
  assert.ok(pkgJoin);
  assert.match(pkgJoin.sql, /p\.tenant_id\s*=\s*c\.tenant_id/i);

  await assert.rejects(() => ctl.computeBtrcSummary(0), /tenant_id is required/);
});

test('ipdrService.searchIpdrLogs isolates by explicit tenantId', async () => {
  const seen = [];
  await ipdrService.searchIpdrLogs({ username: 'alice' }, {
    tenantId: 42,
    query: async (sql, params) => {
      seen.push({ sql, params });
      return { rows: [{ total: 0 }] };
    }
  });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].params[0], 42);
  assert.match(seen[0].sql, /\bl\.tenant_id\s*=\s*\$1\b/);
  assert.match(seen[1].sql, /\bc\.tenant_id\s*=\s*l\.tenant_id\b/);
});

test('due report guards future expiration_date and excludes wallet claims from payment credit', async (t) => {
  const queries = [];
  t.mock.method(db, 'query', async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes('DISTINCT package_name')) return { rows: [{ package_name: '45 Mbps' }] };
    if (sql.includes('outstanding,COUNT')) return { rows: [{ outstanding: '0.00', subscribers: 1 }] };
    return { rows: [{ id: 1, full_name: 'Future User', due_amount: '0.00', days_overdue: 0, expiration_date: '2027-01-10' }] };
  });

  const req = { tenantId: 1, query: { status: 'all' } };
  const res = makeRes();
  await ctl.due(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.summary.outstanding, '0.00');

  const rowsQuery = queries.find((q) => q.sql.includes('due_amount,c.billing_status'));
  const sumQuery = queries.find((q) => q.sql.includes('outstanding,COUNT'));
  assert.ok(rowsQuery);
  assert.ok(sumQuery);
  for (const q of [rowsQuery, sumQuery]) {
    assert.match(q.sql, /c\.expiration_date\s+IS\s+NOT\s+NULL\s+AND\s+c\.expiration_date\s*>\s*\(NOW\(\)\s+AT\s+TIME\s+ZONE\s+'Asia\/Dhaka'\)::date/i);
    assert.match(q.sql, /COALESCE\(t\.claim_flow,''\)\s*<>\s*'wallet'/i);
    assert.match(q.sql, /COALESCE\(t\.trx_id,''\)\s+NOT\s+LIKE\s+'WALLET-%'/i);
  }
});

test('Phase 8-2 UI: client CSV formula neutralization, collection columns, churn empty-state, and usage Blob export', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const reportsEjs = fs.readFileSync(path.join(__dirname, '..', 'views', 'reports.ejs'), 'utf8');
  assert.match(reportsEjs, /const csvSafe=v=>/);
  assert.ok(reportsEjs.includes('[=+\\-@\\t\\r]'));
  assert.match(reportsEjs, /r\.channel\|\|r\.method\|\|'—'/);
  assert.match(reportsEjs, /r\.subscriber_type\|\|r\.category\|\|'—'/);
  assert.match(reportsEjs, /id="dueCsvBtn"/);

  const churnJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'churn-report.js'), 'utf8');
  assert.match(churnJs, /hasAnyData/);
  assert.match(churnJs, /reports-mobile-stack-table/);

  const reportsJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', '100-accounts-reports-and-analytics.js'), 'utf8');
  assert.doesNotMatch(reportsJs, /window\.location\.assign\(['"]\/api\/reports\/usage-analytics/);
  assert.match(reportsJs, /URL\.createObjectURL\(blob\)/);
  assert.match(reportsJs, /reports-mobile-stack-table/);
});

test('Phase 8-3: buildUsageAnalyticsQuery supports zone_id/sub_zone_id filtering, zone/sub_zone projection, and GROUP BY', () => {
  const norm = ctl.normalizeUsageQuery({ type: 'pppoe', zone_id: '5', sub_zone_id: '12' }, 1);
  assert.equal(norm.zoneId, 5);
  assert.equal(norm.subZoneId, 12);

  const q = ctl.buildUsageAnalyticsQuery(norm);
  assert.match(q.sql, /LEFT JOIN zones z ON z\.id=c\.zone_id AND z\.tenant_id=\$1/);
  assert.match(q.sql, /LEFT JOIN sub_zones sz ON sz\.id=c\.sub_zone_id AND sz\.tenant_id=\$1/);
  assert.match(q.sql, /c\.zone_id=\$/);
  assert.match(q.sql, /c\.sub_zone_id=\$/);
  assert.match(q.sql, /GROUP BY\s+c\.id,\s*p\.name,\s*p\.reseller_id,\s*z\.name,\s*sz\.name,/);
  assert.ok(q.params.includes(5));
  assert.ok(q.params.includes(12));

  const shaped = ctl.shapeUsageRow({
    customer_id: 1, full_name: 'Alice', username: 'alice',
    zone_id: 5, zone_name: 'North', sub_zone_id: 12, sub_zone_name: 'Sector A'
  }, 'pppoe');
  assert.equal(shaped.zone_name, 'North');
  assert.equal(shaped.sub_zone_name, 'Sector A');
  const csv = ctl.buildUsageCsv([shaped], 'pppoe');
  assert.ok(csv.includes('Zone,Sub-Zone'));
  assert.ok(csv.includes(',North,Sector A,'));
});

test('Phase 8-6A: hotspot popId=direct, CSV skips redundant queries & neutralizes leading-space formulas', async (t) => {
  const normDirect = ctl.normalizeUsageQuery({ type: 'hotspot', popId: 'direct' }, 1);
  assert.equal(normDirect.popId, 'direct');
  const qDirect = ctl.buildUsageAnalyticsQuery(normDirect);
  assert.match(qDirect.sql, /hb\.pop_id IS NULL/);
  assert.ok(!qDirect.params.includes('direct'));

  const csvWithSpace = ctl.buildUsageCsv([{
    customer_id: 2, full_name: ' =CMD()', username: 'bob', account_status: 'active',
    download_bytes: 1048576, upload_bytes: 524288, total_bytes: 1572864
  }], 'pppoe');
  assert.ok(csvWithSpace.includes('Account Status,Download,Upload,Total Used'));
  assert.ok(csvWithSpace.includes("' =CMD()"));

  let dbCalls = 0;
  t.mock.method(db, 'query', async () => {
    dbCalls++;
    return { rows: [{ customer_id: 2, full_name: 'Bob', username: 'bob', account_status: 'active', download_bytes: 100, upload_bytes: 50, total_bytes: 150, active_days: 1, is_online: false }] };
  });
  const headers = {};
  let sent = '';
  const res = {
    statusCode: 200,
    setHeader(k, v) { headers[k] = v; },
    send(body) { sent = body; return this; },
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; }
  };
  await ctl.usageAnalytics({ query: { type: 'pppoe', period: 'today', format: 'csv' } }, res);
  assert.equal(dbCalls, 1);
  assert.match(headers['Content-Type'], /text\/csv/);
  assert.ok(sent.includes('Bob'));
});

test('Phase 8-6A: tenant_admin access & /admin/reports/churn alias + churnService math & Asia/Dhaka LTV', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(serverSrc, /app\.get\("\/admin\/reports\/churn",requireRole\(\["super_admin","tenant_admin","admin"\]\)/);
  assert.match(serverSrc, /app\.get\("\/admin\/reports\/growth-churn",requireRole\(\["super_admin","tenant_admin","admin"\]\)/);

  const churnService = require('../services/churnService');
  const seenSql = [];
  const data = await churnService.getGrowthChurn(async (sql) => {
    seenSql.push(sql);
    if (sql.includes('WITH months AS')) {
      return { rows: [{ month: '2026-12', new_customers: 5, left_customers: 8, active_at_start: 2 }] };
    }
    if (sql.includes('cohort_month')) {
      return { rows: [{ cohort_month: '2026-12', joined: 10, retained: 8, still_active: 6 }] };
    }
    if (sql.includes('avg_lifetime_months')) {
      return { rows: [{ arpu: 500, avg_lifetime_months: 4, active_customers: 6, left_customers: 2 }] };
    }
    return { rows: [] };
  }, 1, { months: 6 });

  assert.ok(data.months[0].churnPercent <= 100);
  assert.equal(data.cohort[0].still_active, 6);
  assert.equal(data.cohort[0].activePercent, 60);
  assert.equal(data.cohort[0].retentionPercent, 80);
  const ltvSql = seenSql.find((s) => s.includes('avg_lifetime_months'));
  assert.match(ltvSql, /COALESCE\(left_at::date,\s*\(NOW\(\)\s+AT\s+TIME\s+ZONE\s+'Asia\/Dhaka'\)::date\)/i);
});
