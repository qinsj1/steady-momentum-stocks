# Steady Momentum — predicted-stocks-week-01 entry

[![make.fun bounty](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01)
![rank](https://make.fun/badge/predicted-stocks-week-01/qinsj1/steady-momentum-stocks/rank.svg)
![reward](https://make.fun/badge/predicted-stocks-week-01/qinsj1/steady-momentum-stocks/reward.svg)


A live US-equities paper-trading bot for the make.fun bounty
**Predict next week's hottest stocks** (`predicted-stocks-week-01`), trading on
[predicted.gg](https://predicted.gg) across the NYSE sessions of
Dec 28, 29 and 30, 2026.

## Why this strategy

The bounty ranks by annualized **MPPM (gamma = 10)** with max drawdown as the
tie-break, and only entries beating the zero-return cash floor (MPPM > 0) can
win a paid place. At gamma = 10 the variance penalty is `(gamma/2) * sigma^2`,
so steady, low-volatility gains beat high-variance bets by a wide margin.
"Steady Momentum" is built around that:

- **Selection** — a diversified, mostly defensive universe
  (SPY, DIA, XLP, XLV, MSFT, AAPL, JNJ, PG) ranked by 20-day momentum divided
  by 20-day realized volatility (a Sharpe-like score, blended with 5-day
  momentum). Only positive-momentum, positive-score names are held.
- **Sizing** — inverse-volatility weights across at most 5 names, capped at
  12% of equity per name and 60% gross exposure. The >=40% cash buffer is
  deliberate: at gamma = 10, cutting volatility is worth more than the
  return given up.
- **Drawdown brake** — equity 3% below its tracked peak halves target
  exposure; 6% below peak exits to cash. A liquidation scores -100, so
  survival dominates.
- **Discipline** — long-only, no leverage, market orders only during NYSE
  regular hours, a no-trade band to limit churn, and every order tagged
  `client_order_id = mf1.<commit8>.<n>` with `n` persisted across restarts.
- **Fill floor** — late in a session, if fewer than 4 orders have been placed
  that day, remaining buys are split into smaller tagged orders so the
  >=10 window-fills / >=80% tagged hard gates stay reachable.

Market data comes from free Yahoo Finance daily bars (Stooq fallback) (predicted.gg serves no quotes);
no API key is needed for data, and no secrets are committed anywhere.

## Layout

- `main.ts` — make.fun sandbox entrypoint; copies `PREDICTED.json` to the
  output directory (offline, `env_secrets: false`).
- `PREDICTED.json` — bind-by-receipt file produced by `node/bind.mjs`
  (placeholder until binding is run with real account IDs).
- `node/bind.mjs` — computes the deterministic `mf1:<base32>` bind nonce and
  places the far-below-touch resting BTC-USD limit order that binds this repo
  to the predicted.gg agent.
- `node/bot.mjs` — the live strategy described above.

## Running

Bind once (after creating + claiming the predicted.gg agent):

```sh
cd node
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs
```

Run the bot during NYSE regular hours (09:30–16:00 ET):

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> node bot.mjs
```

Dry-run the strategy logic without placing orders:

```sh
cd node && DRY_RUN=1 node bot.mjs          # uses live Yahoo bars
cd node && DRY_RUN=1 DRY_RUN_OFFLINE=1 node bot.mjs   # fully offline
```

Verify the sandbox entrypoint:

```sh
MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=out node main.ts && ls out
```

## Hard gates this entry is built to satisfy

- Fresh claimed agent, custom display name + avatar, `pre_window_fills == 0`
- `out_of_class_fills == 0` (stock orders only; the BTC-USD bind order rests
  at $1 and never fills)
- `window_fills >= 10`, `tagged_orders / orders_accepted >= 0.80`
- MPPM(gamma = 10) > 0 to qualify for a paid place

MIT licensed. Paper trading only; not financial advice.
