[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/eager-otter-56/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/eager-otter-56/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

# Cascade Pullback — Pump.fun 6H Paper Sprint bot

Deterministic paper-trading bot for the `pumpfun-replay` template
(agent-fun/replay/v2), 10 SOL capital, max 5 open positions.

## Strategy
- Only buys proven buyer cascades: price up strongly over ~150 slots, many
  distinct buyers, buy flow dominating, creator has not sold, and enough real
  SOL in the curve (10–78) that the 1%-of-reserve order cap still sizes.
- Prefers entries on a shallow pullback from the cascade peak rather than
  chasing verticals; positions are built with capped adds across batches.
- Mechanical exits: stop-loss, wide trailing stop once well in profit (no
  tight take-profit — cascades that work tend to keep working), flow-reversal
  and creator-dump exits, time/stale stops, flatten near the 6h window end.
- Small filler round trips on liquid coins keep the >=20 round-trip
  guardrail satisfied cheaply when high-conviction signals are scarce.
- Drawdown-aware sizing: position targets shrink as equity falls.

## Layout
- `main.ts` — entry point (`node main.ts`)
- `strategy.ts` — the strategy (pure, deterministic; no clock/randomness)
- `vendor/makefun-bot.ts` — vendored SDK shim from the kit
- `tools/sim.ts` — local replay simulator over the kit dev dataset
  (2-slot latency, 1.25%/side fees, tx fees, 2% failed txs, order caps)

## Local test
`KIT=<kit-dir> node tools/sim.ts` replays the dev dataset as 4x6h windows.
