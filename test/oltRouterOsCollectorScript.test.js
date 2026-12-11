'use strict';

// The RouterOS OLT collector script must match the panel's ingest contract
// (POST /api/olt/sync-telemetry, Bearer OLT_COLLECTOR_TOKEN, JSON body
// {oltId, readings[]}) and send dBm powers + panel-format ONU ids. These
// file-content tests pin the corrected script after it was restored from
// the version deleted in a36e7e4f. No live OLT, no live RouterOS, no
// network — the script text itself is the subject under test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const script = fs.readFileSync(
  path.join(__dirname, '..', 'scripts/mikrotik/olt-telemetry-collector-v2.rsc'),
  'utf8'
);

test('posts to the panel ingest endpoint on the workspace host (root or tenant subdomain)', () => {
  assert.ok(
    script.includes(':local apiUrl "https://__OLT_TENANT_HOST__/api/olt/sync-telemetry";'),
    'apiUrl must be parameterised as https://__OLT_TENANT_HOST__/api/olt/sync-telemetry so a tenant collector posts to its own subdomain, not the root host'
  );
  assert.ok(
    script.includes('ridingisp.faznetwork.com/api/olt/sync-telemetry'),
    'the script must show the tenant-subdomain example URL'
  );
  assert.ok(!script.includes('onrender.com'), 'the stale onrender.com URL must be gone');
  assert.ok(
    !script.includes(':local apiUrl "https://faznetwork.com/api/olt/sync-telemetry";'),
    'a hardcoded root apiUrl must not come back: a tenant collector posting to the root host gets 404'
  );
});

test('POST carries an Authorization Bearer header built from the token variable', () => {
  assert.ok(
    script.includes('http-header-field=("Content-Type: application/json,Authorization: Bearer " . $token)'),
    'the fetch must send Authorization: Bearer <token>'
  );
  assert.ok(script.includes('check-certificate=yes'), 'the fetch must verify the TLS certificate');
});

test('JSON body carries oltId and readings', () => {
  assert.ok(script.includes(':serialize to=json'), 'the body must be serialized to JSON');
  assert.ok(
    script.includes('value={"oltId"=$oltId;"readings"=$readings}'),
    'the JSON body must contain oltId and readings'
  );
});

test('RX/TX power is converted from raw hundredths to dBm as a decimal string', () => {
  // The OLT reports raw hundredths of dBm (e.g. -2050 = -20.5 dBm) while
  // the panel expects dBm; convert only outside the dBm range (-50..10).
  // RouterOS has NO decimal numbers: a literal like 0.01 is a TIME value
  // (10 ms), so multiplying by 0.01 yields a time, not dBm — live proof
  // 2026-12-09: :put (100 * 0.01) printed 00:00:01. The scaled value is
  // therefore built as a decimal string ("-20.50") by inserting "." before
  // the last two digits; the panel parses numeric strings (Number() in
  // parseOpticalRows / validPower), so the string posts exactly.
  // The conversion must live OUTSIDE the :onerror blocks: a :local plus a
  // nested :if inside :onerror failed to parse on the live router
  // ("expected end of command", 2026-12-09), so only a plain :set goes
  // in :onerror and the scaling happens in plain :if blocks below.
  assert.ok(script.includes(':tonum $rxRaw'), 'RX raw value must be parsed with :tonum');
  assert.ok(script.includes(':tonum $txRaw'), 'TX raw value must be parsed with :tonum');
  assert.ok(!script.includes('* 0.01'), 'the script must NEVER multiply by 0.01 (RouterOS time trap)');
  assert.ok(
    script.includes(':onerror e in={ :set rxNum [:tonum $rxRaw]; } do={ :set rxNum ""; }'),
    'the RX :onerror must contain only a plain :set'
  );
  assert.ok(
    script.includes(':onerror e in={ :set txNum [:tonum $txRaw]; } do={ :set txNum ""; }'),
    'the TX :onerror must contain only a plain :set'
  );
  assert.ok(
    script.includes('[:typeof $rxNum] = "num"'),
    'RX conversion must check the parsed value is a number'
  );
  assert.ok(
    script.includes('[:typeof $txNum] = "num"'),
    'TX conversion must check the parsed value is a number'
  );
  assert.ok(
    script.includes(':if (($rxNum < -50) or ($rxNum > 10)) do={'),
    'RX scaling must be guarded by the -50/10 magnitude check'
  );
  assert.ok(
    script.includes(':if (($txNum < -50) or ($txNum > 10)) do={'),
    'TX scaling must be guarded by the -50/10 magnitude check'
  );
  assert.ok(
    script.includes(':local dbmStr ($whole . "." . $frac);'),
    'the scaled value must be built as a decimal string'
  );
  assert.ok(
    script.includes(':if ($neg) do={ :set dbmStr ("-" . $dbmStr); }'),
    'the decimal string must keep the minus sign in front'
  );
  assert.ok(
    script.includes(':if ($dlen > 2) do={ :set whole [:pick $digits 0 ($dlen - 2)]; :set frac [:pick $digits ($dlen - 2) $dlen]; }'),
    'the string split must put the decimal point before the last two digits'
  );
  assert.ok(
    script.includes(':if ($dlen = 1) do={ :set frac ("0" . $digits); }'),
    'single-digit values must be zero-padded after the decimal point'
  );
  assert.ok(script.includes(':set rxPowerDbm $dbmStr;'), 'the reading must send the RX decimal string');
  assert.ok(script.includes(':set txPowerDbm $dbmStr;'), 'the reading must send the TX decimal string');
  assert.ok(script.includes(':set rxPowerDbm $rxNum;'), 'in-range RX values must pass through as numbers');
  assert.ok(script.includes(':set txPowerDbm $txNum;'), 'in-range TX values must pass through as numbers');
  assert.ok(!script.includes('||'), 'the script must not use || anywhere');
  assert.ok(script.includes('"rxPowerDbm"=$rxPowerDbm'), 'the reading must send the converted RX power');
  assert.ok(script.includes('"txPowerDbm"=$txPowerDbm'), 'the reading must send the converted TX power');
});

