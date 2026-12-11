"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

test("admin/tenant forgot-password routes are registered with rate limiting", () => {
  const server = read("server.js");
  assert.match(server, /app\.post\("\/login\/forgot-password",rateLimiter\.adminLogin,rbacAuthController\.forgotPassword\)/);
  assert.match(server, /app\.get\("\/login\/reset-password",rbacAuthController\.showResetPassword\)/);
  assert.match(server, /app\.post\("\/login\/reset-password",rateLimiter\.adminLogin,rbacAuthController\.resetPassword\)/);
});

test("forgot-password is tenant-scoped, accepts username or email, and stays generic", () => {
  const controller = read("controllers/rbacAuthController.js");
  assert.match(controller, /COALESCE\(tenant_id, 1\) = \$2 AND lower\(status\) = 'active'/);
  assert.match(controller, /lower\(username\) = lower\(\$1\) OR lower\(email\) = lower\(\$1\)/);
  assert.match(controller, /If an active account matches, we have sent your username and a password reset link/);
  // Email carries the username (forgotten-username recovery) + one-time link
  // on the tenant host the request came from.
  assert.match(controller, /Your sign-in username is/);
  assert.match(controller, /resolveResetBaseUrl\(req\) \+ '\/login\/reset-password\?token='/);
  assert.match(controller, /INSERT INTO admin_password_resets \(tenant_id, admin_user_id, token_hash, expires_at\)/);
});

test("reset consumes the token, clears first-login OTP, and ends sessions", () => {
  const controller = read("controllers/rbacAuthController.js");
  assert.match(controller, /UPDATE admin_users SET password_hash = \$1, is_first_login = FALSE, otp_code_hash = NULL/);
  assert.match(controller, /UPDATE admin_password_resets SET used_at = NOW\(\) WHERE admin_user_id = \$1 AND used_at IS NULL/);
  assert.match(controller, /DELETE FROM session WHERE \(sess->>'userId'\) = \$1/);
  assert.match(controller, /pr\.tenant_id = \$2/);
});

test("login accepts username or email within the tenant", () => {
  const controller = read("controllers/rbacAuthController.js");
  assert.match(controller, /\(lower\(username\)=lower\(\$1\) OR lower\(email\)=lower\(\$1\)\) AND tenant_id=\$2/);
  assert.match(controller, /\(lower\(username\)=lower\(\$1\) OR lower\(email\)=lower\(\$1\)\) AND COALESCE\(tenant_id, 1\)=1/);
});

test("admin_password_resets table exists in schema, init, and tenant scope", () => {
  assert.match(read("db/schema.sql"), /CREATE TABLE IF NOT EXISTS admin_password_resets/);
  assert.match(read("db/init.js"), /CREATE TABLE IF NOT EXISTS admin_password_resets/);
  assert.match(read("services/tenantSqlScope.js"), /"admin_password_resets"/);
});

test("login page offers forgot username/password and reset page posts to the admin endpoint", () => {
  const login = read("views/login.ejs");
  assert.match(login, /Forgot username or password\?/);
  assert.match(login, /fetch\('\/login\/forgot-password'/);
  const reset = read("views/admin-reset-password.ejs");
  assert.match(reset, /fetch\('\/login\/reset-password'/);
  assert.doesNotMatch(reset, /reseller/i);
});
