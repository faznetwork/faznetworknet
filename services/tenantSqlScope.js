"use strict";

const TENANT_SCOPED_TABLES = new Set([
  "admin_users",
  "admin_invitations",
  "admin_audit_logs",
  "audit_logs",
  "automation_call_requests",
  "brand_assets",
  "broadcast_logs",
  "broadcast_recipients",
  "connection_requests",
  "remote_router_sessions",
  "customer_deletion_tombstones",
  "customer_identity_media",
  "customer_referrals",
  "customer_status_daily",
  "customer_status_history",
  "customer_usage_counters",
  "customer_usage_daily",
  "customer_verifications",
  "customer_wallet_transactions",
  "customers",
  "email_outbox",
  "expense_categories",
  "expenses",
  "faz_customer_router_backup",
  "faz_pppoe_profile_router_backup",
  "faz_router_reconcile_backup",
  "gl_accounts",
  "gl_closed_periods",
  "gl_journal_entries",
  "gl_journal_lines",
  "hotspot_claim_otps",
  "invoices",
  "invoice_lines",
  "tax_rates",
  "hotspot_packages",
  "hotspot_portal_settings",
  "hotspot_renewal_operations",
  "hotspot_server_profiles",
  "hotspot_usage_counters",
  "hotspot_usage_daily",
  "hotspot_users",
  "hotspot_voucher_payments",
  "hotspot_voucher_sales_archive",
  "hotspot_vouchers",
  "hr_departments",
  "hr_employees",
  "inventory_items",
  "inventory_movements",
  "ip_pools",
  "ipam_subnets",
  "ipam_address_history",
  "ipdr_session_logs",
  "mac_reset_requests",
  "mfs_sms_inbox",
  "network_devices",
  "network_discovery_runs",
  "network_discovery_sources",
  "network_observations",
  "network_topology_links",
  "notification_history",
  "notification_templates",
  "olt_onu_inventory",
  "olt_onu_signal_history",
  "olt_outage_events",
  "package_change_requests",
  "packages",
  "payment_reconciliation_audit",
  "payment_webhook_quarantine",
  "pgw_checkout_sessions",
  "pop_hotspot_bindings",
  "pop_hotspot_packages",
  "pops",
  "pppoe_live_sessions",
  "pppoe_profiles",
  "pppoe_users",
  "public_payment_sessions",
  "reseller_billing_accounts",
  "reseller_allowed_packages",
  "reseller_ledger_entries",
  "reseller_topup_requests",
  "admin_password_resets",
  "reseller_password_resets",
  "reseller_settlements",
  "reseller_voucher_batches",
  "reseller_voucher_issuance_items",
  "report_subscriptions",
  "resellers",
  "router_config_backups",
  "router_config_history",
  "system_backup_runs",
  "zones",
  "router_devices",
  "router_temp_forwards",
  "sms_delivery_logs",
  "sms_notification_log",
  "staff_cash_handovers",
  "support_tickets",
  "transactions",
  "wallet_topup_requests",
  "webhook_settings"
]);

const SQL_KEYWORDS = new Set([
  "where", "on", "inner", "left", "right", "full", "outer", "cross", "natural",
  "join", "group", "order", "having", "limit", "offset", "union", "intersect",
  "except", "returning", "set", "values", "for", "using", "window", "fetch",
  "into", "as", "and", "or", "not", "in", "is", "case", "when", "then", "else",
  "end", "select", "from", "update", "delete", "insert", "with", "lateral"
]);

function maskStringLiterals(sql) {
  const literals = [];
  const masked = sql.replace(/'(?:''|[^'])*'/g, (match) => {
    const idx = literals.length;
    literals.push(match);
    return `__FAZ_STR_${idx}__`;
  });
  return { masked, literals };
}

function unmaskStringLiterals(sql, literals) {
  return sql.replace(/__FAZ_STR_(\d+)__/g, (_, i) => literals[Number(i)] ?? "");
}

function findTopLevelKeyword(sql, keywordRegex, startIndex = 0) {
  let depth = 0;
  for (let i = startIndex; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "(") { depth++; continue; }
    if (ch === ")") { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0) {
      const slice = sql.slice(i);
      const m = slice.match(keywordRegex);
      if (m && m.index === 0) {
        return { index: i, match: m[0] };
      }
    }
  }
  return null;
}

