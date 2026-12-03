#!/usr/bin/env node
// Watches WhatsApp groups for keywords and sends a notification when one appears.
// Uses Baileys (talks to WhatsApp's multi-device protocol directly, no browser).
// Settings can be edited live through the web UI (see web.js).

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import qrcode from 'qrcode-terminal';
import QRCode from 'qrcode';
import pino from 'pino';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
  fetchLatestBaileysVersion,
  normalizeMessageContent,
  isJidGroup,
} from 'baileys';
import { startWeb } from './web.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIST_GROUPS = process.argv.includes('--list-groups');
// --phone 15551234567  (country code + number, digits only) -> link with a pairing code instead of a QR
const phoneArg = process.argv.indexOf('--phone');
const PHONE = (phoneArg > -1 ? process.argv[phoneArg + 1] : process.env.WA_PHONE || '').replace(/\D/g, '');
const DATA_DIR = process.env.DATA_DIR || __dirname; // holds config.json, auth/, qr.png
const QR_PNG = path.join(DATA_DIR, 'qr.png');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const AUTH_DIR = path.join(DATA_DIR, 'auth');
const MAX_RECENT = 50;

let qrOpened = false;
let pairingRequested = false;

// ---------- config ----------

function normalizeConfig(raw = {}) {
  const uniq = (arr) => [...new Set((arr || []).map((s) => String(s).trim()).filter(Boolean))];
  return {
    enabled: raw.enabled !== false,
    groups: uniq(raw.groups),
    terms: uniq(raw.terms),
    includeOwn: !!raw.includeOwn,
    notify: {
      desktop: raw.notify?.desktop !== false,
      ntfyTopic: String(raw.notify?.ntfyTopic || '').trim(),
      ntfyServer: String(raw.notify?.ntfyServer || '').trim().replace(/\/+$/, ''),
      ntfyToken: String(raw.notify?.ntfyToken || '').trim(),
    },
  };
}

// What the web UI sees: the token itself is never sent back, only whether one is set.
function publicConfig(c) {
  const { ntfyToken, ...notify } = c.notify;
  return { ...c, notify: { ...notify, ntfyTokenSet: !!ntfyToken } };
}

// A saved token only ever goes to the server it was entered with: changing the server
// without entering the token again clears it, so the token can't be redirected elsewhere.
function resolveToken(rawNotify = {}, server) {
  const typed = String(rawNotify.ntfyToken || '').trim();
  if (typed) return typed;
  if (rawNotify.ntfyTokenSet === false) return '';
  return server === cfg.notify.ntfyServer ? cfg.notify.ntfyToken : '';
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.warn(`No ${CONFIG_PATH} yet — starting with an empty config (edit it in the web UI).`);
    return normalizeConfig();
  }
  try {
    fs.chmodSync(CONFIG_PATH, 0o600); // it can hold the ntfy token
  } catch {}
  return normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
}

// "/pattern/flags" -> RegExp; anything else -> case-insensitive literal match. Throws on bad regex.
function compileTerm(term) {
  const m = /^\/(.+)\/([a-z]*)$/.exec(term);
  if (m) return { label: term, re: new RegExp(m[1], m[2].replace('g', '')) };
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { label: term, re: new RegExp(escaped, 'i') };
}

let cfg;
let terms = [];
let wanted = new Set();

function applyConfig(next) {
  const compiled = next.terms.map((t) => {
    try {
      return compileTerm(t);
    } catch (e) {
      throw new Error(`Invalid regex ${t}: ${e.message}`);
    }
  });
  cfg = next;
  terms = compiled;
  wanted = new Set(cfg.groups.map((g) => g.toLowerCase()));
}

function saveConfig(raw) {
  const next = normalizeConfig(raw);
  next.notify.ntfyToken = resolveToken(raw?.notify, next.notify.ntfyServer);
  applyConfig(next); // throws before anything is written if a regex is bad
  const tmp = CONFIG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600); // mode only applies when the file is created
  fs.renameSync(tmp, CONFIG_PATH);
  console.log(`Config saved: ${next.terms.length} term(s), ${next.groups.length} group(s), ${next.enabled ? 'enabled' : 'PAUSED'}.`);
  return publicConfig(next);
}

