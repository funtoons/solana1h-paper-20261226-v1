// Solana 1H paper bot: cross-sectional risk-adjusted momentum rotation with a
// market-trend exposure governor and per-position risk exits. Deterministic,
// offline, no clock / environment / randomness: decisions use only the bars
// the harness has already shown (hello + batches), so two runs agree exactly.
//
// Shape of the strategy (72 hourly bars in the final, cold start, long only,
// 25% max weight per symbol, 10 bps fee, fills at the next bar's open):
//  - Track closes per symbol; score each by blended 6h/12h/24h momentum
//    divided by realised volatility, plus a fast/slow EMA trend term.
//  - Checked every bar: enter only an absolute uptrend (price and fast EMA
//    above the slow EMA, positive 12h momentum), at most 5 names, each
//    capped at 22% of equity. Relative strength alone still loses money in
//    a broad downtrend, so no qualifying symbol means holding cash.
//  - Total exposure follows the median 12h momentum of the universe:
//    ~90% invested in a broad uptrend, ~45% neutral, ~18-30% in a
//    downtrend, which is how it tries to beat buy-and-hold without shorting.
//  - Exit on trend break (price or fast EMA under the slow EMA), down 7%
//    from cost, or down 9% from the post-entry peak with negative short
//    momentum. Hysteresis bands stop hourly flip-flopping.
//  - Small deltas (<3% of equity) are not traded, to keep fee drag low.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const FIRST_TRADE_BAR = 8; // shortest momentum leg is live; longer legs use what exists
const TOP_N = 5;
const MAX_WEIGHT = 0.22; // under the 25% cap, leaves room for price drift
const MIN_TRADE_FRAC = 0.03;
const SLIPPAGE_BPS = 300;
const STOP_LOSS = -0.07;
const TRAILING_DROP = 0.09;

interface Series {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  peakSinceEntry: number;
  heldBars: number;
  cooldownUntil: number;
}

const series = new Map<string, Series>();
let barsSeen = 0;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: 0, emaSlow: 0, peakSinceEntry: 0, heldBars: 0, cooldownUntil: 0 };
    series.set(symbol, s);
  }
  return s;
}

function momentum(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  // Early in a cold-start window the full lookback does not exist yet; use the
  // longest span available rather than pretending momentum is zero.
  const past = closes[Math.max(0, n - 1 - lookback)]!;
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
  if (median > 0.02) return 0.9;
  if (median > 0.005) return 0.72;
  if (median > -0.005) return 0.45;
  if (median > -0.02) return 0.3;
  return 0.18;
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

    if (barsSeen < FIRST_TRADE_BAR) return [];

    // Per-symbol trend state, checked every bar (fills land next bar):
    // enter only an absolute uptrend (price and fast EMA above slow EMA,
    // positive 12h momentum and score), exit on trend break or risk limits.
    // Hysteresis bands keep borderline symbols from flip-flopping hourly.
    const exitNow = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const s = getSeries(symbol);
      const info = bySymbol.get(symbol);
      const value = state.value(symbol, pos.qty);
      const pnlFrac = pos.cost > 0n ? Number(value - pos.cost) / Number(pos.cost) : 0;
      const price = s.closes[s.closes.length - 1] ?? 0;
      const fromPeak = s.peakSinceEntry > 0 ? price / s.peakSinceEntry - 1 : 0;
      const mom6 = momentum(s.closes, 6);
      const trendBreak =
        (s.emaSlow > 0 && price < s.emaSlow * 0.998) ||
        (s.emaSlow > 0 && s.emaFast < s.emaSlow * 0.998 && (info?.mom12 ?? 0) < 0);
      if (pnlFrac <= STOP_LOSS || (fromPeak <= -TRAILING_DROP && mom6 < 0) || trendBreak) {
        exitNow.add(symbol);
        s.cooldownUntil = barsSeen + 6; // no immediate re-entry after an exit
      }
    }

    const qualifiers = scored.filter((x) => {
      const s = getSeries(x.symbol);
      return (
        x.score > 0.1 &&
        x.mom12 > 0 &&
        x.price > s.emaSlow * 1.002 &&
        s.emaFast > s.emaSlow &&
        barsSeen > s.cooldownUntil
      );
    });

    // Desired book: qualifiers plus held positions that have not broken
    // trend, strongest first, at most TOP_N names. Each name targets the
    // same weight, scaled by the exposure governor and the book size, so a
    // broad uptrend is ~90% invested and a downtrend mostly cash.
    const desired: string[] = [];
    // Held names keep their slot first: rotating a live position out for a
    // marginally stronger qualifier mostly pays fees.
    for (const symbol of state.positions.keys()) {
      if (!exitNow.has(symbol) && !desired.includes(symbol)) desired.push(symbol);
    }
    for (const q of qualifiers) if (!desired.includes(q.symbol)) desired.push(q.symbol);
    const book = desired.slice(0, TOP_N);
    const exposure = exposureTarget(scored);
    const perName = book.length === 0 ? 0 : Math.min(MAX_WEIGHT, exposure / Math.max(book.length, 3));
    const targets = new Map<string, number>();
    for (const symbol of book) targets.set(symbol, perName);

    // Sells: full exits only. Existing positions are never resized to a
    // moving target; that churn cost more in fees than it earned.
    for (const [symbol, pos] of state.positions) {
      if (exitNow.has(symbol) || !targets.has(symbol)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      }
    }

    // Buys: new entries only, sized once at entry, cash and weight room bound.
    let cashLeft = (state.cash * 98n) / 100n;
    for (const symbol of book) {
      if (exitNow.has(symbol) || state.positions.has(symbol)) continue;
      const targetValue = BigInt(Math.floor(equity * (targets.get(symbol) ?? 0)));
      let want = targetValue;
      if (want <= minTrade) continue;
      const room = state.weightRoom(symbol);
      if (want > room) want = room;
      if (want > cashLeft) want = cashLeft;
      if (want <= minTrade) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: want, max_slippage_bps: SLIPPAGE_BPS });
      cashLeft -= want;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
