// Hourly Solana paper-trading bot for the agent-fun/bars-replay/v1 protocol.
//
// Strategy: volatility-normalised momentum rotation with a market-breadth
// exposure dial. Every 8 bars the bot scores each symbol on its 6h/24h/48h
// returns (divided by realised volatility, plus a trend term versus its 24h
// mean), holds the three strongest names, and scales gross exposure by how
// many symbols trade above their 24h mean: mostly invested in a broad
// uptrend, lightly invested in a broad downtrend so a falling window is
// mostly sat out in cash, which is how it aims to beat buy-and-hold.
// Weights are capped below the 25% per-symbol limit, small adjustments
// inside a no-trade band are skipped to save fees, and because sell
// proceeds cannot fund buys in the same reply, a rotation is completed
// with a top-up reply on the next bar once the sells have filled.
// Everything is a pure function of the bars received: no clock, no
// randomness, no network, so two runs produce identical replies.

import { createInterface } from 'node:readline';

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string }
interface Position { symbol: string; qty: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Hello {
  type: 'hello';
  symbols: SymbolInfo[];
  capital: { quote_scale: number };
  caps: { max_weight_bps: number; max_orders_per_bar: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Batch { type: 'batch'; seq: number; bars: Bar[]; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const REBALANCE_EVERY = 8;      // bars between portfolio reviews
const HOLD_COUNT = 3;           // strongest symbols held at once
const MAX_WEIGHT = 0.24;        // just under the 25% cap, room for price drift
const BAND_FRACTION = 0.025;    // no-trade band, as a share of equity
const SLIPPAGE_BPS = 250;       // tolerate hourly gaps, refuse disorderly fills
const GROSS_UP = 0.95;          // broad uptrend: nearly fully invested
const GROSS_MID = 0.55;         // mixed tape: about half invested
const GROSS_DOWN = 0.15;        // broad downtrend: small probe, mostly cash
const DRAWDOWN_BRAKE = 0.07;    // equity drawdown that halves exposure

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let warmupBars = 0;
let minNotional = 1_000_000;
const closes = new Map<string, number[]>();
const latestClose = new Map<string, number>();
let pendingTarget: Map<string, number> | null = null;
let pendingSeq = -1;
let peakEquity = 0;

function trailingReturn(series: number[], lookback: number): number {
  const steps = Math.min(lookback, series.length - 1);
  if (steps < 1) return 0;
  return series[series.length - 1] / series[series.length - 1 - steps] - 1;
}

function meanOfLast(series: number[], count: number): number {
  const take = Math.min(count, series.length);
  let sum = 0;
  for (let i = series.length - take; i < series.length; i++) sum += series[i];
  return sum / take;
}

function realisedVol(series: number[], count: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, series.length - count); i < series.length; i++) {
    rets.push(Math.log(series[i] / series[i - 1]));
  }
  if (rets.length < 2) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance) * Math.sqrt(24), 0.01);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Score one symbol: blended momentum per unit of volatility, nudged by how
// far the close sits above or below its own 24h mean.
function scoreSymbol(series: number[]): number {
  const momentum =
    0.2 * trailingReturn(series, 6) +
    0.5 * trailingReturn(series, 24) +
    0.3 * trailingReturn(series, 48);
  const trend = series[series.length - 1] / meanOfLast(series, 24) - 1;
  return momentum / realisedVol(series, 48) + 2 * trend;
}

// Decide the target weights for a rebalance bar. The drawdown brake halves
// gross exposure while equity sits well below its peak, so a losing streak
// is ridden with less capital at risk until the tape improves.
function targetWeights(equity: number): Map<string, number> {
  const scored = symbols
    .map((info) => ({ symbol: info.symbol, series: closes.get(info.symbol) ?? [] }))
    .filter((entry) => entry.series.length >= 7)
    .map((entry) => ({ symbol: entry.symbol, score: scoreSymbol(entry.series), series: entry.series }));
  const weights = new Map<string, number>();
  if (scored.length === 0) return weights;

  const aboveMean = scored.filter(
    (entry) => entry.series[entry.series.length - 1] > meanOfLast(entry.series, 24),
  ).length;
  const breadth = aboveMean / scored.length;
  const medianDay = median(scored.map((entry) => trailingReturn(entry.series, 24)));
  const medianTwoDay = median(scored.map((entry) => trailingReturn(entry.series, 48)));
  let gross = GROSS_DOWN;
  if (breadth >= 0.71 && medianDay > 0 && medianTwoDay > 0) gross = GROSS_UP;
  else if ((breadth >= 0.57 && medianTwoDay > -0.02) || (breadth >= 0.43 && medianDay > 0 && medianTwoDay > 0)) gross = GROSS_MID;

  // Signals from a short history are unreliable (every lookback collapses
  // onto the same few bars), so cap exposure until roughly two days of
  // bars have been seen. With a warm-up this cap never binds; without one
  // it stops the bot going fully invested on its first noisy reading.
  const history = Math.max(...scored.map((entry) => entry.series.length));
  const maturityCap = GROSS_DOWN + (GROSS_UP - GROSS_DOWN) * Math.min(1, Math.max(0, (history - 25) / 24));
  gross = Math.min(gross, maturityCap);

  const ranked = [...scored].sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
  let picks = ranked.slice(0, HOLD_COUNT).filter((entry) => entry.score > -0.5);
  if (picks.length === 0) {
    // Nothing looks healthy: keep only a small probe in the two least weak
    // names so a reversal is still participated in, the rest stays cash.
    picks = ranked.slice(0, 2);
    gross = Math.min(gross, 0.1);
  }
  if (peakEquity > 0 && equity < peakEquity * (1 - DRAWDOWN_BRAKE)) gross *= 0.5;
  // Equal weights across the picks: score-proportional weights churn the
  // portfolio every rebalance as scores wobble, and the fees eat the edge.
  for (const entry of picks) {
    weights.set(entry.symbol, Math.min(MAX_WEIGHT, gross / picks.length));
  }
  return weights;
}

// Current position values in quote units, from the account snapshot and the
// latest closes.
function positionValues(account: Account): Map<string, { value: number; qty: number }> {
  const values = new Map<string, { value: number; qty: number }>();
  for (const position of account.positions) {
    const info = symbols.find((s) => s.symbol === position.symbol);
    const close = latestClose.get(position.symbol);
    if (!info || close === undefined) continue;
    const qty = Number(position.qty);
    const value = qty * close * Math.pow(10, quoteScale - info.qty_scale - info.price_scale);
    values.set(position.symbol, { value, qty });
  }
  return values;
}

// Turn target weights into orders. Sells go first; buys are scaled to the
// cash actually on hand because this bar's sell proceeds land too late to
// fund them (the remainder is topped up next bar).
function ordersFor(batch: Batch, target: Map<string, number>, band: number): Order[] {
  const equity = Number(batch.account.equity_quote_units);
  const cash = Number(batch.account.cash_quote_units);
  const held = positionValues(batch.account);
  const orders: Order[] = [];
  const buys: { symbol: string; amount: number }[] = [];

  for (const info of symbols) {
    const current = held.get(info.symbol) ?? { value: 0, qty: 0 };
    const wanted = (target.get(info.symbol) ?? 0) * equity;
    const delta = wanted - current.value;
    if (delta < -band && current.qty > 0 && current.value > 0) {
      const sellQty = Math.min(current.qty, Math.floor((current.qty * -delta) / current.value));
      if (sellQty > 0) {
        orders.push({
          side: 'sell',
          client_id: `r${batch.seq}-${info.symbol}-sell`,
          symbol: info.symbol,
          qty: String(sellQty),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    } else if (delta > band) {
      buys.push({ symbol: info.symbol, amount: delta });
    }
  }

  const buyTotal = buys.reduce((sum, buy) => sum + buy.amount, 0);
  const spendable = cash * 0.99;
  const scale = buyTotal > spendable && buyTotal > 0 ? spendable / buyTotal : 1;
  for (const buy of buys) {
    const amount = Math.floor(buy.amount * scale);
    if (amount >= Math.max(minNotional, band / 2)) {
      orders.push({
        side: 'buy',
        client_id: `r${batch.seq}-${buy.symbol}-buy`,
        symbol: buy.symbol,
        notional_quote_units: String(amount),
        max_slippage_bps: SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function decide(batch: Batch): Order[] {
  for (const bar of batch.bars) {
    const close = Number(bar.c);
    if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
    closes.get(bar.symbol)!.push(close);
    latestClose.set(bar.symbol, close);
  }
  if (batch.seq < warmupBars) return [];

  const equity = Number(batch.account.equity_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  const band = Math.max(100 * Math.pow(10, quoteScale), equity * BAND_FRACTION);
  const isRebalance = (batch.seq - warmupBars) % REBALANCE_EVERY === 0;
  if (isRebalance) {
    const target = targetWeights(equity);
    pendingTarget = target;
    pendingSeq = batch.seq;
    return ordersFor(batch, target, band);
  }
  if (pendingTarget !== null && batch.seq === pendingSeq + 1) {
    // Complete yesterday's rotation now that its sells have filled.
    const target = pendingTarget;
    pendingTarget = null;
    return ordersFor(batch, target, band / 2);
  }
  return [];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  const message = JSON.parse(trimmed) as Hello | Batch | { type: string };
  if (message.type === 'hello') {
    const hello = message as Hello;
    symbols = hello.symbols;
    quoteScale = hello.capital.quote_scale;
    warmupBars = hello.warmup_bars ?? 0;
    minNotional = Number(hello.fees.min_notional_quote_units);
    for (const info of symbols) closes.set(info.symbol, []);
  } else if (message.type === 'batch') {
    const batch = message as Batch;
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  }
  // 'done' needs no reply; the process ends when stdin closes.
});
