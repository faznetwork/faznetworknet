'use strict';

const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const db = require('../db');
const invitationService = require('../services/resellerInvitationService');
const { isResellerSession } = require('../middleware/rbac');
const { ensureBillingAccount } = require('../services/resellerBillingAccountService');

const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;

function validId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function normalizeEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function validPassword(password) {
  return typeof password === 'string' &&
    password.length >= PASSWORD_MIN &&
    password.length <= PASSWORD_MAX;
}

function sendFailure(res, error, operation, req) {
  console.error('[RESELLER AUTH] ' + operation + ' failed:', {
    code: error?.code || null,
    table: error?.table || null,
    constraint: error?.constraint || null,
    message: error?.message || String(error)
  });
  const payload = { success: false, message: 'Reseller authentication service is temporarily unavailable.' };
  if (req?.auth?.role === 'super_admin') {
    payload.pgCode = error?.code || null;
    payload.table = error?.table || null;
    payload.constraint = error?.constraint || null;
  }
  return res.status(503).json(payload);
}

function resolveTenantIdFailClosed(req) {
  const tenantContext = require('../services/tenantContext');
  return tenantContext.parseValidTenantId(req?.tenantId ?? req?.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
}

function validateResellerCreationPayload(req, { mode }) {
  const tenantId = resolveTenantIdFailClosed(req);
  if (!tenantId) {
    return { error: { status: 400, message: 'Valid tenant context is required.' } };
  }
  const body = req.body || {};
  const name = String(body.name || '').trim();
  const phone = String(body.phone || '').trim();
  const emailRaw = String(body.email || '').trim();
  const email = emailRaw ? normalizeEmail(emailRaw) : null;
  const usernameRaw = String(body.username || '').trim();
  const username = usernameRaw || null;
  const password = String(body.password || '');
  const billingMode = String(body.billing_mode || body.billingMode || 'prepaid').trim().toLowerCase();
  const creditLimitRaw = body.credit_limit ?? body.creditLimit ?? 0;
  const creditLimit = Number(creditLimitRaw || 0);
  const rawAssignedPopIds = body.assigned_pop_ids ?? body.assignedPopIds;

  if (!name || name.length > 100) return { error: { status: 400, message: 'Reseller name is required (max 100 characters).' } };
  if (!phone || phone.length > 40) return { error: { status: 400, message: 'Phone number is required (max 40 characters).' } };
  if (mode === 'invite') {
    if (!email) return { error: { status: 400, message: 'Enter a valid email address.' } };
  } else {
    if (emailRaw && !email) return { error: { status: 400, message: 'Enter a valid email address.' } };
    if (username && !/^[A-Za-z0-9._-]{3,50}$/.test(username)) {
      return { error: { status: 400, message: 'Username must be 3–50 letters, numbers, dots, underscores or hyphens.' } };
    }
    if (!email && !username) return { error: { status: 400, message: 'Provide an email address or a login username.' } };
    if (!validPassword(password)) return { error: { status: 400, message: 'Password must be 8–128 characters.' } };
  }
  if (!['prepaid', 'postpaid'].includes(billingMode)) return { error: { status: 400, message: 'Billing mode must be prepaid or postpaid.' } };
  if (!Number.isFinite(creditLimit) || creditLimit < 0) return { error: { status: 400, message: 'Credit limit must be a non-negative number.' } };
  if (rawAssignedPopIds !== undefined && rawAssignedPopIds !== null && !Array.isArray(rawAssignedPopIds)) {
    return { error: { status: 400, message: 'assigned_pop_ids must be an array of POP IDs.' } };
  }
  const assignedPopIds = Array.isArray(rawAssignedPopIds) ? [...new Set(rawAssignedPopIds.map(validId))] : [];
  if (assignedPopIds.some(id => id === null) || assignedPopIds.length === 0) {
    return { error: { status: 400, message: 'Assigned POP is required. Create a POP first with MikroTik & OLT before adding a reseller.' } };
  }
  return {
    data: {
      tenantId,
      name,
      phone,
      email,
      username,
      password,
      billingMode,
      creditLimit,
      assignedPopIds
    }
  };
}

async function lockAndAssignPopsForReseller(client, { tenantId, resellerId, assignedPopIds }) {
  // Flat queries only: a nested EXISTS subquery here is rewritten by the
  // tenant SQL scoping middleware into malformed SQL (42601 in production).
  const pops = await client.query(
    `SELECT p.id, p.name, p.reseller_id, p.status
     FROM pops p
     WHERE p.id = ANY($1::bigint[]) AND p.tenant_id = $2
     FOR UPDATE`,
    [assignedPopIds, tenantId]
  );
  const customerPops = await client.query(
    `SELECT DISTINCT pop_id FROM customers
     WHERE pop_id = ANY($1::bigint[]) AND tenant_id = $2
       AND LOWER(COALESCE(status,'active')) NOT IN ('inactive','left','deleted','archived')`,
    [assignedPopIds, tenantId]
  );
  const popsWithCustomers = new Set(customerPops.rows.map(row => Number(row.pop_id)));
  for (const pop of pops.rows) pop.has_customers = popsWithCustomers.has(Number(pop.id));
  if (pops.rows.length !== assignedPopIds.length ||
      pops.rows.some(pop => pop.reseller_id !== null || pop.status !== 'active' || pop.name === 'FAZ Main (Direct)' || pop.has_customers)) {
    throw Object.assign(new Error('Selected POPs are not eligible for safe reseller assignment.'), { statusCode: 409 });
  }
  const assigned = await client.query(
    "UPDATE pops SET reseller_id=$1,pop_type='reseller',updated_at=NOW() WHERE id=ANY($2::bigint[]) AND tenant_id=$3 AND reseller_id IS NULL RETURNING id,name",
    [resellerId, assignedPopIds, tenantId]
  );
  if (assigned.rows.length !== assignedPopIds.length) {
    throw new Error('POP assignment changed during reseller creation; transaction rolled back.');
  }
  return assigned.rows;
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function resolveInviteChannel(body) {
  const raw = body?.invite_channel ?? body?.inviteChannel;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const normalized = String(raw).trim().toLowerCase();
    if (!['both', 'email', 'whatsapp'].includes(normalized)) {
      return { error: 'invite_channel must be both, email, or whatsapp.' };
    }
    return { channel: normalized };
  }
  return { channel: body?.send_whatsapp === false ? 'email' : 'both' };
}

async function invite(req, res) {
  const channelResolution = resolveInviteChannel(req.body);
  if (channelResolution.error) {
    return res.status(400).json({ success: false, message: channelResolution.error });
  }
  const inviteChannel = channelResolution.channel;
  const sendEmail = inviteChannel === 'both' || inviteChannel === 'email';
  const sendWhatsapp = inviteChannel === 'both' || inviteChannel === 'whatsapp';

  const validated = validateResellerCreationPayload(req, { mode: 'invite' });
  if (validated.error) {
    return res.status(validated.error.status).json({ success: false, message: validated.error.message });
  }
  const { tenantId, name, email, phone, billingMode, creditLimit, assignedPopIds } = validated.data;

  const { token, tokenHash: hash } = invitationService.createInvitationToken();
  const expiresAt = new Date(Date.now() + invitationService.INVITATION_TTL_MS);
  try {
    const reseller = await db.withTransaction(async client => {
      const inserted = await client.query(
        `INSERT INTO resellers (tenant_id,name,email,username,password_hash,phone,status,invite_token_hash,invite_expires_at,invited_at,created_at,updated_at)
         VALUES ($1,$2,$3,NULL,NULL,$4,'inactive',$5,$6,NOW(),NOW(),NOW())
         RETURNING id,name,email,phone,status`,
        [tenantId, name, email, phone, hash, expiresAt]
      );
      if (!inserted.rows.length) throw new Error('Reseller invitation record was not created.');
      const effectiveCreditLimit = billingMode === 'postpaid' ? creditLimit.toFixed(2) : '0.00';
      await client.query(
        `INSERT INTO public.reseller_billing_accounts
           (tenant_id,reseller_id,billing_mode,wallet_balance,receivable_balance,credit_limit,currency,account_status,created_at,updated_at)
         VALUES ($1,$2,$3,0.00,0.00,$4::numeric,'BDT','active',NOW(),NOW())
         ON CONFLICT (reseller_id) DO NOTHING`,
        [tenantId, inserted.rows[0].id, billingMode, effectiveCreditLimit]
      );
      const assignedPops = await lockAndAssignPopsForReseller(client, {
        tenantId,
        resellerId: inserted.rows[0].id,
        assignedPopIds
      });
      const queued = sendEmail
        ? await invitationService.queueInvitation({ reseller: inserted.rows[0], token, client, expiresAt, baseUrl: buildResetBaseUrl(req), skipEmail: false })
        : null;
      const inviteUrl = (queued && queued.inviteUrl) || invitationService.invitationUrl(token, buildResetBaseUrl(req));
      const emailQueued = Boolean(sendEmail && queued && !queued.skipped && queued.queued !== false);
      return { reseller: inserted.rows[0], inviteUrl, assignedPops, emailQueued };
    });
    let whatsappSent = false;
    let whatsappReason = sendWhatsapp ? null : 'skipped_by_channel';
    if (sendWhatsapp && typeof invitationService.sendWhatsAppInvite === 'function') {
      const wa = await invitationService.sendWhatsAppInvite({ reseller: reseller.reseller, inviteUrl: reseller.inviteUrl, expiresAt, tenantId })
        .catch(error => ({ sent: false, reason: error?.message || 'whatsapp_unavailable' }));
      whatsappSent = Boolean(wa && wa.sent);
      whatsappReason = whatsappSent ? null : (wa?.reason || 'whatsapp_unavailable');
      if (!whatsappSent) console.error('[RESELLER INVITE] WhatsApp not sent:', whatsappReason);
    }
    let message = 'Invitation created. Copy and share the invite link below.';
    if (inviteChannel === 'whatsapp') {
      message = whatsappSent
        ? 'Invitation created and sent via WhatsApp. You can also copy the invite link below.'
        : 'Invitation created (WhatsApp unavailable/not sent). Copy and share the invite link below.';
    } else if (inviteChannel === 'email') {
      message = reseller.emailQueued
        ? 'Invitation created and emailed. You can also copy the invite link below.'
        : 'Invitation created. Copy and share the invite link below.';
    } else if (whatsappSent) {
      message = 'Invitation created, emailed, and sent via WhatsApp. You can also copy the invite link below.';
    } else if (reseller.emailQueued) {
      message = 'Invitation created. Copy and share the invite link below (email also queued).';
    }
    return res.status(201).json({
      success: true,
      reseller: { id: reseller.reseller.id, name: reseller.reseller.name, email: reseller.reseller.email, phone: reseller.reseller.phone, status: reseller.reseller.status },
      assignedPops: reseller.assignedPops,
      inviteUrl: reseller.inviteUrl,
      invite_channel: inviteChannel,
      email_queued: reseller.emailQueued,
      whatsapp_sent: whatsappSent,
      whatsapp_reason: whatsappReason,
      whatsappSent,
      message
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    if (error.code === '23505') return res.status(409).json({ success: false, message: 'A reseller account already uses this email address.' });
    return sendFailure(res, error, 'Invitation creation', req);
  }
}

async function resendInvite(req, res) {
  const id = validId(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: 'Invalid reseller ID.' });
  const tenantId = resolveTenantIdFailClosed(req);
  if (!tenantId) return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });
  const { token, tokenHash: hash } = invitationService.createInvitationToken();
  const expiresAt = new Date(Date.now() + invitationService.INVITATION_TTL_MS);
  try {
    const outcome = await db.withTransaction(async client => {
      const found = await client.query(`SELECT id,name,email,phone,status,activated_at,invited_at,
        GREATEST(0, CEIL(EXTRACT(EPOCH FROM (invited_at + INTERVAL '60 seconds' - NOW()))))::int AS cooldown_remaining
        FROM resellers WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE`, [id, tenantId]);
      const reseller = found.rows[0];
      if (!reseller) return { kind: 'missing' };
      if (reseller.activated_at != null || reseller.status !== 'inactive' || !reseller.email) return { kind: 'not_pending' };
      if (Number(reseller.cooldown_remaining) > 0) {
        return { kind: 'cooldown', retryAfter: Number(reseller.cooldown_remaining) };
      }
      const updated = await client.query(
        'UPDATE resellers SET invite_token_hash=$1,invite_expires_at=$2,invited_at=NOW(),updated_at=NOW() WHERE id=$3 AND tenant_id=$4 AND deleted_at IS NULL AND status=\'inactive\' AND activated_at IS NULL RETURNING id,name,email,phone,status',
        [hash, expiresAt, id, tenantId]
      );
      if (!updated.rows.length) return { kind: 'not_pending' };
      const queued = await invitationService.queueInvitation({ reseller: updated.rows[0], token, client, expiresAt, baseUrl: buildResetBaseUrl(req) });
      const inviteUrl = (queued && queued.inviteUrl) || invitationService.invitationUrl(token, buildResetBaseUrl(req));
      return { kind: 'queued', reseller: updated.rows[0], inviteUrl };
    });
    if (outcome.kind === 'missing') return res.status(404).json({ success: false, message: 'Reseller not found.' });
    if (outcome.kind === 'not_pending') return res.status(409).json({ success: false, message: 'Only pending (never-activated) email-based reseller accounts can receive a replacement invitation.' });
    if (outcome.kind === 'cooldown') {
      res.set('Retry-After', String(outcome.retryAfter));
      return res.status(429).json({ success: false, code: 'INVITATION_COOLDOWN', retryAfter: outcome.retryAfter, message: 'Please wait before sending another invitation.' });
    }
    let whatsappSent = false;
    let whatsappReason = null;
    if (req.body?.send_whatsapp !== false && typeof invitationService.sendWhatsAppInvite === 'function') {
      const wa = await invitationService.sendWhatsAppInvite({ reseller: outcome.reseller, inviteUrl: outcome.inviteUrl, expiresAt, tenantId })
        .catch(error => ({ sent: false, reason: error?.message || 'whatsapp_unavailable' }));
      whatsappSent = Boolean(wa && wa.sent);
      whatsappReason = whatsappSent ? null : (wa?.reason || 'whatsapp_unavailable');
      if (!whatsappSent) console.error('[RESELLER INVITE] WhatsApp resend not sent:', whatsappReason);
    }
    return res.json({
      success: true,
      inviteUrl: outcome.inviteUrl,
      whatsapp_sent: whatsappSent,
      whatsapp_reason: whatsappReason,
      whatsappSent,
      message: 'Replacement invitation generated; the previous link is invalidated.'
    });
  } catch (error) {
    if (error.code === '23505') return res.status(409).json({ success: false, message: 'A conflicting reseller invitation exists. Refresh and retry.' });
    return sendFailure(res, error, 'Invitation resend', req);
  }
}

