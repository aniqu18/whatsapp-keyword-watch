#!/usr/bin/env node
// Prompts for a password (hidden) and stores only its hash.
// Usage: npm run hash-password            -> writes secrets/web_password
//        npm run hash-password -- --print -> just prints the hash
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { hashPassword } from './web.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function ask(prompt) {
  return new Promise((resolve) => {
    process.stderr.write(prompt);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let data = '';
      stdin.on('data', (c) => (data += c)).on('end', () => resolve(data.split('\n')[0]));
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    let pw = '';
    const onData = (buf) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stderr.write('\n');
          return resolve(pw);
        }
        if (ch === '\u0003') process.exit(130); // Ctrl+C
        if (ch === '\u007f' || ch === '\b') pw = pw.slice(0, -1);
        else pw += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const pw = await ask('New web UI password: ');
if (pw.length < 8) {
  console.error('Use at least 8 characters.');
  process.exit(1);
}
if (process.stdin.isTTY && (await ask('Repeat it: ')) !== pw) {
  console.error("Passwords don't match.");
  process.exit(1);
}
const hash = hashPassword(pw);

if (process.argv.includes('--print')) {
  console.log(hash);
} else {
  const dir = path.join(__dirname, 'secrets');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'web_password');
  fs.writeFileSync(file, hash + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  console.log(`Saved password hash to ${file}`);
}
