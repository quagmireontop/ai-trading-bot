// Turns news sentiment + price momentum into buy/sell/hold signals, and runs the
// optional autonomous bot loop. Everything here only ever trades the paper account.
import { config } from './config.js';
import * as broker from './broker.js';
import { fetchAllNews } from './news.js';
import { summarizeTrends } from './trends.js';
import { read, write, logActivity, getActivity } from './store.js';
import { currentUser, runAs } from './context.js';
import { listAccounts } from './accounts.js';
import { scan, parseQuery } from './screener.js';
import * as codex from './codex.js';

const clamp = (x, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, x));
const sma = (arr) => arr.reduce((s, x) => s + x, 0) / arr.length;

export async function getTrends() {
  const { articles, at, errors } = await fetchAllNews();
  return { fetchedAt: new Date(at).toISOString(), ...summarizeTrends(articles), sourceErrors: errors };
}

export async function analyzeSymbol(symbol, articles) {
  symbol = symbol.toUpperCase();
  articles ??= (await fetchAllNews()).articles;
  const related = articles.filter((a) => a.tickers.includes(symbol));
  const newsSentiment = related.length ? related.reduce((s, a) => s + a.sentiment, 0) / related.length : 0;
  const newsScore = newsSentiment * Math.min(1, related.length / 3); // more coverage = more confidence

  let momentumPct = 0;
  try {
    const closes = (await broker.getBars(symbol, 25)).map((b) => b.c);
    if (closes.length >= 20) momentumPct = ((sma(closes.slice(-5)) - sma(closes.slice(-20))) / sma(closes.slice(-20))) * 100;
  } catch { /* no price data: rely on news only */ }
  const momentumScore = clamp(momentumPct / 5);

  const score = +(0.6 * newsScore + 0.4 * momentumScore).toFixed(2);
  const action = score > 0.3 ? 'buy' : score < -0.3 ? 'sell' : 'hold';
  const reasons = [
    `${related.length} recent headline(s), average sentiment ${newsSentiment.toFixed(2)}`,
    `5-day vs 20-day price trend ${momentumPct >= 0 ? '+' : ''}${momentumPct.toFixed(2)}%`,
  ];
  return { symbol, action, score, newsSentiment: +newsSentiment.toFixed(2), mentions: related.length, momentumPct: +momentumPct.toFixed(2), reasons, headlines: related.slice(0, 3).map((a) => a.title) };
}

export async function getSignals(symbols = config.bot.watchlist) {
  const { articles } = await fetchAllNews();
  const signals = await Promise.all(symbols.map((s) => analyzeSymbol(s, articles)));
  return signals.sort((a, b) => Math.abs(b.score) - Math.abs(a.score));
}

// ---------- Autonomous bot ----------
// The on/off switch lives in the shared store, so the website, Claude (via MCP)
// and the AUTO_TRADE env var all control the same bot. The website process runs
// the scheduler that actually executes cycles.
const today = () => new Date().toISOString().slice(0, 10);

const DEFAULT_SCREEN = { universe: 'large_caps', order: 'return_20d', dir: 'desc', top: 5, rebalanceDays: 21 };
const DEFAULT_BUDGET = 10000;
const RISK_DEFAULTS = { enabled: true, stopLossPct: 8, takeProfitPct: 20, scope: 'bot', cooldownDays: 5 };
const RISK_CHECK_MINUTES = 5;
const riskSettings = (s) => ({ ...RISK_DEFAULTS, ...(s.risk || {}) });
const addDays = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

// Symbols the bot bought itself. Older installs didn't record this, so seed it
// from the bot's own orders in the activity log plus the screen's holdings.
function ownedSet(s) {
  if (Array.isArray(s.owned)) return new Set(s.owned);
  const owned = new Set(s.managed || []);
  for (const e of getActivity(500).reverse()) {
    if (e.source !== 'bot' || e.action !== 'order') continue;
    if (e.side === 'buy') owned.add(e.symbol); else owned.delete(e.symbol);
  }
  return owned;
}
// After a stop-loss or take-profit, don't buy the same stock straight back.
const coolingDown = (s, sym) => (s.cooldown?.[sym] || '') >= today();
// Trading days -> calendar days, roughly (5 trading days per week).
const nextRebalance = (s) => {
  if (!s.lastRebalance) return null;
  const days = Math.ceil((s.screen?.rebalanceDays ?? 21) * 7 / 5);
  return new Date(new Date(s.lastRebalance).getTime() + days * 86400000).toISOString();
};

