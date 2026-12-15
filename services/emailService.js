"use strict";

const crypto = require("crypto");
const nodemailer = require("nodemailer");
const settingsService = require("./appSettings");

const SMTP_MODE = "smtp";
const RESEND_MODE = "resend";
const SECRET_PREFIX = "enc:v1:";

function getSecretEncryptionKey() {
  const raw = String(
    process.env.EMAIL_PAYLOAD_ENCRYPTION_KEY ||
    process.env.DEVICE_CREDENTIALS_ENCRYPTION_KEY ||
    process.env.OLT_CREDENTIALS_ENCRYPTION_KEY ||
    ""
  ).trim();
  if (!raw) {
    throw new Error("EMAIL_PAYLOAD_ENCRYPTION_KEY (or DEVICE_CREDENTIALS_ENCRYPTION_KEY) is required to encrypt email credentials.");
  }
  let key;
  if (/^[a-f0-9]{64}$/i.test(raw)) key = Buffer.from(raw, "hex");
  else {
    try { key = Buffer.from(raw, "base64"); } catch (_) { key = Buffer.alloc(0); }
  }
  if (!key || key.length !== 32) {
    throw new Error("Email credential encryption key must be 32 bytes (64 hex chars or base64).");
  }
  return key;
}

function encryptEmailSecret(plaintext) {
  const value = String(plaintext || "").trim();
  if (!value) return "";
  if (value.startsWith(SECRET_PREFIX)) return value;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getSecretEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return SECRET_PREFIX + [iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
}

function decryptEmailSecret(stored) {
  const value = String(stored || "").trim();
  if (!value) return "";
  if (!value.startsWith(SECRET_PREFIX)) return value;
  const parts = value.slice(SECRET_PREFIX.length).split(".");
  if (parts.length !== 3) throw new Error("Stored encrypted email credential has an invalid format.");
  const [ivText, tagText, dataText] = parts;
  const iv = Buffer.from(ivText, "base64");
  const tag = Buffer.from(tagText, "base64");
  const data = Buffer.from(dataText, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", getSecretEncryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

function maskEmailSecret(stored) {
  if (!stored) return null;
  let plain = "";
  try { plain = decryptEmailSecret(stored); } catch (_) { return "Configured (encrypted)"; }
  if (!plain) return null;
  const tail = plain.length > 4 ? plain.slice(-4) : "";
  const prefix = plain.startsWith("re_") ? "re_" : "";
  return prefix + "••••" + tail;
}

function resolveResendApiKey(settings = {}) {
  const dbStored = String(settings.resend_api_key || "").trim();
  if (dbStored) {
    const decrypted = decryptEmailSecret(dbStored);
    if (decrypted) return { apiKey: decrypted, source: "db" };
  }
  const tenantContext = require("./tenantContext");
  const store = tenantContext.getTenantStore();
  const allowEnvFallback = tenantContext.isRootTenant() || Boolean(store?.unscoped);
  if (!allowEnvFallback) {
    return { apiKey: "", source: "none" };
  }
  const envKey = String(process.env.RESEND_API_KEY || "").trim();
  if (envKey) return { apiKey: envKey, source: "env" };
  return { apiKey: "", source: "none" };
}

function providerMode(settings = {}) {
  const raw = String(settings?.email_provider_mode || "").trim().toLowerCase();
  if (raw === RESEND_MODE) return RESEND_MODE;
  if (raw === SMTP_MODE || raw === "apps_script") return SMTP_MODE;
  return RESEND_MODE;
}

function normalizeSmtpConfig(config = {}) {
  const secure = config.smtp_secure === true || String(config.smtp_secure || "").toLowerCase() === "true" || String(config.smtp_secure || "") === "1";
  const portValue = Number(config.smtp_port);
  const port = Number.isInteger(portValue) && portValue >= 1 && portValue <= 65535 ? portValue : (secure ? 465 : 587);
  const host = String(config.smtp_host || "").trim();
  const user = String(config.smtp_username || "").trim();
  const pass = decryptEmailSecret(config.smtp_password || "");
  const fromEmail = String(config.email_from_address || user).trim();
  const fromName = require("./tenantBrand").fallbackCompanyName(config.email_from_name || config.company_name);
  const replyTo = String(config.email_reply_to || "").trim();
  if (!host) throw new Error("SMTP Host is required in Notification Hub settings.");
  if (!user) throw new Error("SMTP Username / Email Address is required in Notification Hub settings.");
  if (!pass) throw new Error("SMTP Password / App Password is not configured in Notification Hub settings.");
  if (!fromEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fromEmail)) throw new Error("A valid From Email address is required in Notification Hub settings.");
  return {
    host, port, secure,
    auth: { user, pass },
    from: { name: fromName, address: fromEmail },
    ...(replyTo && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo) ? { replyTo } : {}),
    connectionTimeout: 5000,
    greetingTimeout: 5000,
    socketTimeout: 7000
  };
}

function safeError(error) {
  return String(error && error.message || error || "Email operation failed.").replace(/[\r\n\t]+/g, " ").slice(0, 700);
}

function createTransport(config) {
  return nodemailer.createTransport(normalizeSmtpConfig(config));
}

function validateEmailRequest({ to, subject, html, text } = {}) {
  const recipient = String(to || "").trim();
  const title = String(subject || "").trim();
  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) throw new Error("A valid recipient email address is required.");
  if (!title || title.length > 200) throw new Error("Email subject is required and must not exceed 200 characters.");
  if (!String(html || text || "").trim()) throw new Error("Email HTML or text body is required.");
  return { recipient, title };
}

