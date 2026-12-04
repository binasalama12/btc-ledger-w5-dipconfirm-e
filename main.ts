// DipConfirm-E — a confirmation dip buyer for the BTC Ledger game.
//
// Idea in plain language:
//   A sharp dip on its own is not a buy signal here, because prices that are
//   falling fast often keep falling. So each asset is watched in two stages.
//   First it becomes "armed" when its close falls at least 1.8% below its own
//   trailing 96-close mean while we hold none of it. Then we wait. Only on a
//   later candle, if the close has stopped falling (it is at or above the
//   previous close) while the price is still at least 1.2% below the mean,
//   do we buy — the dip is still cheap, but the bleeding seems to have
//   stopped. If instead the price climbs back above the mean while armed,
//   the cheap window is gone and we simply disarm without buying.
//
//   Exits are handled by a trailing stop that needs a little profit before
//   it switches on: once the best close since entry is at least 2% above the
//   entry close, a close 4.5% below that best close sells everything. There
//   is deliberately no "sell at the mean" rule; winners are left to run
//   until the trailing stop speaks.
//
//   On top of that sits an account-wide guard: if the mirrored equity ever
//   falls more than 2.6% below its peak, everything is sold and the bot
//   never trades again. Preserving the score multiplier matters more than
//   any single recovery trade.
//
// The bot keeps an exact integer mirror of the game account (fees, fills at
// the next candle's open, lapsed orders) so that position sizing, based on
// total holdings, matches what the real ledger will do.

import * as readline from "node:readline";

// ---- Strategy parameters (the DipConfirm-E design family) ----
const MEAN_WINDOW = 96; // closes in the trailing mean
const ARM_DROP = 0.018; // arm when close <= mean * (1 - ARM_DROP)
const CONFIRM_BELOW = 0.012; // confirm only while close <= mean * (1 - CONFIRM_BELOW)
const BUY_PCT = 50; // percent of total holdings spent on a confirmed dip
const TRAIL_ARM_GAIN = 0.02; // trailing stop arms at +2% over the entry close
const TRAIL_STOP = 0.045; // then sell on a 4.5% pullback from the best close
const GUARD_DRAWDOWN = 0.026; // equity down >2.6% from peak -> sell all, stop

// ---- Ledger constants ----
const ONE = 1000000000000n; // starting BTC balance, in pBTC
const UNIT = 1000000000000n; // quantities are counted in 10^-12 units
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000 of every fill
const FEE_DEN = 10000n;

// Marked value of a quantity at a price, exactly as the ledger computes it.
function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price) / UNIT;
}

type Pending =
  | { kind: "buy"; spend: bigint; step: number }
  | { kind: "sell"; sellQty: bigint; step: number };

interface AssetState {
  closes: number[]; // recent closes as plain numbers, for the mean / signals
  mark: bigint; // latest close, for marking the position
  qty: bigint; // mirrored position size
  pending: Pending | null;
  armed: boolean; // a dip has been seen; waiting for confirmation
  entryClose: number; // close on the candle where the buy was decided
  bestClose: number; // best close since entry
}

const assets = new Map<string, AssetState>();
let btc = ONE;
let peakEquity = ONE;
let halted = false; // guard tripped: liquidate and never trade again

let currentStep = -1;
let lastT: string | null = null;

function stateFor(name: string): AssetState {
  let s = assets.get(name);
  if (!s) {
    s = {
      closes: [],
      mark: 0n,
      qty: 0n,
      pending: null,
      armed: false,
      entryClose: 0,
      bestClose: 0,
    };
    assets.set(name, s);
  }
  return s;
}

// Total holdings E: BTC balance plus every position at its latest close.
function totalEquity(): bigint {
  let total = btc;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.mark > 0n) total += valueAt(s.qty, s.mark);
  }
  return total;
}

// Spends of buys that have been decided but have not filled yet.
function reservedSpends(): bigint {
  let reserved = 0n;
  for (const s of assets.values()) {
    if (s.pending && s.pending.kind === "buy") reserved += s.pending.spend;
  }
  return reserved;
}

// Settle this asset's pending order against the candle that just arrived.
// A fill happens only when this candle is exactly one step after the order
// was placed, and it fills at this candle's open. A larger gap means the
// order lapsed and is dropped without effect.
function settle(s: AssetState, open: bigint): void {
  if (!s.pending) return;
  if (currentStep === s.pending.step + 1) {
    if (s.pending.kind === "buy") {
      const spend = s.pending.spend;
      const afterFee = (spend * FEE_NUM) / FEE_DEN;
      const bought = (afterFee * UNIT) / open;
      btc -= spend;
      s.qty += bought;
    } else {
      const sellQty = s.pending.sellQty < s.qty ? s.pending.sellQty : s.qty;
      const gross = valueAt(sellQty, open);
      const proceeds = (gross * FEE_NUM) / FEE_DEN;
      btc += proceeds;
      s.qty -= sellQty;
      if (s.qty === 0n) {
        s.entryClose = 0;
        s.bestClose = 0;
      }
    }
  } else if (currentStep > s.pending.step + 1) {
    // Lapsed. If it was a buy that never filled, forget the entry markers.
    if (s.pending.kind === "buy" && s.qty === 0n) {
      s.entryClose = 0;
      s.bestClose = 0;
    }
  } else {
    return; // same step: cannot happen for one asset, keep the order
  }
  s.pending = null;
}

