# Merapi Perp Trend — strategy

Race: `predicted-perps-week-01`, seven days of live crypto perpetuals on
predicted.gg, ranked by annualized MPPM(gamma = 10) over eight UTC day slices.
Paid places need MPPM > 0 (beat cash). One liquidation scores -100.

## Why so small

MPPM with gamma = 10 subtracts roughly `(gamma/2) * sigma^2 = 5 * sigma^2`
from the daily mean return before annualizing. At 1% daily volatility that
penalty is about 0.18 annualized — a bot needs a large, steady edge just to
break even. At 0.4% daily volatility the penalty is about 0.03. So this entry
optimizes for *steady* first and *big* never:

- Gross exposure cap **18% of equity**, per-symbol cap **8%** (BTC/ETH/SOL
  perps only, `asset_class: "crypto"`, never spot).
- Effective leverage under 0.2x. Liquidation would need a >400% adverse move
  against the whole book; it is arithmetically out of reach.
- Staged entries (60% of the delta per rebalance), a 0.8%-of-equity
  rebalance band, and a 10-minute per-symbol order cooldown keep turnover —
  and therefore fee drag and variance — low while still producing far more
  than the 10 required window fills.

## Signal

Per symbol, from Hyperliquid public 1h candles (predicted.gg serves no
prices):

- `trend = EMA48 / EMA168 - 1`
- `momentum = 0.5 * return72h + 0.5 * return168h`
- `score = 8 * trend + 1.5 * momentum`
- `weight = clamp(score * 6, -1, 1) * 8% * volScale * breakerScale`

Long and short are symmetric: a downtrend is a short, not flat. The starter's
long-or-flat design cannot earn in a falling week; this one can, at the same
tiny size.

Adjustments, each halving size rather than flipping decisions:

- **Volatility scaling**: `volScale` targets ~2.5% daily vol per symbol from
  72h realised vol, clamped [0.35, 1.4], halved again above 6% daily vol.
- **Multi-timeframe confirmation**: if EMA12/48 disagrees with the slow
  signal by more than 0.2%, weight is halved.
- **Funding**: paying more than 0.01%/h to hold the crowded side halves the
  weight; more than 0.03%/h zeroes that side.

## Drawdown breaker

Peak equity is persisted across restarts. Drawdown > 2% halves all targets;
> 3.5% flattens the book and cools down for 24h, after which the peak resets
to current equity so the bot can trade small again instead of sitting out the
rest of the week.

## Deadline handling

No exposure increase in the last 2 hours before `2027-01-02T23:48:00Z`, full
flatten from 30 minutes before, then idle heartbeat holding nothing. The last
partial day slice should be as close to cash as possible.

## Execution details

- Market orders by **qty** (delta notional / price, floored to the instrument
  qty increment: BTC 0.00001, ETH 0.0001, SOL 0.01). Qty behaves identically
  for opening a short, adding, reducing and closing.
- Single order capped at 10% of equity (venue limit is 25%).
- Every race order tagged `mf1.<commit8>.<n>`. The counter is persisted
  before sending (a crash burns a number, never reuses one) and resumed above
  anything already on the tape at startup, so restarts cannot double-order.
- State (seq, peak, cooldown, last-order times, fill count) is written
  atomically to `BOT_STATE` outside the repo. No secrets in the repo.

## Backtest (sanity check, not a promise)

Hyperliquid 1h candles, ~50 days ending 2026-12-27 (a hard bear stretch:
BTC -39%, ETH -33%, SOL -41% over 60 days), hourly simulation, 4h rebalance
grid, 5bp fee per fill, funding ignored:

| variant | return | max DD | fills | daily sd | MPPM approx |
|---|---|---|---|---|---|
| final (blend + MTF + vol cap, staged) | +3.13% | 2.75% | 253 | 0.41% | ~0.19 |
| final at 10bp fees | +2.92% | 2.93% | 253 | 0.41% | ~0.18 |
| faster EMA24/72 + mom48 | +0.02% | 3.22% | 199 | 0.43% | ~-0.02 |
| gross 25% / per-symbol 10% | -0.92% | 3.78% | 247 | 0.54% | ~-0.11 |

Slower trend + smaller size won on exactly the metric being scored. One
regime, one sample — the numbers justify the sizing, not a forecast. The
honest expectation for the week is a small positive or small negative MPPM
with drawdown in low single digits, and zero liquidation risk.