export function botStatus() {
  const s = read('bot', {});
  const mode = s.mode === 'codex' ? 'codex' : s.mode === 'screen' && s.screen?.q ? 'screen' : 'signals';
  return {
    enabled: s.enabled ?? (currentUser() ? false : config.bot.autoTrade), // AUTO_TRADE is the owner's default only
    mode,
    intervalMinutes: config.bot.intervalMinutes,
    maxPositionUsd: config.bot.maxPositionUsd,
    maxOrdersPerDay: config.bot.maxOrdersPerDay,
    watchlist: config.bot.watchlist,
    lastRun: s.lastRun || null,
    ordersToday: s.day === today() ? s.ordersToday : 0,
    risk: { ...riskSettings(s), lastCheck: s.lastRiskCheck || null },
    ...(mode === 'screen' && {
      screen: s.screen,
      budget: s.budget ?? DEFAULT_BUDGET,
      perPickUsd: Math.min((s.budget ?? DEFAULT_BUDGET) / s.screen.top, config.bot.maxPositionUsd),
      managed: s.managed || [],
      lastRebalance: s.lastRebalance || null,
      nextRebalance: nextRebalance(s),
    }),
    ...(mode === 'codex' && {
      codex: {
        name: codex.NAME, symbol: codex.SYMBOL, timeframe: '1 hour', perTradeUsd: config.bot.maxPositionUsd, checkEveryMinutes: CODEX_CHECK_MINUTES,
        lastBar: s.codex?.lastBar || null,
        ...(s.codex?.entry && { entry: s.codex.entry, highest: s.codex.high, trailStop: codex.trailStop(s.codex.entry, s.codex.high, s.codex.dist) }),
      },
    }),
    paperOnly: true,
  };
}

// Switch what the bot trades: 'signals' (news + momentum on the watchlist),
// 'screen' (hold the top N results of a screener query, rebalanced on a schedule)
// or 'codex' (sean's Codex rebalanced strategy on LTC/USD, see codex.js).
export function setBotStrategy({ mode, q, universe, order, dir, top, rebalanceDays, budget }, source) {
  const s = read('bot', {});
  if (mode === 'codex') {
    write('bot', { ...s, mode: 'codex' });
    logActivity(source, 'bot-strategy', { mode: 'codex', name: codex.NAME });
  } else if (mode === 'screen') {
    if (!q || !String(q).trim()) throw new Error('A screen query is required, e.g. "rsi_14 < 30 and close > sma_200"');
    parseQuery(q); // throws on a bad query before we save it
    const screen = {
      ...DEFAULT_SCREEN, ...(s.screen || {}),
      q: String(q).trim(),
      ...(universe && { universe }), ...(order && { order }), ...(dir && { dir }),
      ...(top && { top: Math.max(1, Math.min(20, Math.floor(top))) }),
      ...(rebalanceDays && { rebalanceDays: Math.max(1, Math.min(126, Math.floor(rebalanceDays))) }),
    };
    const changed = JSON.stringify(screen) !== JSON.stringify(s.screen);
    write('bot', { ...s, mode: 'screen', screen, budget: budget ? Math.max(100, +budget) : (s.budget ?? DEFAULT_BUDGET), ...(changed && { lastRebalance: null }) });
    logActivity(source, 'bot-strategy', { mode: 'screen', q: screen.q, top: screen.top, rebalanceDays: screen.rebalanceDays });
  } else {
    write('bot', { ...s, mode: 'signals' });
    logActivity(source, 'bot-strategy', { mode: 'signals' });
  }
  return botStatus();
}

