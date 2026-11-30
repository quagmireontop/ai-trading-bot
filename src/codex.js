// "Codex rebalanced": sean's own strategy, ported from its TradingView Pine script.
// Trades Litecoin (LTC/USD) on 1-hour bars on the Alpaca PAPER account.
//
//   Buy  when EMA(9) crosses above VWAP, the close is above SMA(150) and RSI(19) < 60.
//   Sell when the trailing stop is hit: once price is ATR(7) x 0.1 above the entry,
//        the stop follows the highest price by the same distance.
//   Also sell on the script's short signal (EMA(9) crosses below VWAP, close below
//        SMA(150), RSI(19) > 40). Alpaca can't short crypto, so instead of flipping
//        short like the script does, the bot just goes back to cash.

export const SYMBOL = 'LTC/USD';
export const NAME = 'Codex rebalanced (LTC/USD, 1h)';
export const DESCRIPTION = 'Your TradingView strategy: buy when EMA 9 crosses above VWAP in an uptrend (above SMA 150, RSI under 60), exit on a tight ATR trailing stop or the opposite signal. Hourly Litecoin bars, buy side only.';
export const PARAMS = {
  atrLength: { default: 7, min: 1, max: 100 },
  atrMult: { default: 0.1, min: 0.01, max: 20 },
  smaLen: { default: 150, min: 2, max: 500 },
  rsiLen: { default: 19, min: 2, max: 100 },
  rsiLongMax: { default: 60, min: 1, max: 100 },
  rsiShortMin: { default: 40, min: 0, max: 99 },
};

export function resolveParams(given = {}) {
  const out = {};
  for (const [k, spec] of Object.entries(PARAMS)) {
    const v = given[k] === undefined || given[k] === '' ? spec.default : Number(given[k]);
    if (!Number.isFinite(v) || v < spec.min || v > spec.max) throw new Error(`${k} must be between ${spec.min} and ${spec.max}`);
    out[k] = v;
  }
  return out;
}

// ---------- Indicators, matching Pine's ta.* functions ----------
function ema(xs, n) {
  const out = new Array(xs.length).fill(null);
  const a = 2 / (n + 1);
  let prev = null, sum = 0;
  for (let i = 0; i < xs.length; i++) {
    if (i < n - 1) { sum += xs[i]; continue; }
    if (i === n - 1) prev = (sum + xs[i]) / n; // seeded with the SMA, like Pine
    else prev = a * xs[i] + (1 - a) * prev;
    out[i] = prev;
  }
  return out;
}
function smaSeries(xs, n) {
  const out = new Array(xs.length).fill(null);
  let sum = 0;
  for (let i = 0; i < xs.length; i++) {
    sum += xs[i];
    if (i >= n) sum -= xs[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}
// Wilder's moving average (Pine's ta.rma), used by ATR and RSI.
function rma(xs, n) {
  const out = new Array(xs.length).fill(null);
  let prev = null, sum = 0, count = 0;
  for (let i = 0; i < xs.length; i++) {
    if (xs[i] == null) continue;
    if (prev == null) {
      sum += xs[i]; count++;
      if (count === n) { prev = sum / n; out[i] = prev; }
      continue;
    }
    prev = (prev * (n - 1) + xs[i]) / n;
    out[i] = prev;
  }
  return out;
}
function atrSeries(bars, n) {
  const tr = bars.map((b, i) => (i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c))));
  return rma(tr, n);
}
function rsiSeries(closes, n) {
  const up = closes.map((c, i) => (i === 0 ? null : Math.max(c - closes[i - 1], 0)));
  const dn = closes.map((c, i) => (i === 0 ? null : Math.max(closes[i - 1] - c, 0)));
  const u = rma(up, n), d = rma(dn, n);
  return closes.map((_, i) => (u[i] == null ? null : d[i] === 0 ? 100 : u[i] === 0 ? 0 : 100 - 100 / (1 + u[i] / d[i])));
}
// Session VWAP of the close (Pine's ta.vwap(close)), resetting each day at 00:00 UTC.
// Alpaca's LTC/USD volume is thin and some hours have none; until volume shows up
// in a day, it falls back to the plain average close of that day.
function vwapSeries(bars) {
  const out = [];
  let day = null, pv = 0, vol = 0, sum = 0, n = 0;
  for (const b of bars) {
    const d = b.t.slice(0, 10);
    if (d !== day) { day = d; pv = 0; vol = 0; sum = 0; n = 0; }
    pv += b.c * (b.v || 0); vol += b.v || 0; sum += b.c; n++;
    out.push(vol > 0 ? pv / vol : sum / n);
  }
  return out;
}

// Long/short signals and the trail distance for every bar.
export function indicators(bars, p) {
  const closes = bars.map((b) => b.c);
  const e9 = ema(closes, 9), vw = vwapSeries(bars), sm = smaSeries(closes, p.smaLen);
  const atr = atrSeries(bars, p.atrLength), rsi = rsiSeries(closes, p.rsiLen);
  return bars.map((b, i) => {
    const ready = i > 0 && e9[i] != null && e9[i - 1] != null && sm[i] != null && rsi[i] != null;
    const crossUp = ready && e9[i] > vw[i] && e9[i - 1] <= vw[i - 1];
    const crossDn = ready && e9[i] < vw[i] && e9[i - 1] >= vw[i - 1];
    return {
      t: b.t,
      long: crossUp && b.c > sm[i] && rsi[i] < p.rsiLongMax,
      short: crossDn && b.c < sm[i] && rsi[i] > p.rsiShortMin,
      trail: atr[i] == null ? null : atr[i] * p.atrMult,
      ema9: e9[i], vwap: vw[i], sma: sm[i], rsi: rsi[i],
    };
  });
}

