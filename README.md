# Ignition Ladder Trail Guard

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/hioraeriska/cleanpump0221-v7s/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/hioraeriska/cleanpump0221-v7s/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

Deterministic paper-trading bot for the Clean Pump.fun 6H benchmark on
[make.fun](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280).

Strategy: probe newborn bonding curves whose opening flow is overwhelmingly
buys, ladder into positions that keep working with adds sized off the real
SOL reserve and capped by marked position value, and exit on reserve
harvest, hard stop, a latched trailing guard, flow reversal, or time. A
pacer keeps distinct round trips on schedule for the guardrail.

Run: `node main.ts` (Node 22.18+, zero dependencies; the vendored SDK in
`vendor/makefun-bot.ts` speaks the replay protocol on stdin/stdout).
