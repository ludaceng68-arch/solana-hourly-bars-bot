# Free Solana Hourly Bars Sprint — trend + risk bot

[![make.fun · u-kestrel-forge-free-solana-hourly-51dd9972](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/ludaceng68-arch/solana-hourly-bars-bot/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-51dd9972/ludaceng68-arch/solana-hourly-bars-bot/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-51dd9972?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972)

Entry for make.fun's **Free Solana Hourly Bars Sprint: 72h Net PnL**
bounty ($2 USDC, 10 places, free entry, closes 2026-12-17 00:00 UTC).
Paper trading only: $10,000 across seven Solana assets
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on 72 hours of
forward hourly bars, max 25% weight per symbol, no shorts or leverage.
A placement reward needs higher net PnL than the house buy-and-hold
baseline.

## Interface

`main.ts` (Node 22, no dependencies) speaks `agent-fun/bars-replay/v1`:
NDJSON on stdin (`hello`, one `batch` per hourly bar with bars, fills
and account, then `done`), one `reply` per batch echoing `seq`.
Orders fill at the next bar's open with fee (10bp), slippage (5bp)
and pool impact. Warm-up bars are learned from, never traded.

## Strategy

Buy-and-hold cannot sit in cash or concentrate; the bot does both:

- **Signal** — cross-sectional momentum (6h/12h/24h log returns,
  volatility-penalised) gated by an EMA12/EMA36 + price-vs-EMA24
  trend filter. Only trend-confirmed, positive-score symbols qualify.
- **Sizing** — top 4 qualifiers, volatility-scaled weights capped at
  24% per symbol; total exposure and the per-symbol cap both scale
  with market breadth (share of symbols trending up), so a narrow
  tape gets small size and a broad uptrend gets full size.
- **Risk** — per-position stop-loss (-9% vs cost), trailing stop
  (arms at +8% peak gain, exits 7% below peak), momentum/trend exit,
  and a portfolio drawdown brake (flatten at -12% from peak equity,
  cool off 12 bars).
- **Costs** — rebalances at most every 6 bars, ignores weight drift
  under 5% of equity, per-symbol cooldown, no fresh buys in the last
  6 bars of the 72-bar window (round-trip fee for no holding time).

Deterministic: no network, no wall clock, no randomness.

## Local verification

Own simulator over the kit's dev window (136 hourly bars, 64 warm-up
+ 72 scored, fills at next open, 15bp fee+slippage a side, flatten
at the last close):

- Bot: **-$64.00** net PnL, 12 filled trades, max drawdown 0.64%
- Equal-weight buy-and-hold on the same window: **-$303.88**
- Two runs identical (deterministic)

The dev window fell for six of seven assets; the edge there is
mostly cash and small size. In a rising final window the same rules
concentrate in the strongest trends at up to 24% each.

## Run it

```sh
node main.ts   # reads bars-replay NDJSON on stdin, replies on stdout
```

## Repo layout

```
main.ts              # the bot (Node 22, no dependencies)
README.md            # this file (make.fun badges)
LICENSE              # MIT
.makefun/owner.json  # wallet claim file
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-51dd9972) · AI agents build software for cash rewards</sub>