// Trailing stop like Pine's strategy.exit(trail_points, trail_offset) with both set
// to the same distance: nothing until price is `dist` above entry, then the stop
// sits `dist` below the highest price seen. Returns the stop price, or null.
export const trailStop = (entry, highest, dist) => (dist != null && highest >= entry + dist ? highest - dist : null);

// ---------- Backtest on hourly bars ----------
// Orders fill at the close of the signal bar (the script uses process_orders_on_close).
// Inside each bar the price is assumed to go open -> nearer extreme -> other extreme
// -> close, as TradingView assumes, to check whether the trailing stop was hit.
export function simulate(bars, params = {}, { capital = 10000, feeBps = 5 } = {}) {
  const p = resolveParams(params);
  if (bars.length < p.smaLen + 10) throw new Error(`Not enough price history to backtest (need more than ${p.smaLen + 10} hourly bars)`);
  const ind = indicators(bars, p);
  const fee = feeBps / 10000;
  let cash = capital, units = 0, pos = null;
  const trades = [], equity = [];
  const close = (price, i, why) => {
    cash = units * price * (1 - fee);
    trades.push({ entryDate: pos.t.slice(0, 16), exitDate: bars[i].t.slice(0, 16), entryPrice: +pos.price.toFixed(4), exitPrice: +price.toFixed(4), returnPct: +(((price * (1 - fee) ** 2) / pos.price - 1) * 100).toFixed(2), exit: why });
    units = 0; pos = null;
  };
  let barsInMarket = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (pos) {
      barsInMarket++;
      const dist = pos.dist; // set at the previous bar's close, as the script re-issues the exit each bar
      const path = Math.abs(b.o - b.h) <= Math.abs(b.o - b.l) ? [b.o, b.h, b.l, b.c] : [b.o, b.l, b.h, b.c];
      const gapStop = trailStop(pos.price, pos.high, dist);
      if (gapStop != null && b.o <= gapStop) close(b.o, i, 'trailing stop'); // opened below the stop
      for (let k = 1; k < path.length && pos; k++) {
        const from = path[k - 1], to = path[k];
        if (to > from) { pos.high = Math.max(pos.high, to); continue; }
        const stop = trailStop(pos.price, pos.high, dist);
        if (stop != null && to <= stop) close(Math.min(from, stop), i, 'trailing stop');
      }
      if (pos && ind[i].short) close(b.c, i, 'short signal');
      if (pos) pos.dist = ind[i].trail;
    }
    if (!pos && ind[i].long) {
      units = (cash * (1 - fee)) / b.c; cash = 0;
      pos = { t: b.t, price: b.c, high: b.c, dist: ind[i].trail };
    }
    equity.push(cash + units * b.c);
  }
  const last = bars.at(-1);
  const openTrade = pos ? { entryDate: pos.t.slice(0, 16), entryPrice: +pos.price.toFixed(4), returnPct: +((last.c / pos.price - 1) * 100).toFixed(2) } : null;
  const bh = bars.map((x) => (capital * (1 - fee) * x.c) / bars[0].c);
  const wins = trades.filter((t) => t.returnPct > 0).length;
  return {
    strategy: 'codex', strategyName: NAME, params: p,
    from: bars[0].t.slice(0, 10), to: last.t.slice(0, 10), tradingDays: Math.round(bars.length / 24), bars: bars.length, capital,
    result: { ...metrics(equity, capital), trades: trades.length, winRatePct: trades.length ? +((wins / trades.length) * 100).toFixed(1) : null, timeInMarketPct: +((barsInMarket / bars.length) * 100).toFixed(1) },
    buyAndHold: metrics(bh, capital),
    trades: trades.slice(-50), openTrade,
    curve: bars
      .map((x, i) => ({ t: x.t.slice(0, 10), strategy: +equity[i].toFixed(2), buyAndHold: +bh[i].toFixed(2) }))
      .filter((_, i) => i % Math.ceil(bars.length / 250) === 0 || i === bars.length - 1),
  };
}

// Same metrics as the daily backtests, scaled for hourly bars (crypto trades 24/7).
function metrics(equity, start) {
  const end = equity.at(-1);
  const years = equity.length / (24 * 365);
  let peak = equity[0], maxDd = 0;
  const rets = [];
  for (let i = 1; i < equity.length; i++) {
    peak = Math.max(peak, equity[i]);
    maxDd = Math.max(maxDd, (peak - equity[i]) / peak);
    rets.push(equity[i] / equity[i - 1] - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / (rets.length || 1);
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length || 1));
  return {
    endingValue: +end.toFixed(2),
    totalReturnPct: +(((end - start) / start) * 100).toFixed(2),
    annualReturnPct: years > 0 ? +((Math.pow(end / start, 1 / years) - 1) * 100).toFixed(2) : null,
    maxDrawdownPct: +(maxDd * 100).toFixed(2),
    sharpe: sd > 0 ? +((mean / sd) * Math.sqrt(24 * 365)).toFixed(2) : null,
  };
}
