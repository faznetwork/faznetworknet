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
 * Every rule requires the evidence to point at EXACTLY ONE customer. A
 * learned MAC, router MAC or username shared by two customers identifies
 * nobody: the ONU is reported ambiguous and is never linked to either.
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
  // ONUs that could not be linked because the evidence points at more than
  // one customer (or at conflicting customers). They are NEVER guessed:
  // an ambiguous ONU stays unmatched for a human to resolve.
  const ambiguous = [];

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
    // A learned MAC only identifies a customer when EXACTLY ONE customer
    // corroborates it (saved router MAC or live PPPoE caller-id). A MAC
    // shared by two customers identifies nobody. Candidates from every
    // learned MAC must agree on one customer; disagreement means the ONU
    // is ambiguous and must NOT be linked to anyone.
    if (!match) {
      const candidates = [];
      for (const learnedMac of onu.learnedMacs) {
        const corroborated = customerList.filter((c) => {
          if (c.routerMac && c.routerMac === learnedMac) return true;
          const session = c.username ? sessionByUsername.get(c.username.toLowerCase()) : null;
          return Boolean(session?.callerId && session.callerId === learnedMac);
        });
        if (corroborated.length !== 1) continue;
        const candidate = corroborated[0];
        const viaRouterMac = Boolean(candidate.routerMac && candidate.routerMac === learnedMac);
        candidates.push({
          customer: candidate,
          evidence: viaRouterMac
            ? { rule: 'learned_mac_router_mac', learnedMac }
            : { rule: 'learned_mac_pppoe_caller_id', learnedMac, pppoeUsername: candidate.username }
        });
      }
      const owners = [...new Set(candidates.map((c) => c.customer.id))];
      if (owners.length === 1) {
        match = candidates[0].customer;
        evidence = candidates[0].evidence;
      } else if (owners.length > 1) {
        ambiguous.push({
          onu: onuRaw,
          learnedMacs: onu.learnedMacs,
          candidates: candidates.map((c) => c.customer.raw)
        });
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

  return { matched, unmatchedOnus, mismatched, ambiguous };
}

module.exports = { matchOnusToCustomers };