async function runScreenCycle(source, state, held, actions, { force = false } = {}) {
  const s = botStatus();
  const due = force || !s.lastRebalance || Date.now() >= new Date(s.nextRebalance).getTime();
  if (!due) {
    actions.push({ note: `Holding screen picks until the next rebalance on ${s.nextRebalance.slice(0, 10)}.` });
    return { rebalanced: false };
  }
  const { q, universe, order, dir, top } = s.screen;
  const res = await scan({ q, universe, order, dir, limit: top });
  const picks = res.results.map((r) => r.ticker);
  const managed = new Set(s.managed);
  const reason = `screen: ${q} (top ${top} by ${order})`;

  // Only ever sell what the bot itself bought, never your other holdings.
  for (const sym of [...managed]) {
    if (picks.includes(sym)) continue;
    if (!held.has(sym)) { managed.delete(sym); continue; }
    if (state.ordersToday >= config.bot.maxOrdersPerDay) { actions.push({ note: 'Daily order limit reached.' }); break; }
    try {
      const qty = held.get(sym).qty;
      const o = await broker.placeOrder({ symbol: sym, side: 'sell', qty });
      state.ordersToday++;
      managed.delete(sym);
      state.owned.delete(sym);
      actions.push({ symbol: sym, side: 'sell', orderId: o.id, note: 'dropped out of the screen' });
      logActivity(source, 'order', { symbol: sym, side: 'sell', qty, reason: `${reason}; no longer a pick` });
    } catch (e) { actions.push({ symbol: sym, error: e.message }); }
  }
  for (const sym of picks) {
    if (held.has(sym)) { if (!managed.has(sym)) actions.push({ symbol: sym, note: 'already held outside the bot; skipped' }); continue; }
    if (coolingDown(state, sym)) { actions.push({ symbol: sym, note: `sold by stop-loss/take-profit recently; not buying back until after ${state.cooldown[sym]}` }); continue; }
    if (state.ordersToday >= config.bot.maxOrdersPerDay) { actions.push({ note: 'Daily order limit reached.' }); break; }
    try {
      const notional = Math.floor(s.perPickUsd);
      const o = await broker.placeOrder({ symbol: sym, side: 'buy', notional });
      state.ordersToday++;
      managed.add(sym);
      state.owned.add(sym);
      actions.push({ symbol: sym, side: 'buy', orderId: o.id, notional });
      logActivity(source, 'order', { symbol: sym, side: 'buy', notional, reason });
    } catch (e) { actions.push({ symbol: sym, error: e.message }); }
  }
  // Only count it as rebalanced if every pick got handled (limit hits retry next cycle).
  const complete = !actions.some((a) => a.note === 'Daily order limit reached.');
  return { rebalanced: complete, picks, managed: [...managed], asOf: res.asOf };
}

// ---------- Codex strategy (LTC/USD, hourly) ----------
// Crypto trades around the clock, so this ignores the stock market's hours. The
// scheduler runs it every minute so the trailing stop is checked often; buy and
// short signals are only acted on once per new hourly bar.
const CODEX_CHECK_MINUTES = 1;
const CODEX_HOURS = 400; // enough history for SMA 150 plus warm-up
const codexPositionSymbol = () => (broker.isDemo() ? codex.SYMBOL : codex.SYMBOL.replace('/', ''));