applyConfig(loadConfig());

// ---------- runtime state (shown in the web UI) ----------

const groupNames = new Map(); // jid -> subject
const status = { connection: 'connecting', qr: null, pairingCode: null, me: null, since: Date.now() };
const recent = []; // newest first

const isWatched = (jid) =>
  wanted.has(jid.toLowerCase()) || wanted.has((groupNames.get(jid) || '').trim().toLowerCase());

const findHits = (text) => terms.filter((t) => t.re.test(text)).map((t) => t.label);

function setStatus(patch) {
  Object.assign(status, patch, { since: Date.now() });
}

// ---------- notifications ----------

function messageText(message) {
  const m = normalizeMessageContent(message);
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    m.pollCreationMessage?.name ||
    m.pollCreationMessageV3?.name ||
    ''
  );
}

async function notify(title, body) {
  console.log(`\n🔔 ${title}\n${body}\n`);
  const errors = [];

  if (cfg.notify.desktop) {
    execFile('notify-send', ['-u', 'critical', '-a', 'WhatsApp Watch', title, body], (err) => {
      if (err && err.code !== 'ENOENT') console.error('notify-send failed:', err.message);
    });
  }

  const server = cfg.notify.ntfyServer || 'https://ntfy.sh';
  const token = cfg.notify.ntfyToken;
  if (cfg.notify.ntfyTopic && token && !server.startsWith('https://')) {
    errors.push('ntfy skipped: the token is only sent over https');
  } else if (cfg.notify.ntfyTopic) {
    try {
      const res = await fetch(`${server}/${encodeURIComponent(cfg.notify.ntfyTopic)}`, {
        method: 'POST',
        headers: {
          Title: `=?UTF-8?B?${Buffer.from(title).toString('base64')}?=`, // RFC 2047, decoded by ntfy
          Priority: 'high',
          Tags: 'speech_balloon',
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        body,
      });
      if (!res.ok) errors.push(`ntfy returned HTTP ${res.status}`);
    } catch (e) {
      errors.push(`ntfy failed: ${e.message}`);
    }
  }
  for (const e of errors) console.error(e);
  return errors;
}

// ---------- WhatsApp ----------

let sock = null;

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  sock = makeWASocket({
    version,
    auth: state,
    browser: Browsers.ubuntu('Desktop'),
    logger: pino({ level: 'silent' }),
    syncFullHistory: false,
    markOnlineOnConnect: false, // don't show you as "online" / suppress phone notifications
  });
  const thisSock = sock;

  thisSock.ev.on('creds.update', saveCreds);

  thisSock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && PHONE && !pairingRequested) {
      pairingRequested = true;
      try {
        const code = (await thisSock.requestPairingCode(PHONE)).match(/.{1,4}/g).join('-');
        setStatus({ connection: 'pairing', pairingCode: code, qr: null });
        console.log(`\nPairing code: ${code}`);
        console.log('On your phone: WhatsApp → Settings → Linked devices → Link a device →');
        console.log('"Link with phone number instead", then type the code above.\n');
      } catch (e) {
        console.error('Could not get a pairing code:', e.message);
      }
    } else if (qr && !PHONE) {
      setStatus({ connection: 'qr', qr: await QRCode.toDataURL(qr, { width: 400, margin: 2 }) });
      await QRCode.toFile(QR_PNG, qr, { width: 600, margin: 4 });
      console.log(`\nQR saved to ${QR_PNG} and shown in the web UI (refreshes every ~20s).`);
      if (!qrOpened) {
        qrOpened = true;
        execFile('xdg-open', [QR_PNG], () => {});
      }
      console.log('Scan it in WhatsApp → Settings → Linked devices → Link a device.');
      console.log('Or run with --phone <countrycode+number> to get a pairing code instead.\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        // The saved session is dead; wipe it and start over so a fresh QR / pairing code appears.
        console.error('Logged out by WhatsApp (device unlinked?). Clearing session and re-linking…');
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        pairingRequested = false;
        qrOpened = false;
        setStatus({ connection: 'connecting', qr: null, pairingCode: null, me: null });
        setTimeout(start, 3000);
        return;
      }
      if (status.connection === 'open') setStatus({ connection: 'connecting' });
      console.log(`Connection closed (${DisconnectReason[code] || code || 'unknown'}), reconnecting…`);
      setTimeout(start, code === DisconnectReason.restartRequired ? 0 : 3000);
    }

    if (connection === 'open') {
      fs.rmSync(QR_PNG, { force: true });
      setStatus({ connection: 'open', qr: null, pairingCode: null, me: thisSock.user?.name || thisSock.user?.id || null });
      await refreshGroups();

      if (LIST_GROUPS) {
        console.log(`\nYour groups (${groupNames.size}):`);
        for (const [id, name] of [...groupNames].sort((a, b) => a[1].localeCompare(b[1]))) {
          console.log(`  ${name}    [${id}]`);
        }
        thisSock.end(undefined);
        process.exit(0);
      }

      const watching = [...groupNames.keys()].filter(isWatched);
      console.log(`Connected. Watching ${watching.length}/${wanted.size} group(s): ${watching.map((id) => groupNames.get(id)).join(', ') || '(none)'}`);
      console.log(`Terms: ${terms.map((t) => t.label).join(', ') || '(none)'}`);
      if (cfg.includeOwn) console.log('includeOwn is on: your own messages will trigger alerts too.');
      if (!cfg.enabled) console.log('Watching is PAUSED (enable it in the web UI).');
    }
  });

  thisSock.ev.on('groups.update', (updates) => {
    for (const u of updates) if (u.id && u.subject) groupNames.set(u.id, u.subject);
  });
  thisSock.ev.on('groups.upsert', (groups) => {
    for (const g of groups) if (g.id && g.subject) groupNames.set(g.id, g.subject);
  });

  thisSock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (!cfg.enabled) return;
    // 'notify' = live messages. Your own messages can also arrive as 'append'.
    if (type !== 'notify' && !(cfg.includeOwn && type === 'append')) return;
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid;
        if (!jid || !isJidGroup(jid) || !isWatched(jid)) continue;
        if (msg.key.fromMe && !cfg.includeOwn) continue;
        if (type === 'append' && !msg.key.fromMe) continue;

        const text = messageText(msg.message);
        const hits = findHits(text);
        if (hits.length === 0) continue;

        const group = groupNames.get(jid) || jid;
        const sender = msg.key.fromMe ? 'You' : msg.pushName || 'someone';
        const preview = text.length > 300 ? text.slice(0, 300) + '…' : text;
        recent.unshift({ at: Date.now(), group, sender, text: preview, hits });
        recent.length = Math.min(recent.length, MAX_RECENT);
        await notify(`${group}: "${hits.join('", "')}"`, `${sender}: ${preview}`);
      } catch (e) {
        console.error('Error handling message:', e);
      }
    }
  });
}

async function refreshGroups() {
  if (!sock || status.connection !== 'open') throw new Error('Not connected to WhatsApp');
  const groups = Object.values(await sock.groupFetchAllParticipating());
  groupNames.clear();
  for (const g of groups) groupNames.set(g.id, g.subject);
}

// ---------- web UI ----------

if (!LIST_GROUPS) {
  startWeb({
    getState: () => ({
      status,
      config: publicConfig(cfg),
      groups: [...groupNames]
        .map(([id, name]) => ({ id, name, watched: isWatched(id) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      recent,
    }),
    saveConfig,
    testNotify: () => notify('WhatsApp Watch: test', 'If you can read this, notifications work. 🎉'),
    refreshGroups,
  });
}

const shutdown = () => {
  console.log('\nShutting down…');
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown); // docker stop

start();
