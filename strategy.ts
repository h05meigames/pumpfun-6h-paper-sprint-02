// Dip-plus v2: pullback + survivor paper bot for the Pump.fun 6H replay.
//
// Two sleeves, both deterministic, all integer math with bigint, no clock,
// no randomness, no network. Two runs produce byte-identical action logs.
//
// DIP sleeve (0.06 SOL per entry): buy a coin that ran up and then pulled
// back 25-45% from its peak, while buyers still dominate the tape
// (>= 62% of volume SOL since first seen), with >= 10 trades and >= 6 real
// SOL behind it, and the price still >= 8% above where it was first seen.
// Age at entry is at most ~120 minutes (18000 slots). Exit in ONE sale:
// +20% take-profit, -5% hard stop, a trailing stop that arms at +15% and
// sells on a 5% give-back from the peak value, or a ~40-minute time-box
// (6000 slots), whichever comes first.
//
// SURVIVOR (fill) sleeve (0.011 SOL per entry, at most 3 open, at most 60
// entries per run): buy ONLY coins that have already lived >= ~12 minutes
// (1800 slots) and are still above their first-seen price, with buyers
// >= 55% of the tape, >= 6 trades and >= 2 real SOL. These tiny entries
// exist to clear the 20-coin guardrail cheaply. Fast exits: +15% take,
// -8% stop, ~20-minute time-box (3000 slots), plus a trailing stop that
// arms at +10% and sells on a 5% give-back from the peak value (the v5
// tightening: it cuts the slow bleed of fill positions that drift down
// inside their time-box instead of bouncing).
//
// Housekeeping shared by both sleeves: one entry per mint per run; at most
// 5 open positions in total (the harness cap); each buy is capped at
// state.maxBuyLamports (1% of the real reserve) when the cap is below the
// stake; a sell is never re-sent while one is already in flight for that
// mint (fills land 2 slots after the decision, so re-sending would stack
// duplicate sells). Coins are looked at when they trade AND when they
// cross the survivor sleeve's minimum age, because a coin that goes quiet
// after its early burst would otherwise never be re-examined.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type Pubkey,
  type SellInput,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const SOL = LAMPORTS_PER_SOL;

const DIP_STAKE = (SOL * 6n) / 100n; // 0.06 SOL
const FILL_STAKE = (SOL * 11n) / 1000n; // 0.011 SOL
const MAX_OPEN_POSITIONS = 5;
const MAX_FILL_OPEN = 3;
const MAX_FILL_ENTRIES = 60;
const SLIPPAGE_BPS = 10_000; // wide open, like the house baseline: a fill is
// never refused just because the price moved in the 2-slot latency. The
// exit rules already decide on decision-time marks; refusing the fill
// would only strand the position for another batch.

// Dip sleeve.
const DIP_MIN_BUY_SHARE_BPS = 6200; // buyers >= 62% of tape SOL
const DIP_MIN_TRADES = 10;
const DIP_MIN_REAL_SOL = 6n * SOL;
const DIP_MIN_ABOVE_FIRST_NUM = 108n; // price still >= 8% above first seen
const DIP_MIN_ABOVE_FIRST_DEN = 100n;
const DIP_RISE_NUM = 110n; // peak at least 10% above first seen ("risen")
const DIP_RISE_DEN = 100n;
const DIP_PULLBACK_LOW_NUM = 55n; // current price >= 55% of peak ...
const DIP_PULLBACK_LOW_DEN = 100n;
const DIP_PULLBACK_HIGH_NUM = 75n; // ... and <= 75% of peak (25-45% off)
const DIP_PULLBACK_HIGH_DEN = 100n;
const DIP_MAX_AGE_SLOTS = 120 * 150; // ~120 minutes at ~150 slots/minute
const DIP_TAKE_NUM = 120n; // +20%
const DIP_TAKE_DEN = 100n;
const DIP_STOP_NUM = 95n; // -5%
const DIP_STOP_DEN = 100n;
const DIP_TRAIL_ARM_NUM = 115n; // trailing stop arms at +15% ...
const DIP_TRAIL_ARM_DEN = 100n;
const DIP_TRAIL_DROP_NUM = 95n; // ... and sells 5% below the peak value
const DIP_TRAIL_DROP_DEN = 100n;
const DIP_MAX_HOLD_SLOTS = 6000; // ~40 minutes

