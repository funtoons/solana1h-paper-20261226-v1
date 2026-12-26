# Solana 1H Bar Paper Sprint (Dec 26)

![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)
![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/funtoons/solana1h-paper-20261226-v1/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/funtoons/solana1h-paper-20261226-v1/reward.svg)

Competition: https://make.fun/c/u-bryanphan-solana-1h-bar-paper-00ada55c

Deterministic, offline paper-trading bot for make.fun's `solana-bars-1h`
template (`bars-forward-72h`, ranked by `net_pnl`). Paper money only; no real
funds are traded, no network, no clock, no randomness — decisions use only the
bars the harness has already shown, so two runs produce identical orders.

## Strategy

Cross-sectional risk-adjusted momentum rotation with an exposure governor:

- Each symbol is scored by blended 6h/12h/24h momentum divided by realised
  hourly volatility, plus a fast/slow EMA (6/18) trend term.
- Every 6 bars the bot rebalances into the top 4 positive-score symbols,
  weights tilted by score and inverse volatility, each capped at 22% of
  equity (under the 25% harness cap).
- Total exposure follows the median 12h momentum of the universe: about 90%
  invested in a broad uptrend, ~62% neutral, ~42% / ~28% in downtrends — the
  long-only route to beating buy-and-hold is holding less of a falling market
  and rotating into relative strength in a rising one.
- Between rebalances, risk exits cut a position down 7% from cost, down 9%
  from its post-entry peak with negative short momentum, or broken 3% below
  its slow EMA with negative 12h momentum.
- Deltas under 2% of equity are not traded, keeping fee drag (10 bps) low.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  copied verbatim from the competition kit SDK.
