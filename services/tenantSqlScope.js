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
  "customer_deletion_tombstones",
  "customer_identity_media",
  "customer_referrals",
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
  "hotspot_claim_otps",
  "hotspot_packages",
  "hotspot_portal_settings",
  "hotspot_renewal_operations",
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
  "reseller_ledger_entries",
  "reseller_password_resets",
  "reseller_settlements",
  "reseller_voucher_batches",
  "reseller_voucher_issuance_items",
  "resellers",
  "router_config_backups",
  "router_devices",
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

function scopeUpdate(sql, tenantId) {
  const m = sql.match(/^(\s*UPDATE\s+(?:ONLY\s+)?(?:public\.)?([a-z_][a-z0-9_]*))(?:\s+(?:AS\s+)?(?!SET\b)([a-z_][a-z0-9_]*))?(\s+SET\b)/i);
  if (!m) return sql;
  const tbl = m[2].toLowerCase();
  if (!TENANT_SCOPED_TABLES.has(tbl)) return sql;
  const alias = m[3] && !SQL_KEYWORDS.has(m[3].toLowerCase()) ? m[3] : null;
  const qual = alias ? `${alias}.tenant_id` : "tenant_id";
  return injectWhereCondition(sql, `${qual} = ${tenantId}`, /^(RETURNING\b|;)/i, m[0].length);
}

function scopeDelete(sql, tenantId) {
  const m = sql.match(/^(\s*DELETE\s+FROM\s+(?:ONLY\s+)?(?:public\.)?([a-z_][a-z0-9_]*))(?:\s+(?:AS\s+)?(?!(?:USING|WHERE|RETURNING)\b)([a-z_][a-z0-9_]*))?/i);
  if (!m) return sql;
  const tbl = m[2].toLowerCase();
  if (!TENANT_SCOPED_TABLES.has(tbl)) return sql;
  const alias = m[3] && !SQL_KEYWORDS.has(m[3].toLowerCase()) ? m[3] : null;
  const qual = alias ? `${alias}.tenant_id` : "tenant_id";
  return injectWhereCondition(sql, `${qual} = ${tenantId}`, /^(RETURNING\b|;)/i, m[0].length);
}

function scopeSelectForUpdate(sql, tenantId) {
  const m = sql.match(/\bFROM\s+(?:public\.)?([a-z_][a-z0-9_]*)\b(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*)\b)?/i);
  if (!m) return sql;
  const tbl = m[1].toLowerCase();
  if (!TENANT_SCOPED_TABLES.has(tbl)) return sql;
  const alias = m[2] && !SQL_KEYWORDS.has(m[2].toLowerCase()) ? m[2] : null;
  const qual = alias ? `${alias}.tenant_id` : "tenant_id";
  const searchStart = alias ? (m.index + m[0].length) : (m.index + m[0].length - (m[2] ? m[2].length : 0));
  return injectWhereCondition(
    sql,
    `${qual} = ${tenantId}`,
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

function scopeSqlForTenant(rawSql, tenantId) {
  if (typeof rawSql !== "string") return rawSql;
  const tid = Number(tenantId);
  if (!Number.isSafeInteger(tid) || tid < 1) return rawSql;

  const trimmed = rawSql.trim();
  if (!trimmed) return rawSql;

  // Never rewrite DDL, transaction controls, session commands, or catalog queries
  if (/^(CREATE|ALTER|DROP|GRANT|REVOKE|TRUNCATE|DO\b|SET\b|SHOW\b|BEGIN\b|COMMIT\b|ROLLBACK\b|SAVEPOINT\b|RELEASE\b|EXPLAIN\b)/i.test(trimmed)) {
    return rawSql;
  }
  if (/\b(information_schema|pg_catalog|pg_constraint|pg_roles|pg_advisory|to_regclass|setval)\b/i.test(trimmed)) {
    return rawSql;
  }

  const { masked, literals } = maskStringLiterals(rawSql);
  let scoped = masked;

  if (/^\s*INSERT\s+INTO\b/i.test(masked)) {
    scoped = scopeInsert(masked, tid);
  } else if (/^\s*UPDATE\b/i.test(masked)) {
    scoped = scopeUpdate(masked, tid);
  } else if (/^\s*DELETE\s+FROM\b/i.test(masked)) {
    scoped = scopeDelete(masked, tid);
  } else if (/^\s*(SELECT|WITH)\b/i.test(masked)) {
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
  scopeSqlForTenant
};
