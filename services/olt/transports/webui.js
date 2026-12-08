'use strict';

/**
 * Bounded HTTP(S) transport for the VSOL OLT Web UI.
 *
 * Node's built-in http/https only — no new dependency. Every request races
 * against a hard timeout and the request is always destroyed on timeout.
 * The timeout timer is NEVER unref()d: its callback must fire while the
 * promise is pending (the PR #303 CI trap).
 *
 * Self-signed certificates: accepted ONLY for the single configured OLT
 * host, via `rejectUnauthorized: false` scoped to that one https.request
 * call. This never touches process.env.NODE_TLS_REJECT_UNAUTHORIZED and
 * never applies to any other host. OLTs behind a port-forward commonly
 * serve a self-signed certificate; without this the HTTPS path could never
 * connect. The caller passes rejectUnauthorized explicitly; the default
 * is true (verify).
 *
 * HONESTY: the VSOL Web UI login URL for the installed firmware was
 * first reported by the user on the live OLT (V-SOL V1601E04-DP,
 * firmware V1.0.2R) as /action/main.html — it serves the login form
 * when unauthenticated and the management interface at the same URL
 * once logged in. Live evidence on 2026-12-08 then proved the login
 * does NOT succeed: every protected page returns
 * `window.top.location.href="login.html";` when the session is not
 * authenticated. Live evidence on 2026-12-08 then proved the login
 * page (/login.html) has NO <form> at all — the firmware logs in from
 * its own JS (/js/mainPage.js, jQuery $.ajax). The user corrected the
 * login URL on 2026-12-08: they actually log in at
 * /action/login.html — so /action/login.html is now tried FIRST (see
 * DEFAULT_LOGIN_PATHS) and /login.html is kept as a candidate, not
 * assumed. The login flow below stays generic — it GETs the login
 * page, parses the HTML form it actually finds (action + input/select
 * field names, hidden fields carried as-is so any CSRF token survives),
 * detects the username/password fields, and submits them to that exact
 * form action with the cookies from the login-page GET. A 401 with
 * WWW-Authenticate is retried once with HTTP Basic Auth. A page that
 * only bounces back to login.html is "Not authenticated / login
 * rejected", never a success and never a parseable page. If no usable
 * form is found, or the page structure is not recognised, the error
 * says so with the HTTP status and the path that was tried — a success
 * is never invented. When no form is found, the adapter fetches the
 * login page's app scripts and surfaces the login $.ajax call (URL,
 * method, field names, hashing) in the diagnostic instead of only
 * saying "no form" — see fetchLoginJsDiag. When login still fails,
 * the diagnostic also carries the actual sanitized <form> / login
 * <script> snippet (values masked, no password) from the login page
 * and from /js/mainPage.js — see extractLoginSnippet.
 */
const http = require('node:http');
const https = require('node:https');

function boundedTimeout(ms) {
  return Math.max(500, Math.min(Number(ms) || 5000, 60000));
}

function buildUrl({ scheme, host, port, path }) {
  const cleanScheme = scheme === 'http' ? 'http' : 'https';
  const cleanHost = String(host || '').trim();
  const cleanPort = Number(port) || (cleanScheme === 'http' ? 80 : 443);
  const cleanPath = String(path || '/').startsWith('/') ? String(path || '/') : '/' + String(path || '/');
  return cleanScheme + '://' + cleanHost + ':' + cleanPort + cleanPath;
}

/** Parse Set-Cookie headers into a single Cookie header value. */
function cookiesFromHeaders(headers, previousCookie) {
  const setCookie = headers && headers['set-cookie'];
  if (!setCookie) return previousCookie || '';
  const parts = (Array.isArray(setCookie) ? setCookie : [setCookie])
    .map((c) => String(c).split(';')[0].trim())
    .filter(Boolean);
  if (!parts.length) return previousCookie || '';
  const jar = new Map();
  for (const pair of String(previousCookie || '').split(';')) {
    const [name, ...rest] = pair.trim().split('=');
    if (name) jar.set(name, rest.join('='));
  }
  for (const pair of parts) {
    const [name, ...rest] = pair.split('=');
    if (name) jar.set(name.trim(), rest.join('='));
  }
  return [...jar.entries()].map(([name, value]) => name + '=' + value).join('; ');
}

/**
 * One bounded HTTP(S) request. Never hangs: the request is raced against
 * timeoutMs and destroyed on timeout. Returns {status, headers, body, url}.
 * Does not follow redirects (the caller decides); does not throw on HTTP
 * error statuses — the status is part of the result so the caller can
 * diagnose it. Throws only on transport failure / timeout, with the
 * URL that was tried in the message.
 */
