// Brokerage layer. Talks to Alpaca's PAPER trading API when keys are set,
// otherwise runs a simulated $100k demo portfolio so everything still works.
import { config, demoMode } from './config.js';
import { read, write } from './store.js';
import { currentUser } from './context.js';

// Someone signed in with Alpaca: use their OAuth token. Otherwise the owner's keys.
const headers = () => {
  const token = currentUser()?.token;
  return token
    ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    : { 'APCA-API-KEY-ID': config.alpaca.keyId, 'APCA-API-SECRET-KEY': config.alpaca.secretKey, 'Content-Type': 'application/json' };
};
// Simulated portfolio only for the owner without keys; signed-in people are always real paper.
export const isDemo = () => !currentUser()?.token && demoMode;

async function alpaca(base, path, { method = 'GET', body } = {}) {
  const res = await fetch(base + path, { method, headers: headers(), body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`Alpaca ${res.status}: ${data?.message || text}`);
  return data;
}
const trading = (path, opts) => alpaca(config.alpaca.tradingUrl, path, opts);
const market = (path, opts) => alpaca(config.alpaca.dataUrl, path, opts);

// ---------- Demo simulator ----------
const BASE_PRICES = { AAPL: 230, MSFT: 430, NVDA: 125, AMZN: 190, GOOGL: 165, META: 560, TSLA: 240, SPY: 570, QQQ: 490, AMD: 155, NFLX: 700, JPM: 210, XOM: 115, BAC: 40 };

function seeded(symbol, n) {
  let h = 2166136261;
  for (const c of `${symbol}:${n}`) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return ((h >>> 0) % 10000) / 10000;
}
// Deterministic random walk per symbol per day, plus a little intraday drift.
function demoBars(symbol, days = 60) {
  let price = BASE_PRICES[symbol] ?? 20 + seeded(symbol, 0) * 200;
  const today = Math.floor(Date.now() / 86400000);
  const bars = [];
  for (let d = today - days; d <= today; d++) {
    const open = price;
    price = Math.max(1, price * (1 + (seeded(symbol, d) - 0.48) * 0.04));
    bars.push({ t: new Date(d * 86400000).toISOString(), o: open, c: price, h: Math.max(open, price) * 1.005, l: Math.min(open, price) * 0.995, v: 1e6 });
  }
  return bars;
}
function demoPrice(symbol) {
  const bars = demoBars(symbol, 1);
  const minute = Math.floor(Date.now() / 60000);
  return +(bars.at(-1).c * (1 + (seeded(symbol, minute) - 0.5) * 0.004)).toFixed(2);
}
function demoState() {
  return read('demo-portfolio', { cash: 100000, positions: {}, orders: [] });
}

// ---------- Public API ----------
export async function getAccount() {
  if (!isDemo()) {
    const a = await trading('/v2/account');
    return { mode: 'paper', cash: +a.cash, equity: +a.equity, buyingPower: +a.buying_power, lastEquity: +a.last_equity, status: a.status };
  }
  const s = demoState();
  const positions = await getPositions();
  const value = positions.reduce((sum, p) => sum + p.marketValue, 0);
  return { mode: 'demo', cash: s.cash, equity: s.cash + value, buyingPower: s.cash, lastEquity: 100000, status: 'ACTIVE' };
}

export async function getPositions() {
  if (!isDemo()) {
    const list = await trading('/v2/positions');
    return list.map((p) => ({
      symbol: p.symbol, qty: +p.qty, avgPrice: +p.avg_entry_price, price: +p.current_price,
      marketValue: +p.market_value, unrealizedPl: +p.unrealized_pl, unrealizedPlPct: +p.unrealized_plpc * 100,
    }));
  }
  const s = demoState();
  return Object.entries(s.positions).map(([symbol, p]) => {
    const price = demoPrice(symbol);
    return {
      symbol, qty: p.qty, avgPrice: p.avgPrice, price, marketValue: p.qty * price,
      unrealizedPl: (price - p.avgPrice) * p.qty, unrealizedPlPct: ((price - p.avgPrice) / p.avgPrice) * 100,
    };
  });
}

export async function getOrders(limit = 50) {
  if (!isDemo()) {
    const list = await trading(`/v2/orders?status=all&limit=${limit}&direction=desc`);
    return list.map((o) => ({
      id: o.id, symbol: o.symbol, side: o.side, type: o.type, qty: o.qty ? +o.qty : null, notional: o.notional ? +o.notional : null,
      limitPrice: o.limit_price ? +o.limit_price : null, status: o.status, filledPrice: o.filled_avg_price ? +o.filled_avg_price : null,
      submittedAt: o.submitted_at,
    }));
  }
  return demoState().orders.slice(0, limit);
}

export async function getQuote(symbol) {
  symbol = symbol.toUpperCase();
  if (!isDemo()) {
    const s = await market(`/v2/stocks/${encodeURIComponent(symbol)}/snapshot?feed=iex`);
    const price = s.latestTrade?.p ?? s.dailyBar?.c;
    const prev = s.prevDailyBar?.c;
    return { symbol, price, prevClose: prev, changePct: prev ? ((price - prev) / prev) * 100 : null, time: s.latestTrade?.t };
  }
  const bars = demoBars(symbol, 2);
  const price = demoPrice(symbol);
  const prev = bars.at(-2).c;
  return { symbol, price, prevClose: +prev.toFixed(2), changePct: ((price - prev) / prev) * 100, time: new Date().toISOString(), demo: true };
}

export async function getBars(symbol, days = 30) {
  symbol = symbol.toUpperCase();
  if (!isDemo()) {
    const start = new Date(Date.now() - (days * 1.6 + 5) * 86400000).toISOString().slice(0, 10);
    const bars = [];
    let token = '';
    do { // Alpaca pages results 1000 bars at a time, oldest first
      const r = await market(`/v2/stocks/${encodeURIComponent(symbol)}/bars?timeframe=1Day&start=${start}&limit=1000&feed=iex&adjustment=split${token ? `&page_token=${token}` : ''}`);
      bars.push(...(r.bars || []));
      token = r.next_page_token || '';
    } while (token);
    return bars.slice(-days);
  }
  return demoBars(symbol, days);
}

// Daily bars for many symbols at once: { SYMBOL: [bars...] }. Cached for an hour
// because screener backtests re-use the same history across runs.
const multiCache = new Map();
export async function getBarsMulti(symbols, days = 500) {
  symbols = [...new Set(symbols.map((s) => s.toUpperCase()))];
  const key = `${symbols.join(',')}|${days}`;
  const hit = multiCache.get(key);
  if (hit && Date.now() - hit.at < 3600000) return hit.data;
  const out = {};
  if (isDemo()) {
    for (const s of symbols) out[s] = demoBars(s, days);
  } else {
    const start = new Date(Date.now() - (days * 1.6 + 5) * 86400000).toISOString().slice(0, 10);
    for (let i = 0; i < symbols.length; i += 50) { // keep URLs a sane length
      const chunk = symbols.slice(i, i + 50);
      let token = '';
      do {
        const r = await market(`/v2/stocks/bars?symbols=${chunk.map(encodeURIComponent).join(',')}&timeframe=1Day&start=${start}&limit=10000&feed=iex&adjustment=split${token ? `&page_token=${token}` : ''}`);
        for (const [sym, bars] of Object.entries(r.bars || {})) (out[sym] ??= []).push(...bars);
        token = r.next_page_token || '';
      } while (token);
    }
    for (const s of Object.keys(out)) out[s] = out[s].slice(-days);
  }
  multiCache.set(key, { at: Date.now(), data: out });
  if (multiCache.size > 20) multiCache.delete(multiCache.keys().next().value);
  return out;
}

// ---------- Crypto (used by the Codex strategy) ----------
// Crypto symbols are written with a slash, e.g. "LTC/USD". Alpaca reports the
// position without it ("LTCUSD"), so compare with sameSymbol().
export const isCrypto = (symbol) => String(symbol).includes('/');
export const sameSymbol = (a, b) => String(a).toUpperCase().replace('/', '') === String(b).toUpperCase().replace('/', '');

function demoHourlyBars(symbol, hours) {
  const now = Math.floor(Date.now() / 3600000);
  let price = 80 + seeded(symbol, 0) * 40;
  const bars = [];
  for (let h = now - hours; h < now; h++) {
    const open = price;
    price = Math.max(1, price * (1 + (seeded(symbol, h) - 0.5) * 0.012));
    const hi = Math.max(open, price) * (1 + seeded(symbol, h + 0.5) * 0.004);
    const lo = Math.min(open, price) * (1 - seeded(symbol, h + 0.25) * 0.004);
    bars.push({ t: new Date(h * 3600000).toISOString(), o: open, h: hi, l: lo, c: price, v: 100 + seeded(symbol, h + 0.75) * 1000 });
  }
  return bars;
}

// Hourly crypto bars, oldest first. Only bars that have fully closed.
export async function getCryptoBars(symbol, hours = 400) {
  symbol = symbol.toUpperCase();
  if (isDemo()) return demoHourlyBars(symbol, hours);
  const start = new Date(Date.now() - (hours + 2) * 3600000).toISOString();
  const bars = [];
  let token = '';
  do {
    const r = await market(`/v1beta3/crypto/us/bars?symbols=${encodeURIComponent(symbol)}&timeframe=1Hour&start=${start}&limit=10000${token ? `&page_token=${token}` : ''}`);
    bars.push(...(r.bars?.[symbol] || []));
    token = r.next_page_token || '';
  } while (token);
  const closedBefore = Date.now() - 3600000;
  return bars.filter((b) => new Date(b.t).getTime() <= closedBefore).slice(-hours);
}

export async function getCryptoPrice(symbol) {
  symbol = symbol.toUpperCase();
  if (isDemo()) return demoHourlyBars(symbol, 1).at(-1).c;
  const r = await market(`/v1beta3/crypto/us/latest/trades?symbols=${encodeURIComponent(symbol)}`);
  const p = r.trades?.[symbol]?.p;
  if (!p) throw new Error(`No latest price for ${symbol}`);
  return +p;
}

export async function placeOrder({ symbol, side, qty, notional, type = 'market', limitPrice }) {
  symbol = symbol.toUpperCase();
  const crypto = isCrypto(symbol);
  if (!['buy', 'sell'].includes(side)) throw new Error('side must be buy or sell');
  if (!qty && !notional) throw new Error('Provide qty (shares) or notional (dollars)');
  if (type === 'limit' && !limitPrice) throw new Error('limitPrice is required for limit orders');
  const orderValue = notional ?? qty * (limitPrice ?? (crypto ? await getCryptoPrice(symbol) : (await getQuote(symbol)).price));
  if (side === 'buy' && orderValue > config.bot.maxPositionUsd) {
    throw new Error(`Order value $${orderValue.toFixed(2)} is over the MAX_POSITION_USD safety limit of $${config.bot.maxPositionUsd}`);
  }

  if (!isDemo()) {
    const body = { symbol, side, type, time_in_force: crypto ? 'gtc' : 'day' }; // crypto doesn't take "day"
    if (notional) body.notional = String(notional); else body.qty = String(qty);
    if (type === 'limit') body.limit_price = String(limitPrice);
    const o = await trading('/v2/orders', { method: 'POST', body });
    return { id: o.id, symbol, side, type, qty: o.qty ? +o.qty : null, notional: o.notional ? +o.notional : null, status: o.status, submittedAt: o.submitted_at };
  }

  // Demo: fill market orders instantly at the simulated price.
  const s = demoState();
  const price = type === 'limit' ? limitPrice : crypto ? await getCryptoPrice(symbol) : demoPrice(symbol);
  const shares = qty ?? +(notional / price).toFixed(4);
  const cost = shares * price;
  const pos = s.positions[symbol] ?? { qty: 0, avgPrice: 0 };
  if (side === 'buy') {
    if (cost > s.cash) throw new Error('Not enough demo cash');
    pos.avgPrice = (pos.avgPrice * pos.qty + cost) / (pos.qty + shares);
    pos.qty += shares;
    s.cash -= cost;
  } else {
    if (shares > pos.qty + 1e-9) throw new Error(`You only hold ${pos.qty} ${symbol}; short selling is disabled in demo mode`);
    pos.qty -= shares;
    s.cash += cost;
  }
  if (pos.qty > 1e-9) s.positions[symbol] = pos; else delete s.positions[symbol];
  const order = { id: `demo-${Date.now()}`, symbol, side, type, qty: shares, notional: notional ?? null, status: 'filled', filledPrice: price, submittedAt: new Date().toISOString() };
  s.orders.unshift(order);
  s.orders = s.orders.slice(0, 200);
  write('demo-portfolio', s);
  return order;
}

export async function cancelOrder(id) {
  if (!isDemo()) {
    await trading(`/v2/orders/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return { id, status: 'cancel_requested' };
  }
  return { id, status: 'already_filled', note: 'Demo orders fill instantly' };
}

export async function getMarketClock() {
  if (!isDemo()) {
    const c = await trading('/v2/clock');
    return { isOpen: c.is_open, nextOpen: c.next_open, nextClose: c.next_close };
  }
  return { isOpen: true, demo: true };
}

// Alpaca's free news API (Benzinga headlines). Only available with keys.
export async function getBrokerNews(symbols = [], limit = 30) {
  if (isDemo()) return [];
  const q = symbols.length ? `&symbols=${symbols.join(',')}` : '';
  const r = await market(`/v1beta1/news?limit=${limit}${q}`);
  return (r.news || []).map((n) => ({
    title: n.headline, summary: n.summary, url: n.url, source: n.source || 'Benzinga', published: n.created_at, symbols: n.symbols || [],
  }));
}
