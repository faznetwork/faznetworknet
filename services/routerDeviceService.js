'use strict';

const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');

const endpointPolicy = require('./routerEndpointPolicy');
const DEFAULT_TIMEOUT_MS = 30000;

function inputError(message) {
  return Object.assign(new Error(message), { statusCode: 400, errorCode: 'VALIDATION_ERROR', routerStatus: 'validation_error' });
}

function normalizeHost(value) {
  const host = String(value || '').trim();
  if (!host || host.length > 253 || /[\s/@?#]/.test(host) || host.includes('://')) {
    throw inputError('Enter an IPv4 address or hostname without a URL or port.');
  }
  const ipv4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host);
  if (ipv4 && host.split('.').some(part => Number(part) > 255)) throw inputError('Invalid IPv4 address.');
  const hostname = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*\.?$/;
  if (!ipv4 && !hostname.test(host)) throw inputError('Host must be a valid IPv4 address or DNS hostname.');
  return host;
}

function validateConfig(input) {
  const host = normalizeHost(input.host);
  const username = String(input.username || '').trim();
  const password = String(input.password ?? '');
  const port = Number(input.api_port ?? input.port);
  const timeout = Number(input.timeout ?? DEFAULT_TIMEOUT_MS);
  if (!String(input.router_name || '').trim()) throw inputError('Router name is required.');
  if (!username || username.length > 160) throw inputError('RouterOS username is required.');
  if (!password || password.length > 1024) throw inputError('RouterOS password is required and must be at most 1024 characters.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw inputError('Port must be an integer between 1 and 65535.');
  if (!Number.isInteger(timeout) || timeout < 500 || timeout > DEFAULT_TIMEOUT_MS) throw inputError('Timeout must be between 500 and 30000 ms.');
  const api_type = String(input.api_type || '').trim().toLowerCase();
  if (api_type && !['native_api', 'rest_api'].includes(api_type)) throw inputError('API type must be native_api or rest_api.');
  return { host, username, password, port, timeout, api_type, use_ssl: endpointPolicy.transport(input.use_ssl,port) };
}

function classifyError(error) {
  const code = String(error?.code || '').toUpperCase();
  const message = String(error?.message || error || 'Connection failed.');
  if (/AUTH|LOGIN|WRONG USER|INVALID USER|BAD CREDENTIAL|NOT ENOUGH PERMISSIONS|POLICY/i.test(message) || /^(EAUTH|ELOGIN)$/.test(code)) {
    return { status: 'auth_failed', code: 'INVALID_CREDENTIALS', message: 'RouterOS rejected the credentials or the account lacks the required api/read policy.' };
  }
  if (/ETIMEDOUT|TIMEOUT|ABORT_ERR/.test(code) || error?.name === 'AbortError' || /timed? ?out|timeout|operation was aborted|aborted/i.test(message)) {
    return { status: 'offline', code: 'TIMEOUT', message: 'Router did not respond within 30 seconds. Check forwarding, routing and firewall rules.' };
  }
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE/.test(code) || /connection refused|socket hang up|host not found/i.test(message)) {
    return { status: 'offline', code: 'PORT_UNREACHABLE', message: 'Port is unreachable. Check the forwarded port, NAT and firewall rules.' };
  }
  return { status: 'offline', code: 'PORT_UNREACHABLE', message: 'No RouterOS REST or Native API service was detected on this host and port.' };
}

function encodeLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  if (length < 0x4000) return Buffer.from([(length >> 8) | 0x80, length & 0xff]);
  if (length < 0x200000) return Buffer.from([(length >> 16) | 0xc0, (length >> 8) & 0xff, length & 0xff]);
  if (length < 0x10000000) return Buffer.from([(length >> 24) | 0xe0, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff]);
  return Buffer.from([0xf0, (length >> 24) & 0xff, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff]);
}

function decodeLength(buffer, offset) {
  if (offset >= buffer.length) return null;
  const a = buffer[offset];
  if ((a & 0x80) === 0) return { length: a, bytes: 1 };
  if ((a & 0xc0) === 0x80) {
    if (offset + 2 > buffer.length) return null;
    return { length: ((a & 0x3f) << 8) | buffer[offset + 1], bytes: 2 };
  }
  if ((a & 0xe0) === 0xc0) {
    if (offset + 3 > buffer.length) return null;
    return { length: ((a & 0x1f) << 16) | (buffer[offset + 1] << 8) | buffer[offset + 2], bytes: 3 };
  }
  if ((a & 0xf0) === 0xe0) {
    if (offset + 4 > buffer.length) return null;
    return { length: ((a & 0x0f) << 24) | (buffer[offset + 1] << 16) | (buffer[offset + 2] << 8) | buffer[offset + 3], bytes: 4 };
  }
  if (offset + 5 > buffer.length) return null;
  return { length: buffer.readUInt32BE(offset + 1), bytes: 5 };
}

