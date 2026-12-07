// BTC Ledger bot (btc-ledger/v1): trend-following with drawdown discipline.
//
// Reads one JSON candle line per asset (ETH, SOL, RAY quoted in BTC, prices as
// decimal integer strings in pBTC) on stdin and answers each line with exactly
// one decision: {"action":"hold"} or {"action":"buy"|"sell","pct":N}.
//
// Strategy (per asset, independent):
//   * Enter long when the fast EMA (8) sits above the slow EMA (24) by >0.30%
//     AND the close is >1.00% above the close 12 steps (3h) ago. One position
//     per asset, 25% of total holdings each, at most ~75% invested.
//   * Exit on trend reversal (fast EMA back under slow EMA), on a 4.0% trailing
//     stop from the peak since entry, or on a 3.0% hard stop under the entry
//     fill price. Exits sell the whole position (pct 100).
//   * Global guard: if tracked equity falls >1.5% under its peak, liquidate
//     every position and stop entering until flat again.
//   * No new entries in the last 16 steps (4h); no orders on the last step.
//   * A 4-step cooldown after an exit before the same asset may re-enter.
//
// The bot keeps its own ledger that mirrors the harness rules exactly (fills
// at the next candle's open, 0.3% fee, floor division), so it always knows its
// BTC balance, positions and total holdings E when it sizes an order. All
// money math is exact BigInt; signals use fixed-point integer math. No
// randomness, no network, no clock: the same input gives the same output.

import { stdin, stdout } from 'node:process';

// ---------- fixed parameters (robust, not tuned to the dev window) ----------
const SCALE = 1_000_000n; // fixed-point scale for EMA state
const FAST_NUM = 2n; // EMA-8  smoothing: 2 / (8 + 1)
const FAST_DEN = 9n;
const SLOW_NUM = 2n; // EMA-24 smoothing: 2 / (24 + 1)
const SLOW_DEN = 25n;
const MOM_LOOKBACK = 12; // steps (3h) for the momentum confirmation
const MOM_MIN_BPS = 100n; // close must beat close 12 steps ago by > 1.00%
const EMA_GAP_BPS = 30n; // fast EMA must beat slow EMA by > 0.30%
const BUY_PCT = 25; // percent of total holdings per entry
const MAX_EXPOSURE_BPS = 5000n; // do not enter while positions are > 50% of E
const TRAIL_STOP_BPS = 400n; // exit when close falls > 4.0% under the peak since entry
const ENTRY_STOP_BPS = 300n; // exit when close falls > 3.0% under the entry fill price
const GLOBAL_DD_BPS = 150n; // liquidate everything if equity falls > 1.5% under its peak
const COOLDOWN_STEPS = 4; // steps to wait after an exit before re-entering an asset
const NO_ENTER_AFTER_STEP = 272; // 288 steps total: stop entering in the last 16
const LAST_STEP = 287;
const STEP_MS = 900_000;

const PBTC = 10n ** 12n; // pBTC per BTC; also 10^-12 units per whole unit
const START_PBTC = PBTC;
const FEE_NUM = 9970n; // keep 99.70% after the 0.3% fee
const FEE_DEN = 10_000n;

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // buy: spend in pBTC; sell: quantity in 10^-12 units
  step: number; // step the order was decided on
}

interface AssetState {
  closes: bigint[]; // closes seen, oldest first (kept short)
  emaFast: bigint | null; // scaled by SCALE
  emaSlow: bigint | null; // scaled by SCALE
  qty: bigint; // position in 10^-12 units
  latestClose: bigint;
  entryPrice: bigint; // fill price of the current position (0 when flat)
  peakSinceEntry: bigint; // highest close seen while holding
  lastExitStep: number; // step of the last exit decision (-1000 = never)
  pending: Pending | null; // order decided, waiting to fill at next candle
}

const state = new Map<Asset, AssetState>();
for (const a of ASSETS) {
  state.set(a, {
    closes: [],
    emaFast: null,
    emaSlow: null,
    qty: 0n,
    latestClose: 0n,
    entryPrice: 0n,
    peakSinceEntry: 0n,
    lastExitStep: -1000,
    pending: null,
  });
}

let btc = START_PBTC; // BTC balance in pBTC (falls only when a buy fills)
let firstT: number | null = null;
let peakEquity = START_PBTC; // highest total holdings seen
let liquidating = false; // global drawdown guard is active

function stepOf(t: number): number {
  if (firstT === null) firstT = t;
  return Math.floor((t - firstT) / STEP_MS);
}

/** Total holdings E: BTC balance + every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const a of ASSETS) {
    const s = state.get(a)!;
    if (s.qty > 0n && s.latestClose > 0n) e += value(s.qty, s.latestClose);
  }
  return e;
}

/** Position value across all assets, in pBTC. */
function positionValue(): bigint {
  let v = 0n;
  for (const a of ASSETS) {
    const s = state.get(a)!;
    if (s.qty > 0n && s.latestClose > 0n) v += value(s.qty, s.latestClose);
  }
  return v;
}

/**
 * Apply the pending order for `asset` at this candle's open. Called when the
 * asset's next line arrives. A pending order decided more than one step ago
 * never filled (its asset had no candle at the next step) and is dropped.
 */
function applyPending(asset: Asset, open: bigint, step: number): void {
  const s = state.get(asset)!;
  const p = s.pending;
  if (p === null) return;
  s.pending = null;
  if (step > p.step + 1) return; // rejected: no candle at the next step
  if (p.side === 'buy') {
    const qty = (afterFee(p.amount) * PBTC) / open;
    if (qty === 0n) return; // rejected: zero quantity
    btc -= p.amount;
    s.qty += qty;
    s.entryPrice = open;
    s.peakSinceEntry = open;
  } else {
    const gross = value(p.amount, open);
    btc += afterFee(gross);
    s.qty -= p.amount;
    if (s.qty === 0n) {
      s.entryPrice = 0n;
      s.peakSinceEntry = 0n;
    }
  }
}

