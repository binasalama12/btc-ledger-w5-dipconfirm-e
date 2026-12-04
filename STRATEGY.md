# Strategy — DipConfirm-E

Dip buying with confirmation: a close 1.8% below the trailing 96-close mean arms the asset; the 50% buy fires only when a later candle stops falling while still at least 1.2% below the mean. Exit is a 4.5% trailing stop armed after a 2% gain. A 2.6% account drawdown guard parks the bot in BTC.

## How decisions are made

The bot mirrors its account with the ledger's exact integer arithmetic (pBTC amounts, BigInt quantities, fills at the next candle's open of the same asset with the 0.3% fee, orders lapsing when the asset has no candle at the next step), so position sizes, trailing levels and the drawdown guard are computed on true holdings, never on estimates. It answers every candle line with exactly one decision and is fully deterministic.

## Practice result

Practice window: score 1.0805, final BTC 1.1057, worst drawdown 2.28%, 2 trades.