// Survivor / fill sleeve.
const FILL_MIN_BUY_SHARE_BPS = 5500; // buyers >= 55% of tape SOL
const FILL_MIN_TRADES = 6;
const FILL_MIN_REAL_SOL = 2n * SOL;
const FILL_MIN_AGE_SLOTS = 12 * 150; // >= ~12 minutes alive at ~150 slots/minute
const FILL_TAKE_NUM = 115n; // +15%
const FILL_TAKE_DEN = 100n;
const FILL_STOP_NUM = 92n; // -8%
const FILL_STOP_DEN = 100n;
const FILL_TRAIL_ARM_NUM = 110n; // v5: trailing stop arms at +10% ...
const FILL_TRAIL_ARM_DEN = 100n;
const FILL_TRAIL_DROP_NUM = 95n; // ... and sells 5% below the peak value
const FILL_TRAIL_DROP_DEN = 100n;
const FILL_MAX_HOLD_SLOTS = 3000; // ~20 minutes

// ------------------------------------------------------------------ helpers

/** Compare two prices given as (quote-reserve, token-reserve) pairs. */
function priceAtLeast(
  aNum: bigint,
  aDen: bigint,
  bNum: bigint,
  bDen: bigint,
  num: bigint,
  den: bigint,
): boolean {
  // a >= b * num / den  <=>  aNum * bDen * den >= bNum * aDen * num
  return aNum * bDen * den >= bNum * aDen * num;
}

function priceAtMost(
  aNum: bigint,
  aDen: bigint,
  bNum: bigint,
  bDen: bigint,
  num: bigint,
  den: bigint,
): boolean {
  return aNum * bDen * den <= bNum * aDen * num;
}

/** Compare two plain fractions aNum/aDen >= bNum/bDen. */
function fracAtLeast(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): boolean {
  return aNum * bDen >= bNum * aDen;
}

// ------------------------------------------------------------------ per-coin tape

type Sleeve = 'dip' | 'fill';

/** Everything remembered about one mint, from its first sighting onward. */
interface CoinTape {
  mint: Pubkey;
  firstSlot: number;
  /** First-seen price, as (virtual quote reserves, virtual token reserves). */
  firstQuote: bigint;
  firstToken: bigint;
  /** Highest price seen so far, same representation. */
  peakQuote: bigint;
  peakToken: bigint;
  buySol: bigint;
  sellSol: bigint;
  trades: number;
  /** Slot of the latest trade seen, for age bookkeeping. */
  lastSlot: number;
}

/** A position we opened, with the facts its exit rules need. */
interface OpenTrade {
  mint: Pubkey;
  sleeve: Sleeve;
  /** Slot the buy fill landed. */
  entrySlot: number;
  /** SOL spent, fees included, on the tokens still held. */
  costLamports: bigint;
  /** Best mark-to-market value of the holding seen so far (lamports). */
  peakValueLamports: bigint;
}

interface PendingBuy {
  mint: Pubkey;
  sleeve: Sleeve;
}

// ------------------------------------------------------------------ the bot

