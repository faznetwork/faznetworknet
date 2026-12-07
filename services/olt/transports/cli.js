'use strict';

/**
 * Read-only CLI transports for OLT devices (Telnet via Node's built-in net
 * module; SSH via the optional ssh2 package). Both are read-only: they only
 * run a supplied read command and never change device configuration.
 */
const net = require('node:net');

function boundedTimeout(ms) {
  return Math.max(500, Math.min(Number(ms) || 5000, 60000));
}

function waitFor(socket, bufferRef, pattern, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CLI read timed out waiting for device prompt.')), timeoutMs);
    const check = () => {
      if (pattern.test(bufferRef.text)) {
        clearTimeout(timer);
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
 * data. Used to tell a TCP port-forward (OLT web UI / Telnet) apart from a
 * UDP/SNMP one: if TCP connects but an SNMP (UDP) walk times out, the port
 * is forwarding TCP, not SNMP. Resolves true on connect, false on any
 * failure (refused, timeout, unreachable). Never throws.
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
 * Returns { supported: true, output }. Throws on connect/auth/timeout failure.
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
    // Login exchange: tolerate devices that skip login or use different prompts.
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
 * Run one read-only command over SSH.
 * ssh2 is NOT a project dependency: when it is absent this returns a clear
 * diagnostic instead of failing obscurely or inventing a session.
 */
async function sshCommand({ host, port = 22, username = '', password = '', command, timeoutMs = 5000 }) {
  let Client;
  try {
    Client = require('ssh2').Client;
  } catch (_) {
    return { supported: false, error: 'SSH transport requires the ssh2 package (not installed)' };
  }
  const target = String(host || '').trim();
  const cmd = String(command || '').trim();
  if (!target) return { supported: false, error: 'SSH host is required.' };
  if (!cmd) return { supported: false, error: 'SSH command is required.' };
  const timeout = boundedTimeout(timeoutMs);
  return new Promise((resolve) => {
    const conn = new Client();
    const timer = setTimeout(() => {
      try { conn.end(); } catch (_) { /* already closed */ }
      resolve({ supported: false, error: 'SSH command timed out after ' + timeout + 'ms.' });
    }, timeout);
    conn.on('ready', () => {
      conn.exec(cmd, (error, stream) => {
        if (error) {
          clearTimeout(timer);
          conn.end();
          return resolve({ supported: false, error: error.message });
        }
        let output = '';
        stream.on('data', (chunk) => { output += chunk.toString('utf8'); });
        stream.stderr.on('data', (chunk) => { output += chunk.toString('utf8'); });
        stream.on('close', () => {
          clearTimeout(timer);
          conn.end();
          resolve({ supported: true, output: output.trim() });
        });
      });
    });
    conn.on('error', (error) => {
      clearTimeout(timer);
      resolve({ supported: false, error: error.message });
    });
    conn.connect({ host: target, port: Number(port) || 22, username, password, readyTimeout: timeout });
  });
}

module.exports = { telnetCommand, sshCommand, probeTcp };
