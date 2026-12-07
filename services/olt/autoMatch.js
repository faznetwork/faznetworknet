'use strict';

/**
 * Pure ONU -> customer auto-match. No DB I/O, no invented identities.
 *
 * Rules, in order:
 *  (1) ONU MAC == customers.onu_mac
 *  (2) a learned downstream MAC == customers.router_mac, OR == a live PPPoE
 *      session caller-id for that customer's username
 *  (3) the ONU's pppoe_username == customers.username
 *
 * A learned/bridge MAC alone never identifies a customer: rule (2) only
 * fires when the MAC corroborates a customer record (router_mac) or a live
 * session for that customer's own username.
 */
const { normalizeMac } = require('../../lib/network/macMatcher');

function customerFields(customer) {
  return {
    id: customer?.id,
    username: String(customer?.username || customer?.pppoe_username || '').trim(),
    routerMac: normalizeMac(customer?.router_mac ?? customer?.routerMac),
    onuMac: normalizeMac(customer?.onu_mac ?? customer?.onuMac),
    onuSerial: String((customer?.onu_serial ?? customer?.onuSerial) || '').trim() || null
  };
}

function onuFields(onu) {
  const learned = onu?.learnedMacs || onu?.learned_macs || onu?.raw?.clientMacs || onu?.clientMacs || [];
  return {
    onuId: String(onu?.onuId || onu?.onu_id || '').trim() || null,
    onuMac: normalizeMac(onu?.onuMac || onu?.onu_mac),
    onuSerial: String((onu?.onuSerial || onu?.onu_serial) || '').trim() || null,
    ponPort: String(onu?.ponPort || onu?.pon_port || '').trim() || null,
    pppoeUsername: String(onu?.pppoeUsername || onu?.pppoe_username || '').trim() || null,
    learnedMacs: (Array.isArray(learned) ? learned : []).map((m) => normalizeMac(m)).filter(Boolean)
  };
}

function sessionFields(session) {
  return {
    username: String(session?.username || session?.name || '').trim(),
    callerId: normalizeMac(session?.callerId || session?.['caller-id'] || session?.caller_id)
  };
}

function matchOnusToCustomers({ onus = [], customers = [], pppoeSessions = [] } = {}) {
  const customerList = (Array.isArray(customers) ? customers : []).map((c) => ({ raw: c, ...customerFields(c) }));
  const sessionByUsername = new Map();
  for (const session of Array.isArray(pppoeSessions) ? pppoeSessions : []) {
    const parsed = sessionFields(session);
    if (parsed.username) sessionByUsername.set(parsed.username.toLowerCase(), parsed);
  }

  const matched = [];
  const unmatchedOnus = [];
  const mismatched = [];

  for (const onuRaw of Array.isArray(onus) ? onus : []) {
    const onu = onuFields(onuRaw);
    let match = null;
    let evidence = null;

    // Rule 1: ONU MAC == customers.onu_mac (must be unique to be trusted).
    if (onu.onuMac) {
      const byOnuMac = customerList.filter((c) => c.onuMac && c.onuMac === onu.onuMac);
      if (byOnuMac.length === 1) {
        match = byOnuMac[0];
        evidence = { rule: 'onu_mac', onuMac: onu.onuMac };
      }
    }

    // Rule 2: learned downstream MAC corroborated by a customer record.
    if (!match) {
      for (const learnedMac of onu.learnedMacs) {
        const byRouterMac = customerList.filter((c) => c.routerMac && c.routerMac === learnedMac);
        if (byRouterMac.length === 1) {
          match = byRouterMac[0];
          evidence = { rule: 'learned_mac_router_mac', learnedMac };
          break;
        }
        for (const customer of customerList) {
          const session = customer.username ? sessionByUsername.get(customer.username.toLowerCase()) : null;
          if (session?.callerId && session.callerId === learnedMac) {
            match = customer;
            evidence = { rule: 'learned_mac_pppoe_caller_id', learnedMac, pppoeUsername: customer.username };
            break;
          }
        }
        if (match) break;
      }
    }

    // Rule 3: ONU's PPPoE username == customers.username.
    if (!match && onu.pppoeUsername) {
      const byUsername = customerList.filter((c) => c.username && c.username.toLowerCase() === onu.pppoeUsername.toLowerCase());
      if (byUsername.length === 1) {
        match = byUsername[0];
        evidence = { rule: 'pppoe_username', pppoeUsername: onu.pppoeUsername };
      }
    }

    if (!match) {
      unmatchedOnus.push({ onu: onuRaw });
      continue;
    }

    const session = match.username ? sessionByUsername.get(match.username.toLowerCase()) : null;
    const observedRouterMac = session?.callerId || null;
    const routerMac = match.routerMac || observedRouterMac || null;
    matched.push({
      onu: onuRaw,
      customer: match.raw,
      routerMac,
      ponPort: onu.ponPort,
      onuId: onu.onuId,
      onuMac: onu.onuMac,
      onuSerial: onu.onuSerial,
      evidence
    });

    // Mismatch: the customer's saved router MAC differs from the router MAC
    // currently observed for the ONU they are linked to.
    if (match.routerMac && observedRouterMac && match.routerMac !== observedRouterMac) {
      mismatched.push({
        onu: onuRaw,
        customer: match.raw,
        savedRouterMac: match.routerMac,
        observedRouterMac,
        evidence: { rule: 'saved_router_mac_differs_from_live_caller_id', pppoeUsername: match.username }
      });
    }
  }

  return { matched, unmatchedOnus, mismatched };
}

module.exports = { matchOnusToCustomers };
