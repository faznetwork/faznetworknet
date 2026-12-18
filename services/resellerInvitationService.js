'use strict';

const crypto = require('crypto');
const emailOutboxService = require('./emailOutboxService');

const INVITATION_TTL_MS = 24 * 60 * 60 * 1000;

function createInvitationToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: crypto.createHash('sha256').update(token).digest('hex') };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function invitationUrl(token, baseUrl) {
  // Build invite link on the tenant's own origin. Prefer HTTPS in production,
  // while cleanly supporting http://localhost / configured HTTP origins in local/LAN dev
  // instead of crashing with HTTP 503.
  const rawBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const envBase = String(process.env.APP_BASE_URL || process.env.PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  let configured = '';
  if (/^https:\/\//i.test(rawBase)) {
    configured = rawBase;
  } else if (/^https:\/\//i.test(envBase)) {
    configured = envBase;
  } else if (/^http:\/\//i.test(rawBase)) {
    configured = rawBase;
  } else if (/^http:\/\//i.test(envBase)) {
    configured = envBase;
  } else {
    configured = 'http://localhost:' + String(process.env.PORT || 3000);
  }
  return configured + '/reseller/accept-invite?token=' + encodeURIComponent(token);
}

async function sendWhatsAppInvite({ reseller, inviteUrl, expiresAt, tenantId }) {
  try {
    const whatsappService = require('./whatsappService');
    let phone;
    try {
      phone = whatsappService.normalizePhone(reseller?.phone || '');
    } catch (phoneError) {
      return { sent: false, reason: phoneError.message || 'invalid_phone' };
    }
    const companyName = await require('./tenantBrand').getTenantCompanyName().catch(() => '');
    const expiry = new Date(expiresAt).toLocaleString('en-GB', {
      timeZone: 'Asia/Dhaka', dateStyle: 'medium', timeStyle: 'short'
    });
    const message = [
      (companyName ? companyName + ' — ' : '') + 'Reseller Portal Invitation',
      'Hello ' + String(reseller.name || 'Partner') + ',',
      'Activate your reseller account & set your password using this link:',
      inviteUrl,
      'Valid until: ' + expiry + ' (Asia/Dhaka)'
    ].join('\n');
    const result = await whatsappService.sendMessage({
      to: phone,
      message,
      event: 'reseller_invitation',
      userType: 'reseller',
      sensitive: true,
      tenantId
    });
    return { sent: Boolean(result && result.success !== false && !result.skipped), reason: result?.reason || result?.error || null };
  } catch (error) {
    console.error('[RESELLER INVITE] WhatsApp delivery failed:', error?.message || String(error));
    return { sent: false, reason: error?.message || 'whatsapp_unavailable' };
  }
}

async function queueInvitation({ reseller, token, client, expiresAt, baseUrl, skipEmail = false }) {
  const url = invitationUrl(token, baseUrl);
  const safeName = escapeHtml(reseller.name);
  const expiry = new Date(expiresAt).toLocaleString('en-GB', {
    timeZone: 'Asia/Dhaka', dateStyle: 'medium', timeStyle: 'short'
  });
  // Tenant-aware brand: the invite is created inside the tenant's ALS, so
  // the tenant's own company name is used, never the root brand.
  const companyName = await require('./tenantBrand').getTenantCompanyName();
  const subject = (companyName ? companyName + ' ' : '') + 'reseller account invitation';
  const text = [
    'Hello ' + reseller.name + ',',
    '',
    'You have been invited to access the ' + (companyName || 'reseller') + ' reseller portal.',
    'Accept your invitation using this link: ' + url,
    'This link expires on ' + expiry + ' (Asia/Dhaka).',
    'If you were not expecting this invitation, you can ignore this email.'
  ].join('\n');
  const html = '<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:24px">' +
    '<h2>' + escapeHtml(companyName || 'Reseller Portal') + '</h2><p>Hello ' + safeName + ',</p>' +
    '<p>You have been invited to access the reseller portal.</p>' +
    '<p><a href="' + escapeHtml(url) + '">Accept invitation</a></p>' +
    '<p>This link expires on ' + escapeHtml(expiry) + ' (Asia/Dhaka).</p>' +
    '<p>If you were not expecting this invitation, you can ignore this email.</p></div>';
  let emailResult = null;
  if (skipEmail) {
    emailResult = { queued: false, skipped: true, reason: 'skipped_by_channel' };
  } else if (reseller.email) {
    if (client && typeof client.query === 'function') {
      await client.query('SAVEPOINT reseller_invite_email');
    }
    try {
      emailResult = await emailOutboxService.enqueueEmail({
        event: 'reseller_invitation',
        to: reseller.email,
        subject,
        text,
        html,
        sensitive: true,
        expiresAt,
        client
      });
      if (client && typeof client.query === 'function') {
        await client.query('RELEASE SAVEPOINT reseller_invite_email');
      }
    } catch (emailErr) {
      if (client && typeof client.query === 'function') {
        await client.query('ROLLBACK TO SAVEPOINT reseller_invite_email').catch(() => {});
        await client.query('RELEASE SAVEPOINT reseller_invite_email').catch(() => {});
      }
      console.warn('[RESELLER INVITE] Email queue skipped; invite link still generated:', emailErr?.message || String(emailErr));
      emailResult = { queued: false, skipped: true, reason: emailErr?.message || 'email_unavailable' };
    }
  }
  return { ...(emailResult && typeof emailResult === 'object' ? emailResult : {}), inviteUrl: url };
}

module.exports = {
  INVITATION_TTL_MS,
  createInvitationToken,
  invitationUrl,
  sendWhatsAppInvite,
  queueInvitation
};
