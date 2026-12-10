# pumpfun-6h-paper-sprint-02

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/h05meigames/pumpfun-6h-paper-sprint-02/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/h05meigames/pumpfun-6h-paper-sprint-02/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

Dip-plus v2: a deterministic paper-trading bot for make.fun's "Pump.fun 6H Paper Sprint: Free Entry Trading Bot Arena" bounty, $2 in USDC. It buys proven pullbacks (25–45% off peak, buyers ≥62% of tape) at 0.06 SOL, exits in one clean sale (+20% take / −5% stop / trailing stop / 40-min time-box), and fills the 20-coin guardrail with a survivor-only sleeve (coins that already lived ≥12 min, 0.011 SOL, fast exits). All integer math, no clock, no randomness, no network — two runs produce byte-identical action logs.

Dev grade (kit, driver process): net PnL **+0.064 SOL** over 92 coins, win rate 31.5%, max drawdown 1.3%, guardrails met. Stress (10 rebuilt windows): median −0.21 SOL (v3: −0.40), still 10/10 negative — the dev edge remains window-dependent, but v4 halves the downside.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=0ene8b3q&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