function decide(asset: Asset, t: number, close: bigint): string {
  const s = state.get(asset)!;
  const step = stepOf(t);

  // Update trend state with this close.
  s.latestClose = close;
  s.closes.push(close);
  if (s.closes.length > 40) s.closes.shift();
  const scaled = close * SCALE;
  s.emaFast = s.emaFast === null ? scaled : s.emaFast + ((scaled - s.emaFast) * FAST_NUM) / FAST_DEN;
  s.emaSlow = s.emaSlow === null ? scaled : s.emaSlow + ((scaled - s.emaSlow) * SLOW_NUM) / SLOW_DEN;
  if (s.qty > 0n && close > s.peakSinceEntry) s.peakSinceEntry = close;

  // Track the equity peak (checked after every line; fills land before lines).
  // While flat the equity cannot fall, so the peak resets to current equity:
  // a realised drawdown must not freeze the bot out of later entries.
  const e = equity();
  if (positionValue() === 0n) {
    peakEquity = e;
  } else if (e > peakEquity) {
    peakEquity = e;
  }

  const hold = '{"action":"hold"}';
  if (step >= LAST_STEP) return hold; // orders decided on the last step never fill
  if (s.pending !== null) return hold; // one live order per asset at a time

  // Global drawdown guard: liquidate everything, enter nothing while active.
  if (e * 10_000n < peakEquity * (10_000n - GLOBAL_DD_BPS)) liquidating = true;
  if (liquidating) {
    if (s.qty > 0n) {
      s.lastExitStep = step;
      const want = e; // pct 100 of total holdings: sells the whole position
      const q = (want * PBTC) / close;
      const amount = q >= s.qty ? s.qty : q;
      s.pending = { side: 'sell', amount, step };
      return '{"action":"sell","pct":100}';
    }
    if (positionValue() === 0n) liquidating = false;
    return hold;
  }

  const emaReady = s.emaFast !== null && s.emaSlow !== null && s.closes.length > 24;

  if (s.qty > 0n) {
    // --- holding: exit on reversal, trailing stop, or entry stop ---
    let exit = false;
    if (emaReady && s.emaFast! < s.emaSlow!) exit = true; // trend reversed
    if (close * 10_000n < s.peakSinceEntry * (10_000n - TRAIL_STOP_BPS)) exit = true;
    if (s.entryPrice > 0n && close * 10_000n < s.entryPrice * (10_000n - ENTRY_STOP_BPS)) exit = true;
    if (exit) {
      s.lastExitStep = step;
      // Record the pending sell exactly as the harness sizes it, so the
      // bot's own ledger matches the engine: pct 100 sells the whole
      // position (want = E, so the quantity is the full holding).
      const want = e; // pct 100 of total holdings
      const q = (want * PBTC) / close;
      const amount = q >= s.qty ? s.qty : q;
      s.pending = { side: 'sell', amount, step };
      return '{"action":"sell","pct":100}';
    }
    return hold;
  }

  // --- flat: enter on confirmed uptrend ---
  if (step >= NO_ENTER_AFTER_STEP) return hold;
  if (step - s.lastExitStep < COOLDOWN_STEPS) return hold;
  if (!emaReady) return hold;
  if (s.emaFast! * 10_000n <= s.emaSlow! * (10_000n + EMA_GAP_BPS)) return hold;
  const ago = s.closes[s.closes.length - 1 - MOM_LOOKBACK];
  if (ago === undefined) return hold;
  if (close * 10_000n <= ago * (10_000n + MOM_MIN_BPS)) return hold;
  if (positionValue() * 10_000n > e * MAX_EXPOSURE_BPS) return hold;

  // Size the buy against what the BTC balance can actually cover: the spend
  // must fit the balance less every buy still waiting to fill.
  const want = (e * BigInt(BUY_PCT)) / 100n;
  let waitingBuys = 0n;
  for (const a of ASSETS) {
    const p = state.get(a)!.pending;
    if (p !== null && p.side === 'buy') waitingBuys += p.amount;
  }
  if (want > btc - waitingBuys) return hold;
  s.pending = { side: 'buy', amount: want, step };
  return `{"action":"buy","pct":${BUY_PCT}}`;
}

// ---------- line loop: one decision out per candle line in, then exit ----------
let buf = '';
stdin.setEncoding('utf8');
stdin.on('data', (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.length === 0) continue;
    stdout.write(answer(line) + '\n');
  }
});
stdin.on('end', () => {
  if (buf.trim().length > 0) stdout.write(answer(buf.trim()) + '\n');
});

function answer(line: string): string {
  let msg: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    msg = JSON.parse(line) as typeof msg;
  } catch {
    return '{"action":"hold"}';
  }
  if (
    typeof msg.asset !== 'string' ||
    !(ASSETS as readonly string[]).includes(msg.asset) ||
    typeof msg.t !== 'number' ||
    typeof msg.open !== 'string' ||
    typeof msg.close !== 'string'
  ) {
    return '{"action":"hold"}';
  }
  const asset = msg.asset as Asset;
  let open: bigint;
  let close: bigint;
  try {
    open = BigInt(msg.open);
    close = BigInt(msg.close);
  } catch {
    return '{"action":"hold"}';
  }
  if (open <= 0n || close <= 0n) return '{"action":"hold"}';
  const step = stepOf(msg.t);
  applyPending(asset, open, step);
  return decide(asset, msg.t, close);
}
