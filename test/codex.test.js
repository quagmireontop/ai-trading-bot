import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tbot-codex-'));
process.env.ALPACA_KEY_ID = '';
process.env.ALPACA_SECRET_KEY = '';
process.env.MAX_POSITION_USD = '2000';

const codex = await import('../src/codex.js');
const { setBotStrategy, runBotCycle, botStatus } = await import('../src/strategy.js');
const { runBacktest } = await import('../src/backtest.js');
const broker = await import('../src/broker.js');

// Hourly bars from a list of closes, with a small range around each close.
const hourly = (closes, start = Date.UTC(2026, 0, 1)) => closes.map((c, i) => ({
  t: new Date(start + i * 3600000).toISOString(), o: i ? closes[i - 1] : c, h: Math.max(c, i ? closes[i - 1] : c) + 0.05, l: Math.min(c, i ? closes[i - 1] : c) - 0.05, c, v: 10,
}));

test('trailing stop only kicks in once price is the trail distance above entry', () => {
  assert.equal(codex.trailStop(100, 100.05, 0.1), null);
  assert.equal(codex.trailStop(100, 100.1, 0.1), 100);
  assert.ok(Math.abs(codex.trailStop(100, 101, 0.1) - 100.9) < 1e-9);
});

test('buy signal needs EMA 9 to cross above VWAP in an uptrend with RSI under the max', () => {
  // A long steady climb (above SMA 150) with a dip that pulls EMA 9 under the day's VWAP, then a bounce.
  const closes = [];
  for (let i = 0; i < 200; i++) closes.push(50 + i * 0.1);
  for (let i = 0; i < 8; i++) closes.push(closes.at(-1) - 0.4);
  for (let i = 0; i < 12; i++) closes.push(closes.at(-1) + 0.5);
  const ind = codex.indicators(hourly(closes), codex.resolveParams({ rsiLongMax: 100 }));
  assert.ok(ind.some((x) => x.long), 'expected a buy signal on the bounce');
  assert.ok(!ind.some((x) => x.short), 'no short signal while above the SMA');
  // With the default RSI cap of 60 a strong rally is filtered out.
  const strict = codex.indicators(hourly(closes), codex.resolveParams());
  assert.ok(strict.filter((x) => x.long).length <= ind.filter((x) => x.long).length);
});

test('backtest runs on hourly bars and exits through the trailing stop', () => {
  let p = 80;
  const closes = Array.from({ length: 2000 }, (_, i) => (p *= 1 + Math.sin(i / 7) * 0.004 + Math.cos(i / 31) * 0.003));
  const r = codex.simulate(hourly(closes), {}, { capital: 10000, feeBps: 5 });
  assert.equal(r.strategy, 'codex');
  assert.ok(r.result.trades > 0);
  assert.ok(r.trades.every((t) => ['trailing stop', 'short signal'].includes(t.exit)));
  assert.ok(Number.isFinite(r.result.endingValue));
  assert.throws(() => codex.simulate(hourly(closes.slice(0, 100))), /Not enough price history/);
  assert.throws(() => codex.resolveParams({ atrMult: -1 }), /atrMult must be between/);
});

test('backtest endpoint runs the codex strategy on LTC/USD (demo data)', async () => {
  const r = await runBacktest({ symbol: 'SPY', strategy: 'codex', days: 126 });
  assert.equal(r.symbol, 'LTC/USD');
  assert.ok(r.bars > 3000);
});

test('bot can switch to codex, runs it around the clock, and switch back', async () => {
  const s = setBotStrategy({ mode: 'codex' }, 'test');
  assert.equal(s.mode, 'codex');
  assert.equal(s.codex.symbol, 'LTC/USD');
  const r = await runBotCycle('test');
  assert.equal(r.mode, 'codex');
  assert.ok(r.actions.length > 0);
  assert.ok(!r.actions.some((a) => a.error), JSON.stringify(r.actions));
  assert.ok(botStatus().codex.lastBar);
  // A second run in the same hour doesn't act on the same bar again.
  const r2 = await runBotCycle('test');
  assert.ok(!r2.actions.some((a) => a.side === 'buy'));
  assert.equal(setBotStrategy({ mode: 'signals' }, 'test').mode, 'signals');
});

test('crypto orders work and positions match with or without the slash', async () => {
  const o = await broker.placeOrder({ symbol: 'LTC/USD', side: 'buy', notional: 500 });
  assert.equal(o.status, 'filled');
  const pos = (await broker.getPositions()).find((p) => broker.sameSymbol(p.symbol, 'LTCUSD'));
  assert.ok(pos && pos.qty > 0);
  await assert.rejects(broker.placeOrder({ symbol: 'LTC/USD', side: 'buy', notional: 5000 }), /MAX_POSITION_USD/);
});