function injectWhereCondition(sql, condition, stopRegex, searchStart = 0) {
  const whereHit = findTopLevelKeyword(sql, /^WHERE\b/i, searchStart);
  const stopHit = findTopLevelKeyword(sql, stopRegex, whereHit ? whereHit.index + whereHit.match.length : searchStart);
  if (whereHit) {
    const afterWhere = whereHit.index + whereHit.match.length;
    const endIdx = stopHit ? stopHit.index : sql.replace(/;\s*$/, "").length;
    const before = sql.slice(0, afterWhere);
    const body = sql.slice(afterWhere, endIdx).trim();
    const after = sql.slice(endIdx);
    return `${before} ${condition} AND (${body})${after ? (after.startsWith(" ") || after.startsWith(";") ? after : " " + after) : ""}`;
  }
  const insertPos = stopHit ? stopHit.index : sql.replace(/;\s*$/, "").length;
  const before = sql.slice(0, insertPos).trimEnd();
  const after = sql.slice(insertPos);
  return `${before} WHERE ${condition}${after ? (after.startsWith(" ") || after.startsWith(";") ? after : " " + after) : ""}`;
}

function wrapFromAndJoinTables(sql, tenantId, preserveAliases = null, collectedConditions = null) {
  return sql.replace(
    /\b((?:LEFT|RIGHT|FULL|INNER|CROSS)\s+(?:OUTER\s+)?)?(FROM|JOIN)\s+(?:public\.)?([a-z_][a-z0-9_]*)\b(?:\s+(?:(AS)\s+)?([a-z_][a-z0-9_]*)\b)?/gi,
    (full, joinType, kw, tableName, asKw, maybeAlias) => {
      const tbl = String(tableName || "").toLowerCase();
      const prefix = joinType || "";
      if (tbl === "app_settings" && tenantId > 1) {
        const hasAlias = Boolean(maybeAlias) && !SQL_KEYWORDS.has(String(maybeAlias).toLowerCase());
        if (hasAlias) {
          const aliasPart = asKw ? `${asKw} ${maybeAlias}` : maybeAlias;
          return `${prefix}${kw} (SELECT key, value, updated_at FROM tenant_settings WHERE tenant_id = ${tenantId}) ${aliasPart}`;
        }
        const trailing = maybeAlias ? ` ${asKw ? asKw + " " : ""}${maybeAlias}` : "";
        return `${prefix}${kw} (SELECT key, value, updated_at FROM tenant_settings WHERE tenant_id = ${tenantId}) AS app_settings${trailing}`;
      }
      if (!TENANT_SCOPED_TABLES.has(tbl)) return full;
      const hasAlias = Boolean(maybeAlias) && !SQL_KEYWORDS.has(String(maybeAlias).toLowerCase());
      const aliasName = hasAlias ? String(maybeAlias) : tbl;
      if (preserveAliases && preserveAliases.has(aliasName.toLowerCase())) {
        if (collectedConditions) {
          const isLeftJoin = /^\s*LEFT\b/i.test(prefix);
          collectedConditions.push(
            isLeftJoin
              ? `(${aliasName}.tenant_id IS NULL OR ${aliasName}.tenant_id = ${tenantId})`
              : `${aliasName}.tenant_id = ${tenantId}`
          );
        }
        return full;
      }
      if (hasAlias) {
        const aliasPart = asKw ? `${asKw} ${maybeAlias}` : maybeAlias;
        return `${prefix}${kw} (SELECT * FROM ${tbl} WHERE tenant_id = ${tenantId}) ${aliasPart}`;
      }
      const trailing = maybeAlias ? ` ${asKw ? asKw + " " : ""}${maybeAlias}` : "";
      return `${prefix}${kw} (SELECT * FROM ${tbl} WHERE tenant_id = ${tenantId}) AS ${tbl}${trailing}`;
    }
  );
}