async function cancelInvite(req, res) {
  const id = validId(req.params.id);
  if (!id) return res.status(400).json({ success: false, message: 'Invalid reseller ID.' });
  try {
    const result = await db.query(
      'UPDATE resellers SET invite_token_hash=NULL,invite_expires_at=NULL,updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL AND status=\'inactive\' AND invite_token_hash IS NOT NULL RETURNING id',
      [id]
    );
    if (!result.rows.length) return res.status(404).json({ success: false, message: 'Pending reseller invitation not found.' });
    return res.json({ success: true, message: 'Invitation cancelled. Its link can no longer be used.' });
  } catch (error) {
    return sendFailure(res, error, 'Invitation cancellation');
  }
}

async function showAcceptInvite(req, res) {
  const token = String(req.query?.token || '');
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) {
    return res.status(400).set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer')
      .render('reseller-accept-invite', { token: '', email: '', error: 'This invitation link is invalid.' });
  }
  try {
    const result = await db.query(
      'SELECT email,invite_expires_at FROM resellers WHERE invite_token_hash=$1 AND deleted_at IS NULL AND status=\'inactive\' LIMIT 1',
      [tokenHash(token)]
    );
    const invite = result.rows[0];
    if (!invite || new Date(invite.invite_expires_at).getTime() <= Date.now()) {
      return res.status(410).set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer')
        .render('reseller-accept-invite', { token: '', email: '', error: 'This invitation has expired or was cancelled.' });
    }
    return res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer')
      .set('X-Robots-Tag', 'noindex, nofollow')
      .render('reseller-accept-invite', { token, email: invite.email, error: null });
  } catch (error) {
    return sendFailure(res, error, 'Invitation lookup');
  }
}

