'use strict';

/**
 * Bounded net-snmp wrapper. A dead OLT must never hang a request: every walk
 * races against a timeout and always closes its session.
 */
const snmp = require('net-snmp');

function createSnmpSession({ host, port = 161, community = 'public', version = 'v2c', v3 = {}, timeoutMs = 5000, retries = 1 }) {
  const target = String(host || '').trim();
  if (!target) throw new Error('SNMP host is required.');
  const timeout = Math.max(500, Math.min(Number(timeoutMs) || 5000, 60000));
  const options = {
    port: Number(port) || 161,
    timeout,
    retries: Math.max(0, Number(retries) || 0),
    transport: 'udp4'
  };
  if (String(version).toLowerCase() === 'v3') {
    const user = String(v3.user || '').trim();
    if (!user) throw new Error('SNMPv3 requires a username.');
    return snmp.createSession(target, user, {
      ...options,
      version: snmp.Version3,
      authProtocol: v3.authProtocol || snmp.AuthProtocols.sha,
      authKey: v3.authKey || '',
      privProtocol: v3.privProtocol || snmp.PrivProtocols.des,
      privKey: v3.privKey || '',
      securityLevel: v3.securityLevel || snmp.SecurityLevels.authPriv
    });
  }
  return snmp.createSession(target, String(community || 'public'), {
    ...options,
    version: snmp.Version2c
  });
}

function walkSession(session, oid) {
  return new Promise((resolve, reject) => {
    const rows = [];
    session.subtree(
      String(oid),
      20,
      (varbinds) => {
        for (const vb of varbinds || []) {
          if (!snmp.isVarbindError(vb)) rows.push({ oid: vb.oid, value: vb.value });
        }
      },
      (error) => (error ? reject(error) : resolve(rows))
    );
  });
}

/**
 * Walk one SNMP subtree.
 * Returns [{oid, value}]. Never hangs: the walk is raced against timeoutMs
 * and the session is always closed.
 */
async function walkSnmp({ host, port = 161, community = 'public', version = 'v2c', v3 = {}, oid, timeoutMs = 5000, retries = 1, signal }) {
  signal?.throwIfAborted();
  if (!oid) throw new Error('SNMP OID is required.');
  const session = createSnmpSession({ host, port, community, version, v3, timeoutMs, retries });
  const timeout = Math.max(500, Math.min(Number(timeoutMs) || 5000, 60000));
  let timer, abort;
  try {
    return await Promise.race([
      walkSession(session, oid),
      new Promise((_, reject) => {
        abort = () => reject(signal.reason);
        signal?.addEventListener('abort', abort, { once:true });
        timer = setTimeout(() => reject(new Error('SNMP walk timed out after ' + timeout + 'ms for ' + oid)), timeout);
      })
    ]);
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    if (timer) clearTimeout(timer);
    try { session.close(); } catch (_) { /* session already closed */ }
  }
}

module.exports = { walkSnmp, createSnmpSession, walkSession };