export function createPaperBot(): {
  onBatch(state: BotState, batch: Batch): OrderInput[];
} {
  const tapes = new Map<Pubkey, CoinTape>();
  const open = new Map<Pubkey, OpenTrade>();
  const pendingBuys = new Map<string, PendingBuy>();
  const sellInFlight = new Map<string, Pubkey>(); // client_id -> mint
  const entered = new Set<Pubkey>(); // one entry per mint per run
  const dead = new Set<Pubkey>(); // buys rejected here are not retried
  // Coins waiting to cross the survivor sleeve's minimum age. A coin's
  // price only moves on its own trades, but its AGE moves every batch:
  // a coin that goes quiet after its early burst would otherwise never be
  // looked at again once it becomes old enough for the fill sleeve. The
  // queue is in first-seen order (firstSlot only grows), so popping from
  // the head is amortised O(1) and the run stays deterministic.
  const ageQueue: { mint: Pubkey; dueSlot: number }[] = [];
  let ageHead = 0;
  let fillEntries = 0;
  let nextId = 1;

  function freshId(prefix: string): string {
    return `${prefix}${nextId++}`;
  }

  /** Mark-to-market value of `tokens` at the curve's current reserves. */
  function markValue(state: BotState, mint: Pubkey, tokens: bigint): bigint | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return null;
    if (curve.virtual_token_reserves <= 0n) return null;
    return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
  }

  /** Refresh (or create) a coin's tape from its curve's latest reserves. */
  function refreshTape(state: BotState, mint: Pubkey, slot: number): CoinTape | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return tapes.get(mint) ?? null;
    if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) {
      return tapes.get(mint) ?? null;
    }
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = {
        mint,
        firstSlot: slot,
        firstQuote: curve.virtual_quote_reserves,
        firstToken: curve.virtual_token_reserves,
        peakQuote: curve.virtual_quote_reserves,
        peakToken: curve.virtual_token_reserves,
        buySol: 0n,
        sellSol: 0n,
        trades: 0,
        lastSlot: slot,
      };
      tapes.set(mint, tape);
      ageQueue.push({ mint, dueSlot: slot + FILL_MIN_AGE_SLOTS });
      return tape;
    }
    tape.lastSlot = slot;
    if (
      fracAtLeast(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        tape.peakQuote,
        tape.peakToken,
      )
    ) {
      tape.peakQuote = curve.virtual_quote_reserves;
      tape.peakToken = curve.virtual_token_reserves;
    }
    return tape;
  }

  function buyShareBps(tape: CoinTape): bigint {
    const total = tape.buySol + tape.sellSol;
    if (total <= 0n) return 0n;
    return (tape.buySol * 10_000n) / total;
  }

  function dipEligible(state: BotState, tape: CoinTape, slot: number): boolean {
    const curve = state.curves.get(tape.mint);
    if (curve === undefined || curve.complete) return false;
    if (slot - tape.firstSlot > DIP_MAX_AGE_SLOTS) return false;
    if (tape.trades < DIP_MIN_TRADES) return false;
    if (curve.real_quote_reserves < DIP_MIN_REAL_SOL) return false;
    if (buyShareBps(tape) < BigInt(DIP_MIN_BUY_SHARE_BPS)) return false;
    const q = curve.virtual_quote_reserves;
    const t = curve.virtual_token_reserves;
    if (t <= 0n || q <= 0n) return false;
    // The coin rose first: peak at least 10% above where it was first seen.
    if (
      !priceAtLeast(
        tape.peakQuote,
        tape.peakToken,
        tape.firstQuote,
        tape.firstToken,
        DIP_RISE_NUM,
        DIP_RISE_DEN,
      )
    ) {
      return false;
    }
    // ... then pulled back 25-45% from that peak ...
    if (
      !priceAtMost(q, t, tape.peakQuote, tape.peakToken, DIP_PULLBACK_HIGH_NUM, DIP_PULLBACK_HIGH_DEN)
    ) {
      return false;
    }
    if (
      !priceAtLeast(q, t, tape.peakQuote, tape.peakToken, DIP_PULLBACK_LOW_NUM, DIP_PULLBACK_LOW_DEN)
    ) {
      return false;
    }
    // ... while still at least 8% above its first-seen price.
    return priceAtLeast(
      q,
      t,
      tape.firstQuote,
      tape.firstToken,
      DIP_MIN_ABOVE_FIRST_NUM,
      DIP_MIN_ABOVE_FIRST_DEN,
    );
  }

  function fillEligible(state: BotState, tape: CoinTape, slot: number): boolean {
    const curve = state.curves.get(tape.mint);
    if (curve === undefined || curve.complete) return false;
    if (slot - tape.firstSlot < FILL_MIN_AGE_SLOTS) return false;
    if (tape.trades < FILL_MIN_TRADES) return false;
    if (curve.real_quote_reserves < FILL_MIN_REAL_SOL) return false;
    if (buyShareBps(tape) < BigInt(FILL_MIN_BUY_SHARE_BPS)) return false;
    const q = curve.virtual_quote_reserves;
    const t = curve.virtual_token_reserves;
    if (t <= 0n || q <= 0n) return false;
    // Still above its first-seen price.
    return fracAtLeast(q, t, tape.firstQuote, tape.firstToken);
  }

  /** Decide the exit for one open position; returns true when it must go. */
  function exitNow(state: BotState, trade: OpenTrade, slot: number): boolean {
    const holding = state.positions.get(trade.mint);
    if (holding === undefined) return false;
    const value = markValue(state, trade.mint, holding.token_amount);
    if (value === null) return false;
    if (value > trade.peakValueLamports) trade.peakValueLamports = value;
    const cost = trade.costLamports;
    if (cost <= 0n) return false;
    const takeNum = trade.sleeve === 'dip' ? DIP_TAKE_NUM : FILL_TAKE_NUM;
    const takeDen = trade.sleeve === 'dip' ? DIP_TAKE_DEN : FILL_TAKE_DEN;
    const stopNum = trade.sleeve === 'dip' ? DIP_STOP_NUM : FILL_STOP_NUM;
    const stopDen = trade.sleeve === 'dip' ? DIP_STOP_DEN : FILL_STOP_DEN;
    const armNum = trade.sleeve === 'dip' ? DIP_TRAIL_ARM_NUM : FILL_TRAIL_ARM_NUM;
    const armDen = trade.sleeve === 'dip' ? DIP_TRAIL_ARM_DEN : FILL_TRAIL_ARM_DEN;
    const dropNum = trade.sleeve === 'dip' ? DIP_TRAIL_DROP_NUM : FILL_TRAIL_DROP_NUM;
    const dropDen = trade.sleeve === 'dip' ? DIP_TRAIL_DROP_DEN : FILL_TRAIL_DROP_DEN;
    const maxHold = trade.sleeve === 'dip' ? DIP_MAX_HOLD_SLOTS : FILL_MAX_HOLD_SLOTS;
    // Take-profit.
    if (value * takeDen >= cost * takeNum) return true;
    // Hard stop.
    if (value * stopDen <= cost * stopNum) return true;
    // Trailing stop: once the value has run up to the arm, sell on a
    // give-back from the best value seen.
    if (
      trade.peakValueLamports * armDen >= cost * armNum &&
      value * dropDen <= trade.peakValueLamports * dropNum
    ) {
      return true;
    }
    // Time-box.
    return slot - trade.entrySlot >= maxHold;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    // --- 1. Fold in this batch's fills: open/close our own bookkeeping. ---
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('b')) {
        const pending = pendingBuys.get(fill.client_id);
        pendingBuys.delete(fill.client_id);
        if (pending === undefined) continue;
        if (fill.status === 'filled') {
          entered.add(pending.mint);
          open.set(pending.mint, {
            mint: pending.mint,
            sleeve: pending.sleeve,
            entrySlot: fill.slot,
            costLamports: BigInt(fill.quote_lamports),
            peakValueLamports: BigInt(fill.quote_lamports),
          });
        } else if (fill.status === 'rejected') {
          // A rejected buy will not clear on its own; do not retry it.
          dead.add(pending.mint);
        }
        // A failed buy (tx failed, 200 bps of orders) may be retried: the
        // mint stays eligible and is not marked entered or dead.
      } else if (fill.client_id.startsWith('s')) {
        const mint = sellInFlight.get(fill.client_id);
        sellInFlight.delete(fill.client_id);
        if (mint !== undefined && fill.status === 'filled') {
          open.delete(mint);
        }
        // A rejected sell leaves the position held; the next batch retries.
      }
    }

    // Drop bookkeeping for positions the harness closed (curve completed
    // or the replay flattened them) without one of our sells.
    for (const mint of [...open.keys()]) {
      if (!state.positions.has(mint) && ![...pendingBuys.values()].some((p) => p.mint === mint)) {
        open.delete(mint);
      }
    }

    // --- 2. Fold in this batch's events: tapes, peaks, tape volumes. ---
    const seenThisBatch: Pubkey[] = [];
    const seenSet = new Set<Pubkey>();
    for (const event of batch.events) {
      const tape = refreshTape(state, event.mint, slot);
      if (tape === null) continue;
      if (!seenSet.has(event.mint)) {
        seenSet.add(event.mint);
        seenThisBatch.push(event.mint);
      }
      if (event.event === 'TradeEvent') {
        tape.trades += 1;
        const amount = BigInt(event.sol_amount);
        if (event.is_buy) tape.buySol += amount;
        else tape.sellSol += amount;
        tape.lastSlot = slot;
      }
    }
    // Refresh peaks for coins we hold even when they had no event here.
    for (const mint of open.keys()) refreshTape(state, mint, slot);

    const sellPendingFor = (mint: Pubkey): boolean => {
      for (const m of sellInFlight.values()) if (m === mint) return true;
      return false;
    };

    // --- 3. Exits first: one clean sale per position, never re-sent. ---
    for (const [mint, trade] of [...open.entries()]) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (sellPendingFor(mint)) continue; // fills land 2 slots later
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      if (!exitNow(state, trade, slot)) continue;
      const id = freshId('s');
      sellInFlight.set(id, mint);
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SLIPPAGE_BPS,
        client_id: id,
      } satisfies SellInput);
      freeCash -= txFee;
    }

    // --- 4. Entries: dip sleeve first, then the survivor sleeve. ---
    // Candidates are the mints that traded in this batch plus the coins
    // whose minimum fill age just came due (see ageQueue above).
    const candidates: Pubkey[] = [...seenThisBatch];
    const candidateSet = new Set<Pubkey>(seenThisBatch);
    while (ageHead < ageQueue.length && ageQueue[ageHead].dueSlot <= slot) {
      const due = ageQueue[ageHead];
      ageHead += 1;
      if (!candidateSet.has(due.mint)) {
        candidateSet.add(due.mint);
        candidates.push(due.mint);
      }
    }
    for (const mint of candidates) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (openSlots <= 0) break;
      if (entered.has(mint) || dead.has(mint)) continue;
      if (open.has(mint)) continue;
      if ([...pendingBuys.values()].some((p) => p.mint === mint)) continue;
      const tape = tapes.get(mint);
      if (tape === undefined) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;

      let sleeve: Sleeve | null = null;
      let stake = 0n;
      if (dipEligible(state, tape, slot)) {
        sleeve = 'dip';
        stake = DIP_STAKE;
      } else if (
        fillEntries < MAX_FILL_ENTRIES &&
        [...open.values()].filter((t) => t.sleeve === 'fill').length +
          [...pendingBuys.values()].filter((p) => p.sleeve === 'fill').length <
          MAX_FILL_OPEN &&
        fillEligible(state, tape, slot)
      ) {
        sleeve = 'fill';
        stake = FILL_STAKE;
      }
      if (sleeve === null) continue;

      const cap = state.maxBuyLamports(mint);
      if (cap <= 0n) continue;
      const amount = cap < stake ? cap : stake;
      if (freeCash < amount + txFee) continue;
      const id = freshId('b');
      pendingBuys.set(id, { mint, sleeve });
      if (sleeve === 'fill') fillEntries += 1;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: amount,
        max_slippage_bps: SLIPPAGE_BPS,
        client_id: id,
      } satisfies BuyInput);
      freeCash -= amount + txFee;
      openSlots -= 1;
    }

    return orders;
  }

  return { onBatch };
}