function scopeInsert(sql, tenantId) {
  const m = sql.match(/^(\s*INSERT\s+INTO\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\()([^)]+)(\)\s*)(VALUES\s*\(|SELECT\b)/i);
  if (!m) return sql;
  const tbl = m[2].toLowerCase();
  if (!TENANT_SCOPED_TABLES.has(tbl)) return sql;
  const cols = m[3];
  const hasTenantCol = /\btenant_id\b/i.test(cols);
  if (hasTenantCol) {
    // Still scope any SELECT sub-clause if present
    if (/^SELECT\b/i.test(m[5])) {
      const prefix = sql.slice(0, m[0].length);
      const rest = sql.slice(m[0].length);
      return prefix + wrapFromAndJoinTables(rest, tenantId);
    }
    return sql;
  }

  const head = `${m[1]}tenant_id, ${cols}${m[4]}`;
  const tail = sql.slice(m[0].length);

  if (/^SELECT\b/i.test(m[5])) {
    return `${head}SELECT ${tenantId}, ${wrapFromAndJoinTables(tail, tenantId)}`;
  }

  // VALUES (...) [, (...)] ...
  // Prepend tenantId to the first tuple and any subsequent top-level tuples before ON CONFLICT / RETURNING
  let out = `${head}${m[5]}${tenantId}, `;
  let depth = 1; // already inside first '('
  let i = 0;
  while (i < tail.length) {
    const ch = tail[i];
    if (ch === "(") {
      if (depth === 0) {
        // Check if this is another VALUES tuple (preceded only by comma/whitespace)
        const prevTrim = out.trimEnd();
        if (prevTrim.endsWith(",")) {
          out += `(${tenantId}, `;
          depth = 1;
          i++;
          continue;
        }
      }
      depth++;
      out += ch;
      i++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      out += ch;
      i++;
      continue;
    }
    if (depth === 0 && /^(ON\s+CONFLICT|RETURNING)\b/i.test(tail.slice(i))) {
      out += tail.slice(i);
      break;
    }
    out += ch;
    i++;
  }
  return out;
}

// Scope the tables inside parenthesised `(SELECT ...)` spans, e.g. the
// IN (SELECT ...) predicate of a DELETE or UPDATE. The outer statement's
// own table is never inside parens, so this never touches it — but a
// subquery that reads a tenant-scoped table must be scoped too, or the
// outer tenant filter is bypassed through the subquery's rows.
function scopeParenthesizedSelects(sql, tenantId) {
  let out = sql;
  let cursor = 0;
  for (;;) {
    const m = /\(\s*SELECT\b/i.exec(out.slice(cursor));
    if (!m) break;
    const openIdx = cursor + m.index; // the '('
    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < out.length; i++) {
      if (out[i] === "(") depth++;
      else if (out[i] === ")") {
        depth--;
        if (depth === 0) { closeIdx = i; break; }
      }
    }
    if (closeIdx === -1) break;
    const inner = out.slice(openIdx + 1, closeIdx);
    const wrapped = wrapFromAndJoinTables(inner, tenantId);
    out = out.slice(0, openIdx + 1) + wrapped + out.slice(closeIdx);
    cursor = openIdx + 1 + wrapped.length + 1;
  }
  return out;
}

function scopeUpdate(sql, tenantId) {
  const m = sql.match(/^(\s*UPDATE\s+(?:ONLY\s+)?(?:public\.)?([a-z_][a-z0-9_]*))(?:\s+(?:AS\s+)?(?!SET\b)([a-z_][a-z0-9_]*))?(\s+SET\b)/i);
  if (!m) return sql;
  const tbl = m[2].toLowerCase();
  if (!TENANT_SCOPED_TABLES.has(tbl)) return sql;
  const alias = m[3] && !SQL_KEYWORDS.has(m[3].toLowerCase()) ? m[3] : null;
  const qual = alias ? `${alias}.tenant_id` : "tenant_id";
  const withSubqueries = scopeParenthesizedSelects(sql, tenantId);
  return injectWhereCondition(withSubqueries, `${qual} = ${tenantId}`, /^(RETURNING\b|;)/i, m[0].length);
}

function scopeDelete(sql, tenantId) {
  const m = sql.match(/^(\s*DELETE\s+FROM\s+(?:ONLY\s+)?(?:public\.)?([a-z_][a-z0-9_]*))(?:\s+(?:AS\s+)?(?!(?:USING|WHERE|RETURNING)\b)([a-z_][a-z0-9_]*))?/i);
  if (!m) return sql;
  const tbl = m[2].toLowerCase();
  if (!TENANT_SCOPED_TABLES.has(tbl)) return sql;
  const alias = m[3] && !SQL_KEYWORDS.has(m[3].toLowerCase()) ? m[3] : null;
  const qual = alias ? `${alias}.tenant_id` : "tenant_id";
  const withSubqueries = scopeParenthesizedSelects(sql, tenantId);
  return injectWhereCondition(withSubqueries, `${qual} = ${tenantId}`, /^(RETURNING\b|;)/i, m[0].length);
}

