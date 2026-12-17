# harbor-lantern-pumpfun

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Idnafaa/harbor-lantern-pumpfun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Idnafaa/harbor-lantern-pumpfun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Harbor Lantern is a deterministic paper-trading bot for make.fun's pump.fun 6-hour replay
(10 SOL paper capital, ranked by net PnL). It watches every bonding curve's tape and buys
only mature curves in the mid-reserve band that are taking in broad, accelerating buy flow
— many distinct buyers, no dominant wallet, price near its short-window high. Size ladders
in quickly in tranches that respect the per-reply reserve cap; profit is banked at +15%
through a tight-slippage limit sell, with a trailing stop, a −10% stop, a whale-sell exit
and a 300-slot time limit behind it. Small probe round trips keep the distinct-coin
guardrail fed in quiet windows. Parameters were chosen by sweeping variants over the dev
window cut into four ~6h slices, preferring a healthy median and worst slice over the
single best dev score.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout; the grader drives it.
No dependencies, no network, no randomness.

---

<sub>Entered on [make.fun](https://make.fun/r/01tnmm85?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
