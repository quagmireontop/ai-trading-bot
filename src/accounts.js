// People who signed in with Alpaca, and their OAuth tokens. Tokens are encrypted
// at rest with SESSION_SECRET, so a copy of the data folder alone can't trade.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config.js';

const FILE = () => path.join(DATA_DIR, 'accounts.json');
const encKey = () => crypto.createHash('sha256').update(`tb-token:${config.sessionSecret}`).digest();

function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64url')).join('.');
}
function decrypt(blob) {
  try {
    const [iv, tag, data] = blob.split('.').map((s) => Buffer.from(s, 'base64url'));
    const d = crypto.createDecipheriv('aes-256-gcm', encKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch {
    return null; // SESSION_SECRET changed: the person just signs in again
  }
}

function load() {
  try { return JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch { return {}; }
}
function save(all) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${FILE()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, FILE());
}

const view = (a) => {
  const token = a && decrypt(a.token);
  return token ? { id: a.id, accountNumber: a.accountNumber, token } : null;
};

export const countAccounts = () => Object.keys(load()).length;
export const getAccount = (id) => view(load()[id]);
export const listAccounts = () => Object.values(load()).map(view).filter(Boolean);

export function saveAccount({ id, accountNumber, token }) {
  const all = load();
  const now = new Date().toISOString();
  all[id] = { id, accountNumber, token: encrypt(token), createdAt: all[id]?.createdAt || now, lastLogin: now };
  save(all);
  return view(all[id]);
}

export function deleteAccount(id) {
  const all = load();
  delete all[id];
  save(all);
}