// Record a sell decision for this asset and mirror the order. Selling 100%
// of total holdings converts (at the latest close) to at least the whole
// position, so this is a full exit.
function placeSellAll(s: AssetState): string {
  const equity = totalEquity();
  const amount = (equity * UNIT) / s.mark; // pct = 100
  const sellQty = amount < s.qty ? amount : s.qty;
  s.pending = { kind: "sell", sellQty, step: currentStep };
  return JSON.stringify({ action: "sell", pct: 100 });
}

// Record a buy decision of BUY_PCT percent of total holdings, if the real
// ledger would accept it (spend must fit in the unreserved BTC balance).
function placeBuy(s: AssetState, closeNum: number): string | null {
  const equity = totalEquity();
  const spend = (equity * BigInt(BUY_PCT)) / 100n;
  if (spend <= 0n) return null;
  if (spend > btc - reservedSpends()) return null;
  s.pending = { kind: "buy", spend, step: currentStep };
  s.entryClose = closeNum;
  s.bestClose = closeNum;
  return JSON.stringify({ action: "buy", pct: BUY_PCT });
}

function trailingMean(s: AssetState): number {
  const window = s.closes.slice(-MEAN_WINDOW);
  let sum = 0;
  for (const c of window) sum += c;
  return sum / window.length;
}

function decide(line: string): string {
  const hold = JSON.stringify({ action: "hold" });
  const candle = JSON.parse(line);
  const s = stateFor(String(candle.asset));

  // Steps are distinct timestamps in arrival order.
  const tKey = String(candle.t);
  if (tKey !== lastT) {
    currentStep += 1;
    lastT = tKey;
  }

  const open = BigInt(candle.open);
  const close = BigInt(candle.close);
  const closeNum = Number(close);

  // Fills happen at this step's opens, before any decision is answered.
  settle(s, open);

  // Update the mark and the close history with this candle.
  s.mark = close;
  const prevClose =
    s.closes.length > 0 ? s.closes[s.closes.length - 1] : closeNum;
  s.closes.push(closeNum);
  if (s.closes.length > MEAN_WINDOW * 3) {
    s.closes.splice(0, s.closes.length - MEAN_WINDOW * 3);
  }

  // Track the best close since entry while a position is open.
  if (s.qty > 0n && s.entryClose > 0 && closeNum > s.bestClose) {
    s.bestClose = closeNum;
  }

  // Account guard: compare mirrored equity with its peak, exactly.
  // Down more than 2.6% means equity * 1000 < peak * 974.
  const equityNow = totalEquity();
  if (equityNow > peakEquity) peakEquity = equityNow;
  const guardTripped =
    equityNow * 1000n <
    peakEquity * BigInt(Math.round((1 - GUARD_DRAWDOWN) * 1000));
  if (guardTripped) halted = true;

  // While an order for this asset is waiting to fill, do nothing more.
  if (s.pending) return hold;

  // Liquidation mode (guard tripped): sell whatever this asset holds, and
  // leave the other assets to be sold when their own lines arrive.
  if (halted) {
    if (s.qty > 0n) return placeSellAll(s);
    return hold;
  }

  // ---- Exit: trailing stop, armed only after a +2% best close ----
  if (s.qty > 0n) {
    const trailArmed =
      s.entryClose > 0 && s.bestClose >= s.entryClose * (1 + TRAIL_ARM_GAIN);
    if (trailArmed && closeNum <= s.bestClose * (1 - TRAIL_STOP)) {
      return placeSellAll(s);
    }
    return hold; // holding: no new entries, no mean exit
  }

  // ---- Entry: two-stage armed / confirmed dip buying, only when flat ----
  // The mean is a 96-close mean; until 96 closes exist it is not the mean
  // the strategy is designed around, so no arming or buying happens yet.
  if (s.closes.length < MEAN_WINDOW) return hold;
  const mean = trailingMean(s);
  if (mean <= 0) return hold;

  if (s.armed) {
    // Recovery above the mean while armed: the cheap window closed.
    if (closeNum > mean) {
      s.armed = false;
      return hold;
    }
    // Confirmation: bleeding stopped (close not below the previous close)
    // and the price is still at least CONFIRM_BELOW under the mean.
    const stoppedFalling = closeNum >= prevClose;
    const stillCheap = closeNum <= mean * (1 - CONFIRM_BELOW);
    if (stoppedFalling && stillCheap) {
      s.armed = false; // the arm is consumed whether or not the buy fits
      const order = placeBuy(s, closeNum);
      return order !== null ? order : hold;
    }
    return hold; // still armed, still waiting
  }

  // Arming: a fresh dip of at least ARM_DROP below the mean. Confirmation
  // is only ever checked on a later candle, never on this one.
  if (closeNum <= mean * (1 - ARM_DROP)) {
    s.armed = true;
  }
  return hold;
}

const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim().length === 0) continue;
  process.stdout.write(decide(line) + "\n");
}
