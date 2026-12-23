'use strict';

/**
 * CLI transports for OLT devices (Telnet via Node's built-in net module;
 * SSH2 via ssh2). Supports bounded read-only probes as well as verified
 * interactive shell sessions with strict prompt/error detection and
 * deterministic socket teardown.
 */
const net = require('node:net');

const DEFAULT_MAX_BYTES = 262144;
const SSH_ALGORITHMS = {
  kex: [
    'curve25519-sha256',
    'curve25519-sha256@libssh.org',
    'ecdh-sha2-nistp256',
    'ecdh-sha2-nistp384',
    'diffie-hellman-group-exchange-sha256',
    'diffie-hellman-group14-sha256',
    'diffie-hellman-group14-sha1',
    'diffie-hellman-group1-sha1'
  ],
  serverHostKey: [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'rsa-sha2-512',
    'rsa-sha2-256',
    'ssh-rsa',
    'ssh-dss'
  ],
  cipher: [
    'chacha20-poly1305@openssh.com',
    'aes128-gcm@openssh.com',
    'aes256-gcm@openssh.com',
    'aes128-ctr',
    'aes192-ctr',
    'aes256-ctr',
    'aes128-cbc',
    'aes256-cbc'
  ],
  hmac: ['hmac-sha2-256', 'hmac-sha2-512', 'hmac-sha1']
};

const CLI_ERROR_RE = /(?:^|\r?\n)\s*(?:%\s*(?:Unknown command|Command incomplete|There is no matched command|Invalid[^\r\n]*)|(?:Error|Failed):[^\r\n]*)/i;
const PROMPT_RE = /[>#]\s*$/;
const MORE_RE = /(?:-+\s*More\s*-+|--More--)\s*$/i;

function boundedTimeout(ms) {
  return Math.max(500, Math.min(Number(ms) || 5000, 60000));
}

function getSshClient(override) {
  if (override) return override;
  try {
    return require('ssh2').Client;
  } catch (_) {
    return null;
  }
}

function waitFor(socket, bufferRef, pattern, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CLI read timed out waiting for device prompt.')), timeoutMs);
    const check = () => {
      if (pattern.test(bufferRef.text)) {
        clearTimeout(timer);
        socket.removeListener('data', onData);
        socket.removeListener('error', onError);
        resolve(bufferRef.text);
      }
    };
    const onData = (chunk) => {
      bufferRef.text += chunk.toString('utf8');
      check();
    };
    const onError = (error) => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      reject(error);
    };
    socket.on('data', onData);
    socket.once('error', onError);
    check();
  });
}

/**
 * Probe whether a host:port accepts a TCP connection, without sending any
 * data. Never throws.
 */
async function probeTcp({ host, port, timeoutMs = 3000 } = {}) {
  const target = String(host || '').trim();
  const targetPort = Number(port) || 0;
  if (!target || !targetPort) return false;
  const timeout = boundedTimeout(timeoutMs);
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: target, port: targetPort });
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, timeout);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); socket.destroy(); resolve(false); });
  });
}

/**
 * Run one read-only command over Telnet.
 */