// Scope the tables inside `JOIN LATERAL (...)` / `JOIN (...)` subqueries.
// A FOR UPDATE query must keep its first FROM table a plain base table
// (PostgreSQL cannot lock rows of a subquery), so joined tables are never
// wrapped — but the tables *inside* a joined subquery can be wrapped safely:
// FOR UPDATE OF never references them, only the subquery's alias.
function scopeJoinedSubqueries(sql, tenantId) {
  let out = sql;
  let cursor = 0;
  for (;;) {
    const re = /\bJOIN\s+(?:LATERAL\s+)?\(/gi;
    re.lastIndex = cursor;
    const m = re.exec(out);
    if (!m) break;
    const openIdx = m.index + m[0].length - 1; // the '('
    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < out.length; i++) {
      if (out[i] === "(") depth++;
      else if (out[i] === ")") {
        depth--;
        if (depth === 0) { closeIdx = i; break; }
      }
    }
    if (closeIdx === -1) break;
    const inner = out.slice(openIdx + 1, closeIdx);
    const wrapped = wrapFromAndJoinTables(inner, tenantId);
    out = out.slice(0, openIdx + 1) + wrapped + out.slice(closeIdx);
    cursor = openIdx + 1 + wrapped.length + 1; // just past the close paren
  }
  return out;
}

// Find the first keyword match at the paren depth where the scan starts.
// Returns { match: {index, match} | null, exitAt: number } where exitAt is
// the index of the ')' that closes the enclosing scope (-1 if the scan
// reaches the end without leaving it). A JOIN inside a subquery must only
// see keywords at its own depth: without this, an ON body could swallow
// the subquery's closing paren and corrupt the SQL.
function scanKeywordAtDepth(sql, keywordRegex, startIndex) {
  let depth = 0;
  for (let i = 0; i < startIndex; i++) {
    if (sql[i] === "(") depth++;
    else if (sql[i] === ")") depth = Math.max(0, depth - 1);
  }
  const baseDepth = depth;
  for (let i = startIndex; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "(") { depth++; continue; }
    if (ch === ")") {
      depth--;
      if (depth < baseDepth) return { match: null, exitAt: i };
      continue;
    }
    if (depth === baseDepth) {
      const m = sql.slice(i).match(keywordRegex);
      if (m && m.index === 0) return { match: { index: i, match: m[0] }, exitAt: -1 };
    }
  }
  return { match: null, exitAt: -1 };
}

