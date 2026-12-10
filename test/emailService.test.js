"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const nodemailer = require("nodemailer");
const settingsService = require("../services/appSettings");
const emailService = require("../services/emailService");

const originalCreateTransport = nodemailer.createTransport;
const originalGetAllSettings = settingsService.getAllSettings;
const originalFetch = global.fetch;
const originalConsoleWarn = console.warn;

test.afterEach(() => {
  nodemailer.createTransport = originalCreateTransport;
  settingsService.getAllSettings = originalGetAllSettings;
  global.fetch = originalFetch;
  console.warn = originalConsoleWarn;
});

function validSettings(overrides = {}) {
  return {
    smtp_host: "smtp.example.com", smtp_port: "587", smtp_secure: "false",
    smtp_username: "billing@example.com", smtp_password: "app-password",
    email_from_name: "FAZ NETWORK Billing", email_from_address: "billing@example.com",
    ...overrides
  };
}

test("sendEmail creates an authenticated SMTP transport and sends HTML plus text", async () => {
  settingsService.getAllSettings = async () => validSettings();
  let config, mail;
  nodemailer.createTransport = value => {
    config = value;
    return { sendMail: async value => { mail = value; return { messageId: "test-id", accepted: ["customer@example.com"], rejected: [] }; } };
  };
  const result = await emailService.sendEmail({ to: "customer@example.com", subject: "Renewal", html: "<p>Hello</p>", text: "Hello" });
  assert.equal(result.success, true);
  assert.equal(result.messageId, "test-id");
  assert.equal(config.host, "smtp.example.com");
  assert.equal(config.secure, false);
  assert.equal(config.auth.user, "billing@example.com");
  assert.equal(mail.to, "customer@example.com");
  assert.equal(mail.subject, "Renewal");
  assert.equal(mail.html, "<p>Hello</p>");
  assert.equal(mail.text, "Hello");
});

test("SMTP secure mode and port 465 are normalized", async () => {
  settingsService.getAllSettings = async () => validSettings({ smtp_port: "465", smtp_secure: "true" });
  let config;
  nodemailer.createTransport = value => { config = value; return { sendMail: async () => ({ accepted: [], rejected: [] }) }; };
  const result = await emailService.sendEmail({ to: "customer@example.com", subject: "Test", text: "Hello" });
  assert.equal(result.success, true);
  assert.equal(config.secure, true);
  assert.equal(config.port, 465);
});

test("SMTP transports enforce bounded connect, greeting, and socket timeouts on both Gmail ports", () => {
  const plain = emailService.normalizeSmtpConfig(validSettings({ smtp_host: "smtp.gmail.com", smtp_port: "587", smtp_secure: "false" }));
  const secure = emailService.normalizeSmtpConfig(validSettings({ smtp_host: "smtp.gmail.com", smtp_port: "465", smtp_secure: "true" }));
  for (const config of [plain, secure]) {
    assert.equal(config.connectionTimeout, 5000);
    assert.equal(config.greetingTimeout, 5000);
    assert.equal(config.socketTimeout, 7000);
  }
  assert.equal(plain.secure, false);
  assert.equal(plain.port, 587);
  assert.equal(secure.secure, true);
  assert.equal(secure.port, 465);
});

test("verifyConnection reports SMTP handshake success and exposes bounded errors", async () => {
  let config, closed = false;
  nodemailer.createTransport = value => { config = value; return { verify: async () => true, close: () => { closed = true; } }; };
  const success = await emailService.verifyConnection(validSettings());
  assert.equal(success.success, true);
  assert.equal(config.host, "smtp.example.com");
  assert.equal(closed, true);

  nodemailer.createTransport = () => ({ verify: async () => { const error = new Error("Invalid login"); error.code = "EAUTH"; throw error; }, close() {} });
  const failure = await emailService.verifyConnection(validSettings());
  assert.equal(failure.success, false);
  assert.equal(failure.code, "EAUTH");
  assert.match(failure.error, /Invalid login/);
});

test("sendEmail catches invalid recipients and missing SMTP credentials", async () => {
  const invalidRecipient = await emailService.sendEmail({ to: "not-an-email", subject: "Test", text: "Hello" });
  assert.equal(invalidRecipient.success, false);
  assert.match(invalidRecipient.error, /valid recipient email/);

  settingsService.getAllSettings = async () => validSettings({ smtp_password: "" });
  const missingPassword = await emailService.sendEmail({ to: "customer@example.com", subject: "Test", text: "Hello" });
  assert.equal(missingPassword.success, false);
  assert.match(missingPassword.error, /Password \/ App Password/);
});