async function telnetCommand({ host, port = 23, username = '', password = '', command, timeoutMs = 5000 }) {
  const target = String(host || '').trim();
  const cmd = String(command || '').trim();
  if (!target) throw new Error('Telnet host is required.');
  if (!cmd) throw new Error('Telnet command is required.');
  const timeout = boundedTimeout(timeoutMs);
  const socket = net.createConnection({ host: target, port: Number(port) || 23 });
  const bufferRef = { text: '' };
  const deadline = Date.now() + timeout;
  const remaining = () => Math.max(250, deadline - Date.now());
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Telnet connect timed out.')), remaining());
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      socket.once('error', (error) => { clearTimeout(timer); reject(error); });
    });
    socket.setTimeout(timeout);
    await waitFor(socket, bufferRef, /login[:\s]*$|username[:\s]*$|password[:\s]*$|[>#]\s*$/i, remaining()).catch(() => {
      throw new Error('Telnet login prompt timed out.');
    });
    if (/login[:\s]*$|username[:\s]*$/i.test(bufferRef.text) && username) {
      socket.write(String(username) + '\r\n');
      bufferRef.text = '';
      await waitFor(socket, bufferRef, /password[:\s]*$|[>#]\s*$/i, remaining());
    }
    if (/password[:\s]*$/i.test(bufferRef.text) && password) {
      socket.write(String(password) + '\r\n');
      bufferRef.text = '';
      await waitFor(socket, bufferRef, /[>#]\s*$/i, remaining());
    }
    bufferRef.text = '';
    socket.write(cmd + '\r\n');
    const output = await waitFor(socket, bufferRef, /[>#]\s*$/i, remaining());
    return { supported: true, output: output.replace(new RegExp('^' + cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\r?\\n', 'i'), '').trim() };
  } finally {
    try { socket.destroy(); } catch (_) { /* already closed */ }
  }
}

/**
 * Run one non-interactive command over SSH2 exec.
 */
async function sshCommand({ host, port = 22, username = '', password = '', command, timeoutMs = 5000, signal, Client: ClientOverride } = {}) {
  const Client = getSshClient(ClientOverride);
  if (!Client) {
    return { supported: false, error: 'SSH transport requires the ssh2 package (not installed)' };
  }
  const target = String(host || '').trim();
  const cmd = String(command || '').trim();
  if (!target) return { supported: false, error: 'SSH host is required.' };
  if (!cmd) return { supported: false, error: 'SSH command is required.' };
  const timeout = boundedTimeout(timeoutMs);
  return new Promise((resolve) => {
    const conn = new Client();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { conn.destroy(); } catch (_) { try { conn.end(); } catch (_) { /* closed */ } }
      resolve(result);
    };
    const onAbort = () => finish({ supported: true, error: 'SSH command aborted.' });
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => finish({ supported: true, error: 'SSH command timed out after ' + timeout + 'ms.' }), timeout);
    conn.on('ready', () => {
      conn.exec(cmd, (error, stream) => {
        if (error) return finish({ supported: true, error: error.message });
        let output = '';
        const append = (chunk) => {
          if (output.length < DEFAULT_MAX_BYTES) {
            output += chunk.toString('utf8').slice(0, DEFAULT_MAX_BYTES - output.length);
          }
        };
        stream.on('data', append);
        stream.stderr.on('data', append);
        stream.on('close', () => finish({ supported: true, output: output.trim() }));
      });
    });
    conn.on('error', (error) => finish({ supported: true, error: error.message }));
    conn.connect({
      host: target,
      port: Number(port) || 22,
      username,
      password,
      readyTimeout: timeout,
      algorithms: SSH_ALGORITHMS
    });
  });
}

/**
 * Run a sequence of interactive CLI commands over an SSH2 PTY shell
 * (e.g. V-SOL V1601E04-DP), handling enable, paging disable, prompt
 * detection, CLI error checks, bounded output, and strict teardown.
 */
async function sshShellSession({
  host,
  port = 22,
  username = '',
  password = '',
  enablePassword = '',
  commands = [],
  timeoutMs = 15000,
  maxBytes = DEFAULT_MAX_BYTES,
  signal,
  Client: ClientOverride
} = {}) {
  const Client = getSshClient(ClientOverride);
  if (!Client) throw new Error('SSH transport requires the ssh2 package.');
  const target = String(host || '').trim();
  const user = String(username || '').trim();
  const pass = String(password || '');
  const list = Array.isArray(commands) ? commands.map((c) => String(c || '').trim()).filter(Boolean) : [];
  if (!target) throw new Error('SSH host is required.');
  if (!user || !pass) throw new Error('SSH username and password are required.');
  if (!list.length) throw new Error('At least one SSH CLI command is required.');
  if (signal?.aborted) throw signal.reason || new Error('SSH session aborted.');

  const timeout = boundedTimeout(timeoutMs);
  const deadline = Date.now() + timeout;
  const remaining = () => Math.max(250, deadline - Date.now());
  const conn = new Client();
  let stream = null;
  let totalBytes = 0;

  const cleanup = () => {
    try { if (stream && stream.writable) stream.write('exit\n'); } catch (_) { /* ignore */ }
    try { if (stream) stream.close(); } catch (_) { /* ignore */ }
    try { conn.destroy(); } catch (_) { try { conn.end(); } catch (_) { /* ignore */ } }
  };

  const abortPromise = new Promise((_, reject) => {
    const onAbort = () => {
      cleanup();
      reject(signal?.reason || new Error('SSH session aborted.'));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });

  const sessionPromise = (async () => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSH connect timed out after ' + timeout + 'ms.')), remaining());
      conn.once('ready', () => { clearTimeout(timer); resolve(); });
      conn.once('error', (err) => { clearTimeout(timer); reject(err); });
      conn.connect({
        host: target,
        port: Number(port) || 22,
        username: user,
        password: pass,
        readyTimeout: timeout,
        algorithms: SSH_ALGORITHMS
      });
    });

    stream = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('SSH shell open timed out.')), remaining());
      conn.shell({ term: 'vt100', cols: 160, rows: 40 }, (err, sh) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(sh);
      });
    });

    const bufferRef = { text: '' };
    const readUntil = (pattern) => new Promise((resolve, reject) => {
      const waitMs = remaining();
      const timer = setTimeout(() => {
        detach();
        reject(new Error('SSH CLI timed out waiting for prompt.'));
      }, waitMs);
      const check = () => {
        if (MORE_RE.test(bufferRef.text)) {
          bufferRef.text = bufferRef.text.replace(MORE_RE, '');
          try { stream.write(' '); } catch (_) { /* ignore */ }
          return;
        }
        if (pattern.test(bufferRef.text)) {
          clearTimeout(timer);
          detach();
          resolve(bufferRef.text);
        }
      };
      const onData = (chunk) => {
        const piece = chunk.toString('utf8');
        totalBytes += piece.length;
        if (totalBytes > maxBytes) {
          clearTimeout(timer);
          detach();
          return reject(new Error('SSH CLI output exceeded maximum buffer limit.'));
        }
        bufferRef.text += piece;
        check();
      };
      const onError = (err) => { clearTimeout(timer); detach(); reject(err); };
      const onClose = () => { clearTimeout(timer); detach(); reject(new Error('SSH CLI stream closed unexpectedly.')); };
      const detach = () => {
        stream.removeListener('data', onData);
        stream.removeListener('error', onError);
        stream.removeListener('close', onClose);
      };
      stream.on('data', onData);
      stream.once('error', onError);
      stream.once('close', onClose);
      check();
    });

    const runStep = async (cmd, pattern = PROMPT_RE) => {
      bufferRef.text = '';
      stream.write(cmd + '\n');
      return readUntil(pattern);
    };

    const initial = await readUntil(/(?:password:\s*|[>#]\s*)$/i);
    if (/password:\s*$/i.test(initial)) {
      await runStep(pass, PROMPT_RE);
    }
    if (/>\s*$/.test(bufferRef.text)) {
      const enOut = await runStep('enable', /(?:password:\s*|[>#]\s*)$/i);
      if (/password:\s*$/i.test(enOut)) {
        await runStep(enablePassword || pass, /#\s*$/);
      }
    }
    // Disable paging (best-effort on V-SOL CLI).
    await runStep('terminal length 0', PROMPT_RE).catch(() => {});

    const transcript = [];
    for (const cmd of list) {
      const raw = await runStep(cmd, PROMPT_RE);
      const errMatch = raw.match(CLI_ERROR_RE);
      if (errMatch) {
        throw new Error('OLT CLI rejected "' + cmd + '": ' + errMatch[0].trim());
      }
      transcript.push({ command: cmd, output: raw.trim() });
    }
    return { supported: true, transcript };
  })();

  try {
    return await Promise.race([sessionPromise, abortPromise]);
  } finally {
    cleanup();
  }
}

module.exports = {
  telnetCommand,
  sshCommand,
  sshShellSession,
  probeTcp,
  SSH_ALGORITHMS
};
