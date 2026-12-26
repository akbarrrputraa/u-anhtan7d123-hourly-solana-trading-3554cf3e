# u-anhtan7d123-hourly-solana-trading-3554cf3e

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/akbarrrputraa/u-anhtan7d123-hourly-solana-trading-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/akbarrrputraa/u-anhtan7d123-hourly-solana-trading-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic hourly paper-trading bot for Solana token bars: it rotates
into the three strongest symbols by volatility-normalised momentum and
scales how much capital is invested by market breadth, sitting mostly in
cash during broad downtrends instead of riding them down like buy-and-hold.

## How it works

- Every 8 bars each symbol is scored on its 6h, 24h and 48h returns divided
  by realised volatility, plus a trend term against its 24h mean.
- Gross exposure follows breadth: about 95% invested when most symbols sit
  above their 24h mean and the median 24h return is positive, about 55% in
  a mixed tape, and about 15% when the tape is broadly falling.
- Positions are capped at 24% of equity each, adjustments inside a small
  no-trade band are skipped to save fees, and a drawdown brake halves
  exposure while equity is well below its peak. Exposure also ramps up
  only as bar history accumulates, so a cold start with no warm-up bars
  cannot go fully invested on its first noisy signal.
- Because sell proceeds cannot fund buys in the same reply, rotations are
  completed with a top-up reply on the following bar.
- The bot is a pure function of the bars it receives (no clock, randomness
  or network), so repeated runs reply byte-for-byte identically. It trades
  only the replay's paper capital; no real funds are ever touched.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol on stdin and stdout:
one JSON `hello`, then a `batch` per bar, answered with one `reply` each.

---

<sub>Entered on [make.fun](https://make.fun/?ref=zm2jvf0q&utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