test("legacy Apps Script database mode is ignored and SMTP remains canonical", async () => {
  settingsService.getAllSettings = async () => validSettings({
    email_provider_mode: "apps_script",
    email_apps_script_url: "https://script.google.com/macros/s/legacy/exec",
    email_apps_script_token: "legacy-token"
  });
  let transportConfig;
  nodemailer.createTransport = config => {
    transportConfig = config;
    return { sendMail: async () => ({ messageId: "smtp-canonical", accepted: ["customer@example.com"], rejected: [] }), close() {} };
  };
  const result = await emailService.sendEmail({ to: "customer@example.com", subject: "Canonical", text: "Hello" });
  assert.equal(result.success, true);
  assert.equal(result.provider, "smtp");
  assert.equal(result.messageId, "smtp-canonical");
  assert.equal(transportConfig.host, "smtp.example.com");
  assert.equal(emailService.providerMode({ email_provider_mode: "apps_script" }), "smtp");
});

test("sensitive email history never includes the OTP or invitation body", async () => {
  const history = require("../services/messageHistoryService");
  const originalRecordMessage = history.recordMessage;
  let recorded;
  history.recordMessage = async payload => { recorded = payload; };
  settingsService.getAllSettings = async () => validSettings();
  nodemailer.createTransport = () => ({
    sendMail: async () => ({ messageId: "sensitive-message", accepted: ["admin@example.com"], rejected: [] }),
    close() {}
  });
  try {
    const result = await emailService.sendEmail({
      to: "admin@example.com", subject: "Verification code",
      text: "OTP 123456 must never appear in logs", html: "<p>OTP 123456</p>",
      event: "admin_login_otp", sensitive: true
    });
    assert.equal(result.success, true);
    assert.equal(recorded.message, "[sensitive email payload omitted]");
    assert.doesNotMatch(recorded.message, /123456/);
  } finally {
    history.recordMessage = originalRecordMessage;
  }
});