function requestWebui({ scheme = 'https', host, port, path = '/', method = 'GET', headers = {}, body = null, cookie = '', timeoutMs = 5000, rejectUnauthorized = true } = {}) {
  const target = String(host || '').trim();
  if (!target) throw new Error('Web UI host is required.');
  const timeout = boundedTimeout(timeoutMs);
  const url = buildUrl({ scheme, host: target, port, path });
  const isHttps = url.startsWith('https://');
  const lib = isHttps ? https : http;
  const requestHeaders = { ...headers };
  if (cookie) requestHeaders.Cookie = cookie;
  if (body != null && !requestHeaders['Content-Type']) requestHeaders['Content-Type'] = 'application/x-www-form-urlencoded';
  if (body != null) requestHeaders['Content-Length'] = Buffer.byteLength(String(body));
  const options = {
    method: String(method || 'GET').toUpperCase(),
    headers: requestHeaders,
    // Self-signed acceptance is scoped to this single request for this
    // one OLT host. It is never set globally.
    ...(isHttps ? { rejectUnauthorized: rejectUnauthorized !== false } : {})
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = lib.request(url, options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          status: res.statusCode,
          headers: res.headers || {},
          body: Buffer.concat(chunks).toString('utf8'),
          url
        });
      });
      res.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('Web UI request to ' + url + ' failed: ' + (error?.message || error)));
      });
    });
    // The timer must fire while the promise is pending: never unref() it.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { req.destroy(new Error('Web UI request to ' + url + ' timed out after ' + timeout + 'ms.')); } catch (_) { /* already closed */ }
      reject(new Error('Web UI request to ' + url + ' timed out after ' + timeout + 'ms.'));
    }, timeout);
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('Web UI request to ' + url + ' failed: ' + (error?.message || error)));
    });
    if (body != null) req.write(String(body));
    req.end();
  });
}

/**
 * GET a page with the session cookie. Follows at most one redirect,
 * carrying the cookie. Returns {status, headers, body, url}.
 */
