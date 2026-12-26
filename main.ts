// Solana 1H paper bot: cross-sectional risk-adjusted momentum rotation with a
// market-trend exposure governor and per-position risk exits. Deterministic,
// offline, no clock / environment / randomness: decisions use only the bars
// the harness has already shown (hello + batches), so two runs agree exactly.
//
// Shape of the strategy (72 hourly bars in the final, cold start, long only,
// 25% max weight per symbol, 10 bps fee, fills at the next bar's open):
//  - Track closes per symbol; score each by blended 6h/12h/24h momentum
//    divided by realised volatility, plus a fast/slow EMA trend term.
//  - Rebalance every 6 bars into the top 4 positive-score symbols, weights
//    tilted by score and inverse volatility, each capped at 22% of equity.
//  - Total exposure follows the median 12h momentum of the universe:
//    ~90% invested in a broad uptrend, ~55% neutral, ~30% in a downtrend,
//    which is how it tries to beat buy-and-hold without shorting.
//  - Between rebalances, exit a position that is down 7% from cost, or that
//    has fallen 9% from its post-entry peak while short momentum is negative,
//    or whose price broke 3% below its slow EMA with negative 12h momentum.
//  - Small deltas (<2% of equity) are not traded, to keep fee drag low.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6;
const FIRST_TRADE_BAR = 6; // need 6 closes for the shortest momentum leg
const TOP_N = 4;
const MAX_WEIGHT = 0.22; // under the 25% cap, leaves room for price drift
const MIN_TRADE_FRAC = 0.02;
const SLIPPAGE_BPS = 300;
const STOP_LOSS = -0.07;
const TRAILING_DROP = 0.09;

interface Series {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  peakSinceEntry: number;
  heldBars: number;
}

const series = new Map<string, Series>();
let barsSeen = 0;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: 0, emaSlow: 0, peakSinceEntry: 0, heldBars: 0 };
    series.set(symbol, s);
  }
  return s;
}

function momentum(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n <= lookback) return 0;
  const past = closes[n - 1 - lookback]!;
  return past > 0 ? closes[n - 1]! / past - 1 : 0;
}

function realisedVol(closes: number[], window: number): number {
  const n = closes.length;
  const count = Math.min(window, n - 1);
  if (count < 4) return 0.01;
  let mean = 0;
  const rets: number[] = [];
  for (let i = n - count; i < n; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    rets.push(r);
    mean += r;
  }
  mean /= count;
  let variance = 0;
  for (const r of rets) variance += (r - mean) * (r - mean);
  const vol = Math.sqrt(variance / count);
  return Math.max(vol, 0.0015); // floor: quiet assets are not risk-free
}

interface Scored {
  symbol: string;
  score: number;
  mom12: number;
  vol: number;
  price: number;
}