// Scope plain JOINed tables of a FOR UPDATE query by appending the tenant
// condition to the JOIN's ON clause. The ON body is wrapped in parens first:
// `ON A OR B` must become `ON (A OR B) AND t.tenant_id = N`, because AND
// binds tighter than OR. Appending to ON (never to WHERE) preserves LEFT
// JOIN semantics — an unmatched row stays NULL instead of being filtered
// out. ON-less INNER/CROSS JOINs cannot take an ON condition, so their
// tenant predicates are returned for the WHERE injection instead.
// Returns { sql, whereConditions }.
function scopeJoinedTables(sql, tenantId) {
  const joinRe = /\b((?:LEFT|RIGHT|FULL|INNER|CROSS)\s+(?:OUTER\s+)?)?JOIN\s+(?:public\.)?([a-z_][a-z0-9_]*)\b(?:\s+(?:(AS)\s+)?([a-z_][a-z0-9_]*)\b)?/gi;
  const matches = [];
  let m;
  while ((m = joinRe.exec(sql)) !== null) {
    // JOIN LATERAL / JOIN (subquery) are handled by scopeJoinedSubqueries;
    // this regex only matches a table name, so a '(' after JOIN never lands here.
    matches.push({ full: m[0], joinType: m[1] || "", table: m[2], asKw: m[3] || "", maybeAlias: m[4] || "", index: m.index });
  }
  const whereConditions = [];
  // Apply right-to-left so earlier match indices stay valid.
  for (let i = matches.length - 1; i >= 0; i--) {
    const match = matches[i];
    const tbl = String(match.table || "").toLowerCase();
    if (!TENANT_SCOPED_TABLES.has(tbl)) continue;
    const hasAlias = Boolean(match.maybeAlias) && !SQL_KEYWORDS.has(String(match.maybeAlias).toLowerCase());
    const qual = hasAlias ? String(match.maybeAlias) : tbl;
    const isOuter = /^\s*(LEFT|RIGHT|FULL)\b/i.test(match.joinType || "");
    const matchEnd = match.index + match.full.length;
    // The JOIN alternative carries its optional type prefix (LEFT/INNER/…)
    // so the scan stops BEFORE the type keyword: an ON body must end before
    // "LEFT", not before "JOIN", or the type word lands inside the parens.
    const JOIN_ALT = "(?:(?:LEFT|RIGHT|FULL|INNER|CROSS)\\s+(?:OUTER\\s+)?)?JOIN\\b";
    const next = scanKeywordAtDepth(sql, new RegExp(`^(${JOIN_ALT}|ON\\b|USING\\b|WHERE\\b|GROUP\\s+BY\\b|ORDER\\s+BY\\b|HAVING\\b|LIMIT\\b|OFFSET\\b|FOR\\b|;)`, "i"), matchEnd);
    if (!next.match) continue; // No ON/USING before the enclosing scope closes: leave alone.
    const rawNext = next.match.match.trim().toUpperCase();
    const nextKind = /\bJOIN$/.test(rawNext) ? "JOIN" : rawNext.split(/\s+/)[0];
    if (nextKind === "ON") {
      const afterOn = next.match.index + next.match.match.length;
      const end = scanKeywordAtDepth(sql, new RegExp(`^(${JOIN_ALT}|WHERE\\b|GROUP\\s+BY\\b|ORDER\\s+BY\\b|HAVING\\b|LIMIT\\b|OFFSET\\b|FOR\\b|;)`, "i"), afterOn);
      const endIdx = end.match ? end.match.index : (end.exitAt >= 0 ? end.exitAt : sql.replace(/;\s*$/, "").length);
      const body = sql.slice(afterOn, endIdx).trim();
      sql = sql.slice(0, afterOn) + ` (${body}) AND ${qual}.tenant_id = ${tenantId} ` + sql.slice(endIdx);
    } else if (nextKind === "USING") {
      // USING joins have no ON clause to extend. An INNER join can take the
      // predicate in WHERE; an outer join cannot without changing semantics.
      if (!isOuter) whereConditions.push(`${qual}.tenant_id = ${tenantId}`);
    } else if (!isOuter) {
      // ON-less INNER/CROSS JOIN (or another JOIN/WHERE/etc. follows with no
      // ON): the predicate goes in WHERE, which is inner-join semantics.
      whereConditions.push(`${qual}.tenant_id = ${tenantId}`);
    }
  }
  return { sql, whereConditions };
}

function scopeSelectForUpdate(sql, tenantId) {
  const scoped = scopeJoinedSubqueries(sql, tenantId);
  const joined = scopeJoinedTables(scoped, tenantId);
  const m = joined.sql.match(/\bFROM\s+(?:public\.)?([a-z_][a-z0-9_]*)\b(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*)\b)?/i);
  if (!m) return joined.sql;
  const tbl = m[1].toLowerCase();
  if (!TENANT_SCOPED_TABLES.has(tbl)) return joined.sql;
  const alias = m[2] && !SQL_KEYWORDS.has(m[2].toLowerCase()) ? m[2] : null;
  const qual = alias ? `${alias}.tenant_id` : "tenant_id";
  const searchStart = alias ? (m.index + m[0].length) : (m.index + m[0].length - (m[2] ? m[2].length : 0));
  const conditions = [`${qual} = ${tenantId}`, ...joined.whereConditions];
  return injectWhereCondition(
    joined.sql,
    conditions.join(" AND "),
    /^(ORDER\s+BY\b|GROUP\s+BY\b|LIMIT\b|OFFSET\b|FOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b|;)/i,
    searchStart
  );
}

function scopeSelectWithGroupBy(sql, tenantId) {
  const gbHit = findTopLevelKeyword(sql, /^GROUP\s+BY\b/i, 0);
  if (!gbHit) return wrapFromAndJoinTables(sql, tenantId);
  const gbEndHit = findTopLevelKeyword(sql, /^(HAVING\b|ORDER\s+BY\b|LIMIT\b|OFFSET\b|UNION\b|INTERSECT\b|EXCEPT\b|FOR\b|;)/i, gbHit.index + gbHit.match.length);
  const gbClause = sql.slice(gbHit.index + gbHit.match.length, gbEndHit ? gbEndHit.index : sql.length);
  const preserveAliases = new Set();
  for (const m of gbClause.matchAll(/\b([a-z_][a-z0-9_]*)\.id\b/gi)) {
    preserveAliases.add(m[1].toLowerCase());
  }
  if (!preserveAliases.size) {
    return wrapFromAndJoinTables(sql, tenantId);
  }
  const conditions = [];
  const rewritten = wrapFromAndJoinTables(sql, tenantId, preserveAliases, conditions);
  if (!conditions.length) return rewritten;
  const uniqueConds = [...new Set(conditions)];
  return injectWhereCondition(rewritten, uniqueConds.join(" AND "), /^(GROUP\s+BY\b|ORDER\s+BY\b|LIMIT\b|OFFSET\b|;)/i, 0);
}

