'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const invitationService = require('../services/resellerInvitationService');
const emailOutboxService = require('../services/emailOutboxService');

test('reseller invite link uses the requesting tenant host, never the global env root host', async (t) => {
  let queued = null;
  t.mock.method(emailOutboxService, 'enqueueEmail', async (payload) => {
    queued = payload;
    return { queued: true };
  });
  const prevAppBase = process.env.APP_BASE_URL;
  const prevPublic = process.env.PUBLIC_APP_URL;
  const prevRender = process.env.RENDER_EXTERNAL_URL;
  process.env.APP_BASE_URL = 'https://faznetwork.com';
  delete process.env.PUBLIC_APP_URL;
  delete process.env.RENDER_EXTERNAL_URL;
  try {
    await invitationService.queueInvitation({
      reseller: { name: 'Riding ISP Partner', email: 'partner@ridingisp.example' },
      token: 'tok-tenant-2',
      client: {},
      expiresAt: new Date(Date.now() + 3600000),
      baseUrl: 'https://ridingisp.faznetwork.com'
    });
  } finally {
    if (prevAppBase === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = prevAppBase;
    if (prevPublic === undefined) delete process.env.PUBLIC_APP_URL; else process.env.PUBLIC_APP_URL = prevPublic;
    if (prevRender === undefined) delete process.env.RENDER_EXTERNAL_URL; else process.env.RENDER_EXTERNAL_URL = prevRender;
  }
  assert.ok(queued, 'invitation email must be queued');
  assert.match(queued.text, /https:\/\/ridingisp\.faznetwork\.com\/reseller\/accept-invite\?token=tok-tenant-2/);
  assert.doesNotMatch(queued.text, /https:\/\/faznetwork\.com\/reseller\/accept-invite/);
  assert.match(queued.html, /https:\/\/ridingisp\.faznetwork\.com\/reseller\/accept-invite\?token=tok-tenant-2/);
});

test('reseller invite falls back to the env root host only when no request host is given', async (t) => {
  let queued = null;
  t.mock.method(emailOutboxService, 'enqueueEmail', async (payload) => {
    queued = payload;
    return { queued: true };
  });
  const prevAppBase = process.env.APP_BASE_URL;
  const prevPublic = process.env.PUBLIC_APP_URL;
  const prevRender = process.env.RENDER_EXTERNAL_URL;
  process.env.APP_BASE_URL = 'https://faznetwork.com';
  delete process.env.PUBLIC_APP_URL;
  delete process.env.RENDER_EXTERNAL_URL;
  try {
    await invitationService.queueInvitation({
      reseller: { name: 'Root Partner', email: 'partner@root.example' },
      token: 'tok-root',
      client: {},
      expiresAt: new Date(Date.now() + 3600000)
    });
  } finally {
    if (prevAppBase === undefined) delete process.env.APP_BASE_URL; else process.env.APP_BASE_URL = prevAppBase;
    if (prevPublic === undefined) delete process.env.PUBLIC_APP_URL; else process.env.PUBLIC_APP_URL = prevPublic;
    if (prevRender === undefined) delete process.env.RENDER_EXTERNAL_URL; else process.env.RENDER_EXTERNAL_URL = prevRender;
  }
  assert.ok(queued, 'invitation email must be queued');
  assert.match(queued.text, /https:\/\/faznetwork\.com\/reseller\/accept-invite\?token=tok-root/);
});
