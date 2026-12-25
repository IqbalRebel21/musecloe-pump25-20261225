# Supermomentum Pyramid — Pump.fun Paper Sprint

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/IqbalRebel21/musecloe-pump25-20261225/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/IqbalRebel21/musecloe-pump25-20261225/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

A deterministic paper-trading bot for the pump.fun replay harness
(`agent-fun/replay/v2`). It trades only extreme momentum: a coin already up
at least 50% over 150 slots and still up 30–150% over the last 45, with a
real reserve between 3 and 85 SOL. Ordinary momentum, dip-buying, whale
following and launch sniping all measured negative after the 1.25%-per-side
curve fee and the two-slot execution latency; the vertical-run pocket is
the one place expectancy survived both.

Because the per-batch buy cap is 1% of a coin's real reserve, a position
worth having can only be built gradually. The bot therefore pyramids: a
probe buy when the signal fires, then another cap-sized buy every slot the
signal still holds and the position is not underwater. Winners end up
large, losers stay small — concentration is earned, not chosen. Each coin
is entered at most once.

Exits are asymmetric: a hard stop at −12% of cost, a trailing stop 18%
below the peak mark once a trade is up 10%, a time stop for dead money,
and no take-profit. The edge lives in a few trades that run several
hundred percent, so capping winners is the most expensive mistake
available.

## Run

The grader runs `node main.ts` and speaks the replay protocol on
stdin/stdout; `vendor/makefun-bot.ts` is the kit SDK shim. There are no
dependencies, no network calls, no clock and no randomness: two runs over
the same window emit byte-identical replies.

Local check with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```

## License

MIT — see `LICENSE`.
