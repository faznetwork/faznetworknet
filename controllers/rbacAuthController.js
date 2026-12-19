'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const db = require('../db');
const { getAdminCredentials } = require('../middleware/adminAuth');
const { normalizeRole } = require('../middleware/rbac');
const { getTenantCompanyName } = require('../services/tenantBrand');

const OTP_TTL_MS = 5 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

function hashOtp(userId, code) {
  const secret = String(process.env.OTP_HASH_SECRET || process.env.ADMIN_SESSION_SECRET || process.env.SESSION_SECRET || '');
  if (!secret) throw new Error('OTP_HASH_SECRET or ADMIN_SESSION_SECRET must be configured.');
  return crypto.createHmac('sha256', secret).update(String(userId) + ':' + String(code)).digest('hex');
}

function safeEqualHex(left, right) {
  if (!/^[a-f0-9]{64}$/i.test(String(left || '')) || !/^[a-f0-9]{64}$/i.test(String(right || ''))) return false;
  return crypto.timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

async function sendSecurityNotification(user, action, req) {
  const tenantContext = require('../services/tenantContext');
  const recipient = tenantContext.isRootTenant()
    ? String(process.env.ADMIN_ALERT_EMAIL || 'faznetwork.com@gmail.com').trim()
    : String(user?.email || '').trim();
  if (!recipient) return { skipped: true };
  const occurredAt = new Date();
  const timestamp = occurredAt.toLocaleString('en-GB', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short' });
  const username = String(user.username || user.name || 'unknown').slice(0, 100);
  const role = String(user.role || 'staff').slice(0, 30);
  const ipAddress = String(req?.ip || '').split(',')[0].trim().slice(0, 64) || 'Unavailable';
  const userAgent = String(req?.get?.('user-agent') || req?.headers?.['user-agent'] || '').slice(0, 500) || 'Unavailable';
  const normalizedAction = action === 'logout' ? 'logout' : 'login';
  const companyName = require('../services/tenantBrand').fallbackCompanyName(await getTenantCompanyName());
  const title = companyName + ' staff ' + normalizedAction + ' security alert';
  const text = 'Security event: ' + normalizedAction.toUpperCase() + '\nStaff: ' + username + '\nRole: ' + role + '\nTime (Asia/Dhaka, UTC+06:00): ' + timestamp + '\nISO timestamp: ' + occurredAt.toISOString() + '\nPublic client IP: ' + ipAddress + '\nUser-Agent: ' + userAgent;
  const html = '<h2>' + escapeHtml(companyName) + ' staff security alert</h2><p><b>Event:</b> ' + escapeHtml(normalizedAction.toUpperCase()) + '</p><p><b>Staff:</b> ' + escapeHtml(username) + '</p><p><b>Role:</b> ' + escapeHtml(role) + '</p><p><b>Time (Asia/Dhaka, UTC+06:00):</b> ' + escapeHtml(timestamp) + '</p><p><b>ISO timestamp:</b> ' + escapeHtml(occurredAt.toISOString()) + '</p><p><b>Public client IP:</b> ' + escapeHtml(ipAddress) + '</p><p><b>User-Agent:</b> ' + escapeHtml(userAgent) + '</p>';
  return require('../services/emailOutboxService').enqueueEmail({ to: recipient, subject: title, text, html, event: 'admin_' + normalizedAction + '_alert', sensitive: true, idempotencyKey: 'admin-' + normalizedAction + '-alert:' + String(user.id || username) + ':' + occurredAt.getTime() });
}

async function sendOtpEmail(user, code, expiresAt, purpose = 'admin_otp', client = null) {
  const recipient = String(user.email || '').trim();
  if (!recipient) throw new Error('A verified email address is required to deliver the OTP.');
  const expiry = new Date(expiresAt || Date.now() + OTP_TTL_MS);
  if (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now()) throw new Error('OTP has expired and will not be queued.');
  const invitationOtp = purpose === 'invitation_otp';
  const companyName = require('../services/tenantBrand').fallbackCompanyName(await getTenantCompanyName());
  const title = invitationOtp ? companyName + ' invitation verification code' : companyName + ' sign-in verification code';
  const label = invitationOtp ? 'invitation verification code' : 'first-login verification code';
  const username = String(user.username || 'user').slice(0, 60);
  const text = 'Hello ' + username + ',\n\nYour ' + companyName + ' ' + label + ' is ' + code + '. It expires in 5 minutes. Do not share this code.';
  const html = '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px"><h2>' + escapeHtml(companyName) + '</h2><p>Hello ' + escapeHtml(username) + ',</p><p>Your ' + escapeHtml(label) + ' is:</p><div style="font-size:32px;font-weight:700;letter-spacing:8px;padding:16px;background:#f0fdf4;border-radius:10px;text-align:center">' + escapeHtml(code) + '</div><p>This code expires in <b>5 minutes</b>. Do not share it.</p></div>';
  return require('../services/emailOutboxService').enqueueEmail({
    to: recipient, subject: title, text, html, event: invitationOtp ? 'admin_invitation_otp' : 'admin_login_otp',
    sensitive: true, expiresAt: expiry,
    idempotencyKey: 'admin-otp:' + String(user.id || user.username || recipient) + ':' + expiry.getTime(), client
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function safeNext(value) {
  const target = String(value || '/admin');
  return target.startsWith('/') && !target.startsWith('//') ? target : '/admin';
}

async function writeAudit(req, action, targetUserId, details) {
  try {
    await db.query('INSERT INTO admin_audit_logs (actor_user_id,actor_username,actor_role,action,target_user_id,details,ip_address) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)', [req.session?.userId || null, String(req.session?.adminUser || 'admin'), String(req.session?.role || (req.session?.legacySuperAdmin ? 'super_admin' : 'super_admin')), action, targetUserId || null, JSON.stringify(details || {}), String(req.ip || '').slice(0,64) || null]);
  } catch (error) { console.warn('[RBAC audit] Could not write audit record:', error.message); }
}


async function resolveLegacyAdminIdentity(username) {
  const result = await db.query(
    "SELECT id,username,role,status,totp_enabled FROM admin_users WHERE lower(username)=lower($1) " +
    "AND lower(role) IN ('super_admin','superadmin') AND lower(status)='active' ORDER BY id ASC LIMIT 2",
    [String(username || '').trim()]
  );
  const matches = Array.isArray(result.rows) ? result.rows : [];
  if (matches.length === 0) return { kind: 'missing' };
  if (matches.length !== 1) return { kind: 'ambiguous' };
  const row = matches[0];
  const id = Number(row.id);
  const role = normalizeRole(row.role);
  if (!Number.isSafeInteger(id) || id < 1 || role !== 'super_admin' || String(row.status).toLowerCase() !== 'active') {
    return { kind: 'invalid' };
  }
  return { kind: 'resolved', user: { id, username: row.username, role, legacy: true, totp_enabled: row.totp_enabled === true } };
}

async function maybeRequireTotp(req, res, user, nextTarget) {
  const totp = require('../services/totpService');
  if (!totp.ADMIN_2FA_ROLES.includes(String(user.role))) return false;
  if (user.totp_enabled) {
    req.session.pendingTotpUserId = user.id;
    req.session.pendingTotpNext = nextTarget;
    req.session.pendingTotpAttempts = 0;
    req.session.pendingTotpLegacy = user.legacy === true;
    await new Promise(resolve => req.session.save(() => resolve()));
    res.redirect('/login/verify-2fa');
    return true;
  }
  try {
    const settings = await require('../services/appSettings').getAllSettings();
    if (totp.normalizePolicy(settings.totp_policy) === 'mandatory') user.totpSetupRequired = true;
  } catch (_) {}
  return false;
}
function showTotp(req, res) {
  if (!req.session?.pendingTotpUserId) return res.redirect('/login');
  return res.render('verify-2fa', { error: null });
}
async function verifyTotpLogin(req, res) {
  const userId = req.session?.pendingTotpUserId;
  if (!userId) return res.redirect('/login');
  if (Number(req.session.pendingTotpAttempts || 0) >= MAX_OTP_ATTEMPTS) return req.session.destroy(() => res.redirect('/login'));
  try {
    const result = await db.query('SELECT id,username,role,status,tenant_id,totp_enabled,totp_secret_encrypted,totp_backup_code_hashes,totp_last_used_step FROM admin_users WHERE id=$1 LIMIT 1', [userId]);
    const user = result.rows[0];
    if (!user || String(user.status).toLowerCase() !== 'active') return req.session.destroy(() => res.redirect('/login'));
    const totp = require('../services/totpService');
    const check = await totp.verifyUserCode(user, req.body?.otp || req.body?.code);
    if (!check.ok) {
      req.session.pendingTotpAttempts = Number(req.session.pendingTotpAttempts || 0) + 1;
      return req.session.save(() => res.status(400).render('verify-2fa', { error: 'Invalid code. / ভুল কোড। আবার চেষ্টা করুন।' }));
    }
    const nextTarget = safeNext(req.session.pendingTotpNext);
    const legacy = req.session.pendingTotpLegacy === true;
    const verifiedTenantId = resolveRequestTenantId(req, user.tenant_id);
    if (!verifiedTenantId) {
      return req.session.destroy(() => res.redirect('/login'));
    }
    return establishSession(req, res, { id: user.id, username: user.username, role: normalizeRole(user.role), tenant_id: verifiedTenantId, legacy }, nextTarget);
  } catch (error) {
    console.error('[RBAC 2FA] verification failed:', error.message);
    return res.status(503).render('verify-2fa', { error: 'Verification is temporarily unavailable. Please retry.' });
  }
}

function resolveRequestTenantId(req, explicit) {
  const tenantContext = require('../services/tenantContext');
  const fromExplicit = tenantContext.parseValidTenantId(explicit);
  if (fromExplicit) return fromExplicit;
  const fromReq = tenantContext.parseValidTenantId(req?.tenantId);
  if (fromReq) return fromReq;
  const store = tenantContext.getTenantStore();
  if (store && store.unscoped !== true) {
    const fromCtx = tenantContext.parseValidTenantId(store.tenantId);
    if (fromCtx) return fromCtx;
  }
  return null;
}

function establishSession(req, res, user, nextTarget, loginType = 'login') {
  const userId = Number(user?.id);
  if (!Number.isSafeInteger(userId) || userId < 1) {
    console.error('[RBAC] Refusing to establish an admin session without a verified numeric admin_users.id.');
    return res.status(401).render('login', { next: safeNext(nextTarget), error: 'This admin credential is not linked to a valid active admin account. Contact the system administrator.' });
  }
  const sessionTenantId = resolveRequestTenantId(req, user?.tenant_id);
  if (!sessionTenantId) {
    console.error('[RBAC] Refusing to establish an admin session without a valid tenant_id.');
    return res.status(401).render('login', { next: safeNext(nextTarget), error: 'Unable to determine tenant for this admin session.' });
  }
  req.session.regenerate(err => {
    if (err) {
      console.error('[RBAC] Session regeneration failed:', err.message);
      return res.status(500).render('login', { next: safeNext(nextTarget), error: 'Could not initialize a secure session. Please retry.' });
    }
    delete req.session.auth;
    req.session.isAdmin = true;
    req.session.adminUser = user.username;
    req.session.role = user.role;
    req.session.userId = userId;
    req.session.tenantId = sessionTenantId;
    req.session.legacySuperAdmin = user.legacy === true;
    req.session.loginAt = Date.now();
    req.session.totpSetupRequired = user.totpSetupRequired === true;
    req.session.stepUpVerifiedAt = Date.now();
    req.session.save(async saveErr => {
      if (saveErr) {
        console.error('[RBAC] Session save failed:', saveErr.message);
        return res.status(500).render('login', { next: safeNext(nextTarget), error: 'Could not save your session. Please retry.' });
      }
      if (user.completeFirstLogin) {
        try {
          await db.query('UPDATE admin_users SET is_first_login=FALSE, otp_code_hash=NULL, otp_expires_at=NULL, otp_attempts=0, last_login_at=NOW(), updated_at=NOW() WHERE id=$1', [user.id]);
        } catch (error) {
          console.error('[RBAC OTP] Could not finalize first login:', error.message);
          return req.session.destroy(() => res.status(503).render('verify-otp', { error: 'Could not finalize verification. Please sign in and request a new code.' }));
        }
      } else if (user.id) {
        db.query('UPDATE admin_users SET last_login_at=NOW(), updated_at=NOW() WHERE id=$1', [userId]).catch(error => {
          console.error('[RBAC] Could not update last-login timestamp:', error.message);
        });
      }
      if (user.id && user.legacy !== true) {
        sendSecurityNotification(user, 'login', req).catch(error => {
          console.error('[RBAC login alert] Email delivery failed:', error.message);
        });
      }
      return res.redirect(user.totpSetupRequired ? '/admin/audit-logs' : safeNext(nextTarget));
    });
  });
}

const DUMMY_BCRYPT_HASH = '$2a$10$7EqJtq98hPqEX7fNZaFWoOhi5R0vS1zQ9zQ1zQ1zQ1zQ1zQ1zQ1zO';

function parseUnifiedSelection(body = {}) {
  const tenantContext = require('../services/tenantContext');
  let tenantId = tenantContext.parseValidTenantId(body?.tenant_id);
  const rawRole = String(body?.role_type || '').trim().toLowerCase();
  let roleType = (rawRole === 'admin' || rawRole === 'reseller') ? rawRole : null;
  const choice = String(body?.account_choice || '').trim();
  if (choice && choice.includes(':')) {
    const [tidPart, rolePart] = choice.split(':');
    if (!tenantId) tenantId = tenantContext.parseValidTenantId(tidPart);
    if (!roleType && (rolePart === 'admin' || rolePart === 'reseller')) roleType = rolePart;
  }
  return { tenantId, roleType };
}

function establishResellerUnifiedSession(req, res, reseller) {
  const wantsJson = String(req.headers?.accept || '').includes('application/json');
  req.session.regenerate(err => {
    if (err) {
      console.error('[RESELLER AUTH] Session regeneration failed:', err.message);
      if (wantsJson) return res.status(500).json({ success: false, message: 'Could not initialize a secure session. Please retry.' });
      return res.status(500).render('login', { next: '/reseller/dashboard', error: 'Could not initialize a secure session. Please retry.' });
    }
    delete req.session.isAdmin;
    delete req.session.adminUser;
    delete req.session.role;
    delete req.session.userId;
    delete req.session.legacySuperAdmin;
    req.session.auth = { role: 'reseller', resellerId: reseller.id, isReseller: true, name: reseller.name };
    req.session.tenantId = Number(reseller.tenant_id);
    req.session.save(saveErr => {
      if (saveErr) {
        console.error('[RESELLER AUTH] Session save failed:', saveErr.message);
        return req.session.destroy(() => {
          if (wantsJson) return res.status(500).json({ success: false, message: 'Could not save your session. Please retry.' });
          return res.status(500).render('login', { next: '/reseller/dashboard', error: 'Could not save your session. Please retry.' });
        });
      }
      if (wantsJson) return res.json({ success: true, redirect: '/reseller/dashboard' });
      return res.redirect('/reseller/dashboard');
    });
  });
}

async function login(req, res) {
  const username = String(req.body?.identifier || req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  const nextTarget = safeNext(req.body?.next);
  const wantsJson = String(req.headers?.accept || '').includes('application/json');
  if (!username || !password) {
    if (wantsJson) return res.status(400).json({ success: false, message: 'Enter your email, phone, or username and password.' });
    return res.status(400).render('login', { next: nextTarget, error: 'Enter your email, phone, or username and password.' });
  }

  // Preserve the configured shared credential as a permanent super-admin login
  // on the root tenant only (never allowed on child SaaS subdomains).
  const activeTenantId = resolveRequestTenantId(req);
  if (!activeTenantId) {
    if (wantsJson) return res.status(400).json({ success: false, message: 'Unable to determine tenant for this login request.' });
    return res.status(400).render('login', { next: nextTarget, error: 'Unable to determine tenant for this login request.' });
  }

  const { tenantId: explicitTenantId, roleType: explicitRoleType } = parseUnifiedSelection(req.body);
  const { ADMIN_USER } = getAdminCredentials();
  const legacy = require('../middleware/adminAuth');
  if (activeTenantId === 1 && !explicitTenantId && explicitRoleType !== 'reseller' && username.toLowerCase() === ADMIN_USER.toLowerCase() && await legacy.adminCredentialsValid(username, password)) {
    let identity;
    try {
      identity = await resolveLegacyAdminIdentity(ADMIN_USER);
    } catch (error) {
      console.error('[RBAC] Legacy admin identity lookup failed:', error.message);
      return res.status(503).render('login', { next: nextTarget, error: 'Admin identity verification is temporarily unavailable. Please retry.' });
    }
    if (identity.kind === 'missing' || identity.kind === 'invalid') {
      console.error('[RBAC] Configured legacy admin credential has no eligible active super-admin identity.');
      return res.status(403).render('login', { next: nextTarget, error: 'This admin credential is not linked to an active super-admin account. Contact the system administrator.' });
    }
    if (identity.kind === 'ambiguous') {
      console.error('[RBAC] Configured legacy admin credential matches multiple active super-admin identities.');
      return res.status(503).render('login', { next: nextTarget, error: 'Admin identity mapping is ambiguous. Contact the system administrator.' });
    }
    if (await maybeRequireTotp(req, res, identity.user, nextTarget)) return;
    return establishSession(req, res, identity.user, nextTarget);
  }

  try {
    const tenantContext = require('../services/tenantContext');
    const useSharedLookup = req.hostMode === 'saas_app' && !explicitTenantId;
    const targetTenantId = explicitTenantId || activeTenantId;

    const adminRows = explicitRoleType === 'reseller'
      ? []
      : await tenantContext.runUnscoped(async () => {
          if (useSharedLookup) {
            const r = await db.query(
              `SELECT u.id, u.username, u.email, u.password_hash, u.role, u.is_first_login, u.status,
                      COALESCE(u.tenant_id, 1) AS tenant_id, u.totp_enabled, COALESCE(t.name, 'Default ISP') AS tenant_name
                 FROM admin_users u
                 LEFT JOIN tenants t ON t.id = COALESCE(u.tenant_id, 1)
                WHERE (lower(u.username)=lower($1) OR lower(u.email)=lower($1))
                  AND lower(u.status)='active'
                  AND (t.id IS NULL OR t.is_root = TRUE OR t.status IN ('active', 'trial'))
                ORDER BY COALESCE(u.tenant_id, 1) ASC, u.id ASC`,
              [username]
            );
            return (r.rows || []).map(row => ({ ...row, role_type: 'admin', tenant_id: Number(row.tenant_id) }));
          }
          const r = targetTenantId > 1
            ? await db.query(
                'SELECT id, username, email, password_hash, role, is_first_login, status, tenant_id, totp_enabled FROM admin_users WHERE (lower(username)=lower($1) OR lower(email)=lower($1)) AND tenant_id=$2 LIMIT 1',
                [username, targetTenantId]
              )
            : await db.query(
                'SELECT id, username, email, password_hash, role, is_first_login, status, COALESCE(tenant_id, 1) AS tenant_id, totp_enabled FROM admin_users WHERE (lower(username)=lower($1) OR lower(email)=lower($1)) AND COALESCE(tenant_id, 1)=1 LIMIT 1',
                [username]
              );
          return (r.rows || [])
            .filter(row => String(row.status).toLowerCase() === 'active')
            .map(row => ({ ...row, role_type: 'admin', tenant_id: Number(row.tenant_id) }));
        });

    const digits = username.replace(/\D/g, '');
    const hasPhone = digits.length >= 11;
    let resellerRows = [];
    if (explicitRoleType !== 'admin') {
      try {
        resellerRows = await tenantContext.runUnscoped(async () => {
          const sql = useSharedLookup
            ? `SELECT r.id, r.name, r.email, r.username, r.password_hash, r.status, r.tenant_id,
                      COALESCE(t.name, 'Default ISP') AS tenant_name
                 FROM resellers r
                 LEFT JOIN tenants t ON t.id = r.tenant_id
                WHERE r.deleted_at IS NULL
                  AND r.status = 'active'
                  AND (t.id IS NULL OR t.is_root = TRUE OR t.status IN ('active', 'trial'))
                  AND (
                    lower(r.email) = lower($1)
                    OR ($2::boolean AND right(regexp_replace(COALESCE(r.phone,''),'[^0-9]','','g'),11) = right($3,11))
                    OR lower(r.username) = lower($1)
                  )
                ORDER BY r.tenant_id ASC, r.id ASC`
            : `SELECT r.id, r.name, r.email, r.username, r.password_hash, r.status, r.tenant_id,
                      COALESCE(t.name, 'Default ISP') AS tenant_name
                 FROM resellers r
                 LEFT JOIN tenants t ON t.id = r.tenant_id
                WHERE r.deleted_at IS NULL
                  AND r.status = 'active'
                  AND r.tenant_id = $4
                  AND (t.id IS NULL OR t.is_root = TRUE OR t.status IN ('active', 'trial'))
                  AND (
                    lower(r.email) = lower($1)
                    OR ($2::boolean AND right(regexp_replace(COALESCE(r.phone,''),'[^0-9]','','g'),11) = right($3,11))
                    OR lower(r.username) = lower($1)
                  )
                ORDER BY r.id ASC`;
          const r = await db.query(sql, useSharedLookup ? [username, hasPhone, digits] : [username, hasPhone, digits, targetTenantId]);
          return (r.rows || []).map(row => ({ ...row, role_type: 'reseller', tenant_id: Number(row.tenant_id) }));
        });
      } catch (resellerErr) {
        if (!/relation "resellers" does not exist/i.test(String(resellerErr?.message || ''))) {
          throw resellerErr;
        }
      }
    }

    const candidates = [...adminRows, ...resellerRows];
    if (candidates.length === 0) {
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
      if (wantsJson) return res.status(401).json({ success: false, message: 'Invalid username or password, or account is inactive.' });
      return res.status(401).render('login', { next: nextTarget, error: 'Invalid username or password, or account is inactive.' });
    }

    const verifiedMatches = [];
    for (const candidate of candidates) {
      if (candidate.password_hash && await bcrypt.compare(password, candidate.password_hash)) {
        verifiedMatches.push(candidate);
      }
    }

    if (verifiedMatches.length === 0) {
      if (wantsJson) return res.status(401).json({ success: false, message: 'Invalid username or password, or account is inactive.' });
      return res.status(401).render('login', { next: nextTarget, error: 'Invalid username or password, or account is inactive.' });
    }

    const distinctAccounts = [];
    const seenKeys = new Set();
    for (const m of verifiedMatches) {
      const key = `${m.tenant_id}:${m.role_type}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        distinctAccounts.push(m);
      }
    }

    if (distinctAccounts.length > 1) {
      const accounts = distinctAccounts.map(m => ({
        tenant_id: m.tenant_id,
        tenant_name: m.tenant_name || `Tenant ${m.tenant_id}`,
        role_type: m.role_type
      }));
      const msg = 'Multiple accounts match these credentials. Please select your workspace and role.';
      if (wantsJson) {
        return res.status(409).json({
          success: false,
          requires_tenant_selection: true,
          accounts,
          message: msg
        });
      }
      return res.status(409).render('login', {
        next: nextTarget,
        error: msg,
        accounts,
        username
      });
    }

    const match = distinctAccounts[0];
    if (match.role_type === 'reseller') {
      const resellerAuthController = require('./resellerAuthController');
      await tenantContext.runWithTenant(match.tenant_id, () => resellerAuthController.ensureBillingAccount(match.id));
      return establishResellerUnifiedSession(req, res, match);
    }

    if (match.is_first_login === true) {
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      const expiresAt = new Date(Date.now() + OTP_TTL_MS);
      const codeHash = hashOtp(match.id, code);
      await db.withTransaction(async client => {
        const updated=await client.query('UPDATE admin_users SET otp_code_hash=$1, otp_expires_at=$2, otp_attempts=0, updated_at=NOW() WHERE id=$3 AND is_first_login=TRUE RETURNING id', [codeHash, expiresAt, match.id]);
        if(!updated.rows.length)throw new Error('First-login OTP could not be stored because the account state changed.');
        await sendOtpEmail(match, code, expiresAt, 'admin_otp', client);
      });
      req.session.pendingOtpUserId = match.id;
      req.session.pendingOtpNext = nextTarget;
      req.session.pendingOtpIssuedAt = Date.now();
      req.session.pendingOtpAttempts = 0;
      return req.session.save(err => {
        if (err) return res.status(500).render('login', { next: nextTarget, error: 'Could not start verification. Please retry.' });
        return res.redirect('/login/verify-otp');
      });
    }
    const sessionUser = { id: match.id, username: match.username, role: normalizeRole(match.role), tenant_id: match.tenant_id, totp_enabled: match.totp_enabled === true };
    if (await maybeRequireTotp(req, res, sessionUser, nextTarget)) return;
    return establishSession(req, res, sessionUser, nextTarget);
  } catch (error) {
    // Fail closed for database-backed users; only the configured legacy shared account may use fallback.
    if (!/relation "admin_users" does not exist/i.test(String(error.message || ''))) {
      console.error('[RBAC] User lookup failed:', error.message);
      if (wantsJson) return res.status(503).json({ success: false, message: 'Authentication service is temporarily unavailable. Please retry.' });
      return res.status(503).render('login', { next: nextTarget, error: 'Authentication service is temporarily unavailable. Please retry.' });
    }
  }

  if (wantsJson) return res.status(401).json({ success: false, message: 'Invalid username or password.' });
  return res.status(401).render('login', { next: nextTarget, error: 'Invalid username or password.' });
}

function showOtp(req, res) {
  if (!req.session?.pendingOtpUserId) return res.redirect('/login');
  return res.render('verify-otp', { error: null });
}

async function verifyOtp(req, res) {
  const userId = req.session?.pendingOtpUserId;
  if (!userId) return res.redirect('/login');

  if (Number(req.session.pendingOtpAttempts || 0) >= MAX_OTP_ATTEMPTS) {
    try {
      await db.query('UPDATE admin_users SET otp_code_hash=NULL, otp_expires_at=NULL WHERE id=$1', [userId]);
    } catch (error) {
      console.error('[RBAC OTP] Failed to invalidate OTP after session attempt limit:', error.message);
      return res.status(503).render('verify-otp', {
        error: 'Verification could not be safely reset. Please try signing in again later.'
      });
    }
    return req.session.destroy(error => {
      if (error) {
        console.error('[RBAC OTP] Failed to destroy session after attempt limit:', error.message);
        return res.status(503).render('verify-otp', {
          error: 'Too many attempts. Your session could not be closed safely; please retry signing in.'
        });
      }
      return res.redirect('/login');
    });
  }

  const code = String(req.body?.otp || '').trim();
  if (!/^\d{6}$/.test(code)) {
    req.session.pendingOtpAttempts = Number(req.session.pendingOtpAttempts || 0) + 1;
    return req.session.save(error => {
      if (error) {
        console.error('[RBAC OTP] Failed to persist malformed-code attempt:', error.message);
        return res.status(503).render('verify-otp', {
          error: 'Verification state could not be saved. Please try again.'
        });
      }
      return res.status(400).render('verify-otp', {
        error: 'Enter the 6-digit code queued for delivery to your email.'
      });
    });
  }

  try {
    const result = await db.query(
      'SELECT id, username, email, role, is_first_login, otp_code_hash, otp_expires_at, otp_attempts, status FROM admin_users WHERE id=$1 LIMIT 1',
      [userId]
    );
    const user = result.rows?.[0];

    if (user && Number(user.otp_attempts || 0) >= MAX_OTP_ATTEMPTS) {
      await db.query(
        'UPDATE admin_users SET otp_code_hash=NULL, otp_expires_at=NULL WHERE id=$1',
        [userId]
      );
      return req.session.destroy(error => {
        if (error) {
          console.error('[RBAC OTP] Failed to destroy session after database attempt limit:', error.message);
          return res.status(503).render('verify-otp', {
            error: 'Too many attempts. Your session could not be closed safely; please retry signing in.'
          });
        }
        return res.redirect('/login');
      });
    }

    const valid = user && user.status === 'active' && user.is_first_login === true &&
      user.otp_code_hash && user.otp_expires_at && new Date(user.otp_expires_at).getTime() > Date.now() &&
      safeEqualHex(user.otp_code_hash, hashOtp(userId, code));

    if (!valid) {
      req.session.pendingOtpAttempts = Number(req.session.pendingOtpAttempts || 0) + 1;
      await db.query(
        'UPDATE admin_users SET otp_attempts=otp_attempts+1, otp_code_hash=CASE WHEN otp_attempts+1 >= $2 THEN NULL ELSE otp_code_hash END, otp_expires_at=CASE WHEN otp_attempts+1 >= $2 THEN NULL ELSE otp_expires_at END WHERE id=$1',
        [userId, MAX_OTP_ATTEMPTS]
      );
      await new Promise((resolve, reject) => {
        req.session.save(error => error ? reject(error) : resolve());
      });
      return res.status(400).render('verify-otp', {
        error: 'Invalid or expired code. Check the email and try again.'
      });
    }

    const nextTarget = safeNext(req.session.pendingOtpNext);
    // Consume the OTP but keep first-login status pending until the user sets
    // a personal password. Do not grant an admin session at this stage.
    await db.query(
      'UPDATE admin_users SET otp_code_hash=NULL, otp_expires_at=NULL, otp_attempts=0, updated_at=NOW() WHERE id=$1 AND is_first_login=TRUE',
      [user.id]
    );
    return req.session.regenerate(err => {
      if (err) {
        console.error('[RBAC] Password-setup session regeneration failed:', err.message);
        return res.status(500).render('verify-otp', {
          error: 'Verification succeeded, but secure setup could not start. Please sign in again.'
        });
      }
      req.session.pendingPasswordUserId = user.id;
      req.session.pendingPasswordNext = nextTarget;
      req.session.passwordOtpVerifiedAt = Date.now();
      return req.session.save(saveErr => {
        if (saveErr) {
          console.error('[RBAC] Password-setup session save failed:', saveErr.message);
          return res.status(500).render('verify-otp', {
            error: 'Could not start password setup. Please sign in again.'
          });
        }
        return res.redirect('/login/set-password');
      });
    });
  } catch (error) {
    console.error('[RBAC OTP] Verification failed:', error.message);
    return res.status(503).render('verify-otp', {
      error: 'Verification service is unavailable. Please retry.'
    });
  }
}

function showSetPassword(req, res) {
  const verifiedAt = Number(req.session?.passwordOtpVerifiedAt || 0);
  if (!req.session?.pendingPasswordUserId || !verifiedAt) return res.redirect('/login');
  if (Date.now() - verifiedAt > 10 * 60 * 1000) {
    return req.session.destroy(() => res.redirect('/login'));
  }
  return res.set('Cache-Control', 'no-store').render('set-first-password', { error: null });
}

async function setFirstPassword(req, res) {
  const userId = req.session?.pendingPasswordUserId;
  const verifiedAt = Number(req.session?.passwordOtpVerifiedAt || 0);
  if (!userId || !verifiedAt) return res.redirect('/login');
  if (Date.now() - verifiedAt > 10 * 60 * 1000) {
    return req.session.destroy(() => res.redirect('/login'));
  }

  const password = String(req.body?.password || '');
  const confirmPassword = String(req.body?.confirmPassword || '');
  if (password.length < 12 || password.length > 128) {
    return res.status(400).render('set-first-password', { error: 'Use a new password between 12 and 128 characters.' });
  }
  if (password !== confirmPassword) {
    return res.status(400).render('set-first-password', { error: 'The new password and confirmation do not match.' });
  }

  try {
    const result = await db.query(
      "SELECT id, username, email, password_hash, role, is_first_login, status FROM admin_users WHERE id=$1 LIMIT 1",
      [userId]
    );
    const user = result.rows?.[0];
    if (!user || user.status !== 'active' || user.is_first_login !== true) {
      return req.session.destroy(() => res.redirect('/login'));
    }
    if (await bcrypt.compare(password, user.password_hash)) {
      return res.status(400).render('set-first-password', { error: 'Choose a password different from the temporary password provided by the administrator.' });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const updated = await db.query(
      "UPDATE admin_users SET password_hash=$1, is_first_login=FALSE, otp_code_hash=NULL, otp_expires_at=NULL, otp_attempts=0, last_login_at=NOW(), updated_at=NOW() WHERE id=$2 AND is_first_login=TRUE AND status='active' RETURNING id",
      [passwordHash, userId]
    );
    if (!updated.rows.length) {
      return res.status(409).render('set-first-password', { error: 'This account has already been updated. Please sign in with your new password.' });
    }
    const nextTarget = safeNext(req.session.pendingPasswordNext);
    return establishSession(req, res, { id: user.id, username: user.username, role: normalizeRole(user.role) }, nextTarget, 'first_login');
  } catch (error) {
    console.error('[RBAC] First-login password change failed:', error.message);
    return res.status(503).render('set-first-password', { error: 'Could not save your new password. Please retry.' });
  }
}

async function listUsers(req, res) {
  try {
    const role = req.auth?.role;
    const isWorkspaceOwner = role === 'super_admin' || role === 'tenant_admin';
    const result = isWorkspaceOwner
      ? await db.query('SELECT id, username, email, role, is_first_login, status, last_login_at, created_at FROM admin_users ORDER BY created_at ASC, id ASC')
      : await db.query("SELECT id, username, email, role, is_first_login, status, last_login_at, created_at FROM admin_users WHERE role='staff' ORDER BY created_at ASC, id ASC");
    return res.json({ success: true, users: result.rows });
  } catch (error) {
    console.error('[RBAC] Listing users failed:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to load user list.' });
  }
}

function resolveInviteBaseUrl(req = null) {
  const configured = String(
    process.env.BASE_URL ||
    process.env.APP_URL ||
    process.env.APP_BASE_URL ||
    process.env.PUBLIC_APP_URL ||
    ''
  ).trim().replace(/\/+$/, '');
  let candidate = configured;
  if (!candidate && req && typeof req.get === 'function') {
    const host = String(req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim().toLowerCase();
    if (host) candidate = (proto === 'http' || proto === 'https' ? proto : 'https') + '://' + host;
  }
  if (!candidate) candidate = 'https://faznetwork.com';
  let base;
  try { base = new URL(candidate); } catch { throw new Error('BASE_URL is invalid.'); }
  const isLocal = base.hostname === 'localhost' || base.hostname === '127.0.0.1';
  if (base.protocol !== 'https:' && !isLocal) throw new Error('BASE_URL must use HTTPS.');
  return base.toString().replace(/\/+$/, '');
}

function roleSummaryFor(role) {
  if (role === 'super_admin') return { label: 'Super Admin', permissions: 'Full system administration, routers, OLTs, billing, and staff management' };
  if (role === 'tenant_admin') return { label: 'ISP Admin', permissions: 'Full workspace administration, routers, OLTs, billing, settings, and staff management' };
  if (role === 'admin') return { label: 'Admin', permissions: 'Customer management, billing, reports, payments, and staff invitations' };
  return { label: 'Staff', permissions: 'Customer directory viewing, live status checks, and support ticket handling' };
}

async function sendInvitationEmail(invitation, rawToken, req = null) {
  const baseUrl = resolveInviteBaseUrl(req);
  const companyName = require('../services/tenantBrand').fallbackCompanyName(await getTenantCompanyName());
  const link = baseUrl + '/invite/' + encodeURIComponent(rawToken);
  const { label: roleLabel, permissions: rolePermissions } = roleSummaryFor(invitation.role);
  const title = 'Invitation to join ' + companyName + ' (' + roleLabel + ')';
  const text =
    'Hello,\n\n' +
    'You have been invited to join ' + companyName + ' as ' + roleLabel + '.\n' +
    'Permissions: ' + rolePermissions + '.\n\n' +
    'Accept the invitation and set up your account here:\n' + link + '\n\n' +
    'This invitation link expires in 24 hours.';
  const html =
    '<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px;color:#0f172a;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px">' +
    '<h2 style="margin:0 0 12px;color:#0f172a">' + escapeHtml(companyName) + '</h2>' +
    '<p style="margin:0 0 12px">Hello,</p>' +
    '<p style="margin:0 0 8px">You have been invited to join the ' + escapeHtml(companyName) + ' admin portal as <b>' + escapeHtml(roleLabel) + '</b>.</p>' +
    '<p style="margin:0 0 20px;font-size:13px;color:#475569"><b>Role scope:</b> ' + escapeHtml(rolePermissions) + '.</p>' +
    '<p style="margin:0 0 20px"><a href="' + escapeHtml(link) + '" style="display:inline-block;background:#047857;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:700">Accept Invitation &amp; Set Password</a></p>' +
    '<p style="margin:0 0 6px;font-size:13px;color:#475569">If the button does not work, copy and open this link:</p>' +
    '<p style="margin:0 0 16px;word-break:break-all;font-size:13px;color:#1d4ed8">' + escapeHtml(link) + '</p>' +
    '<p style="margin:0;font-size:12px;color:#64748b">This invitation expires in 24 hours. If you did not expect this email, you can safely ignore it.</p>' +
    '</div>';
  const result = await require('../services/emailService').sendEmail({
    to: invitation.email,
    subject: title,
    text,
    html,
    event: 'admin_invitation',
    sensitive: true
  });
  if (!result || result.success !== true) {
    const err = new Error(String(result?.error || 'Email provider rejected the invitation email.'));
    err.code = String(result?.code || 'EMAIL_DELIVERY_FAILED');
    err.provider = result?.provider || null;
    throw err;
  }
  return result;
}

async function createUser(req, res) {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const role = normalizeRole(req.body?.role);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ success: false, code: 'INVALID_EMAIL', message: 'Enter a valid email address.' });
  if (!['staff','admin','super_admin'].includes(role)) return res.status(400).json({ success: false, code: 'INVALID_ROLE', message: 'Select a valid role.' });
  if (req.auth?.role === 'admin' && role !== 'staff') return res.status(403).json({ success: false, code: 'ROLE_FORBIDDEN', message: 'Admins may invite staff accounts only.' });
  if (req.auth?.role !== 'super_admin' && role === 'super_admin') return res.status(403).json({ success: false, code: 'ROLE_FORBIDDEN', message: 'Only the owner may invite a Super Admin.' });

  try {
    // Token creation is kept inside the guarded lifecycle so crypto/provider failures
    // are logged and returned as a deliberate API response, never an unhandled 500.
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const created = await db.withTransaction(async client => {
      const registered = await client.query(
        'SELECT id FROM admin_users WHERE lower(email)=lower($1) LIMIT 1',
        [email]
      );
      if (registered.rows.length) {
        const conflict = new Error('This email is already registered to an account.');
        conflict.code = 'EMAIL_ALREADY_REGISTERED';
        conflict.httpStatus = 409;
        throw conflict;
      }

      const pending = await client.query(
        "SELECT id FROM admin_invitations WHERE status='pending' AND lower(email)=lower($1) LIMIT 1 FOR UPDATE",
        [email]
      );
      if (pending.rows.length) {
        const conflict = new Error('A pending invitation already exists for this email.');
        conflict.code = 'INVITATION_ALREADY_PENDING';
        conflict.httpStatus = 409;
        throw conflict;
      }

      // Reuse the most recent failed row instead of inserting another row for the
      // same address. This supports installations with stricter historical indexes
      // while preserving the existing invitation record and its audit history.
      const failed = await client.query(
        "SELECT id FROM admin_invitations WHERE status='failed' AND lower(email)=lower($1) ORDER BY updated_at DESC, id DESC LIMIT 1 FOR UPDATE",
        [email]
      );

      let invitation;
      if (failed.rows.length) {
        invitation = await client.query(
          "UPDATE admin_invitations SET role=$1, token_hash=$2, otp_code_hash=NULL, otp_expires_at=NULL, otp_attempts=0, status='pending', created_by=$3, expires_at=$4, created_at=NOW(), updated_at=NOW() WHERE id=$5 AND status='failed' RETURNING id,email,role,status,created_at,expires_at",
          [role, tokenHash, String(req.session?.adminUser || 'owner'), expiresAt, failed.rows[0].id]
        );
        if (!invitation.rows.length) {
          const conflict = new Error('The failed invitation changed while retrying. Refresh the invitation list and retry.');
          conflict.code = 'INVITATION_STATE_CHANGED';
          conflict.httpStatus = 409;
          throw conflict;
        }
      } else {
        invitation = await client.query(
          "INSERT INTO admin_invitations (email,role,token_hash,status,created_by,expires_at) VALUES ($1,$2,$3,'pending',$4,$5) RETURNING id,email,role,status,created_at,expires_at",
          [email, role, tokenHash, String(req.session?.adminUser || 'owner'), expiresAt]
        );
      }

      if (!invitation.rows.length) {
        const error = new Error('Invitation row was not created.');
        error.code = 'INVITATION_ROW_NOT_CREATED';
        throw error;
      }
      return invitation;
    });

    const createdRow = created.rows[0];
    let delivery;
    try {
      delivery = await sendInvitationEmail(createdRow, rawToken, req);
    } catch (mailError) {
      const mailMsg = String(mailError?.message || mailError || 'Email delivery failed.');
      console.error('[RBAC] Sub-staff invitation email failed:', { invitationId: createdRow.id, email, code: mailError?.code || 'EMAIL_DELIVERY_FAILED', message: mailMsg });
      await db.query("UPDATE admin_invitations SET status='failed', updated_at=NOW() WHERE id=$1", [createdRow.id]).catch(() => {});
      await writeAudit(req, 'admin_invitation_email_failed', null, { email, role, invitationId: createdRow.id, code: mailError?.code || 'EMAIL_DELIVERY_FAILED', error: mailMsg.slice(0, 300) });
      return res.status(502).json({
        success: false,
        emailSent: false,
        code: String(mailError?.code || 'EMAIL_DELIVERY_FAILED'),
        invitation: { ...createdRow, status: 'failed' },
        message: 'Invitation email could not be delivered to ' + email + ': ' + mailMsg
      });
    }

    await writeAudit(req, 'admin_invitation_created', null, { email, role, invitationId: createdRow.id, provider: delivery.provider || 'resend', messageId: delivery.messageId || null });
    return res.status(201).json({
      success: true,
      emailSent: true,
      provider: delivery.provider || 'resend',
      messageId: delivery.messageId || null,
      invitation: createdRow,
      message: 'Invitation email sent to ' + email + '. The account will be activated when the recipient accepts the link and sets a password.'
    });
  } catch (error) {
    const message = String(error?.message || error || 'Unknown invitation creation error');
    const constraint = String(error?.constraint || '');
    console.error('[RBAC] Invitation creation failed.', {
      code: String(error?.code || 'UNKNOWN'),
      constraint: constraint || undefined,
      detail: String(error?.detail || '').slice(0, 300) || undefined,
      message: message.slice(0, 500)
    });

    if (error?.httpStatus === 409 && error?.code) {
      return res.status(409).json({ success: false, code: error.code, message });
    }
    if (error?.code === '23505') {
      const pendingEmailConflict = /admin_invitations_pending_email|uq_admin_invitations_pending_email_ci/i.test(constraint);
      const registeredEmailConflict = /admin_users_email|uq_admin_users_email_ci/i.test(constraint);
      if (pendingEmailConflict) {
        return res.status(409).json({ success: false, code: 'INVITATION_ALREADY_PENDING', message: 'A pending invitation already exists for this email. Refresh the invitation list before retrying.' });
      }
      if (registeredEmailConflict) {
        return res.status(409).json({ success: false, code: 'EMAIL_ALREADY_REGISTERED', message: 'This email is already registered to an account.' });
      }
      return res.status(409).json({ success: false, code: 'INVITATION_UNIQUE_CONFLICT', message: 'A conflicting invitation or account record exists. Refresh the invitation list and retry.' });
    }
    if (/email notifications are disabled/i.test(message)) {
      return res.status(503).json({ success: false, code: 'EMAIL_NOTIFICATIONS_DISABLED', message: 'Invitation was not created because email delivery is disabled in Notification Hub.' });
    }
    if (/email outbox|email worker|EMAIL_PAYLOAD_ENCRYPTION_KEY|email recipient|email subject|email html|email body|resend|smtp|encryption key/i.test(message)) {
      return res.status(503).json({ success: false, code: String(error?.code || 'EMAIL_QUEUE_UNAVAILABLE'), message: 'Invitation could not be queued. Check Notification Hub, Resend configuration, and the email worker.' });
    }
    if (error?.code === 'INVITATION_ROW_NOT_CREATED') {
      return res.status(500).json({ success: false, code: error.code, message: 'The invitation record could not be created. Check the server log for this failure code.' });
    }
    if (error?.code === 'ERR_CRYPTO' || /crypto|randombytes|digest/i.test(message)) {
      return res.status(503).json({ success: false, code: 'INVITATION_TOKEN_GENERATION_FAILED', message: 'A secure invitation token could not be generated. Please retry; if this continues, contact the system administrator.' });
    }
    return res.status(500).json({ success: false, code: 'INVITATION_CREATE_FAILED', message: 'Invitation creation failed due to a server error. Check server logs using the invitation failure code.' });
  }
}

async function resendInvitation(req,res) {
  const id=Number(req.params.id);
  if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({success:false,message:'Invalid account ID.'});
  try {
    const result=await db.query("SELECT id,username,email,role,status,is_first_login FROM admin_users WHERE id=$1 LIMIT 1",[id]);
    const user=result.rows[0];
    if(!user)return res.status(404).json({success:false,message:'Account not found.'});
    if(user.is_first_login!==true)return res.status(409).json({success:false,message:'This account has already completed verification.'});
    if(req.auth?.role==='admin'&&user.role!=='staff')return res.status(403).json({success:false,message:'Admins may invite Staff accounts only.'});
    if(req.auth?.role!=='admin'&&req.auth?.role!=='super_admin'&&req.auth?.role!=='tenant_admin')return res.status(403).json({success:false,message:'Not authorized.'});
    const rawToken=crypto.randomBytes(32).toString('base64url');
    const tokenHash=crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt=new Date(Date.now()+24*60*60*1000);
    const invite=await db.withTransaction(async client=>{
      await client.query("UPDATE admin_invitations SET status='cancelled',token_hash=NULL,otp_code_hash=NULL,otp_expires_at=NULL,updated_at=NOW() WHERE target_user_id=$1 AND status='pending'",[id]);
      const inserted=await client.query("INSERT INTO admin_invitations (email,role,target_user_id,token_hash,status,created_by,expires_at) VALUES ($1,$2,$3,$4,'pending',$5,$6) RETURNING id,username,email,role,status,created_at,expires_at",[user.email,user.role,id,tokenHash,String(req.session.adminUser||'owner'),expiresAt]);
      if(!inserted.rows.length)throw new Error('Replacement invitation was not created.');
      return inserted;
    });
    const inviteRow = invite.rows[0];
    let delivery;
    try {
      delivery = await sendInvitationEmail(inviteRow, rawToken, req);
    } catch (mailError) {
      const mailMsg = String(mailError?.message || mailError || 'Email delivery failed.');
      console.error('[RBAC invitation] Resend email failed:', { invitationId: inviteRow.id, email: user.email, code: mailError?.code || 'EMAIL_DELIVERY_FAILED', message: mailMsg });
      await db.query("UPDATE admin_invitations SET status='failed', updated_at=NOW() WHERE id=$1", [inviteRow.id]).catch(() => {});
      return res.status(502).json({ success: false, emailSent: false, code: String(mailError?.code || 'EMAIL_DELIVERY_FAILED'), message: 'Invitation email could not be delivered to ' + user.email + ': ' + mailMsg });
    }
    await writeAudit(req,'admin_invitation_resent',id,{invitationId:inviteRow.id,email:user.email,role:user.role,provider:delivery.provider||'resend',messageId:delivery.messageId||null});
    return res.json({success:true,emailSent:true,provider:delivery.provider||'resend',messageId:delivery.messageId||null,message:'Invitation email sent to '+user.email+'.'});
  } catch(error) {
    console.error('[RBAC invitation] Resend failed:',error.message);
    return res.status(500).json({success:false,message:'Unable to resend invitation.'});
  }
}

async function resendPendingInvitation(req, res) {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, message: 'Invalid invitation ID.' });
  try {
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    const updated = (req.auth?.role === 'super_admin' || req.auth?.role === 'tenant_admin')
      ? await db.query(
          "UPDATE admin_invitations SET token_hash=$1, status='pending', expires_at=$2, updated_at=NOW() WHERE id=$3 AND status IN ('pending','failed') RETURNING id,email,role,status,created_by,created_at,expires_at",
          [tokenHash, expiresAt, id]
        )
      : await db.query(
          "UPDATE admin_invitations SET token_hash=$1, status='pending', expires_at=$2, updated_at=NOW() WHERE id=$3 AND role='staff' AND lower(created_by)=lower($4) AND status IN ('pending','failed') RETURNING id,email,role,status,created_by,created_at,expires_at",
          [tokenHash, expiresAt, id, String(req.session?.adminUser || '')]
        );
    if (!updated.rows.length) {
      return res.status(404).json({ success: false, message: 'Pending or failed invitation not found.' });
    }
    const invitation = updated.rows[0];
    let delivery;
    try {
      delivery = await sendInvitationEmail(invitation, rawToken, req);
    } catch (mailError) {
      const mailMsg = String(mailError?.message || mailError || 'Email delivery failed.');
      console.error('[RBAC invitation] Pending resend email failed:', { invitationId: invitation.id, email: invitation.email, code: mailError?.code || 'EMAIL_DELIVERY_FAILED', message: mailMsg });
      await db.query("UPDATE admin_invitations SET status='failed', updated_at=NOW() WHERE id=$1", [invitation.id]).catch(() => {});
      return res.status(502).json({
        success: false,
        emailSent: false,
        code: String(mailError?.code || 'EMAIL_DELIVERY_FAILED'),
        invitation: { ...invitation, status: 'failed' },
        message: 'Invitation email could not be delivered to ' + invitation.email + ': ' + mailMsg
      });
    }
    await writeAudit(req, 'admin_invitation_resent', null, { invitationId: invitation.id, email: invitation.email, role: invitation.role, provider: delivery.provider || 'resend', messageId: delivery.messageId || null });
    return res.json({
      success: true,
      emailSent: true,
      provider: delivery.provider || 'resend',
      messageId: delivery.messageId || null,
      invitation,
      message: 'Invitation email resent to ' + invitation.email + '.'
    });
  } catch (error) {
    console.error('[RBAC invitation] Pending resend failed:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to resend invitation.' });
  }
}

async function listInvitations(req, res) {
  try {
    const result = (req.auth?.role === 'super_admin' || req.auth?.role === 'tenant_admin')
      ? await db.query("SELECT id,email,role,status,created_by,created_at,expires_at FROM admin_invitations WHERE status IN ('pending','failed') ORDER BY created_at DESC")
      : await db.query("SELECT id,email,role,status,created_by,created_at,expires_at FROM admin_invitations WHERE status IN ('pending','failed') AND role='staff' AND lower(created_by)=lower($1) ORDER BY created_at DESC", [String(req.session.adminUser || '')]);
    return res.json({ success: true, invitations: result.rows });
  } catch (error) {
    console.error('[RBAC] Listing invitations failed:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to load invitations.' });
  }
}

async function cancelInvitation(req, res) {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ success: false, message: 'Invalid invitation ID.' });
  try {
    const result = (req.auth?.role === 'super_admin' || req.auth?.role === 'tenant_admin')
      ? await db.query("UPDATE admin_invitations SET status='cancelled',token_hash=NULL,otp_code_hash=NULL,otp_expires_at=NULL,updated_at=NOW() WHERE id=$1 AND status='pending' RETURNING id,username,email,role", [id])
      : await db.query("UPDATE admin_invitations SET status='cancelled',token_hash=NULL,otp_code_hash=NULL,otp_expires_at=NULL,updated_at=NOW() WHERE id=$1 AND status='pending' AND role='staff' AND lower(created_by)=lower($2) RETURNING id,username,email,role", [id,String(req.session.adminUser || '')]);
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'Pending invitation not found; it may already be accepted or cancelled.' });
    await writeAudit(req, 'admin_invitation_cancelled', null, { invitationId:id, username:result.rows[0].username, email:result.rows[0].email });
    return res.json({ success: true, message: 'Invitation cancelled. Its link can no longer be used.' });
  } catch (error) {
    console.error('[RBAC] Invitation cancellation failed:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to cancel invitation.' });
  }
}

async function showInvitation(req, res) {
  const token = String(req.params.token || '');
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).render('accept-invitation', { invitation:null, token:'', error:'This invitation link is invalid.' });
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const result = await db.query("SELECT id,email,role,expires_at FROM admin_invitations WHERE token_hash=$1 AND status='pending' LIMIT 1",[tokenHash]);
    const invitation = result.rows[0];
    if (!invitation || new Date(invitation.expires_at).getTime() <= Date.now()) return res.status(410).render('accept-invitation', { invitation:null, token:'', error:'This invitation has expired or was cancelled.' });
    return res.set('Cache-Control','no-store').render('accept-invitation',{invitation,token,error:null});
  } catch (error) {
    console.error('[RBAC invitation] Link lookup failed:',error.message);
    return res.status(503).render('accept-invitation',{invitation:null,token:'',error:'Invitation service is temporarily unavailable.'});
  }
}

async function acceptInvitation(req, res) {
  const token=String(req.params.token||'');
  const username=String(req.body?.username||'').trim();
  const password=String(req.body?.password||'');
  const confirmPassword=String(req.body?.confirmPassword||'');
  if(!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).render('accept-invitation',{invitation:null,token:'',error:'Invalid invitation link.'});
  if(!/^[a-zA-Z0-9._-]{3,60}$/.test(username)) return res.status(400).render('accept-invitation',{invitation:{email:'',role:''},token,error:'Username must be 3–60 characters (letters, numbers, dot, underscore or hyphen).'});
  if(password.length<12||password.length>128) return res.status(400).render('accept-invitation',{invitation:{},token,error:'Password must be 12–128 characters.'});
  if(password!==confirmPassword) return res.status(400).render('accept-invitation',{invitation:{},token,error:'Passwords do not match.'});
  try {
    const tokenHash=crypto.createHash('sha256').update(token).digest('hex');
    const outcome=await db.withTransaction(async client=>{
      const found=await client.query("SELECT * FROM admin_invitations WHERE token_hash=$1 AND status='pending' FOR UPDATE",[tokenHash]);
      const invite=found.rows[0];
      if(!invite||new Date(invite.expires_at).getTime()<=Date.now())return {kind:'expired'};
      const passwordHash=await bcrypt.hash(password,12);
      let created;
      if(invite.target_user_id) {
        created=await client.query("UPDATE admin_users SET password_hash=$1,role=$2,is_first_login=FALSE,otp_code_hash=NULL,otp_expires_at=NULL,otp_attempts=0,status='active',updated_at=NOW() WHERE id=$3 AND is_first_login=TRUE AND lower(email)=lower($4) RETURNING id,username,email,role,status,created_at",[passwordHash,invite.role,invite.target_user_id,invite.email]);
        if(!created.rows.length)return {kind:'account_not_pending'};
      } else {
        const exists=await client.query("SELECT 1 FROM admin_users WHERE lower(username)=lower($1) OR lower(email)=lower($2) LIMIT 1",[username,invite.email]);
        if(exists.rows.length)return {kind:'already_registered',invite};
        created=await client.query("INSERT INTO admin_users (username,email,password_hash,role,is_first_login,otp_code_hash,otp_expires_at,otp_attempts,status,created_by) VALUES ($1,$2,$3,$4,FALSE,NULL,NULL,0,'active',$5) RETURNING id,username,email,role,status,created_at",[username,invite.email,passwordHash,invite.role,invite.created_by]);
      }
      const consumed=await client.query("UPDATE admin_invitations SET status='accepted',token_hash=NULL,otp_code_hash=NULL,otp_expires_at=NULL,otp_attempts=0,updated_at=NOW() WHERE id=$1 AND status='pending' RETURNING id",[invite.id]);
      if(!consumed.rows.length)throw new Error('Invitation could not be atomically consumed.');
      return {kind:'accepted',invite,user:created.rows[0]};
    });
    if(outcome.kind==='expired')return res.status(410).render('accept-invitation',{invitation:null,token:'',error:'Invitation expired or cancelled.'});
    if(outcome.kind==='account_not_pending')return res.status(409).render('accept-invitation',{invitation:null,token:'',error:'This account is no longer pending verification. Contact the administrator.'});
    if(outcome.kind==='already_registered')return res.status(409).render('accept-invitation',{invitation:outcome.invite,token,error:'This username or email has already been registered. Contact the administrator.'});
    await writeAudit(req,'admin_invitation_accepted',outcome.user.id,{invitationId:outcome.invite.id,username:outcome.user.username,role:outcome.invite.role});
    return establishSession(req, res, { id: outcome.user.id, username: outcome.user.username, role: normalizeRole(outcome.user.role) }, '/admin/dashboard', 'login');
  } catch(error) {
    if(error.code==='23505') return res.status(409).render('accept-invitation',{invitation:null,token:'',error:'Username or email has already been registered.'});
    console.error('[RBAC invitation] Acceptance failed:',error.message);
    return res.status(503).render('accept-invitation',{invitation:null,token:'',error:'Unable to complete invitation. Please retry or contact the administrator.'});
  }
}

async function updateUserStatus(req, res) {
  const id = Number(req.params.id);
  const status = String(req.body?.status || '').toLowerCase();
  if (!Number.isSafeInteger(id) || id < 1 || !['active', 'disabled'].includes(status)) return res.status(400).json({ success: false, message: 'Invalid user or status.' });
  try {
    const target = await db.query('SELECT id, role FROM admin_users WHERE id=$1 LIMIT 1', [id]);
    if (!target.rows.length) return res.status(404).json({ success: false, message: 'User not found.' });
    if (req.auth?.role !== 'super_admin' && req.auth?.role !== 'tenant_admin' && req.auth?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'You do not have permission to change account status.' });
    }
    if (req.auth?.role === 'admin' && target.rows[0].role !== 'staff') {
      return res.status(403).json({ success: false, message: 'Admins may manage staff accounts only.' });
    }
    if (req.session.userId && Number(req.session.userId) === id && status === 'disabled') return res.status(400).json({ success: false, message: 'You cannot disable your own account.' });
    const result = await db.query('UPDATE admin_users SET status=$1, updated_at=NOW(), otp_code_hash=NULL, otp_expires_at=NULL WHERE id=$2 RETURNING id,username,email,role,status', [status, id]);
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'User not found.' });
    await writeAudit(req, 'admin_user_status_changed', id, { status });
    return res.json({ success: true, user: result.rows[0] });
  } catch (error) {
    console.error('[RBAC] Status update failed:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to update account status.' });
  }
}


async function deleteUser(req, res) {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ success: false, message: 'Invalid user ID.' });
  }
  if (req.session.userId && Number(req.session.userId) === id) {
    return res.status(400).json({ success: false, message: 'You cannot delete your own account.' });
  }
  try {
    const targetResult = await db.query('SELECT id, username, role FROM admin_users WHERE id=$1 LIMIT 1', [id]);
    const target = targetResult.rows?.[0];
    if (!target) return res.status(404).json({ success: false, message: 'User not found.' });
    // The legacy owner session is the only super-admin identity that is
    // not stored in admin_users. Owner can remove stale DB-backed super_admin
    // rows; ordinary Admin accounts remain restricted to Staff.
    if (req.auth?.role === 'admin' && target.role !== 'staff') {
      return res.status(403).json({ success: false, message: 'Admins may delete staff accounts only.' });
    }
    if (req.auth?.role !== 'super_admin' && req.auth?.role !== 'tenant_admin' && req.auth?.role !== 'admin') {
      return res.status(403).json({ success: false, message: 'You do not have permission to delete accounts.' });
    }
    const result = (req.auth?.role === 'super_admin' || req.auth?.role === 'tenant_admin')
      ? await db.query('DELETE FROM admin_users WHERE id=$1 RETURNING id, username, role', [id])
      : await db.query("DELETE FROM admin_users WHERE id=$1 AND role='staff' RETURNING id, username, role", [id]);
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'User was not found or has already been deleted.' });
    await writeAudit(req, 'admin_user_deleted', id, { username: target.username, role: target.role });
    return res.json({ success: true, message: 'Account deleted successfully.' });
  } catch (error) {
    if (error.code === '23503') {
      return res.status(409).json({ success: false, message: 'This account is still referenced by support or audit records and cannot be deleted safely. Disable the account instead.' });
    }
    console.error('[RBAC] User deletion failed:', error.message);
    return res.status(500).json({ success: false, message: 'Unable to delete account.' });
  }
}

// ---- Forgot username/password (admin + tenant users) ----
// Tenant users who forget their username or password recover by email:
// the mail carries their username and a one-time reset link on the same
// tenant host they requested it from. Responses are always generic so the
// endpoint never reveals whether an account exists.
const RESET_TTL_MS = 30 * 60 * 1000;
const RESET_PASSWORD_MIN = 8;
const RESET_PASSWORD_MAX = 128;

function resetTokenHash(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function resolveResetBaseUrl(req) {
  // Host-first (unlike invites): the reset link must land on the tenant
  // subdomain the user is signing in to, not the root BASE_URL.
  const host = String(req?.get?.('x-forwarded-host') || req?.get?.('host') || '').split(',')[0].trim();
  const proto = String(req?.get?.('x-forwarded-proto') || req?.protocol || 'https').split(',')[0].trim().toLowerCase();
  if (host) return (proto === 'http' ? 'http' : 'https') + '://' + host;
  return resolveInviteBaseUrl(req);
}

async function forgotPassword(req, res) {
  const genericMsg = 'If an active account matches, we have sent your username and a password reset link to your email.';
  const identifier = String(req.body?.identifier || req.body?.email || req.body?.username || '').trim();
  if (!identifier) {
    return res.status(400).json({ success: false, message: 'Enter your username or email address.' });
  }
  try {
    const tenantContext = require('../services/tenantContext');
    const explicitTenantId = tenantContext.parseValidTenantId(req.body?.tenant_id);
    const activeTenantId = explicitTenantId || resolveRequestTenantId(req);
    if (!activeTenantId) {
      return res.status(400).json({ success: false, message: 'Unable to determine tenant for this request.' });
    }
    let user = null;
    let targetTenantId = activeTenantId;
    if (req.hostMode === 'saas_app' && !explicitTenantId) {
      const candidates = await tenantContext.runUnscoped(() => db.query(
        `SELECT u.id, u.username, u.email, u.role, u.status, COALESCE(u.tenant_id, 1) AS tenant_id,
                COALESCE(t.name, 'Default ISP') AS tenant_name
           FROM admin_users u
           LEFT JOIN tenants t ON t.id = COALESCE(u.tenant_id, 1)
          WHERE lower(u.status) = 'active'
            AND (lower(u.username) = lower($1) OR lower(u.email) = lower($1))
            AND (t.id IS NULL OR t.is_root = TRUE OR t.status IN ('active', 'trial'))
          ORDER BY COALESCE(u.tenant_id, 1) ASC, u.id ASC`,
        [identifier]
      ));
      const rows = candidates.rows || [];
      const distinctTenants = [];
      const seen = new Set();
      for (const r of rows) {
        const tid = Number(r.tenant_id);
        if (!seen.has(tid)) {
          seen.add(tid);
          distinctTenants.push({ id: tid, name: r.tenant_name || `Tenant ${tid}` });
        }
      }
      if (distinctTenants.length > 1) {
        return res.status(409).json({
          success: false,
          requires_tenant_selection: true,
          tenants: distinctTenants,
          message: 'Multiple ISP workspaces match this account. Please select your ISP.'
        });
      }
      user = rows[0] || null;
      if (user) targetTenantId = Number(user.tenant_id);
    } else {
      const found = await db.query(
        `SELECT id, username, email, role, status, COALESCE(tenant_id, 1) AS tenant_id
           FROM admin_users
          WHERE COALESCE(tenant_id, 1) = $2 AND lower(status) = 'active'
            AND (lower(username) = lower($1) OR lower(email) = lower($1))
          LIMIT 1`,
        [identifier, targetTenantId]
      );
      user = found.rows?.[0] || null;
    }
    if (user && String(user.email || '').trim()) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const expiresAt = new Date(Date.now() + RESET_TTL_MS);
      await tenantContext.runWithTenant(targetTenantId, async () => {
        await db.withTransaction(async client => {
          await client.query(
            'UPDATE admin_password_resets SET used_at = NOW() WHERE admin_user_id = $1 AND tenant_id = $2 AND used_at IS NULL',
            [user.id, targetTenantId]
          );
          await client.query(
            'INSERT INTO admin_password_resets (tenant_id, admin_user_id, token_hash, expires_at) VALUES ($1, $2, $3, $4::timestamptz)',
            [targetTenantId, user.id, resetTokenHash(rawToken), expiresAt.toISOString()]
          );
        });
        const companyName = require('../services/tenantBrand').fallbackCompanyName(await getTenantCompanyName());
        const resetUrl = resolveResetBaseUrl(req) + '/login/reset-password?token=' + encodeURIComponent(rawToken);
        const title = companyName + ' username and password reset';
        const text = 'Hello ' + user.username + ',\n\nYour ' + companyName + ' sign-in username is: ' + user.username +
          '\n\nReset your password with this one-time link (expires in 30 minutes):\n' + resetUrl +
          '\n\nIf you did not request this, ignore this email.';
        const html = '<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px"><h2>' + escapeHtml(companyName) + '</h2>' +
          '<p>Hello ' + escapeHtml(user.username) + ',</p>' +
          '<p>Your sign-in username is: <b>' + escapeHtml(user.username) + '</b></p>' +
          '<p><a href="' + escapeHtml(resetUrl) + '" style="display:inline-block;padding:12px 20px;background:#1d4ed8;color:#ffffff;text-decoration:none;border-radius:10px;font-weight:700">Reset Password</a></p>' +
          '<p style="font-size:12px;color:#64748b">This link expires in 30 minutes and can only be used once. If you did not request this, ignore this email.</p></div>';
        await require('../services/emailOutboxService').enqueueEmail({
          to: String(user.email).trim(), subject: title, text, html,
          event: 'admin_password_reset', sensitive: true, expiresAt,
          idempotencyKey: 'admin-password-reset:' + String(user.id) + ':' + expiresAt.getTime()
        });
      });
    }
    return res.set('Cache-Control', 'no-store').json({ success: true, message: genericMsg });
  } catch (error) {
    console.error('[RBAC] Forgot password error:', error.message);
    return res.set('Cache-Control', 'no-store').json({ success: true, message: genericMsg });
  }
}

async function showResetPassword(req, res) {
  const token = String(req.query?.token || '').trim();
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  if (!token) {
    return res.status(400).render('admin-reset-password', { title: 'Reset Password', token: '', valid: false, account: null, error: 'Missing password reset token.' });
  }
  const tenantContext = require('../services/tenantContext');
  const activeTenantId = resolveRequestTenantId(req);
  if (!activeTenantId) {
    return res.status(400).render('admin-reset-password', { title: 'Reset Password', token: '', valid: false, account: null, error: 'Unable to determine tenant for this request.' });
  }
  try {
    const found = req.hostMode === 'saas_app'
      ? await tenantContext.runUnscoped(() => db.query(
          `SELECT pr.id, pr.expires_at, pr.used_at, u.username, u.email, u.status
             FROM admin_password_resets pr
             JOIN admin_users u ON u.id = pr.admin_user_id
            WHERE pr.token_hash = $1 LIMIT 1`,
          [resetTokenHash(token)]
        ))
      : await db.query(
          `SELECT pr.id, pr.expires_at, pr.used_at, u.username, u.email, u.status
             FROM admin_password_resets pr
             JOIN admin_users u ON u.id = pr.admin_user_id
            WHERE pr.token_hash = $1 AND pr.tenant_id = $2 LIMIT 1`,
          [resetTokenHash(token), activeTenantId]
        );
    const row = found.rows?.[0];
    const valid = Boolean(row && !row.used_at && String(row.status).toLowerCase() === 'active' && new Date(row.expires_at).getTime() > Date.now());
    if (!valid) {
      return res.status(410).render('admin-reset-password', { title: 'Reset Password', token: '', valid: false, account: null, error: 'This password reset link is invalid, expired, or has already been used.' });
    }
    return res.render('admin-reset-password', { title: 'Reset Password', token, valid: true, account: { username: row.username, email: row.email }, error: null });
  } catch (error) {
    console.error('[RBAC] Show reset password error:', error.message);
    return res.status(503).render('admin-reset-password', { title: 'Reset Password', token: '', valid: false, account: null, error: 'Password reset service is temporarily unavailable.' });
  }
}

async function resetPassword(req, res) {
  const token = String(req.body?.token || '').trim();
  const password = String(req.body?.password || '');
  if (!token) return res.status(400).json({ success: false, message: 'Reset token is required.' });
  if (password.length < RESET_PASSWORD_MIN || password.length > RESET_PASSWORD_MAX) {
    return res.status(400).json({ success: false, message: `Password must be between ${RESET_PASSWORD_MIN} and ${RESET_PASSWORD_MAX} characters.` });
  }
  const tenantContext = require('../services/tenantContext');
  const activeTenantId = resolveRequestTenantId(req);
  if (!activeTenantId) return res.status(400).json({ success: false, message: 'Unable to determine tenant for this request.' });
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const runResetTx = () => db.withTransaction(async client => {
      const found = req.hostMode === 'saas_app'
        ? await client.query(
            'SELECT id, admin_user_id, tenant_id, expires_at, used_at FROM admin_password_resets WHERE token_hash = $1 FOR UPDATE',
            [resetTokenHash(token)]
          )
        : await client.query(
            'SELECT id, admin_user_id, tenant_id, expires_at, used_at FROM admin_password_resets WHERE token_hash = $1 AND tenant_id = $2 FOR UPDATE',
            [resetTokenHash(token), activeTenantId]
          );
      const row = found.rows?.[0];
      if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) return { ok: false };
      const upd = await client.query(
        `UPDATE admin_users SET password_hash = $1, is_first_login = FALSE, otp_code_hash = NULL, otp_expires_at = NULL, otp_attempts = 0, updated_at = NOW()
          WHERE id = $2 AND COALESCE(tenant_id, 1) = $3 AND lower(status) = 'active' RETURNING id, username`,
        [passwordHash, row.admin_user_id, row.tenant_id]
      );
      if (!upd.rows?.length) return { ok: false };
      await client.query('UPDATE admin_password_resets SET used_at = NOW() WHERE admin_user_id = $1 AND used_at IS NULL', [row.admin_user_id]);
      // End existing sessions so a leaked session cannot survive the reset.
      await client.query("DELETE FROM session WHERE (sess->>'userId') = $1", [String(row.admin_user_id)]).catch(() => {});
      return { ok: true, user: upd.rows[0] };
    });
    const outcome = req.hostMode === 'saas_app'
      ? await tenantContext.runUnscoped(runResetTx)
      : await runResetTx();
    if (!outcome.ok) {
      return res.status(410).json({ success: false, message: 'This password reset link is invalid, expired, or has already been used.' });
    }
    return res.set('Cache-Control', 'no-store').json({ success: true, redirect: '/login', message: 'Password has been reset successfully. You can now sign in.' });
  } catch (error) {
    console.error('[RBAC] Reset password error:', error.message);
    return res.status(503).json({ success: false, message: 'Password reset service is temporarily unavailable.' });
  }
}

module.exports = { login, showTotp, verifyTotpLogin, maybeRequireTotp, forgotPassword, showResetPassword, resetPassword, showOtp, verifyOtp, showSetPassword, setFirstPassword, listUsers, createUser, sendInvitationEmail, resolveInviteBaseUrl, listInvitations, cancelInvitation, resendInvitation, resendPendingInvitation, showInvitation, acceptInvitation, updateUserStatus, deleteUser, sendSecurityNotification };