async function acceptInvite(req, res) {
  const token = String(req.body?.token || '');
  const password = String(req.body?.password || '');
  const confirmPassword = String(req.body?.confirm_password || '');
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return res.status(400).json({ success: false, message: 'Invalid invitation link.' });
  if (!validPassword(password)) return res.status(400).json({ success: false, message: 'Password must be 8–128 characters.' });
  if (password !== confirmPassword) return res.status(400).json({ success: false, message: 'Passwords do not match.' });
  try {
    const tenantContext = require('../services/tenantContext');
    const outcome = await tenantContext.runUnscoped(() => db.withTransaction(async client => {
      const found = await client.query(
        'SELECT id,email,tenant_id,invite_expires_at,activated_at FROM resellers WHERE invite_token_hash=$1 AND deleted_at IS NULL AND status=\'inactive\' AND activated_at IS NULL FOR UPDATE',
        [tokenHash(token)]
      );
      const reseller = found.rows[0];
      if (!reseller || reseller.activated_at != null || !reseller.invite_expires_at || new Date(reseller.invite_expires_at).getTime() <= Date.now()) return null;
      const passwordHash = await bcrypt.hash(password, 12);
      const activated = await client.query(
        'UPDATE resellers SET password_hash=$1,status=\'active\',activated_at=NOW(),invite_token_hash=NULL,invite_expires_at=NULL,updated_at=NOW() WHERE id=$2 AND tenant_id=$3 AND deleted_at IS NULL AND status=\'inactive\' AND activated_at IS NULL RETURNING id,name,email',
        [passwordHash, reseller.id, reseller.tenant_id]
      );
      return activated.rows[0] || null;
    }));
    if (!outcome) return res.status(410).json({ success: false, message: 'This invitation has expired, was cancelled, or has already been accepted.' });
    return res.json({ success: true, message: 'Your reseller account is active. Sign in using your email and new password.' });
  } catch (error) {
    return sendFailure(res, error, 'Invitation acceptance');
  }
}