async function runCodexCycle(source, state, actions) {
  const before = actions.length;
  const p = codex.resolveParams();
  const bars = await broker.getCryptoBars(codex.SYMBOL, CODEX_HOURS);
  if (bars.length < p.smaLen + 2) { actions.push({ note: `Not enough ${codex.SYMBOL} price history yet (${bars.length} hourly bars).` }); return { newBar: false }; }
  const ind = codex.indicators(bars, p);
  const bar = ind.at(-1);
  const prev = state.codex || {};
  let c = { ...prev };
  const newBar = c.lastBar !== bar.t;
  const posSym = codexPositionSymbol();
  const anyPos = (await broker.getPositions()).find((x) => broker.sameSymbol(x.symbol, codex.SYMBOL) && x.qty > 0);
  // Only ever manage Litecoin the bot bought itself, never coins you bought.
  const pos = anyPos && state.owned.has(posSym) ? anyPos : null;
  const price = await broker.getCryptoPrice(codex.SYMBOL);

  if (!pos && c.entry) c = { lastBar: c.lastBar }; // sold some other way (by hand, stop-loss)
  if (pos) {
    if (!c.entry) c = { ...c, entry: pos.avgPrice, entryAt: new Date().toISOString(), high: pos.avgPrice, dist: bar.trail };
    const barHighs = bars.filter((b) => b.t > c.entryAt).map((b) => b.h);
    c.high = Math.max(c.high, price, ...barHighs);
    const stop = codex.trailStop(c.entry, c.high, c.dist);
    let why = null;
    if (stop != null && price <= stop) why = `Codex trailing stop: ${codex.SYMBOL} at ${price} fell to the stop ${stop.toFixed(4)} (high ${c.high}, trail ${c.dist.toFixed(4)})`;
    else if (newBar && bar.short) why = `Codex short signal on the ${bar.t.slice(11, 16)} UTC bar: EMA 9 crossed below VWAP under SMA ${p.smaLen}. Selling to cash (Alpaca can't short crypto)`;
    if (why) {
      try {
        const o = await broker.placeOrder({ symbol: codex.SYMBOL, side: 'sell', qty: pos.qty });
        state.ordersToday++;
        state.owned.delete(posSym);
        c = { lastBar: c.lastBar };
        actions.push({ symbol: codex.SYMBOL, side: 'sell', orderId: o.id, note: why });
        logActivity(source, 'order', { symbol: codex.SYMBOL, side: 'sell', qty: pos.qty, reason: why });
      } catch (e) { actions.push({ symbol: codex.SYMBOL, error: `${why}; sell failed: ${e.message}` }); }
    } else if (newBar) c.dist = bar.trail; // the script re-sets the trail with the latest ATR each bar
  }

  const holding = !!c.entry;
  if (newBar && bar.long && !holding && anyPos && !pos) actions.push({ symbol: codex.SYMBOL, note: `Codex buy signal skipped: you already hold ${codex.SYMBOL} outside the bot` });
  else if (newBar && bar.long && !holding) {
    const why = `Codex buy signal on the ${bar.t.slice(11, 16)} UTC bar: EMA 9 crossed above VWAP, close above SMA ${p.smaLen}, RSI ${bar.rsi.toFixed(1)} under ${p.rsiLongMax}`;
    if (coolingDown(state, posSym)) actions.push({ symbol: codex.SYMBOL, note: `${why}; skipped, sold by stop-loss/take-profit recently` });
    else if (state.ordersToday >= config.bot.maxOrdersPerDay) actions.push({ note: 'Daily order limit reached.' });
    else {
      try {
        const notional = Math.floor(config.bot.maxPositionUsd);
        const o = await broker.placeOrder({ symbol: codex.SYMBOL, side: 'buy', notional });
        state.ordersToday++;
        state.owned.add(posSym);
        c = { lastBar: c.lastBar, entry: price, entryAt: new Date().toISOString(), high: price, dist: bar.trail };
        actions.push({ symbol: codex.SYMBOL, side: 'buy', orderId: o.id, notional, note: why });
        logActivity(source, 'order', { symbol: codex.SYMBOL, side: 'buy', notional, reason: why });
      } catch (e) { actions.push({ symbol: codex.SYMBOL, error: `${why}; buy failed: ${e.message}` }); }
    }
  }
  if (actions.length === before) actions.push({ note: c.entry ? `Holding ${codex.SYMBOL}; trailing stop ${codex.trailStop(c.entry, c.high, c.dist)?.toFixed(4) ?? 'not active yet'}.` : `No ${codex.SYMBOL} signal on the latest hourly bar.` });
  c.lastBar = bar.t;
  return { newBar, codex: c, price };
}

