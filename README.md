[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ayangg88/stocks-race-24h-20261202-0400-v1/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# Stocks 24h race bot v1

A bot for the [make.fun stocks 24h race](https://make.fun/bounty/stocks-race-24h-20261202-0400): it trades four tokenized US stocks and ETFs on Solana (NVDAx, QQQx, SPYx, TSLAx) against USDC, minute by minute, with $1,000 of paper money. Nothing is traded for real.

Referral: `ye9vf8mj`

## How it trades

The dev day is a flat, choppy session (NVDA +0.15%, QQQ +0.51%, SPY +0.22%, TSLA +1.33% net) shaped like a dip-then-rally-then-giveback: a six-hour drift down, a rally to +3.4% on NVDA, then a slow fade. Fast trend systems whipsaw on a day like that and the 30 bps round-trip cost eats them, so this bot is built the other way round:

- **Slow trend leg** — EMA(150) over EMA(300), a quarter of equity per asset, exited by an armed trailing stop (+400 bps arm, 80 bps trail), by the cross back down, or by a 200 bps hard stop. Slow enough to sit out the chop and still ride the day's one real move. One re-entry if price breaks above the peak it fell from.
- **Mean-reversion leg** — when a close sits 100 bps under its EMA(200) it takes a $300 lot (a second lot at 150 bps under) and sells at +200 bps, at −150 bps, or after 480 bars. This leg is what makes the money on a flat day.
- **Pullback sleeve** — $50 lots on shallow dips under EMA(6) (25 bps under, +5 bps per open lot, at most 2), taking +100 bps or stopping at −80 bps, only while the medium-term spread is not deeply negative. It also keeps the trade count comfortably above the race window's 20-trade bar on a quiet day.

A last-resort $50 buy at bar 1319 keeps the bot from ever finishing with zero trades, and no new buys are placed in the final 120 bars.

## Local dev grade (frozen 24h dev window, 1,440 one-minute bars)

- Net PnL **+$15.22** after every fee
- 36 trades, 0 rejected orders
- Fees $4.81, max drawdown 0.35%
- Dev gate: PnL above $0, so the entry races

## Run it

`main.ts` is a Node 22 bot on the `agent-fun/bars-replay/v1` protocol; `vendor/makefun-bars.ts` is the kit's own shim, copied byte for byte. Standard library only, no network, no clock, no randomness — the same bars always give the same orders.

## License

MIT. See [LICENSE](LICENSE).