async function sendSmtpEmail({ recipient, title, html, text, event }, settings, signal) {
  const config = normalizeSmtpConfig(settings);
  const securityAlert = event === "admin_login_alert" || event === "admin_logout_alert";
  const fromAddress = securityAlert ? "billing@faznetwork.com" : config.from.address;
  const from = '"' + config.from.name.replace(/["\\]/g, "") + '" <' + fromAddress + '>';
  const transporter = nodemailer.createTransport({ ...config, from });
  let abortHandler;
  let attemptTimeout;
  try {
    const sendPromise = transporter.sendMail({
      from, to: recipient, subject: title,
      ...(config.replyTo ? { replyTo: config.replyTo } : {}),
      ...(html ? { html: String(html) } : {}),
      ...(text ? { text: String(text) } : {})
    });
    const timeoutPromise = new Promise((_, reject) => {
      attemptTimeout = setTimeout(() => {
        try { transporter.close(); }
        catch (error) { console.error("[EmailService] Failed to close timed-out SMTP transport:", safeError(error)); }
        const error = new Error("SMTP transport exceeded the 6.5-second attempt deadline.");
        error.code = "ETIMEDOUT";
        reject(error);
      }, 6500);
    });
    let abortPromise = new Promise(() => {});
    if (signal) {
      if (signal.aborted) {
        const error = new Error("SMTP send was aborted because the request deadline expired.");
        error.code = "ETIMEDOUT";
        throw error;
      }
      abortPromise = new Promise((_, reject) => {
        abortHandler = () => {
          try { transporter.close(); }
          catch (error) { console.error("[EmailService] Failed to close aborted SMTP transport:", safeError(error)); }
          const timeoutError = new Error("SMTP send was aborted because the request deadline expired.");
          timeoutError.code = "ETIMEDOUT";
          reject(timeoutError);
        };
        signal.addEventListener("abort", abortHandler, { once: true });
      });
    }
    const info = await Promise.race([sendPromise, timeoutPromise, abortPromise]);
    const accepted = Array.isArray(info.accepted) ? info.accepted : [];
    const rejected = Array.isArray(info.rejected) ? info.rejected : [];
    if (rejected.some(address => String(address).toLowerCase() === recipient.toLowerCase()) &&
        !accepted.some(address => String(address).toLowerCase() === recipient.toLowerCase())) {
      const error = new Error("SMTP server rejected the recipient address.");
      error.code = "EENVELOPE";
      throw error;
    }
    return { success: true, provider: SMTP_MODE, messageId: info.messageId || null, accepted, rejected };
  } finally {
    if (attemptTimeout) clearTimeout(attemptTimeout);
    if (signal && abortHandler) signal.removeEventListener("abort", abortHandler);
    try { transporter.close(); }
    catch (error) { console.error("[EmailService] Failed to close SMTP transport cleanly:", safeError(error)); }
  }
}

const SMTP_NETWORK_ERROR_CODES = new Set(["ETIMEDOUT", "ECONNECTION", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ESOCKET", "ECONNRESET", "EAI_AGAIN"]);

async function sendResendEmail({ recipient, title, html, text, event, attachments }, settings, externalSignal) {
  const { apiKey } = resolveResendApiKey(settings);
  if (!apiKey) { const error = new Error("Resend API key is not configured. Add your Resend API Key in SMS & Alerts -> Email (or set RESEND_API_KEY in the server environment)."); error.code = "ERESEND_NOT_CONFIGURED"; throw error; }
  const securityAlert = event === "admin_login_alert" || event === "admin_logout_alert";
  const configuredFrom = String(settings.email_from_address || settings.smtp_username || "").trim();
  const fromAddress = securityAlert ? (configuredFrom || "billing@faznetwork.com") : configuredFrom;
  const fromName = require("./tenantBrand").fallbackCompanyName(settings.email_from_name || settings.company_name);
  const replyTo = String(settings.email_reply_to || "").trim();
  if (!fromAddress || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fromAddress)) {
    { const error = new Error("Resend sender is not configured: set From Email to an address on a domain verified in Resend."); error.code = "ERESEND_SENDER_NOT_VERIFIED"; throw error; }
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  const abortFromCaller = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", abortFromCaller, { once: true });
  }
  try {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: fromName + " <" + fromAddress + ">",
        to: [recipient], subject: title,
        ...(replyTo && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo) ? { reply_to: replyTo } : {}),
        ...(html ? { html: String(html) } : {}),
        ...(text ? { text: String(text) } : {}),
        ...(Array.isArray(attachments) && attachments.length ? {
          attachments: attachments.map((a) => ({
            filename: String(a.filename || "attachment.pdf"),
            content: Buffer.isBuffer(a.content) ? a.content.toString("base64") : String(a.content || "")
          }))
        } : {})
      }),
      signal: controller.signal
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(String(payload.message || payload.error || "Resend HTTP API rejected the email (HTTP " + response.status + ")."));
      error.code = "ERESEND_HTTP_" + response.status;
      throw error;
    }
    return { success: true, provider: "resend", messageId: payload.id || null, accepted: [recipient], rejected: [] };
  } catch (error) {
    if (error && error.name === "AbortError") {
      const timeoutError = new Error("Resend HTTP API timed out after 5 seconds.");
      timeoutError.code = "ETIMEDOUT";
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    if (externalSignal) externalSignal.removeEventListener("abort", abortFromCaller);
  }
}