async function login(req, res) {
  const identifier = String(req.body?.identifier || req.body?.email || req.body?.username || req.body?.phone || '').trim();
  const password = String(req.body?.password || '');
  if (!identifier || !password) return res.status(400).json({ success: false, message: 'Email, phone, or username and password are required.' });
  try {
    const tenantContext = require('../services/tenantContext');
    const explicitTenantId = tenantContext.parseValidTenantId(req.body?.tenant_id);
    const activeTenantId = explicitTenantId || tenantContext.parseValidTenantId(req.tenantId ?? req.tenant?.id ?? tenantContext.getTenantContext()?.tenantId);
    if (!activeTenantId) {
      return res.status(400).json({ success: false, message: 'Valid tenant context is required.' });
    }
    let reseller = null;
    let resolvedTenantId = activeTenantId;
    if (req.hostMode === 'saas_app' && !explicitTenantId) {
      const digits = identifier.replace(/\D/g, '');
      const hasPhone = digits.length >= 11;
      const candidates = await tenantContext.runUnscoped(() => db.query(
        `SELECT r.id, r.name, r.email, r.username, r.password_hash, r.status, r.tenant_id,
                COALESCE(t.name, 'Default ISP') AS tenant_name
           FROM resellers r
           LEFT JOIN tenants t ON t.id = r.tenant_id
          WHERE r.deleted_at IS NULL
            AND (t.id IS NULL OR t.is_root = TRUE OR t.status IN ('active', 'trial'))
            AND (
              lower(r.email) = lower($1)
              OR ($2::boolean AND right(regexp_replace(COALESCE(r.phone,''),'[^0-9]','','g'),11) = right($3,11))
              OR lower(r.username) = lower($1)
            )
          ORDER BY r.tenant_id ASC, r.id ASC`,
        [identifier, hasPhone, digits]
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
          message: 'Multiple ISP workspaces match this reseller account. Please select your ISP.'
        });
      }
      reseller = rows[0] || null;
      if (reseller) resolvedTenantId = Number(reseller.tenant_id);
    } else {
      // Email is the canonical identifier. Only fall back to a legacy username
      // when no reseller email matches, avoiding ambiguous cross-namespace matches.
      const byEmail = await db.query(
        'SELECT id,name,email,username,password_hash,status,tenant_id FROM resellers WHERE lower(email)=lower($1) AND tenant_id=$2 AND deleted_at IS NULL LIMIT 1',
        [identifier, resolvedTenantId]
      );
      let result = byEmail;
      if (!result.rows[0] && identifier.replace(/\D/g, '').length >= 11) {
        result = await db.query(
          "SELECT id,name,email,username,password_hash,status,tenant_id FROM resellers WHERE right(regexp_replace(COALESCE(phone,''),'[^0-9]','','g'),11)=right(regexp_replace($1,'[^0-9]','','g'),11) AND tenant_id=$2 AND deleted_at IS NULL LIMIT 1",
          [identifier, resolvedTenantId]
        );
      }
      if (!result.rows[0]) {
        result = await db.query(
          'SELECT id,name,email,username,password_hash,status,tenant_id FROM resellers WHERE lower(username)=lower($1) AND tenant_id=$2 AND deleted_at IS NULL LIMIT 1',
          [identifier, resolvedTenantId]
        );
      }
      reseller = result.rows[0] || null;
    }
    if (!reseller || Number(reseller.tenant_id) !== resolvedTenantId || reseller.status !== 'active' || !reseller.password_hash || !(await bcrypt.compare(password, reseller.password_hash))) {
      return res.status(401).json({ success: false, message: 'Invalid credentials or inactive reseller account.' });
    }
    await tenantContext.runWithTenant(resolvedTenantId, () => ensureBillingAccount(reseller.id));
    req.session.regenerate(error => {
      if (error) {
        console.error('[RESELLER AUTH] Session regeneration failed:', error.message);
        return res.status(500).json({ success: false, message: 'Could not initialize a secure session. Please retry.' });
      }
      req.session.auth = { role: 'reseller', resellerId: reseller.id, isReseller: true, name: reseller.name };
      req.session.tenantId = resolvedTenantId;
      req.session.save(saveError => {
        if (saveError) {
          console.error('[RESELLER AUTH] Session save failed:', saveError.message);
          return req.session.destroy(() => res.status(500).json({ success: false, message: 'Could not save your session. Please retry.' }));
        }
        return res.json({ success: true, message: 'Signed in successfully.', redirect: '/reseller/dashboard' });
      });
    });
  } catch (error) {
    return sendFailure(res, error, 'Login');
  }
}