function encodeSentence(words) {
  const chunks = [];
  for (const word of words) {
    const bytes = Buffer.from(String(word), 'utf8');
    chunks.push(encodeLength(bytes.length), bytes);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

function decodeSentences(buffer) {
  const sentences = [];
  let offset = 0;
  let words = [];
  // Start of the sentence currently being decoded. A sentence can arrive
  // split across TCP chunks (Linux loopback splits small writes); if the
  // buffer runs out mid-sentence the already-decoded words must NOT be
  // dropped — rewind to the sentence start so the whole partial sentence is
  // kept in `remaining` and re-decoded when the rest arrives.
  let sentenceStart = 0;
  while (offset < buffer.length) {
    const decoded = decodeLength(buffer, offset);
    if (!decoded) {
      offset = sentenceStart;
      break;
    }
    offset += decoded.bytes;
    if (decoded.length === 0) {
      sentences.push(words);
      words = [];
      sentenceStart = offset;
      continue;
    }
    if (offset + decoded.length > buffer.length) {
      offset = sentenceStart;
      break;
    }
    words.push(buffer.toString('utf8', offset, offset + decoded.length));
    offset += decoded.length;
  }
  if (words.length > 0) offset = sentenceStart;
  return { sentences, remaining: buffer.subarray(offset) };
}

function decodeRawSentences(buffer) {
  const sentences = [];
  let offset = 0;
  let words = [];
  let sentenceStart = 0;
  while (offset < buffer.length) {
    const decoded = decodeLength(buffer, offset);
    if (!decoded) {
      offset = sentenceStart;
      break;
    }
    offset += decoded.bytes;
    if (decoded.length === 0) {
      if (words.length > 0) sentences.push(words);
      words = [];
      sentenceStart = offset;
      continue;
    }
    if (offset + decoded.length > buffer.length) {
      offset = sentenceStart;
      break;
    }
    words.push(Buffer.from(buffer.subarray(offset, offset + decoded.length)));
    offset += decoded.length;
  }
  if (words.length > 0) offset = sentenceStart;
  return { sentences, remaining: buffer.subarray(offset) };
}

const DATA_WORD_PREFIX = Buffer.from('=data=');
const DEFAULT_FILE_CHUNK_SIZE = 32768;
const DEFAULT_MAX_BACKUP_BYTES = 10 * 1024 * 1024;

function resolveRouterPassword(router) {
  if (router && typeof router.password === 'string' && router.password.length > 0) {
    return router.password;
  }
  if (router && router.password_encrypted) {
    const deviceCredentials = require('./deviceCredentials');
    return deviceCredentials.decrypt(router.password_encrypted);
  }
  return '';
}

async function openRawRouterApiSession(router, { timeoutMs = 45000 } = {}) {
  const originalHost = String(router?.host || '').trim();
  const host = await endpointPolicy.dialHost(originalHost);
  const port = Number(router?.api_port ?? router?.port);
  const username = String(router?.username || '').trim();
  const password = resolveRouterPassword(router);
  const useSsl = endpointPolicy.transport(router?.use_ssl,port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !username) {
    return Promise.reject(Object.assign(new Error('Valid router host, API port, and username are required.'), { statusCode: 400, code: 'INVALID_ROUTER_CONFIG' }));
  }

  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let closed = false;
    let connected = false;
    let pending = null;

    const sock = useSsl
      ? tls.connect({ host, port, rejectUnauthorized: process.env.MIKROTIK_TLS_ALLOW_SELF_SIGNED !== "true", servername: net.isIP(originalHost) ? undefined : originalHost })
      : net.createConnection({ host, port });

    const connectTimer = setTimeout(() => {
      if (!connected) {
        const err = Object.assign(new Error('RouterOS raw API connection timed out.'), { code: 'ETIMEDOUT', statusCode: 504 });
        cleanup(err);
      }
    }, Math.min(Math.max(Number(timeoutMs) || 45000, 3000), 60000));

    function cleanup(err) {
      if (closed) return;
      closed = true;
      clearTimeout(connectTimer);
      if (pending) {
        const p = pending;
        pending = null;
        clearTimeout(p.timer);
        if (err) p.reject(err);
      }
      if (!sock.destroyed) sock.destroy();
      if (!connected && err) reject(err);
    }

    function send(words, cmdTimeoutMs = timeoutMs) {
      if (closed || sock.destroyed) {
        return Promise.reject(Object.assign(new Error('RouterOS raw API socket is closed.'), { code: 'ECONNRESET' }));
      }
      if (pending) {
        return Promise.reject(Object.assign(new Error('RouterOS raw API session only supports one in-flight command at a time.'), { code: 'EBUSY' }));
      }
      return new Promise((res, rej) => {
        const rows = [];
        const timer = setTimeout(() => {
          if (pending && pending.reject === rej) {
            pending = null;
            rej(Object.assign(new Error('RouterOS command timed out.'), { code: 'ETIMEDOUT', statusCode: 504 }));
          }
        }, Math.min(Math.max(Number(cmdTimeoutMs) || 30000, 2000), 120000));
        pending = { rows, resolve: res, reject: rej, timer };
        sock.write(encodeSentence(words));
      });
    }

    sock.on('error', (err) => cleanup(err));
    sock.on('close', () => {
      if (!closed) cleanup(Object.assign(new Error('RouterOS raw API socket closed unexpectedly.'), { code: 'ECONNRESET' }));
    });
    sock.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const decoded = decodeRawSentences(buffer);
      buffer = decoded.remaining;
      for (const words of decoded.sentences) {
        const type = words[0] ? words[0].toString('utf8') : '';
        if (!pending) continue;
        if (type === '!re') {
          pending.rows.push(words);
        } else if (type === '!done') {
          const p = pending;
          pending = null;
          clearTimeout(p.timer);
          p.resolve({ rows: p.rows, done: words });
        } else if (type === '!trap' || type === '!fatal') {
          const p = pending;
          pending = null;
          clearTimeout(p.timer);
          const msgWord = words.find((w) => w.subarray(0, 9).equals(Buffer.from('=message=')));
          const message = msgWord ? msgWord.subarray(9).toString('utf8') : words.map((w) => w.toString('utf8')).join(' ');
          const err = Object.assign(new Error(message || 'RouterOS API error'), {
            code: /no such command|bad command name/i.test(message) ? 'FILE_READ_UNSUPPORTED' : (type === '!fatal' ? 'EFATAL' : 'EAPI'),
            routerMessage: message
          });
          p.reject(err);
        }
      }
    });

    sock.once(useSsl ? 'secureConnect' : 'connect', async () => {
      clearTimeout(connectTimer);
      try {
        await send(['/login', '=name=' + username, '=password=' + password], Math.min(timeoutMs, 15000));
        connected = true;
        resolve({
          send,
          close: () => {
            closed = true;
            if (pending) {
              clearTimeout(pending.timer);
              pending = null;
            }
            if (!sock.destroyed) sock.destroy();
          }
        });
      } catch (err) {
        cleanup(err);
      }
    });
  });
}

