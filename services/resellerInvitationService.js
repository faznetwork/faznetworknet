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
  // The invite link MUST be built on the tenant's own host: the accept
  // lookup is tenant-scoped, so a root-host link for a tenant-2 invite
  // resolves to tenant 1 and always 410s. Callers pass the request host
  // (same model as the reseller reset flow's buildResetBaseUrl); the env
  // vars remain as the fallback when the request host is not a public
  // HTTPS origin (e.g. localhost in development).
  let configured = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\//i.test(configured)) {
    configured = String(process.env.APP_BASE_URL || process.env.PUBLIC_APP_URL || process.env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  }
  if (!/^https:\/\//i.test(configured)) {
    throw new Error('APP_BASE_URL or PUBLIC_APP_URL must be configured with the HTTPS application origin.');
  }
  return configured + '/reseller/accept-invite?token=' + encodeURIComponent(token);
}

async function queueInvitation({ reseller, token, client, expiresAt, baseUrl }) {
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
  return emailOutboxService.enqueueEmail({
    event: 'reseller_invitation',
    to: reseller.email,
    subject,
    text,
    html,
    sensitive: true,
    expiresAt,
    client
  });
}

module.exports = {
  INVITATION_TTL_MS,
  createInvitationToken,
  queueInvitation
};
