#!/usr/bin/env node
// Watches WhatsApp groups for keywords and sends a notification when one appears.
// Uses Baileys (talks to WhatsApp's multi-device protocol directly, no browser).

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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LIST_GROUPS = process.argv.includes('--list-groups');
// --phone 15551234567  (country code + number, digits only) -> link with a pairing code instead of a QR
const phoneArg = process.argv.indexOf('--phone');
const PHONE = (phoneArg > -1 ? process.argv[phoneArg + 1] : process.env.WA_PHONE || '').replace(/\D/g, '');
const DATA_DIR = process.env.DATA_DIR || __dirname; // holds config.json, auth/, qr.png
const QR_PNG = path.join(DATA_DIR, 'qr.png');
let qrOpened = false;
let pairingRequested = false;
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const AUTH_DIR = path.join(DATA_DIR, 'auth');

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    if (LIST_GROUPS) return { groups: [], terms: [], notify: {} };
    console.error(`Missing ${CONFIG_PATH} — copy config.example.json there and edit it.`);
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  cfg.groups = cfg.groups || [];
  cfg.terms = cfg.terms || [];
  cfg.notify = cfg.notify || {};
  return cfg;
}

// "/pattern/flags" -> RegExp; anything else -> case-insensitive literal match.
function compileTerm(term) {
  const m = /^\/(.+)\/([a-z]*)$/.exec(term);
  if (m) return { label: term, re: new RegExp(m[1], m[2]) };
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { label: term, re: new RegExp(escaped, 'i') };
}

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

async function notify(cfg, title, body) {
  console.log(`\n🔔 ${title}\n${body}\n`);

  if (cfg.notify.desktop !== false) {
    execFile('notify-send', ['-u', 'critical', '-a', 'WhatsApp Watch', title, body], (err) => {
      if (err && err.code !== 'ENOENT') console.error('notify-send failed:', err.message);
    });
  }

  if (cfg.notify.ntfyTopic) {
    const server = cfg.notify.ntfyServer || 'https://ntfy.sh';
    try {
      const res = await fetch(`${server}/${encodeURIComponent(cfg.notify.ntfyTopic)}`, {
        method: 'POST',
        headers: { Title: encodeURIComponent(title), Priority: 'high', Tags: 'speech_balloon' },
        body,
      });
      if (!res.ok) console.error(`ntfy returned HTTP ${res.status}`);
    } catch (e) {
      console.error('ntfy failed:', e.message);
    }
  }
}

const cfg = loadConfig();
const terms = cfg.terms.map(compileTerm);
const wanted = new Set(cfg.groups.map((g) => g.trim().toLowerCase()));
const groupNames = new Map(); // jid -> subject

const isWatched = (jid) =>
  wanted.has(jid.toLowerCase()) || wanted.has((groupNames.get(jid) || '').trim().toLowerCase());

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

  const sock = makeWASocket({
    version,
    auth: state,
    browser: Browsers.ubuntu('Desktop'),
    logger: pino({ level: 'silent' }),
    syncFullHistory: false,
    markOnlineOnConnect: false, // don't show you as "online" / suppress phone notifications
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr && PHONE && !pairingRequested) {
      pairingRequested = true;
      try {
        const code = await sock.requestPairingCode(PHONE);
        console.log(`\nPairing code: ${code.match(/.{1,4}/g).join('-')}`);
        console.log('On your phone: WhatsApp → Settings → Linked devices → Link a device →');
        console.log('"Link with phone number instead", then type the code above.\n');
      } catch (e) {
        console.error('Could not get a pairing code:', e.message);
      }
    } else if (qr && !PHONE) {
      await QRCode.toFile(QR_PNG, qr, { width: 600, margin: 4 });
      console.log(`\nQR saved to ${QR_PNG} (it refreshes every ~20s — the image file is updated too).`);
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
        setTimeout(start, 3000);
        return;
      }
      console.log(`Connection closed (${DisconnectReason[code] || code || 'unknown'}), reconnecting…`);
      setTimeout(start, code === DisconnectReason.restartRequired ? 0 : 3000);
    }

    if (connection === 'open') {
      fs.rmSync(QR_PNG, { force: true });
      const groups = Object.values(await sock.groupFetchAllParticipating());
      for (const g of groups) groupNames.set(g.id, g.subject);

      if (LIST_GROUPS) {
        console.log(`\nYour groups (${groups.length}):`);
        for (const g of groups.sort((a, b) => a.subject.localeCompare(b.subject))) {
          console.log(`  ${g.subject}    [${g.id}]`);
        }
        sock.end(undefined);
        process.exit(0);
      }

      const watching = groups.filter((g) => isWatched(g.id));
      console.log(`Connected. Watching ${watching.length}/${wanted.size} group(s): ${watching.map((g) => g.subject).join(', ') || '(none)'}`);
      if (watching.length < wanted.size) {
        console.warn('Some configured groups were not found — run `npm run groups` to see exact names.');
      }
      console.log(`Terms: ${terms.map((t) => t.label).join(', ')}`);
      if (cfg.includeOwn) console.log('includeOwn is on: your own messages will trigger alerts too.');
    }
  });

  sock.ev.on('groups.update', (updates) => {
    for (const u of updates) if (u.id && u.subject) groupNames.set(u.id, u.subject);
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    // 'notify' = live messages. Your own messages can also arrive as 'append'.
    if (type !== 'notify' && !(cfg.includeOwn && type === 'append')) return;
    for (const msg of messages) {
      try {
        const jid = msg.key.remoteJid;
        if (!jid || !isJidGroup(jid) || !isWatched(jid)) continue;
        if (msg.key.fromMe && !cfg.includeOwn) continue;
        if (type === 'append' && !msg.key.fromMe) continue;

        const text = messageText(msg.message);
        const hits = terms.filter((t) => t.re.test(text)).map((t) => t.label);
        if (hits.length === 0) continue;

        const sender = msg.key.fromMe ? 'You' : msg.pushName || 'someone';
        const preview = text.length > 300 ? text.slice(0, 300) + '…' : text;
        await notify(cfg, `${groupNames.get(jid) || jid}: "${hits.join('", "')}"`, `${sender}: ${preview}`);
      } catch (e) {
        console.error('Error handling message:', e);
      }
    }
  });
}

const shutdown = () => {
  console.log('\nShutting down…');
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown); // docker stop

start();
