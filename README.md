# solana-sprint-20261217-w1

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Minergold121/solana-sprint-20261217-w1/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Minergold121/solana-sprint-20261217-w1/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Tidegate Compass: a regime-gated momentum rotation for the 72-hour forward Solana hourly window (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; $10,000 paper capital, long only, 25% max per asset). Gross exposure is gated continuously by the universe median 12/24/48h drift, breadth, and median volatility — near fully invested in a broad advance, mostly cash in a broad decline, so it can beat equal-weight buy-and-hold from either side. The invested sleeve concentrates in the top four names by volatility-normalised multi-horizon momentum with relative-strength, drawdown-from-high, and downside-volatility penalties, an oversold-bounce bonus when the gate is mostly shut, and incumbent hysteresis against churn. Rebalances run every 12 bars (sells first, buys next bar, small trades skipped to save fees); hard and trailing stops with a re-entry ban guard between rebalances; no fresh buys in the last 8 bars and a late flatten on a falling tape. Deterministic, no network, no clock, no randomness, no lookahead.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout via the vendored SDK in `vendor/makefun-bars.ts` (Node 22.18+ runs the TypeScript as-is).

---

<sub>Entered on [make.fun](https://make.fun/?ref=hn1mwamt&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