function logout(req, res) {
  if (!req.session || !isResellerSession(req)) {
    return res.status(401).json({ success: false, message: 'An authenticated reseller session is required.' });
  }
  req.session.destroy(error => {
    if (error) {
      console.error('[RESELLER AUTH] Session destruction failed:', error.message);
      return res.status(500).json({ success: false, message: 'Could not safely end the session. Please retry.' });
    }
    res.clearCookie('connect.sid', { path: '/' });
    return res.json({ success: true, message: 'Signed out successfully.' });
  });
}

async function changePassword(req, res) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  const resellerId = validId(req.auth?.resellerId ?? req.session?.auth?.resellerId);
  if (req.auth?.role !== 'reseller' || !resellerId) {
    return res.status(403).json({ success: false, message: 'Authenticated reseller access is required.' });
  }

  const currentPassword = String(req.body?.current_password ?? req.body?.currentPassword ?? '');
  const newPassword = String(req.body?.new_password ?? req.body?.newPassword ?? '');
  const hasConfirm = Object.prototype.hasOwnProperty.call(req.body || {}, 'confirm_password') ||
    Object.prototype.hasOwnProperty.call(req.body || {}, 'confirmPassword');
  const confirmPassword = String(req.body?.confirm_password ?? req.body?.confirmPassword ?? '');

  if (!currentPassword || !newPassword) {
    return res.status(400).json({
      success: false,
      code: 'PASSWORD_FIELDS_REQUIRED',
      message: 'Current password and new password are required.'
    });
  }
  if (newPassword.length < 8 || newPassword.length > PASSWORD_MAX) {
    return res.status(400).json({
      success: false,
      code: 'WEAK_PASSWORD',
      message: 'New password must be between 8 and 128 characters.'
    });
  }
  if (hasConfirm && newPassword !== confirmPassword) {
    return res.status(400).json({
      success: false,
      code: 'PASSWORD_MISMATCH',
      message: 'New password and confirmation do not match.'
    });
  }
  if (newPassword === currentPassword) {
    return res.status(400).json({
      success: false,
      code: 'PASSWORD_UNCHANGED',
      message: 'New password must be different from your current password.'
    });
  }

  try {
    const found = await db.query(
      'SELECT id, name, email, password_hash, status FROM resellers WHERE id = $1 AND deleted_at IS NULL LIMIT 1',
      [resellerId]
    );
    const reseller = found.rows[0];
    if (!reseller || String(reseller.status || '').toLowerCase() !== 'active' || !reseller.password_hash) {
      return res.status(401).json({ success: false, message: 'Reseller account is inactive or unavailable.' });
    }

    const matches = await bcrypt.compare(currentPassword, reseller.password_hash);
    if (!matches) {
      return res.status(401).json({
        success: false,
        code: 'INVALID_CURRENT_PASSWORD',
        message: 'Current password is incorrect.'
      });
    }

    const nextHash = await bcrypt.hash(newPassword, 12);
    await db.query(
      'UPDATE resellers SET password_hash = $1, updated_at = NOW() WHERE id = $2 AND deleted_at IS NULL AND status = \'active\'',
      [nextHash, reseller.id]
    );

    const authPayload = {
      role: 'reseller',
      resellerId: Number(reseller.id),
      isReseller: true,
      name: reseller.name
    };

    const preservedTenantId = req.session?.tenantId ?? req.tenantId ?? require('../services/tenantContext').getCurrentTenantId();
    if (req.session && typeof req.session.regenerate === 'function') {
      return req.session.regenerate(regenErr => {
        if (regenErr) {
          req.session.auth = authPayload;
          if (preservedTenantId) req.session.tenantId = preservedTenantId;
          return res.json({ success: true, message: 'Password updated successfully.' });
        }
        req.session.auth = authPayload;
        if (preservedTenantId) req.session.tenantId = preservedTenantId;
        if (typeof req.session.save === 'function') {
          return req.session.save(() => res.json({ success: true, message: 'Password updated successfully.' }));
        }
        return res.json({ success: true, message: 'Password updated successfully.' });
      });
    }

    if (req.session) {
      req.session.auth = authPayload;
      if (preservedTenantId) req.session.tenantId = preservedTenantId;
    }
    return res.json({ success: true, message: 'Password updated successfully.' });
  } catch (error) {
    return sendFailure(res, error, 'Change password');
  }
}