function isNonTenantSystemSql(trimmed) {
  if (!trimmed) return true;
  if (/^(CREATE|ALTER|DROP|GRANT|REVOKE|TRUNCATE|DO\b|SET\b|SHOW\b|BEGIN\b|COMMIT\b|ROLLBACK\b|SAVEPOINT\b|RELEASE\b|EXPLAIN\b)/i.test(trimmed)) {
    return true;
  }
  if (/\b(information_schema|pg_catalog|pg_constraint|pg_roles|pg_advisory|to_regclass|setval)\b/i.test(trimmed)) {
    return true;
  }
  return false;
}

function sqlTouchesTenantScopedTable(rawSql) {
  if (typeof rawSql !== "string") return false;
  const trimmed = rawSql.trim();
  if (isNonTenantSystemSql(trimmed)) return false;
  const { masked } = maskStringLiterals(trimmed);
  const re = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:ONLY\s+)?(?:public\.)?([a-zA-Z_][a-zA-Z0-9_]*)\b/gi;
  let match;
  while ((match = re.exec(masked)) !== null) {
    const table = String(match[1] || "").toLowerCase();
    if (TENANT_SCOPED_TABLES.has(table)) return true;
  }
  return false;
}

function scopeSqlForTenant(rawSql, tenantId) {
  if (typeof rawSql !== "string") return rawSql;
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) {
    const err = new Error("Invalid tenant_id for SQL scoping: must be a positive integer.");
    err.code = "INVALID_TENANT_ID";
    err.statusCode = 500;
    throw err;
  }

  const trimmed = rawSql.trim();
  if (isNonTenantSystemSql(trimmed)) return rawSql;

  const { masked, literals } = maskStringLiterals(rawSql);
  let scoped = masked;

  if (/^\s*INSERT\s+INTO\b/i.test(masked)) {
    scoped = scopeInsert(masked, tid);
  } else if (/^\s*UPDATE\b/i.test(masked)) {
    scoped = scopeUpdate(masked, tid);
  } else if (/^\s*DELETE\s+FROM\b/i.test(masked)) {
    scoped = scopeDelete(masked, tid);
  } else if (/^\s*WITH\b/i.test(masked)) {
    const topUpdate = findTopLevelKeyword(masked, /^UPDATE\b/i, 4);
    const topDelete = findTopLevelKeyword(masked, /^DELETE\s+FROM\b/i, 4);
    const topInsert = findTopLevelKeyword(masked, /^INSERT\s+INTO\b/i, 4);
    if (topUpdate) {
      scoped = wrapFromAndJoinTables(masked.slice(0, topUpdate.index), tid) + scopeUpdate(masked.slice(topUpdate.index), tid);
    } else if (topDelete) {
      scoped = wrapFromAndJoinTables(masked.slice(0, topDelete.index), tid) + scopeDelete(masked.slice(topDelete.index), tid);
    } else if (topInsert) {
      scoped = wrapFromAndJoinTables(masked.slice(0, topInsert.index), tid) + scopeInsert(masked.slice(topInsert.index), tid);
    } else if (/\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i.test(masked)) {
      scoped = scopeSelectForUpdate(masked, tid);
    } else if (findTopLevelKeyword(masked, /^GROUP\s+BY\b/i, 0)) {
      scoped = scopeSelectWithGroupBy(masked, tid);
    } else {
      scoped = wrapFromAndJoinTables(masked, tid);
    }
  } else if (/^\s*SELECT\b/i.test(masked)) {
    if (/\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i.test(masked)) {
      scoped = scopeSelectForUpdate(masked, tid);
    } else if (findTopLevelKeyword(masked, /^GROUP\s+BY\b/i, 0)) {
      scoped = scopeSelectWithGroupBy(masked, tid);
    } else {
      scoped = wrapFromAndJoinTables(masked, tid);
    }
  }

  return unmaskStringLiterals(scoped, literals);
}

module.exports = {
  TENANT_SCOPED_TABLES,
  scopeSqlForTenant,
  sqlTouchesTenantScopedTable
};