async function readRouterFileBuffer(router, filename, {
  chunkSize = DEFAULT_FILE_CHUNK_SIZE,
  maxBytes = DEFAULT_MAX_BACKUP_BYTES,
  timeoutMs = 60000,
  session = null
} = {}) {
  const safeName = String(filename || '').trim();
  if (!safeName) throw Object.assign(new Error('Router filename is required.'), { statusCode: 400 });
  const safeChunk = Math.max(1024, Math.min(65536, Number(chunkSize) || DEFAULT_FILE_CHUNK_SIZE));
  const safeMax = Math.max(1024, Number(maxBytes) || DEFAULT_MAX_BACKUP_BYTES);
  const ownedSession = !session;
  const api = session || await openRawRouterApiSession(router, { timeoutMs });

  try {
    const chunks = [];
    let offset = 0;
    const maxLoops = Math.ceil(safeMax / safeChunk) + 8;
    for (let i = 0; i < maxLoops; i++) {
      const result = await api.send([
        '/file/read',
        '=file=' + safeName,
        '=offset=' + offset,
        '=chunk-size=' + safeChunk
      ], Math.min(timeoutMs, 30000));
      const firstRow = result.rows?.[0] || [];
      const dataWord = firstRow.find((w) => w.length >= DATA_WORD_PREFIX.length && w.subarray(0, DATA_WORD_PREFIX.length).equals(DATA_WORD_PREFIX));
      if (!dataWord || dataWord.length <= DATA_WORD_PREFIX.length) break;
      const payload = dataWord.subarray(DATA_WORD_PREFIX.length);
      if (offset + payload.length > safeMax) {
        throw Object.assign(
          new Error(`Router file "${safeName}" exceeds the maximum allowed backup size (${Math.round(safeMax / (1024 * 1024))} MB).`),
          { statusCode: 413, code: 'FILE_TOO_LARGE' }
        );
      }
      chunks.push(payload);
      offset += payload.length;
      if (payload.length < safeChunk) break;
    }
    const buffer = Buffer.concat(chunks);
    return { buffer, totalBytes: buffer.length, chunks: chunks.length };
  } finally {
    if (ownedSession) api.close();
  }
}