const RESET_TOKEN_TTL_MS = 30 * 60 * 1000; // 30 minutes
const RESET_PASSWORD_MIN = 8;

function buildResetBaseUrl(req) {
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  const proto = String(req?.headers?.['x-forwarded-proto'] || req?.protocol || '').split(',')[0].trim().toLowerCase();
  if (host) {
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\]|192\.168\.|10\.)/i.test(host);
    const safeProto = proto === 'http' || (isLocal && proto !== 'https') ? 'http' : 'https';
    return `${safeProto}://${host}`;
  }
  const fallback = String(process.env.APP_BASE_URL || process.env.PUBLIC_APP_URL || process.env.PUBLIC_BASE_URL || process.env.BASE_URL || process.env.APP_URL || ('http://localhost:' + String(process.env.PORT || 3000))).replace(/\/+$/, '');
  return fallback;
}

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function issueResellerResetToken({ reseller, req, dbModule = db, emailSvc = null }) {
  const tenantContext = require('../services/tenantContext');
  const appSettings = require('../services/appSettings');
  const emailService = emailSvc || require('../services/emailService');
  const tenantId = tenantContext.getCurrentTenantId();
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const hash = tokenHash(rawToken);
  const expiresAt = new Date(Date.now() + RESET_TOKEN_TTL_MS);

  await dbModule.withTransaction(async client => {
    await client.query(
      'UPDATE reseller_password_resets SET used_at = NOW() WHERE reseller_id = $1 AND tenant_id = $2 AND used_at IS NULL',
      [reseller.id, tenantId]
    );
    await client.query(
      'INSERT INTO reseller_password_resets (tenant_id, reseller_id, token_hash, expires_at) VALUES ($1, $2, $3, $4::timestamptz)',
      [tenantId, reseller.id, hash, expiresAt.toISOString()]
    );
  });

  const resetUrl = `${buildResetBaseUrl(req)}/reseller/reset-password?token=${encodeURIComponent(rawToken)}`;
  const brand = await appSettings.getBrandSettings().catch(() => ({ company_name: 'ISP Workspace' }));
  const companyName = String(brand?.company_name || 'ISP Workspace');
  const loginId = reseller.username || reseller.email;
  const subject = `${companyName} — Reseller Username & Password Recovery`;
  const text = [
    `Hello ${reseller.name || 'Reseller'},`,
    ``,
    `We received a request to recover your Reseller Portal account at ${companyName}.`,
    `Your Login ID / Username: ${loginId}`,
    `Your Email: ${reseller.email}`,
    ``,
    `Click the one-time link below to set a new password (valid for 30 minutes):`,
    resetUrl,
    ``,
    `If you did not request this, you can safely ignore this email.`
  ].join('\n');
  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;color:#0f172a">
      <h2 style="margin:0 0 12px;font-size:20px;color:#0f172a">${escapeHtml(companyName)} — Account Recovery</h2>
      <p style="margin:0 0 12px;font-size:14px;color:#475569">Hello <strong>${escapeHtml(reseller.name || 'Reseller')}</strong>,</p>
      <p style="margin:0 0 14px;font-size:14px;color:#475569">Here are your Reseller Portal login details and your one-time password reset link:</p>
      <div style="padding:12px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;margin-bottom:16px;font-size:13px">
        <div><strong>Username / Login ID:</strong> <code>${escapeHtml(loginId)}</code></div>
        <div><strong>Email:</strong> ${escapeHtml(reseller.email)}</div>
      </div>
      <p style="margin:0 0 18px"><a href="${escapeHtml(resetUrl)}" style="display:inline-block;padding:12px 20px;background:#1d4ed8;color:#ffffff;text-decoration:none;border-radius:10px;font-weight:700;font-size:14px">Reset Password</a></p>
      <p style="margin:0;font-size:12px;color:#64748b">This link expires in 30 minutes and can only be used once. Direct link: ${escapeHtml(resetUrl)}</p>
    </div>
  `;

  let emailSent = false;
  let emailError = null;
  try {
    const res = await emailService.sendEmail({ to: reseller.email, subject, text, html, event: 'reseller_password_reset', sensitive: true });
    emailSent = Boolean(res && res.success);
    if (!emailSent) emailError = res?.error || 'Email delivery failed.';
  } catch (err) {
    emailSent = false;
    emailError = String(err?.message || err);
  }
  return { rawToken, resetUrl, expiresAt: expiresAt.toISOString(), emailSent, emailError };
}

async function forgotPassword(req, res) {
  const genericMsg = 'If an active reseller account matches that email, we have sent your username and a password reset link.';
  const email = normalizeEmail(req.body?.email);
  if (!email) {
    return res.status(400).json({ success: false, message: 'Enter a valid email address.' });
  }
  try {
    const found = await db.query(
      "SELECT id, name, email, username, status FROM resellers WHERE LOWER(email) = LOWER($1) AND deleted_at IS NULL AND status = 'active' LIMIT 1",
      [email]
    );
    const reseller = found.rows?.[0];
    if (reseller && reseller.email) {
      await issueResellerResetToken({ reseller, req });
    }
    return res.set('Cache-Control', 'no-store').json({ success: true, message: genericMsg });
  } catch (error) {
    console.error('[RESELLER AUTH] Forgot password error:', error.message);
    return res.set('Cache-Control', 'no-store').json({ success: true, message: genericMsg });
  }
}

async function showResetPassword(req, res) {
  const token = String(req.query?.token || '').trim();
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  if (!token) {
    return res.status(400).render('reseller-reset-password', {
      title: 'Reset Reseller Password',
      token: '',
      valid: false,
      reseller: null,
      error: 'Missing password reset token.'
    });
  }
  try {
    const found = await db.query(
      `SELECT pr.id, pr.expires_at, pr.used_at, r.name, r.email, r.username, r.status
         FROM reseller_password_resets pr
         JOIN resellers r ON r.id = pr.reseller_id
        WHERE pr.token_hash = $1 LIMIT 1`,
      [tokenHash(token)]
    );
    const row = found.rows?.[0];
    const valid = Boolean(row && !row.used_at && row.status === 'active' && new Date(row.expires_at).getTime() > Date.now());
    if (!valid) {
      return res.status(410).render('reseller-reset-password', {
        title: 'Reset Reseller Password',
        token: '',
        valid: false,
        reseller: null,
        error: 'This password reset link is invalid, expired, or has already been used.'
      });
    }
    return res.render('reseller-reset-password', {
      title: 'Reset Reseller Password',
      token,
      valid: true,
      reseller: { name: row.name, email: row.email, username: row.username || row.email },
      error: null
    });
  } catch (error) {
    return res.status(503).render('reseller-reset-password', {
      title: 'Reset Reseller Password',
      token: '',
      valid: false,
      reseller: null,
      error: 'Password reset service is temporarily unavailable.'
    });
  }
}

async function resetPassword(req, res) {
  const token = String(req.body?.token || '').trim();
  const password = String(req.body?.password || '');
  if (!token) {
    return res.status(400).json({ success: false, message: 'Reset token is required.' });
  }
  if (password.length < RESET_PASSWORD_MIN || password.length > PASSWORD_MAX) {
    return res.status(400).json({ success: false, message: `Password must be between ${RESET_PASSWORD_MIN} and ${PASSWORD_MAX} characters.` });
  }
  try {
    const hash = tokenHash(token);
    const passwordHash = await bcrypt.hash(password, 12);
    const outcome = await db.withTransaction(async client => {
      const found = await client.query(
        'SELECT id, reseller_id, expires_at, used_at FROM reseller_password_resets WHERE token_hash = $1 FOR UPDATE',
        [hash]
      );
      const row = found.rows?.[0];
      if (!row || row.used_at || new Date(row.expires_at).getTime() <= Date.now()) {
        return { ok: false };
      }
      const upd = await client.query(
        "UPDATE resellers SET password_hash = $1, updated_at = NOW() WHERE id = $2 AND deleted_at IS NULL AND status = 'active' RETURNING id, name, username, email",
        [passwordHash, row.reseller_id]
      );
      if (!upd.rows?.length) return { ok: false };
      await client.query('UPDATE reseller_password_resets SET used_at = NOW() WHERE id = $1', [row.id]);
      return { ok: true, reseller: upd.rows[0] };
    });
    if (!outcome.ok) {
      return res.status(410).json({ success: false, message: 'This password reset link is invalid, expired, or has already been used.' });
    }
    return res.set('Cache-Control', 'no-store').json({
      success: true,
      redirect: '/reseller/login',
      message: 'Password has been reset successfully. You can now sign in.'
    });
  } catch (error) {
    return sendFailure(res, error, 'Reset password');
  }
}

async function directCreate(req, res) {
  const validated = validateResellerCreationPayload(req, { mode: 'direct' });
  if (validated.error) {
    return res.status(validated.error.status).json({ success: false, message: validated.error.message });
  }
  const { tenantId, name, phone, email, username, password, billingMode, creditLimit, assignedPopIds } = validated.data;

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    const created = await db.withTransaction(async client => {
      const inserted = await client.query(
        `INSERT INTO resellers (tenant_id, name, email, username, password_hash, phone, status, activated_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'active', NOW(), NOW(), NOW())
         RETURNING id, name, email, username, phone, status`,
        [tenantId, name, email, username, passwordHash, phone]
      );
      const reseller = inserted.rows?.[0];
      if (!reseller) throw new Error('Reseller record was not created.');
      const effectiveCreditLimit = billingMode === 'postpaid' ? creditLimit.toFixed(2) : '0.00';
      await client.query(
        `INSERT INTO public.reseller_billing_accounts
           (tenant_id, reseller_id, billing_mode, wallet_balance, receivable_balance, credit_limit, currency, account_status, created_at, updated_at)
         VALUES ($1, $2, $3, 0.00, 0.00, $4::numeric, 'BDT', 'active', NOW(), NOW())
         ON CONFLICT (reseller_id) DO NOTHING`,
        [tenantId, reseller.id, billingMode, effectiveCreditLimit]
      );
      const assignedPops = await lockAndAssignPopsForReseller(client, {
        tenantId,
        resellerId: reseller.id,
        assignedPopIds
      });
      return { reseller, billingMode, creditLimit: effectiveCreditLimit, assignedPops };
    });
    return res.status(201).json({
      success: true,
      reseller: created.reseller,
      billingMode: created.billingMode,
      creditLimit: created.creditLimit,
      assignedPops: created.assignedPops,
      message: 'Reseller account "' + created.reseller.name + '" created and activated immediately.'
    });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ success: false, message: error.message });
    if (error.code === '23505') return res.status(409).json({ success: false, message: 'A reseller with this email or username already exists.' });
    return sendFailure(res, error, 'Direct create', req);
  }
}

module.exports = { invite, directCreate, resendInvite, cancelInvite, showAcceptInvite, acceptInvite, login, logout, changePassword, issueResellerResetToken, forgotPassword, showResetPassword, resetPassword, ensureBillingAccount };