export async function runBotCycle(source = 'bot', { force = false } = {}) {
  const clock = await broker.getMarketClock().catch(() => ({ isOpen: false }));
  const mode = botStatus().mode;
  // Protect what's held before buying anything new.
  const actions = [];
  if (clock.isOpen) {
    try { actions.push(...(await checkRisk(source, { clock })).actions); } catch (e) { actions.push({ symbol: 'stop-loss check', error: e.message }); }
  }
  const signals = mode === 'signals' ? await getSignals() : [];
  const positions = await broker.getPositions();
  const held = new Map(positions.map((p) => [p.symbol, p]));
  let screenResult = null;
  let codexResult = null;

  const state = read('bot', {});
  if (state.day !== today()) Object.assign(state, { day: today(), ordersToday: 0 });
  state.owned = ownedSet(state);

  if (mode === 'codex') {
    try { codexResult = await runCodexCycle(source, state, actions); } catch (e) { actions.push({ symbol: codex.SYMBOL, error: e.message }); }
  } else if (!clock.isOpen) {
    actions.push({ note: 'Market is closed; no orders placed.' });
  } else if (mode === 'screen') {
    screenResult = await runScreenCycle(source, state, held, actions, { force });
  } else {
    for (const sig of signals) {
      if (state.ordersToday >= config.bot.maxOrdersPerDay) { actions.push({ note: 'Daily order limit reached.' }); break; }
      try {
        if (sig.action === 'buy' && !held.has(sig.symbol) && !coolingDown(state, sig.symbol)) {
          const notional = Math.floor(config.bot.maxPositionUsd * Math.min(1, sig.score));
          const order = await broker.placeOrder({ symbol: sig.symbol, side: 'buy', notional });
          state.ordersToday++;
          state.owned.add(sig.symbol);
          actions.push({ symbol: sig.symbol, side: 'buy', score: sig.score, orderId: order.id });
          logActivity(source, 'order', { symbol: sig.symbol, side: 'buy', notional, reason: sig.reasons.join('; ') });
        } else if (sig.action === 'sell' && held.has(sig.symbol)) {
          const qty = held.get(sig.symbol).qty;
          const order = await broker.placeOrder({ symbol: sig.symbol, side: 'sell', qty });
          state.ordersToday++;
          state.owned.delete(sig.symbol);
          actions.push({ symbol: sig.symbol, side: 'sell', score: sig.score, orderId: order.id });
          logActivity(source, 'order', { symbol: sig.symbol, side: 'sell', qty, reason: sig.reasons.join('; ') });
        }
      } catch (e) {
        actions.push({ symbol: sig.symbol, error: e.message });
      }
    }
  }
  // Re-read so a concurrent on/off toggle or strategy change is not overwritten.
  const latest = read('bot', {});
  const update = { day: state.day, ordersToday: state.ordersToday, lastRun: new Date().toISOString(), owned: [...state.owned] };
  if (screenResult?.managed && latest.mode === 'screen') {
    update.managed = screenResult.managed;
    if (screenResult.rebalanced) update.lastRebalance = new Date().toISOString();
  }
  if (codexResult?.codex && latest.mode === 'codex') update.codex = codexResult.codex;
  write('bot', { ...latest, ...update });
  // Codex checks its trailing stop every minute; only log the runs that matter.
  const quiet = mode === 'codex' && source === 'bot' && !codexResult?.newBar && !actions.some((a) => a.orderId || a.error);
  if (!quiet) logActivity(source, 'bot-cycle', { mode, ordersPlaced: actions.filter((a) => a.orderId).length, marketOpen: clock.isOpen, errors: actions.filter((a) => a.error).map((a) => `${a.symbol}: ${a.error}`) });
  return { ranAt: new Date().toISOString(), mode, marketOpen: clock.isOpen, actions, ...(mode === 'signals' ? { signals } : mode === 'codex' ? { codex: codexResult?.codex ?? null } : { screen: screenResult }) };
}