test('onuId uses the panel EPON0/pon:onu format with fallback to the SNMP row key', () => {
  assert.ok(script.includes(':local onuId $key;'), 'onuId must fall back to the SNMP row suffix');
  assert.ok(
    script.includes('("EPON0/" . $ponNum . ":" . $onuNum)'),
    'onuId must be built as EPON0/{pon}:{onu} when both numbers parse'
  );
  assert.ok(
    script.includes(':if (($ponNum > 0) && ($onuNum > 0))'),
    'the EPON0 onuId must require both PON and ONU numbers to parse'
  );
  assert.ok(
    script.includes('("EPON0/" . $ponNum)'),
    'ponPort must be built as EPON0/{pon}'
  );
});

test('the token is only the placeholder — no real secret in the file', () => {
  assert.ok(
    script.includes(':local token "__OLT_COLLECTOR_TOKEN__";'),
    'the token variable must hold only the __OLT_COLLECTOR_TOKEN__ placeholder'
  );
  assert.ok(
    script.includes(':if ($token = "__OLT_COLLECTOR_TOKEN__") do={ :error "Set OLT collector token before running"; }'),
    'the script must refuse to run with the placeholder still set'
  );
  assert.ok(
    script.includes('OLT_COLLECTOR_TOKEN'),
    'the file must name the Render env var where the real token lives'
  );
});

test('oltId is documented as needing to match the panel OLT device name', () => {
  assert.ok(script.includes(':local oltId "V-SOL-V1601E04-DP";'));
  assert.ok(
    script.includes('MUST equal the panel OLT device'),
    'the file must warn that oltId has to match the panel device Name or numeric id'
  );
});

test('sysDescr guard accepts the live V-SOL V1601E04-DP', () => {
  assert.ok(script.includes('[:find $descr "V-SOL"]'), 'the guard must look for V-SOL');
  assert.ok(!script.includes('"V1600D"'), 'the old V1600D-only guard must be gone');
});

test('observed OID table roots are unchanged', () => {
  const roots = [
    '1.3.6.1.4.1.37950.1.1.5.12.1.12.1.6',
    '1.3.6.1.4.1.37950.1.1.5.12.1.12.1.5',
    '1.3.6.1.4.1.37950.1.1.5.12.1.12.1.3',
    '1.3.6.1.4.1.37950.1.1.5.12.1.12.1.4',
    '1.3.6.1.4.1.37950.1.1.5.12.2.1.8.1.7.1',
    '1.3.6.1.4.1.37950.1.1.5.12.2.1.8.1.6.1'
  ];
  for (const root of roots) {
    assert.ok(script.includes(root), 'OID root must be unchanged: ' + root);
  }
  assert.ok(
    script.includes('differ from the panel'),
    'the file must note the unresolved OID-root discrepancy with the panel'
  );
});

