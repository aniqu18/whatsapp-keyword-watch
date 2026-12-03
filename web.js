// Tiny web UI + JSON API for editing the watcher's settings live. No dependencies.
//
//   WEB_PORT      port to listen on (default 8080)
//   WEB_HOST      interface to bind (default 127.0.0.1; Docker sets 0.0.0.0)
//   WEB_PASSWORD       if set, the UI asks for it (HTTP basic auth, any username)
//   WEB_PASSWORD_FILE  read the password from this file instead (e.g. a Docker secret)
//   Either may hold a hash from `npm run hash-password` instead of the plain password.
//   WEB_ALLOWED_HOSTS  extra comma-separated host names the UI may be opened under
//                      (IP addresses, localhost and single-label names always work)

import http from 'http';
import fs from 'fs';
import net from 'net';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(__dirname, 'public', 'index.html');

// Format: scrypt$<salt hex>$<hash hex>
export function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(plain, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(given, stored) {
  const m = /^scrypt\$([0-9a-f]+)\$([0-9a-f]{64})$/.exec(stored);
  if (m) {
    const actual = crypto.scryptSync(given, Buffer.from(m[1], 'hex'), 32);
    return crypto.timingSafeEqual(actual, Buffer.from(m[2], 'hex'));
  }
  // plain-text password (still supported, but prefer a hash)
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(stored).digest();
  return crypto.timingSafeEqual(a, b);
}

function loadPassword() {
  const file = process.env.WEB_PASSWORD_FILE;
  if (file) {
    try {
      return fs.readFileSync(file, 'utf8').trim();
    } catch (e) {
      // Fail closed: don't run the UI unprotected just because the secret is missing.
      console.error(`Cannot read WEB_PASSWORD_FILE (${file}): ${e.message}`);
      process.exit(1);
    }
  }
  return (process.env.WEB_PASSWORD || '').trim();
}

// Blocks DNS rebinding: a site that points its domain at us still sends that domain as Host.
const extraHosts = new Set(
  (process.env.WEB_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean),
);

function allowedHost(header) {
  if (!header) return false;
  let name;
  try {
    name = new URL(`http://${header}`).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return false;
  }
  if (net.isIP(name.replace(/^\[|\]$/g, ''))) return true;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  if (!name.includes('.')) return true;
  return extraHosts.has(name);
}

export function startWeb({ getState, saveConfig, testNotify, refreshGroups }) {
  const port = Number(process.env.WEB_PORT || 8080);
  const host = process.env.WEB_HOST || '127.0.0.1';
  const password = loadPassword();
  const okHeaders = new Set(); // sha256 of Authorization headers already verified (scrypt is slow on a Pi)

  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
    });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };

  const authorized = (req) => {
    if (!password) return true;
    const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
    if (!m) return false;
    const headerKey = crypto.createHash('sha256').update(m[1]).digest('hex');
    if (okHeaders.has(headerKey)) return true;
    const given = Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':');
    const ok = verifyPassword(given, password);
    if (ok && okHeaders.size < 50) okHeaders.add(headerKey);
    return ok;
  };

  const readJson = (req) =>
    new Promise((resolve, reject) => {
      // Requiring a JSON content type stops other websites from submitting to the API
      // from your browser (that would need a CORS preflight, which we never allow).
      // That doesn't help against DNS rebinding, which allowedHost() handles instead.
      if (!(req.headers['content-type'] || '').startsWith('application/json')) {
        return reject(Object.assign(new Error('Expected application/json'), { code: 415 }));
      }
      let data = '';
      req.on('data', (c) => {
        data += c;
        if (data.length > 100_000) req.destroy();
      });
      req.on('end', () => {
        try {
          resolve(data ? JSON.parse(data) : {});
        } catch {
          reject(Object.assign(new Error('Invalid JSON'), { code: 400 }));
        }
      });
      req.on('error', reject);
    });

  const server = http.createServer(async (req, res) => {
    if (!allowedHost(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Unknown host name. Add it to WEB_ALLOWED_HOSTS to open the UI under it.');
    }
    if (!authorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="WhatsApp Watch", charset="UTF-8"' });
      return res.end('Password required');
    }
    const url = new URL(req.url, 'http://x');
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        return send(res, 200, fs.readFileSync(PAGE), 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        return send(res, 200, getState());
      }
      if (req.method === 'PUT' && url.pathname === '/api/config') {
        const saved = saveConfig(await readJson(req));
        return send(res, 200, { ok: true, config: saved });
      }
      if (req.method === 'POST' && url.pathname === '/api/test-notify') {
        await readJson(req);
        const errors = await testNotify();
        return send(res, 200, { ok: errors.length === 0, errors });
      }
      if (req.method === 'POST' && url.pathname === '/api/refresh-groups') {
        await readJson(req);
        await refreshGroups();
        return send(res, 200, { ok: true });
      }
      send(res, 404, { error: 'Not found' });
    } catch (e) {
      send(res, e.code >= 400 && e.code < 600 ? e.code : 400, { error: e.message });
    }
  });

  server.on('error', (e) => console.error(`Web UI failed to start on ${host}:${port}: ${e.message}`));
  server.listen(port, host, () => {
    const shown = host === '0.0.0.0' ? 'localhost' : host;
    console.log(`Web UI: http://${shown}:${port}${password ? ' (password protected)' : ''}`);
    if (!password && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
      console.warn('⚠ Web UI is reachable from your network without a password — set WEB_PASSWORD.');
    }
  });
}
