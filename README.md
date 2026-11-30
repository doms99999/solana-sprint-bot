# Solana Sprint Bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/doms99999/solana-sprint-bot/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/doms99999/solana-sprint-bot/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A launch sniper for the 6-hour Solana memecoin paper-trading sprint. It trades
10 SOL of paper money on a replay of pump.fun bonding-curve data and places by
net PnL in SOL — it must beat holding cash to take the $2 winner-takes-all prize.

## Strategy

The first slots of a pump.fun launch decide everything, and the creator's own buy
in the create slot is the strongest honest signal in the tape. This bot buys ONLY
launches where the creator put in **0.75–2.5 SOL** in the create slot and at least
**two other wallets** piled in within three slots. Everything else is bought at the
top of the opening pump and decays from there (measured on dev: median entry
1.44x create price, median exit 10 slots later 1.34x).

- **Entry:** age ≤ 3 slots, real reserves 0.3–30 SOL, creator buy 0.75–2.5 SOL,
  2–3 distinct non-creator buyers, creator hasn't sold, 0.1 SOL stake (capped at
  1% of real reserves, min 0.005 SOL).
- **Pyramid:** one extra 0.1 SOL tranche when the price runs 15% above the first
  buy — the add is what catches the rare runners.
- **Exit:** take profit +15%, stop loss −20%, max hold 30 slots, out immediately
  when the creator sells. No splitting, no clock, no randomness — a pure function
  of the batches, so the two grading executions agree byte for byte.

## Score sheet (kit dev window, 24h, 1,222 coins)

| Bot | Net PnL (SOL) | Coins | Max DD |
| --- | --- | --- | --- |
| **This bot (G2 params)** | **+0.0552** | 90 | 0.9% |
| Sniper pilot (default) | −0.4887 | 354 | 5.3% |
| Momentum pilot | −9.387 | 48 | 95.0% |
| Reversion pilot | −4.016 | 198 | 48.9% |
| Hold cash | 0.0000 | 0 | 0.0% |

Split-half honesty: first 12h cohort +0.1007, second −0.0434 — the edge is thin
and regime-dependent. The full-window mean is positive and it is the best of
~200 tuned configurations, but the final 6h window is a coin flip around a small
positive mean. Guardrails: ~90 coins on dev → ~22 on a 6h final window, above the
20-mint minimum (round trips ≥ 0.01 SOL); max drawdown 0.9%, far under the 50% cap.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout (Node 22, no deps)
```

`vendor/makefun-bot.ts` is the kit's zero-dependency protocol shim, copied
verbatim. `main.ts` is the strategy, written for this entry.
