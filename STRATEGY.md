# STRATEGY.md — how this bot decides

## The game

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY, each
quoted in BTC, on 15-minute candles. Every trade pays a 0.3% fee and fills at
the next candle's open, so a trade has to earn its fee back before it pays.
The score is `final BTC × (1 − worst drawdown)`, so a gain that comes with a
deep drawdown is worth less than a smaller gain kept cleanly. The strategy is
therefore built around two ideas: **only trade a trend that has already
proved itself**, and **cap how much any one move can cost**.

## Entries — confirmed uptrend only

Per asset, independently, the bot tracks:

- a fast EMA (8 candles) and a slow EMA (24 candles) of the close,
- the close 12 steps (3 hours) ago.

It buys when **all** of these hold:

1. The fast EMA is more than 0.30% above the slow EMA (the short trend is
   above the longer trend, not just noise around it).
2. The close is more than 1.00% above the close 12 steps ago (the move has
   size over the last three hours, not just a one-candle blip).
3. At least 24 closes have been seen, so the EMAs are meaningful.
4. Fewer than 16 steps remain before the end of the window — no entries in
   the last 4 hours, where a position has no time to pay for its fee.
5. At least 4 steps have passed since this asset's last exit (a short
   cooldown against whipsaw re-entries).
6. Total positions are at most 50% of total holdings before the buy.

Each buy is **25% of total holdings** (`pct: 25`), so at most three assets
can be held at once (~75% invested, ~25% always in BTC). The bot keeps its
own ledger mirroring the harness rules, so the spend it asks for always fits
the BTC balance less any buys still waiting to fill.

## Exits — three ways out, whichever comes first

While holding an asset the bot sells the whole position (`pct: 100`) when:

1. **Trend reversal** — the fast EMA falls back under the slow EMA.
2. **Trailing stop** — the close falls more than 4.0% under the highest close
   seen since entry.
3. **Hard stop** — the close falls more than 3.0% under the entry fill price.

## The global guard — the drawdown brake

The bot tracks total holdings (BTC balance + positions at latest closes)
after every line and remembers its peak. If holdings fall more than 1.5%
under that peak, it liquidates every position and stops entering until it is
flat again. While flat the peak resets to current holdings, so a realised
loss cannot freeze the bot out of later trades — the guard only bites while
exposed, which is when a drawdown can still get worse.

## Why these numbers

The thresholds are deliberately wide for 15-minute crypto data (a typical
step moves ~0.3–0.5%): a 1% three-hour momentum filter and a 0.30% EMA gap
keep the bot out of flat, choppy stretches, and 3–4% stops let a real trend
breathe instead of being sold on the first pullback. Nothing is tuned to a
single window: the same settings were checked on the practice window, on its
two halves separately, and on the window played backwards (a downtrend
stress test). In the practice window the bot finishes with 1.0287 BTC at a
1.10% worst drawdown (score 1.0174); in the reversed window it mostly stays
in BTC and finishes at 0.9857 BTC with a 1.59% drawdown — it loses a little
when the market falls, as any long-only trend bot must, but it does not blow
up. See `main.ts` for the exact rules; all money math is exact `BigInt`,
all signals are fixed-point integers, and the bot is fully deterministic.