async function sendEmail({ to, subject, html, text, event = "manual", sensitive = false, signal, attachments } = {}) {
  const recipient = String(to || "").trim();
  const body = String(text || html || "").slice(0, 4000);
  let result;
  let provider = SMTP_MODE;
  try {
    const { recipient: validatedRecipient, title } = validateEmailRequest({ to, subject, html, text });
    const settings = await settingsService.getAllSettings();
    const rawMode = String(settings.email_provider_mode || "").trim().toLowerCase();
    const resendResolved = resolveResendApiKey(settings);
    const useResend = rawMode === RESEND_MODE || (rawMode !== SMTP_MODE && rawMode !== "apps_script" && Boolean(resendResolved.apiKey));
    if (useResend) {
      provider = RESEND_MODE;
      result = await sendResendEmail({ recipient: validatedRecipient, title, html, text, event, attachments }, settings, signal);
      return result;
    }
    provider = SMTP_MODE;
    try {
      result = await sendSmtpEmail({ recipient: validatedRecipient, title, html, text, event, attachments }, settings, signal);
      return result;
    } catch (smtpError) {
      const smtpCode = String(smtpError && smtpError.code || "");
      if (SMTP_NETWORK_ERROR_CODES.has(smtpCode)) {
        const error = new Error("SMTP delivery failed (" + safeError(smtpError) +
          "). Switch Email Provider to Resend in SMS & Alerts -> Email or configure RESEND_API_KEY.");
        error.code = "ERESEND_NOT_CONFIGURED";
        error.cause = smtpError;
        throw error;
      }
      throw smtpError;
    }
  } catch (error) {
    result = {
      success: false,
      error: safeError(error),
      code: error && error.code ? String(error.code).slice(0, 80) : (error?.message?.startsWith("SMTP ") ? "SMTP_CONFIG_INVALID" : undefined),
      provider
    };
    return result;
  } finally {
    try {
      await require("./messageHistoryService").recordMessage({
        channel: "email",
        to: recipient,
        // OTPs and invitation links are never written to the message-history body.
        message: sensitive ? "[sensitive email payload omitted]" : "Subject: " + String(subject || "").slice(0, 200) + "\n" + body,
        event,
        status: result?.success ? "sent" : "failed",
        error: result?.success ? null : result?.error,
        gateway: provider,
        providerMessageId: result?.messageId || null
      });
    } catch (error) {
      // History is observability only; never turn a delivery result into a false failure.
      console.error("[EmailService] Message history write failed:", safeError(error));
    }
  }
}

async function verifyConnection(emailConfig) {
  let transporter;
  try {
    const settings = emailConfig && typeof emailConfig === "object" ? emailConfig : await settingsService.getAllSettings();
    transporter = createTransport(settings);
    await transporter.verify();
    return { success: true, provider: SMTP_MODE, message: "SMTP connection verified successfully." };
  } catch (error) {
    return { success: false, error: safeError(error), code: error && error.code ? String(error.code).slice(0, 80) : undefined, provider: SMTP_MODE };
  } finally {
    if (transporter && typeof transporter.close === "function") {
      try { transporter.close(); }
      catch (error) { console.error("[EmailService] Failed to close verification transport:", safeError(error)); }
    }
  }
}

module.exports = { sendEmail, verifyConnection, normalizeSmtpConfig, providerMode, sendResendEmail, encryptEmailSecret, decryptEmailSecret, maskEmailSecret, resolveResendApiKey };