test("configured Resend HTTP API is the primary transport and bypasses SMTP", async () => {
  settingsService.getAllSettings = async () => validSettings();
  const previousKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "unit-test-key";
  let smtpCalled = false;
  nodemailer.createTransport = () => {
    smtpCalled = true;
    return { sendMail: async () => { throw new Error("SMTP must not run when Resend is configured"); }, close() {} };
  };
  global.fetch = async (url, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    assert.equal(options.headers.Authorization, "Bearer unit-test-key");
    return { ok: true, status: 200, json: async () => ({ id: "resend-test-id" }) };
  };
  try {
    const result = await emailService.sendEmail({ to: "customer@example.com", subject: "Fallback", text: "Hello" });
    assert.equal(result.success, true);
    assert.equal(result.provider, "resend");
    assert.equal(result.messageId, "resend-test-id");
    assert.equal(smtpCalled, false);
  } finally {
    if (previousKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousKey;
  }
});

test("without a Resend key, SMTP authentication failures remain explicit and do not call Resend", async () => {
  settingsService.getAllSettings = async () => validSettings();
  const previousKey = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  let fetched = false;
  nodemailer.createTransport = () => ({
    sendMail: async () => { const error = new Error("Invalid login"); error.code = "EAUTH"; throw error; },
    close() {}
  });
  global.fetch = async () => { fetched = true; throw new Error("Unexpected HTTP fallback"); };
  try {
    const result = await emailService.sendEmail({ to: "customer@example.com", subject: "Auth failure", text: "Hello" });
    assert.equal(result.success, false);
    assert.equal(result.code, "EAUTH");
    assert.equal(fetched, false);
  } finally {
    if (previousKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousKey;
  }
});

test("email test endpoint verifies and sends through SMTP", async () => {
  const settingsController = require("../controllers/settingsController");
  settingsService.getAllSettings = async () => validSettings();
  nodemailer.createTransport = () => ({
    verify: async () => true,
    sendMail: async () => ({ messageId: "test-endpoint-message", accepted: ["admin@example.com"], rejected: [] }),
    close() {}
  });
  const response = {
    statusCode: 200, headers: {}, payload: null,
    status(code) { this.statusCode = code; return this; },
    set(key, value) { this.headers[key] = value; return this; },
    json(value) { this.payload = value; return this; }
  };
  await settingsController.testEmail({ body: { to: "admin@example.com", subject: "Provider test" } }, response);
  assert.equal(response.statusCode, 200);
  assert.equal(response.payload.success, true);
  assert.match(response.payload.message, /SMTP test email sent successfully/);
  assert.equal(response.payload.result.provider, "smtp");
});

test("DB-encrypted Resend API key takes priority over env fallback and forwards reply_to", async () => {
  const previousEncKey = process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY;
  const previousResendKey = process.env.RESEND_API_KEY;
  process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  process.env.RESEND_API_KEY = "re_env_fallback_9999";
  const encryptedDbKey = emailService.encryptEmailSecret("re_db_priority_1234");
  assert.ok(encryptedDbKey.startsWith("enc:v1:"), "Resend API key must be stored encrypted with enc:v1: prefix");
  assert.equal(encryptedDbKey.includes("re_db_priority_1234"), false, "Ciphertext must never contain plaintext key");
  assert.equal(emailService.maskEmailSecret(encryptedDbKey), "re_••••1234");

  settingsService.getAllSettings = async () => validSettings({
    email_provider_mode: "resend",
    resend_api_key: encryptedDbKey,
    email_from_name: "FAZ NETWORK",
    email_from_address: "billing@faznetwork.com",
    email_reply_to: "support@faznetwork.com"
  });

  let capturedAuth = "";
  let capturedBody = null;
  global.fetch = async (url, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    capturedAuth = options.headers.Authorization;
    capturedBody = JSON.parse(options.body);
    return { ok: true, status: 200, json: async () => ({ id: "re_db_msg_1" }) };
  };

  try {
    const result = await emailService.sendEmail({ to: "staff@example.com", subject: "Invite", text: "Hello" });
    assert.equal(result.success, true);
    assert.equal(result.provider, "resend");
    assert.equal(result.messageId, "re_db_msg_1");
    assert.equal(capturedAuth, "Bearer re_db_priority_1234");
    assert.equal(capturedBody.reply_to, "support@faznetwork.com");
  } finally {
    if (previousEncKey === undefined) delete process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY;
    else process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY = previousEncKey;
    if (previousResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousResendKey;
  }
});

test("explicit Custom SMTP mode uses SMTP even when RESEND_API_KEY env is present", async () => {
  const previousResendKey = process.env.RESEND_API_KEY;
  process.env.RESEND_API_KEY = "re_env_ignored_when_smtp";
  settingsService.getAllSettings = async () => validSettings({ email_provider_mode: "smtp" });
  let smtpUsed = false;
  let resendUsed = false;
  nodemailer.createTransport = () => ({
    sendMail: async () => { smtpUsed = true; return { messageId: "smtp-explicit", accepted: ["u@example.com"], rejected: [] }; },
    close() {}
  });
  global.fetch = async () => { resendUsed = true; throw new Error("Resend should not be called when provider is smtp"); };
  try {
    const result = await emailService.sendEmail({ to: "u@example.com", subject: "SMTP Explicit", text: "Hi" });
    assert.equal(result.success, true);
    assert.equal(result.provider, "smtp");
    assert.equal(smtpUsed, true);
    assert.equal(resendUsed, false);
  } finally {
    if (previousResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = previousResendKey;
  }
});

test("GET /api/settings/all never exposes raw resend_api_key or smtp_password", async () => {
  const previousEncKey = process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY;
  process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  const settingsController = require("../controllers/settingsController");
  const encryptedResend = emailService.encryptEmailSecret("re_secret_never_leak_5678");
  const encryptedSmtp = emailService.encryptEmailSecret("super-secret-smtp-pass");
  settingsService.getAllSettings = async () => validSettings({
    email_provider_mode: "resend",
    resend_api_key: encryptedResend,
    smtp_password: encryptedSmtp
  });
  const res = {
    statusCode: 200, headers: {}, payload: null,
    status(c) { this.statusCode = c; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    json(p) { this.payload = p; return this; }
  };
  try {
    await settingsController.getAllSettings({}, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.payload.success, true);
    const s = res.payload.settings;
    assert.equal("resend_api_key" in s, false, "resend_api_key must be stripped");
    assert.equal("smtp_password" in s, false, "smtp_password must be stripped");
    assert.equal(s.resend_api_key_configured, true);
    assert.equal(s.resend_api_key_masked, "re_••••5678");
    assert.equal(s.smtp_password_configured, true);
    const serialized = JSON.stringify(res.payload);
    assert.equal(serialized.includes("re_secret_never_leak_5678"), false);
    assert.equal(serialized.includes("super-secret-smtp-pass"), false);
  } finally {
    if (previousEncKey === undefined) delete process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY;
    else process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY = previousEncKey;
  }
});