async function fetchWebuiPage({ scheme = 'https', host, port, path = '/', cookie = '', timeoutMs = 5000, rejectUnauthorized = true } = {}) {
  const first = await requestWebui({ scheme, host, port, path, method: 'GET', cookie, timeoutMs, rejectUnauthorized });
  const nextCookie = cookiesFromHeaders(first.headers, cookie);
  const location = first.headers && first.headers.location;
  if ([301, 302, 303, 307, 308].includes(first.status) && location) {
    const redirectPath = resolveRedirectLocation(location, path);
    const second = await requestWebui({ scheme, host, port, path: redirectPath, method: 'GET', cookie: nextCookie, timeoutMs, rejectUnauthorized });
    return { ...second, cookie: cookiesFromHeaders(second.headers, nextCookie) };
  }
  return { ...first, cookie: nextCookie };
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/** Extract the <title> of an HTML page for diagnostics ('' when none). */
function extractTitle(html) {
  const match = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title\s*>/i);
  if (!match) return '';
  return decodeEntities(match[1]).replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * Heuristic: does this page look like an already-authenticated VSOL
 * dashboard rather than a login page? The live firmware serves the
 * management UI as a <frameset> at the same URL once logged in, and its
 * top bar carries a Logout action. A page with neither is treated as
 * "no login form found" (the diagnostic path), never as a login.
 * Only consulted when a login path returns 200 with NO password form —
 * it never overrides a form that IS present.
 */
function isAuthenticatedPage(html) {
  const source = String(html || '');
  if (/<frameset[\s>]/i.test(source)) return true;
  if (/>Logout</.test(source)) return true;
  return false;
}

/**
 * Parse the FIRST <form> in an HTML page that contains a password field.
 * Returns {action, method, fields: [{name, type, value}]} or null when no
 * usable login form is found. Hidden fields are returned as-is so any
 * CSRF token is submitted unchanged. No field names are assumed: the
 * caller detects the username/password fields from the parsed result.
 */
function parseLoginForm(html) {
  const source = String(html || '');
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form\s*>/gi;
  let formMatch;
  while ((formMatch = formRe.exec(source)) !== null) {
    const formAttrs = formMatch[1] || '';
    const formBody = formMatch[2] || '';
    const actionMatch = formAttrs.match(/\baction\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const methodMatch = formAttrs.match(/\bmethod\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const fields = [];
    const inputRe = /<input\b([^>]*?)\/?>/gi;
    let inputMatch;
    while ((inputMatch = inputRe.exec(formBody)) !== null) {
      const attrs = inputMatch[1] || '';
      const nameMatch = attrs.match(/\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (!nameMatch) continue;
      const name = decodeEntities(nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? '').trim();
      if (!name) continue;
      const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const valueMatch = attrs.match(/\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      fields.push({
        name,
        type: String(typeMatch ? (typeMatch[1] ?? typeMatch[2] ?? typeMatch[3] ?? 'text') : 'text').trim().toLowerCase() || 'text',
        value: decodeEntities(valueMatch ? (valueMatch[1] ?? valueMatch[2] ?? valueMatch[3] ?? '') : '')
      });
    }
    // <select> fields too (e.g. a login-type / language selector):
    // submitted with the selected option's value, else the first
    // option's. Parsed AFTER the inputs so a text username field
    // always wins over a select whose name merely contains "login".
    const selectRe = /<select\b([^>]*)>([\s\S]*?)<\/select\s*>/gi;
    let selectMatch;
    while ((selectMatch = selectRe.exec(formBody)) !== null) {
      const attrs = selectMatch[1] || '';
      const nameMatch = attrs.match(/\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      if (!nameMatch) continue;
      const name = decodeEntities(nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? '').trim();
      if (!name) continue;
      let value = '';
      let firstValue = null;
      const optionRe = /<option\b([^>]*)>([\s\S]*?)<\/option\s*>/gi;
      let optionMatch;
      while ((optionMatch = optionRe.exec(selectMatch[2] || '')) !== null) {
        const optAttrs = optionMatch[1] || '';
        const valueMatch = optAttrs.match(/\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
        const optValue = decodeEntities(valueMatch ? (valueMatch[1] ?? valueMatch[2] ?? valueMatch[3] ?? '') : String(optionMatch[2] || '').trim());
        if (firstValue == null) firstValue = optValue;
        if (/\bselected\b/i.test(optAttrs)) { value = optValue; break; }
      }
      if (!value && firstValue != null) value = firstValue;
      fields.push({ name, type: 'select', value });
    }
    if (fields.some((f) => f.type === 'password')) {
      return {
        action: decodeEntities(actionMatch ? (actionMatch[1] ?? actionMatch[2] ?? actionMatch[3] ?? '') : '').trim(),
        method: String(methodMatch ? (methodMatch[1] ?? methodMatch[2] ?? methodMatch[3] ?? 'post') : 'post').trim().toLowerCase() || 'post',
        fields
      };
    }
  }
  return null;
}

/** Detect the username/password fields of a parsed login form. */
function detectLoginFields(form) {
  if (!form) return null;
  const password = form.fields.find((f) => f.type === 'password');
  if (!password) return null;
  const username = form.fields.find((f) => f.type !== 'password' && f.type !== 'hidden' && f.type !== 'submit' && /user|name|login|account/i.test(f.name))
    || form.fields.find((f) => f.type === 'text')
    || form.fields.find((f) => f.type !== 'password' && f.type !== 'hidden' && f.type !== 'submit');
  if (!username) return null;
  return { usernameField: username.name, passwordField: password.name };
}

/**
 * One-line description of a parsed login form for diagnostics:
 * `action="/action/main.html" method="post"
 *  fields=[username(text), password(password), csrf_token(hidden)]`.
 * Field VALUES are never included (they may hold credentials/tokens).
 */
function describeLoginForm(form) {
  if (!form) return 'no login form';
  const fields = (form.fields || [])
    .map((f) => f.name + '(' + (f.type || 'text') + ')')
    .join(', ');
  return 'action="' + (form.action || '') + '" method="' + (form.method || 'post') + '" fields=[' + fields + ']';
}

/**
 * Detect an interactive CAPTCHA / verification-code challenge on a
 * login page. Returns a short reason string, or null when none is
 * found. Signals: an input named like captcha/verifycode/checkcode, an
 * <img> whose src mentions captcha, or visible "verification code" /
 * "captcha" text. A CAPTCHA means the panel cannot log in on its own —
 * the caller must surface this instead of retrying blindly.
 */
function detectCaptcha(html) {
  const source = String(html || '');
  const inputRe = /<input\b[^>]*\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let m;
  while ((m = inputRe.exec(source)) !== null) {
    const name = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (/captcha|verify\s*code|check\s*code|vcode|captchacode/i.test(name)) {
      return 'a verification-code field named "' + name + '" was found';
    }
  }
  const imgRe = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  while ((m = imgRe.exec(source)) !== null) {
    const src = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (/captcha/i.test(src)) return 'a CAPTCHA image was found (' + src.slice(0, 80) + ')';
  }
  const text = source
    .replace(/<script[\s\S]*?<\/script\s*>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  if (/verification\s+code|captcha/i.test(text)) return 'the page asks for a verification code / CAPTCHA';
  return null;
}

/**
 * Function names defined in a page's inline <script> blocks, for the
 * login diagnostic (e.g. hex_md5, doLogin, checkForm). Covers function
 * declarations (`function name(`), assignments (`name = function(`,
 * `var name = function(`) and arrow functions assigned to a name
 * (`const name = (...) =>`). Names only — never bodies or values.
 */
function extractScriptFunctionNames(html) {
  const names = new Set();
  const bodyRe = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
  let bodyMatch;
  while ((bodyMatch = bodyRe.exec(String(html || ''))) !== null) {
    const body = bodyMatch[1] || '';
    const patterns = [
      /function\s+([A-Za-z_$][\w$]*)\s*\(/g,
      /(?:var|let|const)?\s*([A-Za-z_$][\w$]*)\s*=\s*function\s*\(/g,
      /(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g
    ];
    for (const pattern of patterns) {
      let m;
      while ((m = pattern.exec(body)) !== null) names.add(m[1]);
    }
  }
  return [...names];
}

/**
 * Does this page just bounce the browser back to the login page?
 *
 * Live fact (user, 2026-12-08): every protected page on the live OLT
 * returns `window.top.location.href="login.html";` when the session is
 * NOT authenticated. Such a page is never a valid page — it is the
 * firmware saying "not logged in" — and must never be treated as a
 * successful login or a parseable ONU/MAC/frameset page.
 *
 * Strict on purpose: a real authenticated page can carry the same
 * string in a Logout handler, so the redirect only counts when the
 * page has NO frameset, NO Logout action and NO login form — i.e. the
 * page is essentially just the bounce script. Covers the common
 * spellings (window.top.location.href / top.location / location.href /
 * location.replace, single or double quotes, optional leading / or ./
 * and query string).
 */
function isLoginRedirectPage(html) {
  const source = String(html || '');
  const hasRedirect = /(?:window\.top|top|window|parent|self)?\.?location(?:\.href)?\s*=\s*["'](?:\.\/|\/)?login\.html(?:\?[^"']*)?["']/i.test(source)
    || /(?:window\.top|top|window|parent|self)?\.?location\.replace\(\s*["'](?:\.\/|\/)?login\.html(?:\?[^"']*)?["']\s*\)/i.test(source);
  if (!hasRedirect) return false;
  if (/<frameset[\s>]/i.test(source)) return false;
  if (/>Logout</.test(source)) return false;
  if (parseLoginForm(source)) return false;
  return true;
}

/**
 * Compact description of what a login page actually contains, for the
 * "structure not recognised" diagnostic: page title, any form found
 * (with its action + field names), <script> srcs, and inline-JS hints
 * (md5(, btoa(, challenge, sha256) that suggest client-side password
 * encoding. Never includes field values.
 */
/** Extract <script src> values from an HTML page, in document order. */
function extractScriptSrcs(html) {
  const srcs = [];
  const scriptRe = /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
  let sm;
  while ((sm = scriptRe.exec(String(html || ''))) !== null) {
    const src = (sm[1] ?? sm[2] ?? sm[3] ?? '').trim();
    if (src) srcs.push(src);
  }
  return srcs;
}

function describeLoginPage(html) {
  const source = String(html || '');
  const parts = [];
  const title = extractTitle(source);
  if (title) parts.push('page title: "' + title + '"');
  const form = parseLoginForm(source);
  if (form) {
    parts.push('login form: ' + describeLoginForm(form));
  } else {
    parts.push(/<form\b/i.test(source) ? 'a <form> exists but has no password field' : 'no <form> at all');
  }
  const scripts = extractScriptSrcs(source).slice(0, 5);
  if (scripts.length) parts.push('scripts: [' + scripts.join(', ') + ']');
  const jsHints = [];
  if (/md5\s*\(/i.test(source)) jsHints.push('md5(');
  if (/btoa\s*\(/i.test(source)) jsHints.push('btoa(');
  if (/challenge/i.test(source)) jsHints.push('challenge');
  if (/sha\s*256\s*\(|sha256/i.test(source)) jsHints.push('sha256');
  // Inline login-logic signals: how the page itself submits credentials
  // when there is no <form> (the live firmware logs in from its JS).
  if (/XMLHttpRequest/i.test(source)) jsHints.push('XMLHttpRequest');
  if (/\bfetch\s*\(/i.test(source)) jsHints.push('fetch(');
  if (/\.submit\s*\(/i.test(source)) jsHints.push('form.submit(');
  if (/window\.location/i.test(source)) jsHints.push('window.location');
  if (jsHints.length) parts.push('inline-JS hints: [' + jsHints.join(', ') + ']');
  const fnNames = extractScriptFunctionNames(source);
  if (fnNames.length) parts.push('script functions: [' + fnNames.slice(0, 12).join(', ') + ']');
  const captchaReason = detectCaptcha(source);
  parts.push(captchaReason ? 'CAPTCHA/verification: YES (' + captchaReason + ')' : 'CAPTCHA/verification: none detected');
  if (isLoginRedirectPage(source)) parts.push('login redirect: window.top.location.href="login.html" (not authenticated)');
  return parts.join('; ');
}

/** Balanced-brace substring starting at `start` (which must point at '{'). Null when unbalanced. Strings and escapes are skipped. */
function balancedBraces(text, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/** Field names from a jQuery data argument: object-literal keys, or query-string keys. Never values. */
function fieldsFromDataArg(arg) {
  const a = String(arg || '').trim();
  if (!a) return [];
  if (a.startsWith('{')) {
    const keys = [];
    const keyRe = /([A-Za-z_$][\w$]*)\s*:/g;
    let m;
    while ((m = keyRe.exec(a)) !== null) keys.push(m[1]);
    return [...new Set(keys)];
  }
  if (/^['"]/.test(a)) {
    const inner = a.replace(/^['"]|['"]$/g, '');
    return inner.split('&').map((p) => {
      try { return decodeURIComponent((p.split('=')[0] || '').trim()); } catch (_) { return (p.split('=')[0] || '').trim(); }
    }).filter(Boolean);
  }
  return [];
}

/** First password-hashing/encoding hint in a JS snippet, or null. Name only. */
function hashHintIn(snippet) {
  const m = String(snippet || '').match(/hex_md5\s*\(|md5\s*\(|sha\s*256\s*\(|sha256\s*\(|btoa\s*\(|encodeURIComponent\s*\(/i);
  if (!m) return null;
  return m[0].replace(/\s*\($/, '').toLowerCase();
}

/**
 * Extract jQuery AJAX calls from a JS file: $.ajax({...}) blocks and
 * $.post/$.get/$.getJSON(url, data, ...) shorthand calls. Returns
 * [{method, url, fields, hash}] — field NAMES only, never values, so a
 * diagnostic built from this can never leak a password or token.
 */
function extractAjaxCalls(js) {
  const calls = [];
  const text = String(js || '');
  const ajaxRe = /\$\s*\.\s*ajax\s*\(/g;
  let m;
  while ((m = ajaxRe.exec(text)) !== null) {
    const openAt = text.indexOf('{', m.index);
    if (openAt === -1) continue;
    const block = balancedBraces(text, openAt);
    if (!block) continue;
    const urlMatch = block.match(/\burl\s*:\s*(['"])([^'"]+)\1/);
    const typeMatch = block.match(/\btype\s*:\s*(['"])(GET|POST|PUT|DELETE)\1/i);
    const dataMatch = block.match(/\bdata\s*:\s*(\{[\s\S]*?\}|['"][^'"]*['"]|[A-Za-z_$][\w$]*)/);
    calls.push({
      method: (typeMatch ? typeMatch[2] : 'GET').toUpperCase(),
      url: urlMatch ? urlMatch[2] : '',
      fields: dataMatch ? fieldsFromDataArg(dataMatch[1]) : [],
      // The password is usually hashed BEFORE the $.ajax call (in the
      // same function, e.g. `var pass = hex_md5(...)`), so look back
      // up to 1000 chars for the hash hint as well as inside the block.
      hash: hashHintIn(block) || hashHintIn(text.slice(Math.max(0, m.index - 1000), m.index))
    });
  }
  const shortRe = /\$\s*\.\s*(post|get|getJSON)\s*\(\s*(['"])([^'"]+)\2\s*(?:,\s*(\{[\s\S]*?\}|['"][^'"]*['"]|[A-Za-z_$][\w$]*))?/g;
  while ((m = shortRe.exec(text)) !== null) {
    calls.push({
      method: m[1] === 'post' ? 'POST' : 'GET',
      url: m[3],
      fields: m[4] ? fieldsFromDataArg(m[4]) : [],
      hash: hashHintIn(text.slice(m.index, m.index + 600))
    });
  }
  return calls;
}

/**
 * Describe the login AJAX call in a JS file for the diagnostic: the
 * call whose URL or field names mention login/auth/user/pass wins;
 * every other call's method + URL is listed too — those are the data
 * endpoints (ONU list, OPM, MAC table) the next fix needs. Field
 * names only, never values.
 */
function describeLoginAjax(js) {
  const calls = extractAjaxCalls(js).filter((c) => c.url);
  if (!calls.length) return 'no $.ajax/$.post call found';
  let login = null;
  let best = 0;
  for (const call of calls) {
    let score = 0;
    if (/login/i.test(call.url)) score += 2;
    if (call.fields.some((f) => /pass/i.test(f))) score += 2;
    if (call.fields.some((f) => /user|account/i.test(f))) score += 1;
    if (score > best) { best = score; login = call; }
  }
  const parts = [];
  if (login && best > 0) {
    parts.push('login AJAX: ' + login.method + ' ' + login.url + ' fields=[' + login.fields.join(', ') + ']' + (login.hash ? ' hash=' + login.hash : ' hash=none'));
  } else {
    parts.push('no login $.ajax/$.post call found');
  }
  const others = calls.filter((c) => c !== login).slice(0, 6).map((c) => c.method + ' ' + c.url);
  if (others.length) parts.push('other AJAX: [' + others.join(', ') + ']');
  return parts.join('; ');
}

/**
 * Sanitize a login-page / login-JS snippet for the diagnostic: mask
 * every HTML `value="..."` attribute and every JS string value held
 * under a credential-like key (password, token, secret, auth, api key,
 * session) — the names and structure stay readable, the values never
 * leak. Whitespace is collapsed and the result is capped at maxChars.
 * Field names, URLs, method names and function names are never masked.
 */
function sanitizeSnippet(text, maxChars = 1200) {
  let s = String(text || '');
  s = s.replace(/(\bvalue\s*=\s*)(?:"[^"]*"|'[^']*')/gi, '$1"[hidden]"');
  s = s.replace(/((?:["']?)(?:password|passwd|pwd|token|secret|auth|api[_-]?key|session)(?:["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|`[^`]*`)/gi, '$1"[hidden]"');
  s = s.replace(/\s+/g, ' ').trim();
  return s.slice(0, Math.max(0, Number(maxChars) || 1200));
}

/**
 * The actual sanitized login evidence from a login page's HTML: the
 * first <form> block when one exists (action + field names + hidden
 * fields, values masked), else the first inline <script> block that
 * mentions login/fetch/XMLHttpRequest/submit/md5. Returns '' when the
 * page holds neither. Prefixed with `form: ` or `script: `.
 */
function extractLoginSnippet(html, maxChars = 1200) {
  const source = String(html || '');
  const formMatch = source.match(/<form\b[^>]*>[\s\S]*?<\/form\s*>/i);
  if (formMatch) return 'form: ' + sanitizeSnippet(formMatch[0], maxChars);
  const bodyRe = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = bodyRe.exec(source)) !== null) {
    const body = m[1] || '';
    if (/login|fetch\s*\(|XMLHttpRequest|\.submit\s*\(|md5|btoa/i.test(body)) {
      return 'script: ' + sanitizeSnippet(body, maxChars);
    }
  }
  return '';
}

/**
 * The actual sanitized login evidence from a fetched login JS file
 * (e.g. /js/mainPage.js): a window around the first "login" mention
 * (300 chars before it, the rest after), values masked. Returns ''
 * when the file never mentions login.
 */
function extractLoginJsSnippet(js, maxChars = 1200) {
  const text = String(js || '');
  const idx = text.search(/login/i);
  if (idx === -1) return '';
  const start = Math.max(0, idx - 300);
  return 'script: ' + sanitizeSnippet(text.slice(start, start + maxChars), maxChars);
}

/**
 * Best-effort diagnostic for a form-less login page: fetch the login
 * page's own app scripts (the live V-SOL firmware logs in from
 * /js/mainPage.js via jQuery $.ajax, not from a <form>) and describe
 * the login AJAX call + the other data endpoints they contain.
 * Vendor libraries (jquery, i18n) are skipped — they never hold the
 * login call. At most 3 scripts, fetched in parallel, each body
 * truncated to 200KB before parsing. The first script that holds a
 * login AJAX call also contributes its actual sanitized login <script>
 * snippet (up to 600 chars, values masked) so the diagnostic names
 * the live login flow with zero guesswork. Never throws: a failed
 * fetch is reported per file, and a page with no app scripts yields ''.
 */
async function fetchLoginJsDiag({ scheme = 'https', host, port, timeoutMs = 5000, rejectUnauthorized = true, cookie = '' } = {}, pageBody, loginPath) {
  try {
    const srcs = extractScriptSrcs(pageBody)
      .filter((s) => /\.js(\?[^ ]*)?$/i.test(s) && !/jquery|i18n/i.test(s))
      .slice(0, 3);
    if (!srcs.length) return '';
    const target = String(host || '').trim();
    if (!target) return '';
    const results = await Promise.allSettled(srcs.map((src) =>
      fetchWebuiPage({ scheme, host: target, port, path: resolveRedirectLocation(src, loginPath), cookie, timeoutMs, rejectUnauthorized })
    ));
    const parts = [];
    let jsSnippet = '';
    for (let i = 0; i < srcs.length; i++) {
      const src = srcs[i];
      const result = results[i];
      if (result.status !== 'fulfilled' || result.value.status !== 200) {
        parts.push('login JS (' + src + '): ' + (result.status === 'fulfilled' ? 'fetch failed (HTTP ' + result.value.status + ')' : 'fetch failed'));
        continue;
      }
      const js = String(result.value.body || '').slice(0, 200000);
      const ajaxDesc = describeLoginAjax(js);
      parts.push('login JS (' + src + '): ' + ajaxDesc);
      // One actual snippet only — from the first script that holds
      // the login call (normally /js/mainPage.js). 600 chars: the
      // login $.ajax block fits, and the diagnostic stays inside
      // Test Connection's error cap.
      if (!jsSnippet && ajaxDesc.startsWith('login AJAX:')) {
        const snippet = extractLoginJsSnippet(js, 600);
        if (snippet) jsSnippet = 'login script snippet (' + src + '): ' + snippet;
      }
    }
    if (jsSnippet) parts.push(jsSnippet);
    return parts.join('; ');
  } catch (_) {
    return '';
  }
}

function resolveFormAction(action, loginPath) {
  if (!action) return loginPath;
  if (/^https?:\/\//i.test(action)) {
    try {
      const parsed = new URL(action);
      return parsed.pathname + (parsed.search || '');
    } catch (_) {
      return loginPath;
    }
  }
  if (action.startsWith('/')) return action;
  const base = String(loginPath || '/').split('/').slice(0, -1).join('/') || '';
  return (base ? base + '/' : '/') + action;
}

/**
 * Resolve a redirect `Location` against the requesting URL's directory,
 * mirroring resolveFormAction. An absolute URL keeps its own path; an
 * absolute path is used as-is; a RELATIVE location (e.g. `main.html`
 * after a POST to `/action/main.html`) resolves against the requesting
 * path's directory (`/action/main.html`), NOT against the site root —
 * passing it verbatim to buildUrl would prefix `/` and lose the
 * `/action/` base, yielding the wrong `/main.html`.
 */
function resolveRedirectLocation(location, requestPath) {
  if (!location) return null;
  if (/^https?:\/\//i.test(location)) {
    try {
      const parsed = new URL(location);
      return parsed.pathname + (parsed.search || '');
    } catch (_) {
      return requestPath;
    }
  }
  if (String(location).startsWith('/')) return String(location);
  const base = String(requestPath || '/').split('/').slice(0, -1).join('/') || '';
  return (base ? base + '/' : '/') + String(location);
}

/**
 * Login pages, tried in order. Single source of truth — the VSOL adapter
 * (services/olt/vsolWebui.js) imports this list instead of keeping its
 * own copy, so adding a path here fixes every caller.
 *
 * /action/login.html FIRST: the user corrected the login URL on
 * 2026-12-08 — they actually log in at /action/login.html on the live
 * OLT (V-SOL V1601E04-DP, firmware V1.0.2R). /login.html and / are kept
 * as candidates: /login.html serves a form-less page on this firmware
 * (no <form>, login from /js/mainPage.js), and /action/main.html is
 * the management UI once logged in on some builds. Then the other
 * /action/ candidates, then the legacy root paths.
 *
 * ORDER IS LOAD-BEARING: a path that yields a login form but rejects the
 * credentials aborts the loop (authOk:false), so the confirmed page must
 * come before any path that could serve a stale/different form.
 */
const DEFAULT_LOGIN_PATHS = Object.freeze([
  '/action/login.html',
  '/login.html',
  '/', '/action/main.html',
  '/action/index.html',
  '/login',
  '/index.html'
]);

function loginError(message, { authOk = null } = {}) {
  const error = new Error(message);
  error.authOk = authOk;
  return error;
}

/**
 * Authenticate against the OLT Web UI.
 *
 * Tries each login path in order (default: DEFAULT_LOGIN_PATHS —
 * /login.html and / first, then /action/main.html and the other
 * /action/ candidates, then the legacy root paths). For each page that returns HTTP 200 with a
 * usable login form, submits the configured username/password with all
 * hidden fields carried as-is, to that form's exact action, with the
 * cookies received from the login-page GET. Success = the post-login page no longer
 * shows a password field AND is not a bounce back to login.html. A session cookie is NOT required: many VSOL
 * EPON firmwares run IP-bound sessions (or URL/frame tokens) and never
 * issue a Set-Cookie header — the authenticated frameset/dashboard HTML
 * is the success signal, and subsequent requests simply go without a
 * Cookie header. A login path that already returns the authenticated
 * frameset/dashboard (IP-bound session still alive from an earlier
 * login) is also a success, without a POST. A page that only returns
 * `window.top.location.href="login.html";` is "Not authenticated /
 * login rejected", never a success. Returns {cookie, loginUrl,
 * loginPath, cookieIssued, alreadyLoggedIn}. Throws a diagnostic error
 * (HTTP status + path tried) when the login page structure is not
 * recognised, or when the login page is returned again (credentials
 * rejected, error.authOk === false).
 */
async function loginWebui({ scheme = 'https', host, port, username = '', password = '', timeoutMs = 5000, rejectUnauthorized = true, loginPaths = DEFAULT_LOGIN_PATHS } = {}) {
  const target = String(host || '').trim();
  if (!target) throw loginError('Web UI host is required.');
  if (!username) throw loginError('Web UI username is required for protocol ' + (scheme === 'http' ? 'web-http' : 'web-https') + ' (management username).');
  if (!password) throw loginError('Web UI password is required for protocol ' + (scheme === 'http' ? 'web-http' : 'web-https') + ' (management password).');
  const paths = Array.isArray(loginPaths) && loginPaths.length ? loginPaths : DEFAULT_LOGIN_PATHS;
  const attempts = [];
  let jsDiagDone = false;
  let pageSnippetDone = false;
  for (const loginPath of paths) {
    let page;
    try {
      page = await fetchWebuiPage({ scheme, host: target, port, path: loginPath, timeoutMs, rejectUnauthorized });
    } catch (error) {
      attempts.push(loginPath + ' (request failed: ' + error.message + ')');
      continue;
    }
    // HTTP Basic Auth fallback: if the login page challenges with
    // 401/WWW-Authenticate, retry the same GET once with
    // `Authorization: Basic <base64(username:password)>`. Only the
    // challenge scheme name is ever recorded — never the credential.
    if (page.status === 401 && page.headers && page.headers['www-authenticate']) {
      const schemeName = String(page.headers['www-authenticate']).trim().split(/\s+/)[0].replace(/[^A-Za-z]/g, '') || 'Basic';
      let basicPage = null;
      try {
        basicPage = await requestWebui({
          scheme, host: target, port, path: loginPath, method: 'GET',
          headers: { Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64') },
          timeoutMs, rejectUnauthorized
        });
      } catch (_) {
        basicPage = null;
      }
      if (basicPage && basicPage.status === 200) {
        page = { ...basicPage, cookie: cookiesFromHeaders(basicPage.headers, page.cookie || '') };
      } else {
        attempts.push(loginPath + ' (HTTP 401, WWW-Authenticate: ' + schemeName + ' — HTTP Basic Auth tried and rejected)');
        continue;
      }
    }
    if (page.status !== 200) {
      attempts.push(loginPath + ' (HTTP ' + page.status + ')');
      continue;
    }
    const captchaReason = detectCaptcha(page.body);
    if (captchaReason) {
      throw loginError(
        'CAPTCHA is enabled on the OLT Web UI login page at ' + loginPath + ' (' + captchaReason + '). ' +
        'The panel cannot log in automatically while a verification code is required — disable the CAPTCHA / verification code on the OLT Web UI, then run Test Connection again.'
      );
    }

    const form = parseLoginForm(page.body);
    if (!form) {
      // A page that only bounces back to login.html is NOT an
      // authenticated page — even if it carries a frameset shell:
      // check the redirect BEFORE the authenticated-page check.
      if (isLoginRedirectPage(page.body)) {
        attempts.push(loginPath + ' (HTTP 200, login redirect — the OLT returned window.top.location.href="login.html"; not a login form, the session is not authenticated)');
        continue;
      }
      if (isAuthenticatedPage(page.body)) {
        // No login form because the session is already authenticated
        // (e.g. an IP-bound VSOL session still alive from an earlier
        // login in this poll run): the OLT serves the frameset /
        // dashboard instead of the form. No POST is needed.
        return {
          cookie: page.cookie || '',
          loginUrl: buildUrl({ scheme, host: target, port, path: loginPath }),
          loginPath,
          cookieIssued: Boolean(page.cookie || ''),
          alreadyLoggedIn: true
        };
      }
      // No <form> at all: this firmware logs in from its own JS
      // (live V-SOL: /js/mainPage.js, jQuery $.ajax). Fetch those
      // scripts once — best effort, in parallel — and surface the
      // login AJAX call + data endpoints in the diagnostic, so the
      // next Test Connection names the live login flow. The diagnostic
      // is attached to the first no-form page that actually carries
      // app scripts (a page with no scripts leaves the flag clear, so
      // a later candidate with scripts still triggers one fetch);
      // it is never repeated on the other attempts. The first no-form
      // attempt also carries the actual sanitized login <script>
      // snippet from this page (values masked, 600 chars) — normally
      // /action/login.html, the page the user logs in at.
      let pageJsDiag = '';
      if (!jsDiagDone) {
        pageJsDiag = await fetchLoginJsDiag({ scheme, host: target, port, timeoutMs, rejectUnauthorized, cookie: page.cookie || '' }, page.body, loginPath);
        if (pageJsDiag) jsDiagDone = true;
      }
      let pageSnippet = '';
      if (!pageSnippetDone) {
        pageSnippet = extractLoginSnippet(page.body, 600);
        if (pageSnippet) pageSnippetDone = true;
      }
      attempts.push(loginPath + ' (HTTP 200, no login form with a password field found; ' + describeLoginPage(page.body) + (pageJsDiag ? '; ' + pageJsDiag : '') + (pageSnippet ? '; login page snippet: ' + pageSnippet : '') + ')');
      continue;
    }
    const detected = detectLoginFields(form);
    if (!detected) {
      attempts.push(loginPath + ' (HTTP 200, login form found but username/password fields could not be detected; ' + describeLoginForm(form) + ')');
      continue;
    }
    const submitPath = resolveFormAction(form.action, loginPath);
    const params = new URLSearchParams();
    for (const field of form.fields) {
      if (field.type === 'submit') continue;
      if (field.name === detected.usernameField) params.set(field.name, username);
      else if (field.name === detected.passwordField) params.set(field.name, password);
      else params.set(field.name, field.value);
    }
    const submitUrl = buildUrl({ scheme, host: target, port, path: submitPath });
    let submitted;
    try {
      submitted = await requestWebui({
        scheme, host: target, port, path: submitPath,
        method: form.method === 'get' ? 'GET' : 'POST',
        body: form.method === 'get' ? null : params.toString(),
        cookie: page.cookie || '',
        timeoutMs, rejectUnauthorized
      });
    } catch (error) {
      throw loginError('Web UI login POST to ' + submitUrl + ' failed: ' + error.message);
    }
    let cookie = cookiesFromHeaders(submitted.headers, page.cookie || '');
    let afterLogin = submitted;
    const location = submitted.headers && submitted.headers.location;
    if ([301, 302, 303, 307, 308].includes(submitted.status) && location) {
      const redirectPath = resolveRedirectLocation(location, submitPath);
      try {
        afterLogin = await fetchWebuiPage({ scheme, host: target, port, path: redirectPath, cookie, timeoutMs, rejectUnauthorized });
        cookie = cookiesFromHeaders(afterLogin.headers, cookie);
      } catch (error) {
        throw loginError('Web UI login succeeded at ' + submitUrl + ' but the post-login page ' + redirectPath + ' could not be fetched: ' + error.message);
      }
    }

    const loginFormStillThere = parseLoginForm(afterLogin.body);
    if (loginFormStillThere) {
      // The server returned the login form again: the credentials were
      // not accepted — whether or not a cookie was issued. Name the
      // returned form exactly (action + field names) so the live login
      // flow can be read off the diagnostic. The login page's own form,
      // fields, CAPTCHA status and script functions are named too, and
      // the actual sanitized <form> snippet from the login page is
      // attached (values masked, up to 1200 chars) — zero guesswork
      // about what the page expects.
      const returnedForm = describeLoginForm(loginFormStillThere);
      const loginPageDiag = ' Login page served: ' + describeLoginPage(page.body) + '.';
      const loginPageSnippet = extractLoginSnippet(page.body, 1200);
      const snippetSuffix = loginPageSnippet ? ' Login page snippet: ' + loginPageSnippet + '.' : '';
      if (cookie) {
        throw loginError(
          'Web UI login at ' + submitUrl + ' (HTTP ' + submitted.status + ' at ' + submitPath + ') issued a cookie but the page still shows a login form (' + returnedForm + ') — the credentials were not accepted. ' +
          'Check the management username/password stored for this OLT.' + loginPageDiag + snippetSuffix,
          { authOk: false }
        );
      }
      throw loginError(
        'Web UI login rejected the credentials at ' + submitUrl + ' (HTTP ' + submitted.status + ' at ' + submitPath + '): the page returned the login form again (' + returnedForm + ') and no session cookie was issued. ' +
        'Check the management username/password stored for this OLT.' + loginPageDiag + snippetSuffix,
        { authOk: false }
      );
    }
    if (isLoginRedirectPage(afterLogin.body)) {
      // The OLT answered the login request with a bounce back to
      // login.html: the login did NOT establish a session. This is
      // "Not authenticated / login rejected", never a success — a page
      // that only says "go to login.html" has no frameset, no Logout
      // action and no usable content. The login page's own form,
      // fields, CAPTCHA status and script functions are named so the
      // live login flow can be read off the diagnostic, plus the
      // actual sanitized <form> snippet from the login page.
      const loginPageSnippet = extractLoginSnippet(page.body, 1200);
      const snippetSuffix = loginPageSnippet ? ' Login page snippet: ' + loginPageSnippet + '.' : '';
      throw loginError(
        'Web UI login rejected at ' + submitUrl + ' (HTTP ' + submitted.status + ' at ' + submitPath + '): the OLT returned window.top.location.href="login.html" after the login request — Not authenticated / login rejected. ' +
        'The login did not establish a session; check the management username/password stored for this OLT. ' +
        'Login page served: ' + describeLoginPage(page.body) + '.' + snippetSuffix,
        { authOk: false }
      );
    }
    // No password form in the post-login page: the login SUCCEEDED.
    // A session cookie is NOT required — many VSOL EPON firmwares run
    // IP-bound sessions (or URL/frame tokens) and never issue a
    // Set-Cookie header; the authenticated frameset/dashboard HTML is
    // the success signal. Subsequent requests simply go without a
    // Cookie header (requestWebui only sends one when a cookie exists).
    return { cookie, loginUrl: submitUrl, loginPath: submitPath, cookieIssued: Boolean(cookie), alreadyLoggedIn: false };
  }
  throw loginError(
    'Web UI login page structure not recognised (tried: ' + attempts.join('; ') + '). ' +
    'The VSOL Web UI login page for this firmware is not confirmed — check the login URL / page on the live OLT and update the login paths.'
  );
}

module.exports = {
  DEFAULT_LOGIN_PATHS,
  boundedTimeout,
  buildUrl,
  requestWebui,
  fetchWebuiPage,
  parseLoginForm,
  detectLoginFields,
  describeLoginForm,
  describeLoginPage,
  extractScriptSrcs,
  extractAjaxCalls,
  describeLoginAjax,
  fetchLoginJsDiag,
  sanitizeSnippet,
  extractLoginSnippet,
  extractLoginJsSnippet,
  detectCaptcha,
  extractScriptFunctionNames,
  isLoginRedirectPage,
  extractTitle,
  isAuthenticatedPage,
  resolveRedirectLocation,
  loginWebui
};
