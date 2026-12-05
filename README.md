# Paper Sniper

[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Tuapaaas/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/Tuapaaas/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?utm_source=github&utm_medium=readme&utm_campaign=u-quick-wren-74-4139-two-dollars-one-replay-4c63010b)

Paper Sniper is a paper-trading bot for make.fun's "Two Dollars, One Replay: Paper Bots, Thirty Minutes" bounty. It trades 10 SOL of paper money on a replay of pump.fun bonding-curve events. The bot is a launch sniper with a rug filter: it watches every coin from its CreateEvent and buys only launches whose creator barely bought in (at most 0.5 SOL), that drew at least two distinct non-creator buyers in their first trades, and that are not bundled by a crowd of wallets. It takes profit at +50%, cuts losers at −6%, trails winners once they are up 20%, and never holds a position past 300 slots. A small probe mechanism keeps the run above the guardrail pace (at least 20 coins with a ≥ 0.01 SOL round trip).

## Run it

```sh
node main.ts
```

No build step, no dependencies, no network — plain Node 22 TypeScript, standard library only. The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout through the vendored SDK shim in `vendor/makefun-bot.ts`, and is fully deterministic: no clock, no randomness, no environment reads, so the harness's two executions produce byte-identical action logs.

## Layout

- `main.ts` — the entrypoint: the sniper strategy and the replay protocol wiring.
- `vendor/makefun-bot.ts` — the kit's bot SDK, copied unchanged.

Built for [make.fun](https://make.fun/?ref=Tuapaaas).