function sentenceObject(words) {
  const type = words[0] || '';
  const values = {};
  for (const word of words.slice(1)) {
    if (word.startsWith('=')) {
      const split = word.indexOf('=', 1);
      if (split > 1) values[word.slice(1, split)] = word.slice(split + 1);
    }
  }
  return { type, values };
}

function nativeRequest(config, secure) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let socket;
    let buffer = Buffer.alloc(0);
    let settled = false;
    let phase = 'login';
    let loginComplete = false;
    const results = {};
    const commands = [
      ['/system/identity/print', 'identity'],
      ['/system/resource/print', 'resource']
    ];
    let commandIndex = 0;
    const timer = setTimeout(() => finish(Object.assign(new Error('RouterOS request timed out'), { code: 'ETIMEDOUT' })), config.timeout);
    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket && !socket.destroyed) socket.destroy();
      error ? reject(error) : resolve({ ...value, latency_ms: Date.now() - started, api_type: 'native_api' });
    }
    function send(words) {
      if (socket && !socket.destroyed) socket.write(encodeSentence(words));
    }
    function sendNextCommand() {
      if (commandIndex >= commands.length) {
        const identity = results.identity?.[0] || {};
        const resource = results.resource?.[0] || {};
        return finish(null, formatResource(identity, resource));
      }
      phase = commands[commandIndex][1];
      send([commands[commandIndex][0]]);
    }
    function onData(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const decoded = decodeSentences(buffer);
      buffer = decoded.remaining;
      for (const words of decoded.sentences) {
        const sentence = sentenceObject(words);
        if (sentence.type === '!fatal') return finish(Object.assign(new Error(sentence.values.message || 'RouterOS API fatal error'), { code: 'PORT_UNREACHABLE' }));
        if (sentence.type === '!trap') {
          const msg = sentence.values.message || 'RouterOS API rejected the request.';
          const auth = !loginComplete || /not enough permissions|policy|login|password|user/i.test(msg);
          return finish(Object.assign(new Error(msg), { code: auth ? 'EAUTH' : 'EAPI' }));
        }
        if (phase === 'login') {
          if (sentence.type === '!done') {
            loginComplete = true;
            phase = 'commands';
            sendNextCommand();
          }
          continue;
        }
        if (sentence.type === '!re') {
          if (!results[phase]) results[phase] = [];
          results[phase].push(sentence.values);
        } else if (sentence.type === '!done') {
          commandIndex += 1;
          sendNextCommand();
        }
      }
    }
    const options = { host: config.host, port: config.port };
    socket = secure
      ? tls.connect({ ...options, rejectUnauthorized: process.env.MIKROTIK_TLS_ALLOW_SELF_SIGNED !== "true", servername: config.servername })
      : net.createConnection(options);
    socket.setTimeout(config.timeout, () => finish(Object.assign(new Error('RouterOS request timed out'), { code: 'ETIMEDOUT' })));
    socket.once('error', error => finish(error));
    socket.once('connect', () => {
      if (secure) return;
      send(['/login', '=name=' + config.username, '=password=' + config.password]);
    });
    if (secure) socket.once('secureConnect', () => send(['/login', '=name=' + config.username, '=password=' + config.password]));
    socket.on('data', onData);
    socket.once('end', () => { if (!settled) finish(Object.assign(new Error('RouterOS closed the connection'), { code: 'ECONNRESET' })); });
  });
}