test('the 5-minute scheduler is present as comments only', () => {
  assert.ok(
    script.includes('# /system scheduler add name=faz-olt-telemetry interval=5m start-time=startup on-event="/system script run faz-olt-telemetry-v2" policy=ftp,read,write,test'),
    'the scheduler command must be present as a comment'
  );
  for (const line of script.split('\n')) {
    if (line.includes('/system scheduler add')) {
      assert.ok(
        line.trim().startsWith('#'),
        'the scheduler must never be an uncommented command: ' + line
      );
    }
  }
});

test('learned-MAC walk sends clientMacs so a new ONU can auto-match', () => {
  // v3 (2026-12-09): the panel auto-matches on every push, but a NEW ONU
  // could never match — the readings carried no learned client MACs, so
  // rule 2 (learned MAC == customers.router_mac or a live PPPoE caller-id)
  // had nothing to match on and every new ONU needed a manual Bind. The
  // script must walk the V-SOL learned-MAC table (panel VSOL_EPON_OIDS)
  // and send each ONU's client MACs as raw.clientMacs.
  assert.ok(
    script.includes(':local learnedMacRoot "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.1";'),
    'must walk the V-SOL learned-MAC table'
  );
  assert.ok(
    script.includes(':local learnedMacTypeRoot "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.3";'),
    'must read the learned-MAC type column'
  );
  assert.ok(
    script.includes(':local learnedMacPortRoot "1.3.6.1.4.1.37950.1.1.5.10.3.8.1.4";'),
    'must read the learned-MAC port column'
  );
  assert.ok(
    script.includes('"clientMacs"=$clientMacs'),
    'each reading must carry the learned client MACs in raw.clientMacs'
  );
  assert.ok(
    script.includes('("EPON0/" . $lpon . ":" . $lonu . "|" . $lmac)'),
    'learned entries must be keyed by the panel EPON0/pon:onu id'
  );
  assert.ok(
    script.includes('[:find $lportRaw ":"]'),
    'the port value must be parsed for the ONU number'
  );
  assert.ok(
    script.indexOf(':local learnedMacRoot') < script.indexOf(':local readings'),
    'the learned walk must run before the readings are built'
  );
  // A failed learned walk must never abort the push: the walk flags the
  // failure and the readings still post (clientMacs empty = v2 behaviour).
  assert.ok(
    script.includes(':set learnedOk false;'),
    'a failed learned GETNEXT must only flag the walk, not :error'
  );
  assert.ok(
    !script.includes(':error "Learned-MAC'),
    'the learned walk must never abort the script with :error'
  );
});

test('panel-root walk merges ONUs the observed root missed (audit: only one ONU)', () => {
  // Audit (2026-12-09): the collector walked only the observed MAC table
  // (...12.1.12.1.6), which returned exactly ONE ONU on this OLT, so only
  // one customer could ever be processed or matched. The panel's verified
  // full table is ...12.1.1.2 (scripts/olt-collector.js, VSOL_EPON_OIDS).
  // The script must walk both roots and merge by onuId/onuMac.
  assert.ok(
    script.includes(':local panelMacRoot "1.3.6.1.4.1.37950.1.1.5.12.1.1.2";'),
    'must walk the panel-verified ONU MAC table'
  );
  assert.ok(
    script.includes(':local panelRxRoot "1.3.6.1.4.1.37950.1.1.5.12.2.1.8";'),
    'must read RX power from the panel-verified RX table'
  );
  assert.ok(
    script.includes(':local panelTxRoot "1.3.6.1.4.1.37950.1.1.5.12.2.1.7";'),
    'must read TX power from the panel-verified TX table'
  );
  assert.ok(
    script.includes('("EPON0/" . $ppon . ":" . $ponu)'),
    'panel-root rows must build the panel EPON0/pon:onu id'
  );
  assert.ok(
    script.includes('(($existing->"onuId") = $ponuId) or (($existing->"onuMac") = $pmac)'),
    'the merge must skip an ONU already known by id or by MAC'
  );
  assert.ok(
    script.includes(':set panelOk false;'),
    'a failed panel GETNEXT must only flag the walk, not :error'
  );
  assert.ok(
    !script.includes(':error "Panel-root'),
    'the panel walk must never abort the script with :error'
  );
  assert.ok(
    script.indexOf(':local panelMacRoot') < script.indexOf(':if ($count = 0)'),
    'the panel walk must run before the empty-readings check'
  );
});
