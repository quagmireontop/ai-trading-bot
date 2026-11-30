// Tiny JSON-file store shared by the website process and the MCP process,
// so a trade Claude makes over MCP shows up on the website and vice versa.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { currentUser, runAs } from './context.js';

fs.mkdirSync(DATA_DIR, { recursive: true });

// The owner's files live in DATA_DIR as before; each Alpaca sign-in gets its own folder.
function dir() {
  const u = currentUser();
  return u ? path.join(DATA_DIR, 'users', String(u.id).replace(/[^a-zA-Z0-9_-]/g, '')) : DATA_DIR;
}

export function read(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir(), `${name}.json`), 'utf8'));
  } catch {
    return fallback;
  }
}

export function write(name, value) {
  fs.mkdirSync(dir(), { recursive: true });
  const file = path.join(dir(), `${name}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

export function logActivity(source, action, details = {}) {
  const log = read('activity', []);
  const entry = { time: new Date().toISOString(), source, action, ...details };
  log.unshift(entry);
  write('activity', log.slice(0, 500));
  const user = currentUser(); // keep the alert going to the right person's phone
  import('./notify.js').then((m) => runAs(user, () => m.notifyActivity(entry))).catch(() => {});
  return entry;
}

export function getActivity(limit = 50) {
  return read('activity', []).slice(0, limit);
}
