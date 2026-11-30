// Logins for the dashboard:
//  - the owner's password (uses the ALPACA_* keys from the env), and
//  - "Sign in with Alpaca" (OAuth): anyone with an Alpaca account gets their own bot
//    on their own PAPER account, with their own settings and activity feed.
// Plus token / secret-URL access for Claude (owner only).
// No extra dependencies: sessions are HMAC-signed cookies.
import crypto from 'node:crypto';
import { config, oauthEnabled } from './config.js';
import { runAs } from './context.js';
import { getAccount, saveAccount, deleteAccount, countAccounts } from './accounts.js';

const COOKIE = 'tb_session';
const STATE_COOKIE = 'tb_oauth_state';
const OWNER = 'owner';
const SESSION_DAYS = 30;
// Without SESSION_SECRET, sessions are signed with a key derived from the password,
// so changing the password logs everyone out.
const key = () => config.sessionSecret || crypto.createHash('sha256').update(`tb:${config.dashboardPassword}`).digest('hex');

export const passwordEnabled = () => !!config.dashboardPassword;
export const loginEnabled = () => passwordEnabled() || oauthEnabled;

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

const sign = (value) => crypto.createHmac('sha256', key()).update(value).digest('base64url');

function readCookie(req, name) {
  for (const part of (req.get('cookie') || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

// Cookie: <who>.<expires>.<sig>. Older cookies were <expires>.<sig> and meant the owner.
function sessionWho(req) {
  const raw = readCookie(req, COOKIE);
  if (!raw) return null;
  const parts = raw.split('.');
  const [who, expires, sig] = parts.length === 2 ? [OWNER, ...parts] : parts;
  const signed = parts.length === 2 ? expires : `${who}.${expires}`;
  if (!sig || !safeEqual(sig, sign(signed)) || !(Number(expires) > Date.now())) return null;
  return who;
}

function setSession(req, res, who) {
  const expires = String(Date.now() + SESSION_DAYS * 86400000);
  const value = `${who}.${expires}`;
  res.cookie(COOKIE, `${value}.${sign(value)}`, {
    httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: SESSION_DAYS * 86400000, path: '/',
  });
}

function validToken(req) {
  if (!config.dashboardToken) return false;
  const given = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  return !!given && safeEqual(given, config.dashboardToken);
}

// Who is this request? { owner: true }, { user } for an Alpaca sign-in, or null.
export function whoIs(req) {
  if (!loginEnabled() && !config.dashboardToken) return { owner: true }; // local use, nothing configured
  if (validToken(req)) return { owner: true };
  const who = sessionWho(req);
  if (!who) return null;
  if (who === OWNER) return passwordEnabled() ? { owner: true } : null;
  if (!oauthEnabled) return null;
  const user = getAccount(who); // null after "Disconnect"
  return user ? { user } : null;
}
export const isAuthed = (req) => !!whoIs(req);

// Runs the rest of the request as that person, so every broker call, setting and
// activity entry belongs to their own account.
export function requireAuth(req, res, next) {
  const who = whoIs(req);
  if (!who) return res.status(401).json({ error: 'Not logged in' });
  req.who = who;
  return who.user ? runAs(who.user, next) : next();
}

// Pages: send people to the login screen instead of a JSON error.
export function requirePageAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.redirect('/login');
}

// Simple brute-force protection: 10 wrong passwords per IP per 15 minutes.
const attempts = new Map();
function tooMany(ip) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || now - a.start > 15 * 60000) return false;
  return a.count >= 10;
}
function recordFailure(ip) {
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || now - a.start > 15 * 60000) attempts.set(ip, { start: now, count: 1 });
  else a.count++;
}

export function handleLogin(req, res) {
  const ip = req.ip;
  if (!passwordEnabled()) return res.redirect(loginEnabled() ? '/login' : '/');
  if (tooMany(ip)) return res.redirect('/login?error=locked');
  if (!safeEqual(req.body?.password ?? '', config.dashboardPassword)) {
    recordFailure(ip);
    return res.redirect('/login?error=wrong');
  }
  attempts.delete(ip);
  setSession(req, res, OWNER);
  res.redirect('/');
}

export const loginOptions = () => ({ password: passwordEnabled(), alpaca: oauthEnabled });

// ---------- Sign in with Alpaca (OAuth 2.0 authorization code flow) ----------
// Docs: https://docs.alpaca.markets/us/docs/using-oauth2-and-trading-api
const SCOPES = 'account:write trading data';
const redirectUri = (req) => config.alpaca.oauth.redirectUri || `${req.protocol}://${req.get('host')}/auth/alpaca/callback`;

export function startAlpacaLogin(req, res) {
  if (!oauthEnabled) return res.redirect('/login');
  const state = crypto.randomBytes(16).toString('hex');
  res.cookie(STATE_COOKIE, state, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 10 * 60000, path: '/auth/alpaca' });
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: config.alpaca.oauth.clientId,
    redirect_uri: redirectUri(req),
    state,
    scope: SCOPES,
    env: 'paper', // only ever ask for a paper account
  });
  res.redirect(`${config.alpaca.oauth.authorizeUrl}?${q}`);
}

async function exchangeCode(code, req) {
  const res = await fetch(config.alpaca.oauth.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, client_id: config.alpaca.oauth.clientId,
      client_secret: config.alpaca.oauth.clientSecret, redirect_uri: redirectUri(req),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`Alpaca token exchange failed (${res.status}): ${data.message || data.error || 'no token'}`);
  return data.access_token;
}

async function paperAccount(token) {
  const res = await fetch(`${config.alpaca.tradingUrl}/v2/account`, { headers: { Authorization: `Bearer ${token}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.id) throw new Error(`Couldn't read the Alpaca paper account (${res.status})`);
  return data;
}

export async function finishAlpacaLogin(req, res) {
  const fail = (why) => res.redirect(`/login?error=${why}`);
  if (!oauthEnabled) return res.redirect('/login');
  const expected = readCookie(req, STATE_COOKIE);
  res.clearCookie(STATE_COOKIE, { path: '/auth/alpaca' });
  const { code, state, error } = req.query;
  if (error) return fail('denied');
  if (!code || !state || !expected || !safeEqual(state, expected)) return fail('state');
  try {
    const token = await exchangeCode(String(code), req);
    const acct = await paperAccount(token);
    const max = config.alpaca.oauth.maxUsers;
    if (max && !getAccount(acct.id) && countAccounts() >= max) return fail('full');
    saveAccount({ id: acct.id, accountNumber: acct.account_number, token });
    setSession(req, res, acct.id);
    res.redirect('/');
  } catch (e) {
    console.error('Sign in with Alpaca failed:', e.message);
    fail('alpaca');
  }
}

// Forget this person's Alpaca token. Their bot stops; they can sign in again any time.
export function disconnectAlpaca(req, res) {
  const who = whoIs(req);
  if (who?.user) deleteAccount(who.user.id);
  res.clearCookie(COOKIE, { path: '/' });
  res.redirect('/login?disconnected=1');
}

export function handleLogout(req, res) {
  res.clearCookie(COOKIE, { path: '/' });
  res.redirect('/login');
}

// MCP access: Bearer token (Claude Code / custom clients) or /mcp/<MCP_SECRET> (claude.ai).
export function mcpAllowed(req) {
  if (req.params.secret !== undefined) return !!config.mcpSecret && safeEqual(req.params.secret, config.mcpSecret);
  if (!loginEnabled() && !config.dashboardToken && !config.mcpSecret) return true; // local use (owner only: MCP never acts for Alpaca sign-ins)
  return validToken(req);
}