function formatResource(identity, resource) {
  return {
    status: 'online',
    identity: String(identity.name || 'MikroTik'),
    board_model: String(resource['board-name'] || resource.platform || 'Unknown'),
    architecture: String(resource['architecture-name'] || 'Unknown'),
    ros_version: String(resource.version || 'Unknown'),
    uptime: String(resource.uptime || 'Unknown'),
    cpu_load: Number.isFinite(Number(resource['cpu-load'])) ? Number(resource['cpu-load']) : null,
    api_type: 'native_api'
  };
}

function requestRest(config, protocol, path = '/rest/system/resource') {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const transport = protocol === 'https:' ? https : http;
    const controller = new AbortController();
    const headers = {
      Authorization: 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64'),
      Accept: 'application/json'
    };
    const req = transport.request({
      protocol,
      hostname: config.host,
      port: config.port,
      path,
      method: 'GET',
      headers,
      timeout: config.timeout,
      ...(protocol === 'https:' ? { rejectUnauthorized: process.env.MIKROTIK_TLS_ALLOW_SELF_SIGNED !== "true", servername: config.servername } : {})
    }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; if (data.length > 1024 * 1024) req.destroy(new Error('REST response too large')); });
      response.on('end', () => {
        if (response.statusCode === 401 || response.statusCode === 403) return reject(Object.assign(new Error('RouterOS REST authentication or policy failure'), { code: 'EAUTH' }));
        if (response.statusCode === 404 || response.statusCode === 405 || response.statusCode === 400) return reject(Object.assign(new Error('Not a RouterOS REST endpoint'), { code: 'ENOTREST' }));
        if (response.statusCode < 200 || response.statusCode >= 300) return reject(Object.assign(new Error('RouterOS REST HTTP ' + response.statusCode), { code: 'ENOTREST' }));
        let resource;
        try { resource = JSON.parse(data); } catch (_) { return reject(Object.assign(new Error('Non-JSON REST response'), { code: 'ENOTREST' })); }
        resolve({ resource: Array.isArray(resource) ? resource[0] || {} : resource, latency_ms: Date.now() - started, protocol });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('RouterOS request timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end();
  });
}

async function testRest(config, protocol) {
  const result = await requestRest(config, protocol, '/rest/system/resource');
  const identityResult = await requestRest(config, protocol, '/rest/system/identity').catch(() => null);
  // Resource endpoint alone proves REST. Identity is supplemental; it must not make a valid REST handshake fail.
  const identity = identityResult?.resource?.name ? identityResult.resource : {};
  return {
    status: 'online',
    latency_ms: result.latency_ms,
    identity: String(identity.name || 'MikroTik'),
    board_model: String(result.resource['board-name'] || result.resource.platform || 'Unknown'),
    architecture: String(result.resource['architecture-name'] || 'Unknown'),
    ros_version: String(result.resource.version || 'Unknown'),
    uptime: String(result.resource.uptime || 'Unknown'),
    cpu_load: Number.isFinite(Number(result.resource['cpu-load'])) ? Number(result.resource['cpu-load']) : null,
    api_type: 'rest_api',
    use_ssl: protocol === 'https:'
  };
}

async function testNativeWithApplicationClient(config, timeout) {
  const started = Date.now();
  const { MikroTikService } = require('./mikrotikService');
  const runtime = new MikroTikService();
  try {
    const result = await runtime.testConnection({
      host: config.host,
      port: config.port,
      user: config.username,
      password: config.password,
      use_ssl: config.use_ssl, servername:config.servername,
      timeout
    }, { handshakeTimeoutMs: timeout, operationTimeoutMs: timeout });
    return {
      status: 'online',
      identity: result.routerName,
      board_model: result.boardName || result.model,
      ros_version: result.version,
      uptime: result.uptime,
      cpu_load: null,
      latency_ms: Date.now() - started,
      host: config.host,
      api_port: config.port,
      api_type: 'native_api',
      use_ssl: config.use_ssl
    };
  } finally {
    // A verification runtime is deliberately short lived and independent from
    // the live customer-session connection queue.
    try { await runtime.close(); } catch (_) {}
  }
}

