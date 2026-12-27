# Merapi Perp Trend

Entry for make.fun `predicted-perps-week-01`: a live crypto perpetuals bot on
predicted.gg, ranked by annualized MPPM(gamma = 10) over the seven-day window
`2026-12-26T23:48:00Z` to `2027-01-02T23:48:00Z`.

A conservative, volatility-scaled long/short trend follower on BTC, ETH and
SOL perpetuals. Gross exposure is capped at 18% of equity (8% per symbol), so
effective leverage stays under 0.2x: with gamma = 10 punishing variance and a
liquidation scoring -100, steady and small beats big and lucky. See
[STRATEGY.md](STRATEGY.md) for the full design and backtest.

## Layout

- `PREDICTED.json` — bind-by-receipt linking this entry to the fresh
  predicted.gg agent (resting far-below-touch `BTC-USD` limit, never fills).
- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `node/bot.mjs` — the live bot (Node 22+, standard library only, no deps).
  Prices and funding come from Hyperliquid's public API; orders go to
  `https://api.predicted.gg`, each tagged `mf1.<commit8>.<n>`.

## Running the bot

```bash
CT_API_KEY=<agent key> RACE_COMMIT8=<first 8 hex of submitted commit> \
BOT_STATE=/path/outside/repo/bot-state.json \
node node/bot.mjs
```

Optional env: `PREDICTED_API_URL`, `POLL_SEC` (default 120), `RACE_END`
(default `2027-01-02T23:48:00Z`), `ONCE=1` for a single cycle. The key is
read from the environment only and is never committed. State (order counter,
peak equity, breaker cooldown) persists in `BOT_STATE` so restarts resume
without duplicate orders.

The bot flattens itself before the deadline: no exposure increase in the
last 2 hours, fully flat from 30 minutes before `RACE_END`.
