import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'tbot-oauth-'));
process.env.DATA_DIR = DATA;
process.env.ALPACA_KEY_ID = '';
process.env.ALPACA_SECRET_KEY = '';
process.env.DASHBOARD_PASSWORD = 'owner pw';
process.env.MCP_SECRET = 'mcp-secret-value';
process.env.SESSION_SECRET = 'test-session-secret';
process.env.ALPACA_OAUTH_CLIENT_ID = 'client-123';
process.env.ALPACA_OAUTH_CLIENT_SECRET = 'shh';

// Fake Alpaca: token endpoint plus a paper account per token.
const realFetch = globalThis.fetch;
const alpacaCalls = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (!u.includes('alpaca.markets')) return realFetch(url, opts);
  alpacaCalls.push({ url: u, opts });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  if (u === 'https://api.alpaca.markets/oauth/token') {
    const p = new URLSearchParams(String(opts.body));
    if (p.get('code') !== 'good-code' || p.get('client_secret') !== 'shh') return json({ message: 'bad code' }, 401);
    return json({ access_token: 'tok-alice', token_type: 'bearer', scope: 'account:write trading data' });
  }
  const auth = opts.headers?.Authorization;
  if (auth !== 'Bearer tok-alice') return json({ message: 'unauthorized' }, 401);
  if (u.endsWith('/v2/account')) return json({ id: 'acct-alice', account_number: 'PA123', cash: '5000', equity: '5100', buying_power: '10000', last_equity: '5000', status: 'ACTIVE' });
  if (u.endsWith('/v2/clock')) return json({ is_open: false, next_open: 'x', next_close: 'y' });
  return json({ message: 'not mocked' }, 404);
};

const { app } = await import('../src/server.js');

test('sign in with Alpaca gives each person their own paper account and settings', async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p, headers = {}) => fetch(base + p, { headers, redirect: 'manual' });
  const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    assert.deepEqual(await (await get('/auth/options')).json(), { password: true, alpaca: true });

    // Step 1: off to Alpaca, paper only, with a state cookie.
    const start = await get('/auth/alpaca');
    assert.equal(start.status, 302);
    const loc = new URL(start.headers.get('location'));
    assert.equal(loc.origin + loc.pathname, 'https://app.alpaca.markets/oauth/authorize');
    assert.equal(loc.searchParams.get('env'), 'paper');
    assert.equal(loc.searchParams.get('client_id'), 'client-123');
    assert.equal(loc.searchParams.get('redirect_uri'), `${base}/auth/alpaca/callback`);
    const state = loc.searchParams.get('state');
    const stateCookie = start.headers.get('set-cookie').split(';')[0];
    assert.equal(stateCookie, `tb_oauth_state=${state}`);

    // Forged callbacks are refused.
    assert.equal((await get(`/auth/alpaca/callback?code=good-code&state=${state}`)).headers.get('location'), '/login?error=state');
    assert.equal((await get('/auth/alpaca/callback?code=good-code&state=other', { cookie: stateCookie })).headers.get('location'), '/login?error=state');
    assert.equal((await get('/auth/alpaca/callback?error=access_denied', { cookie: stateCookie })).headers.get('location'), '/login?error=denied');
    assert.equal((await get(`/auth/alpaca/callback?code=bad&state=${state}`, { cookie: stateCookie })).headers.get('location'), '/login?error=alpaca');

    // Step 2: Alpaca sends them back with a code.
    const done = await get(`/auth/alpaca/callback?code=good-code&state=${state}`, { cookie: stateCookie });
    assert.equal(done.headers.get('location'), '/');
    const cookie = done.headers.getSetCookie().find((c) => c.startsWith('tb_session=')).split(';')[0];

    // The token is stored encrypted, never in plain text.
    const stored = fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8');
    assert.ok(stored.includes('acct-alice') && !stored.includes('tok-alice'));

    // Their dashboard talks to Alpaca paper with their token, and hides the owner's Claude link.
    const status = await (await get('/api/status', { cookie })).json();
    assert.equal(status.alpacaAccount, 'PA123');
    assert.equal(status.owner, false);
    assert.equal(status.mcpUrl, null);
    assert.equal(status.demoMode, false);
    const acct = await (await get('/api/account', { cookie })).json();
    assert.equal(acct.mode, 'paper');
    assert.equal(acct.equity, 5100);
    assert.ok(alpacaCalls.some((c) => c.url === 'https://paper-api.alpaca.markets/v2/account'));

    // Settings are per person: Alice turning her bot on leaves the owner's alone.
    assert.equal((await (await post('/api/bot', { enabled: true }, { cookie })).json()).enabled, true);
    const ownerLogin = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=owner+pw' });
    const ownerCookie = ownerLogin.headers.get('set-cookie').split(';')[0];
    const ownerStatus = await (await get('/api/status', { cookie: ownerCookie })).json();
    assert.equal(ownerStatus.bot.enabled, false);
    assert.equal(ownerStatus.owner, true);
    assert.equal(ownerStatus.demoMode, true);
    assert.ok(ownerStatus.mcpUrl.endsWith('/mcp/mcp-secret-value'));
    assert.ok(fs.existsSync(path.join(DATA, 'users', 'acct-alice', 'bot.json')));
    const aliceActivity = await (await get('/api/activity', { cookie })).json();
    assert.ok(aliceActivity.some((a) => a.action === 'bot-enabled'));
    assert.ok(!(await (await get('/api/activity', { cookie: ownerCookie })).json()).some((a) => a.action === 'bot-enabled'));

    // A session for someone else can't be forged by editing the cookie.
    assert.equal((await get('/api/status', { cookie: cookie.replace('acct-alice', 'owner') })).status, 401);

    // Disconnect forgets the token and ends the session.
    const bye = await fetch(`${base}/auth/alpaca/disconnect`, { method: 'POST', redirect: 'manual', headers: { cookie } });
    assert.equal(bye.headers.get('location'), '/login?disconnected=1');
    assert.equal((await get('/api/status', { cookie })).status, 401);
    assert.ok(!fs.readFileSync(path.join(DATA, 'accounts.json'), 'utf8').includes('acct-alice'));
  } finally {
    server.close();
  }
});