function protocolSummary(error) {
  const code=String(error?.code||'').toUpperCase();
  const message=String(error?.message||'');
  if (code==='EAUTH'||/AUTH|LOGIN|WRONG USER|INVALID USER|BAD CREDENTIAL|NOT ENOUGH PERMISSIONS|POLICY/i.test(message)) return 'authentication or API policy rejected';
  if (/ETIMEDOUT|TIMEOUT|ABORT_ERR/.test(code)||/timed? ?out|timeout|aborted/i.test(message)) return 'connection timed out';
  if (/ECONNREFUSED/.test(code)) return 'connection refused';
  if (/ECONNRESET/.test(code)) return 'connection reset';
  return 'protocol handshake failed';
}

function normalizedConnectionError(error, protocol) {
  const classified=classifyError(error);
  return Object.assign(new Error(classified.message + ' Protocol diagnostics: ' + protocol + ': ' + protocolSummary(error) + '.'), {
    statusCode: classified.status==='auth_failed'?401:503,
    routerStatus: classified.status,
    errorCode: classified.code,
    protocolDiagnostics: [protocol + ': ' + protocolSummary(error)],
    cause: error
  });
}

async function testConnection(input) {
  const config = validateConfig(input);
  const originalHost = config.host;
  config.host = await endpointPolicy.dialHost(originalHost);
  config.servername = net.isIP(originalHost) ? undefined : originalHost;
  const attempts = [];
  const started=Date.now();
  const deadline=started+config.timeout;
  const remaining=()=>Math.max(0,deadline-Date.now());
  const nativePreferred=config.api_type==='native_api'||(!config.api_type&&![80,443].includes(config.port));
  const restPreferred=config.api_type==='rest_api'||(!config.api_type&&[80,443].includes(config.port));

  if(nativePreferred){
    // Use the same node-routeros implementation used by customer/session APIs.
    // This makes "Test Connection" verify the protocol the app actually uses.
    const nativeTimeout=Math.min(remaining(),config.api_type==='native_api'?config.timeout:3500);
    try{
      const result=await testNativeWithApplicationClient(config,nativeTimeout);
      return {...result,host:originalHost};
    }catch(error){
      if(config.api_type==='native_api')throw normalizedConnectionError(error,'Native API (application client)');
      attempts.push({protocol:'Native API (application client)',error});
    }
  }

  if(!nativePreferred||remaining()>0){
    for(const protocol of (input.use_ssl == null ? ['https:','http:'] : config.use_ssl ? ['https:'] : ['http:'])){
      const timeout=Math.min(remaining(),700);
      if(timeout<=0)break;
      try{
        const result=await testRest({...config,timeout},protocol);
        return {...result,host:originalHost,api_port:config.port};
      }catch(error){
        attempts.push({protocol:protocol==='https:'?'HTTPS REST':'HTTP REST',error});
      }
    }
  }

  // Preserve the older protocol autodetection path only when the form did not
  // specify native_api/rest_api and the application client was not the selected
  // protocol. Every probe shares one overall deadline.
  if(!nativePreferred&&config.api_type!=='rest_api'){
    for(const secure of (input.use_ssl == null ? [true,false] : [config.use_ssl])){
      const timeout=Math.min(remaining(),1700);
      if(timeout<=0)break;
      const protocol=secure?'Native API over TLS':'Native API';
      try{
        const result=await nativeRequest({...config,timeout},secure);
        return {...result,host:originalHost,api_port:config.port,use_ssl:secure};
      }catch(error){attempts.push({protocol,error});}
    }
  }

  const authenticationFailure=attempts.find(attempt=>classifyError(attempt.error).status==='auth_failed');
  const timeoutFailure=attempts.find(attempt=>classifyError(attempt.error).code==='TIMEOUT');
  const selected=authenticationFailure||timeoutFailure||attempts[attempts.length-1];
  const classified=classifyError(selected?.error||new Error('RouterOS service was not detected.'));
  const diagnostics=attempts.map(({protocol,error})=>protocol+': '+protocolSummary(error));
  throw Object.assign(
    new Error(classified.message+' Protocol diagnostics: '+diagnostics.join('; ')+'.'),
    {
      statusCode:authenticationFailure?401:503,
      routerStatus:classified.status,
      errorCode:classified.code,
      latency_ms:null,
      protocolDiagnostics:diagnostics
    }
  );
}
module.exports = {
  validateConfig,
  testConnection,
  classifyError,
  encodeLength,
  decodeLength,
  encodeSentence,
  decodeSentences,
  decodeRawSentences,
  openRawRouterApiSession,
  readRouterFileBuffer,
  DEFAULT_FILE_CHUNK_SIZE,
  DEFAULT_MAX_BACKUP_BYTES
};
