# Solana 1H Bar Paper Sprint (Dec 26)

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/funtoons/solana1h-paper-20261226-v1/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/funtoons/solana1h-paper-20261226-v1/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-00ada55c)

Competition: https://make.fun/c/u-bryanphan-solana-1h-bar-paper-00ada55c
Bounty: [Solana 1H Bar Paper](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

Deterministic, offline paper-trading bot for make.fun's `solana-bars-1h`
template (`bars-forward-72h`, ranked by `net_pnl`). Paper money only; no real
funds are traded, no network, no clock, no randomness — decisions use only the
bars the harness has already shown, so two runs produce identical orders.

## Strategy

Cross-sectional risk-adjusted momentum with per-symbol trend state and an
exposure governor:

- Each symbol is scored by blended 6h/12h/24h momentum divided by realised
  hourly volatility, plus a fast/slow EMA (6/18) trend term.
- Checked every bar: enter only an absolute uptrend (price and fast EMA
  above the slow EMA, positive 12h momentum and score), at most 5 names,
  each capped at 22% of equity (under the 25% harness cap). Relative
  strength alone still loses money in a broad downtrend, so no qualifying
  symbol means holding cash. Positions are sized once at entry and never
  resized to a moving target — that churn cost more in fees than it earned.
- Total exposure follows the median 12h momentum of the universe: about 90%
  invested in a broad uptrend, ~45% neutral, ~18–30% in downtrends — the
  long-only route to beating buy-and-hold is holding less of a falling
  market and concentrating in relative strength in a rising one.
- Exits on trend break (price or fast EMA under the slow EMA), down 7% from
  cost, or down 9% from the post-entry peak with negative short momentum,
  with hysteresis bands and a 6-bar re-entry cooldown.
- Entries under 3% of equity are skipped, keeping fee drag (10 bps) low.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied verbatim from the competition kit SDK.