function scoreAll(state: BarsState): Scored[] {
  const out: Scored[] = [];
  for (const symbol of state.symbols.keys()) {
    const s = getSeries(symbol);
    if (s.closes.length < FIRST_TRADE_BAR + 1) continue;
    const price = s.closes[s.closes.length - 1]!;
    const mom6 = momentum(s.closes, 6);
    const mom12 = momentum(s.closes, 12);
    const mom24 = momentum(s.closes, 24);
    const vol = realisedVol(s.closes, 24);
    const trend = s.emaSlow > 0 ? s.emaFast / s.emaSlow - 1 : 0;
    // Risk-adjusted momentum: return per unit of hourly volatility, with the
    // trend term as a tie-breaker that also penalises falling knives.
    const blended = 0.45 * mom6 + 0.35 * mom12 + 0.2 * mom24;
    const score = blended / (vol * 4) + trend * 6;
    out.push({ symbol, score, mom12, vol, price });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function exposureTarget(scored: Scored[]): number {
  if (scored.length === 0) return 0;
  const moms = scored.map((x) => x.mom12).sort((a, b) => a - b);
  const median = moms[Math.floor(moms.length / 2)]!;
  if (median > 0.01) return 0.9;
  if (median > -0.01) return 0.62;
  if (median > -0.04) return 0.42;
  return 0.28;
}

function positionValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos === undefined ? 0n : state.value(symbol, pos.qty);
}

function sellQtyForValue(state: BarsState, symbol: string, sellValue: bigint): bigint {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return 0n;
  const value = state.value(symbol, pos.qty);
  if (value <= 0n || sellValue >= value) return pos.qty;
  return (pos.qty * sellValue) / value;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Fold this batch's bars into local history first.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (meta === undefined) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(close > 0)) continue;
      const s = getSeries(bar.symbol);
      s.closes.push(close);
      if (s.closes.length > 200) s.closes.shift();
      const kFast = 2 / (6 + 1);
      const kSlow = 2 / (18 + 1);
      s.emaFast = s.emaFast === 0 ? close : close * kFast + s.emaFast * (1 - kFast);
      s.emaSlow = s.emaSlow === 0 ? close : close * kSlow + s.emaSlow * (1 - kSlow);
    }
    if (state.warmingUp) return [];
    barsSeen += 1;

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const minTrade = BigInt(Math.floor(equity * MIN_TRADE_FRAC));
    const orders: OrderInput[] = [];
    const scored = scoreAll(state);
    const bySymbol = new Map(scored.map((x) => [x.symbol, x]));

    // Maintain per-position peak tracking for the trailing exit.
    for (const symbol of state.symbols.keys()) {
      const s = getSeries(symbol);
      const held = state.positions.has(symbol);
      if (held) {
        s.heldBars += 1;
        const price = s.closes[s.closes.length - 1] ?? 0;
        if (price > s.peakSinceEntry) s.peakSinceEntry = price;
      } else {
        s.heldBars = 0;
        s.peakSinceEntry = 0;
      }
    }

    const isRebalance = barsSeen >= FIRST_TRADE_BAR && (barsSeen - FIRST_TRADE_BAR) % REBALANCE_EVERY === 0;

    if (!isRebalance) {
      // Risk exits only between rebalances.
      for (const [symbol, pos] of state.positions) {
        const s = getSeries(symbol);
        const info = bySymbol.get(symbol);
        const value = state.value(symbol, pos.qty);
        const pnlFrac = pos.cost > 0n ? Number(value - pos.cost) / Number(pos.cost) : 0;
        const price = s.closes[s.closes.length - 1] ?? 0;
        const fromPeak = s.peakSinceEntry > 0 ? price / s.peakSinceEntry - 1 : 0;
        const mom6 = momentum(s.closes, 6);
        const trendBreak = s.emaSlow > 0 && price < s.emaSlow * 0.97 && (info?.mom12 ?? 0) < 0;
        if (pnlFrac <= STOP_LOSS || (fromPeak <= -TRAILING_DROP && mom6 < 0) || trendBreak) {
          orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Rebalance: target weights for the top positive-score symbols.
    const exposure = exposureTarget(scored);
    const picks = scored.filter((x) => x.score > 0).slice(0, TOP_N);
    const targets = new Map<string, number>();
    if (picks.length > 0 && exposure > 0) {
      let weightSum = 0;
      const raw = picks.map((p) => {
        const w = Math.max(p.score, 0.05) / Math.max(p.vol, 0.004);
        weightSum += w;
        return w;
      });
      picks.forEach((p, i) => {
        targets.set(p.symbol, Math.min(MAX_WEIGHT, (exposure * raw[i]!) / weightSum));
      });
    }

    // Sells first (they do not fund buys in the same reply, but trimming
    // losers early keeps the book inside the risk cap).
    for (const [symbol, pos] of state.positions) {
      const targetFrac = targets.get(symbol) ?? 0;
      const targetValue = BigInt(Math.floor(equity * targetFrac));
      const value = state.value(symbol, pos.qty);
      if (value - targetValue > minTrade) {
        const qty = sellQtyForValue(state, symbol, value - targetValue);
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    // Buys with cash on hand, respecting the per-symbol weight room.
    let cashLeft = (state.cash * 98n) / 100n;
    for (const pick of picks) {
      const targetValue = BigInt(Math.floor(equity * (targets.get(pick.symbol) ?? 0)));
      const value = positionValue(state, pick.symbol);
      let want = targetValue - value;
      if (want <= minTrade) continue;
      const room = state.weightRoom(pick.symbol);
      if (want > room) want = room;
      if (want > cashLeft) want = cashLeft;
      if (want <= minTrade) continue;
      orders.push({ side: 'buy', symbol: pick.symbol, notional_quote_units: want, max_slippage_bps: SLIPPAGE_BPS });
      cashLeft -= want;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