// Stop-loss / take-profit: sell a whole position once its gain or loss since
// purchase crosses the limits. These protective sells don't count toward the
// daily order cap. By default only stocks the bot bought are watched.
export async function checkRisk(source = 'bot', { clock } = {}) {
  const s = read('bot', {});
  const risk = riskSettings(s);
  const actions = [];
  if (!risk.enabled || (!risk.stopLossPct && !risk.takeProfitPct)) return { actions };
  clock ??= await broker.getMarketClock().catch(() => ({ isOpen: false }));
  if (!clock.isOpen) { write('bot', { ...read('bot', {}), lastRiskCheck: new Date().toISOString() }); return { actions }; }
  const owned = ownedSet(s);
  const sold = [];
  for (const p of await broker.getPositions()) {
    if (risk.scope === 'bot' && !owned.has(p.symbol)) continue;
    if (p.qty <= 0) continue; // never touch shorts
    const pct = p.unrealizedPlPct;
    let why = null;
    if (risk.stopLossPct && pct <= -risk.stopLossPct) why = `stop-loss: down ${Math.abs(pct).toFixed(1)}% (limit ${risk.stopLossPct}%)`;
    else if (risk.takeProfitPct && pct >= risk.takeProfitPct) why = `take-profit: up ${pct.toFixed(1)}% (target ${risk.takeProfitPct}%)`;
    if (!why) continue;
    try {
      const o = await broker.placeOrder({ symbol: p.symbol, side: 'sell', qty: p.qty });
      sold.push(p.symbol);
      actions.push({ symbol: p.symbol, side: 'sell', orderId: o.id, note: why });
      logActivity(source, 'order', { symbol: p.symbol, side: 'sell', qty: p.qty, reason: why });
    } catch (e) { actions.push({ symbol: p.symbol, error: `${why} sell failed: ${e.message}` }); }
  }
  const latest = read('bot', {});
  const cooldown = Object.fromEntries(Object.entries(latest.cooldown || {}).filter(([, d]) => d >= today()));
  for (const sym of sold) { owned.delete(sym); cooldown[sym] = addDays(risk.cooldownDays); }
  write('bot', {
    ...latest, owned: [...owned], cooldown, lastRiskCheck: new Date().toISOString(),
    ...(latest.managed && { managed: latest.managed.filter((m) => !sold.includes(m)) }),
  });
  if (actions.some((a) => a.error)) logActivity(source, 'error', { error: actions.filter((a) => a.error).map((a) => `${a.symbol}: ${a.error}`).join('; ') });
  return { actions };
}

export function setBotRisk({ enabled, stopLossPct, takeProfitPct, scope }, source) {
  const s = read('bot', {});
  const risk = riskSettings(s);
  const pctOrOff = (v, max, name) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = +v;
    if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`${name} must be between 0 (off) and ${max}`);
    return n;
  };
  const next = {
    ...risk,
    ...(enabled !== undefined && { enabled: !!enabled }),
    ...(pctOrOff(stopLossPct, 90, 'Stop-loss') !== undefined && { stopLossPct: +stopLossPct }),
    ...(pctOrOff(takeProfitPct, 1000, 'Take-profit') !== undefined && { takeProfitPct: +takeProfitPct }),
    ...(scope && { scope: scope === 'all' ? 'all' : 'bot' }),
  };
  write('bot', { ...s, risk: next });
  logActivity(source, 'bot-risk', { enabled: next.enabled, stopLossPct: next.stopLossPct, takeProfitPct: next.takeProfitPct, scope: next.scope });
  return botStatus();
}

export function setBotEnabled(enabled, source) {
  write('bot', { ...read('bot', {}), enabled });
  logActivity(source, enabled ? 'bot-enabled' : 'bot-disabled');
  return botStatus();
}

// Called once by the website server: every minute, checks whether a cycle is due for
// the owner's bot and for each person who signed in with Alpaca, one after another.
export function startScheduler() {
  const running = new Set();
  const since = (t) => (t ? Date.now() - new Date(t).getTime() : Infinity);
  const tickOne = async (key) => {
    const s = botStatus();
    if (!s.enabled || running.has(key)) return;
    const cycleDue = since(s.lastRun) >= (s.mode === 'codex' ? CODEX_CHECK_MINUTES : s.intervalMinutes) * 60000;
    const riskDue = s.risk.enabled && since(s.risk.lastCheck) >= RISK_CHECK_MINUTES * 60000;
    if (!cycleDue && !riskDue) return;
    running.add(key);
    try { await (cycleDue ? runBotCycle('bot') : checkRisk('bot')); } catch (e) { logActivity('bot', 'error', { error: e.message }); } finally { running.delete(key); }
  };
  const tick = async () => {
    await tickOne('owner');
    for (const user of listAccounts()) await runAs(user, () => tickOne(user.id));
  };
  setInterval(tick, 60000).unref();
  setTimeout(tick, 5000).unref();
}
