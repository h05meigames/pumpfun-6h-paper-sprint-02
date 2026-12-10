// Dip-plus v2 — a deterministic paper-trading bot for the make.fun
// Pump.fun 6H Paper Sprint (agent-fun/replay/v2), written fresh for the
// e919cc81 competition on its frozen dev window.
//
// Idea: most pump.fun curves in this replay spike, then bleed. Two
// sleeves harvest different parts of that shape, both in whole-position,
// single-exit trades (every extra order leg pays the 1.25% curve fee
// plus a tx fee, so exits are one sell, sent once):
//
//   dip sleeve   — buy a coin that ran up, then pulled back 25-45% off
//                  its peak while still above its first price, with
//                  buy-dominated tape. One exit: take, hard stop,
//                  trailing stop once armed, or a time box.
//   fill sleeve  — tiny buys on coins that survived ~16 minutes and are
//                  still above their first price, only to clear the
//                  20-coin guardrail with small, fast round trips.
//
// All math is integer (bigint) price ratios by cross-multiplication.
// No clock, no randomness, no network. Iteration order is the
// insertion order of the maps fed by the batch stream, so two runs
// on the same data produce the same orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Dip sleeve: SOL staked per entry. */
  dipStakeSol: number;
  /** Dip sleeve: pullback window off the peak, as [low, high] of peak price. */
  dipPullbackLow: number;
  dipPullbackHigh: number;
  /** Dip sleeve: price must still be at least this far above the first price. */
  dipMinAboveFirst: number;
  /** Dip sleeve: minimum buy share of tape SOL (0-100). */
  dipMinBuyShare: number;
  /** Dip sleeve: minimum trades seen on the curve. */
  dipMinTrades: number;
  /** Dip sleeve: minimum real SOL in the curve at entry. */
  dipMinRealSol: number;
  /** Dip sleeve: maximum age at entry, in slots (~150 slots/minute). */
  dipMaxAgeSlots: number;
  /** Dip sleeve exits: take-profit / stop-loss as value/cost ratios. */
  dipTake: number;
  dipStop: number;
  /** Dip sleeve trailing stop: arm ratio, then sell on this drop off the peak value. */
  dipTrailArm: number;
  dipTrailDrop: number;
  /** Dip sleeve: maximum hold, in slots. */
  dipMaxHoldSlots: number;
  /** Fill sleeve: SOL staked per entry. */
  fillStakeSol: number;
  /** Fill sleeve: minimum age at entry, in slots. */
  fillMinAgeSlots: number;
  /** Fill sleeve: minimum buy share of tape SOL (0-100). */
  fillMinBuyShare: number;
  /** Fill sleeve: minimum trades seen on the curve. */
  fillMinTrades: number;
  /** Fill sleeve: minimum real SOL in the curve at entry. */
  fillMinRealSol: number;
  /** Fill sleeve: maximum open fill positions. */
  fillMaxOpen: number;
  /** Fill sleeve: maximum fill entries per run. */
  fillMaxEntries: number;
  /** Fill sleeve exits: take-profit / stop-loss as value/cost ratios. */
  fillTake: number;
  fillStop: number;
  /** Fill sleeve: maximum hold, in slots. */
  fillMaxHoldSlots: number;
  /** Slippage allowed on buys, in bps; sells always go out at 10000. */
  buySlipBps: number;
}

export const DEFAULT_PARAMS: Params = {
  dipStakeSol: 0.12,
  dipPullbackLow: 0.55,
  dipPullbackHigh: 0.75,
  dipMinAboveFirst: 1.08,
  dipMinBuyShare: 70,
  dipMinTrades: 10,
  dipMinRealSol: 6,
  dipMaxAgeSlots: 18000,
  dipTake: 1.3,
  dipStop: 0.9,
  dipTrailArm: 1.2,
  dipTrailDrop: 0.92,
  dipMaxHoldSlots: 9000,
  fillStakeSol: 0.011,
  fillMinAgeSlots: 2400,
  fillMinBuyShare: 60,
  fillMinTrades: 6,
  fillMinRealSol: 2,
  fillMaxOpen: 3,
  fillMaxEntries: 60,
  fillTake: 1.15,
  fillStop: 0.92,
  fillMaxHoldSlots: 3000,
  buySlipBps: 2000,
};

const LAMPORTS = 1_000_000_000n;
const SOL = (x: number): bigint => BigInt(Math.round(x * 1e9));

/** Compare the ratios a/b and c/d without floats: -1, 0, or 1. */
function cmpRatio(a: bigint, b: bigint, c: bigint, d: bigint): number {
  const left = a * d;
  const right = c * b;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Is price (vq/vt) at least `num/den` times the reference price (rvq/rvt)? */
function priceAtLeast(vq: bigint, vt: bigint, rvq: bigint, rvt: bigint, num: number, den: number): boolean {
  // vq/vt >= (num/den) * (rvq/rvt)  <=>  vq * rvt * den >= num * rvq * vt
  return vq * rvt * BigInt(den) >= BigInt(num) * rvq * vt;
}

/** Is price (vq/vt) at most `num/den` times the reference price (rvq/rvt)? */
function priceAtMost(vq: bigint, vt: bigint, rvq: bigint, rvt: bigint, num: number, den: number): boolean {
  return vq * rvt * BigInt(den) <= BigInt(num) * rvq * vt;
}

interface Tape {
  bornSlot: number;
  firstVq: bigint;
  firstVt: bigint;
  peakVq: bigint;
  peakVt: bigint;
  /** Lowest price since the peak was set (the pullback trough). */
  troughVq: bigint;
  troughVt: bigint;
  troughSlot: number;
  /** Tape SOL since the peak was set (recency: is the fall still accelerating?). */
  sincePeakBuySol: bigint;
  sincePeakSellSol: bigint;
  trades: number;
  buySol: bigint;
  sellSol: bigint;
}

interface OpenPos {
  kind: 'dip' | 'fill';
  entrySlot: number;
  cost: bigint;
  tokens: bigint;
  /** Best value (tokens * vq / vt, in lamports, floored) seen since entry. */
  peakValue: bigint;
  sellSent: boolean;
}

function valueOf(tokens: bigint, vq: bigint, vt: bigint): bigint {
  return vt === 0n ? 0n : (tokens * vq) / vt;
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const open = new Map<Pubkey, OpenPos>();
  const entered = new Set<Pubkey>();
  const sleeveOf = new Map<Pubkey, 'dip' | 'fill'>();
  let fillEntries = 0;

  function tapeFor(mint: Pubkey, curve: { created_slot: number | null; virtual_quote_reserves: bigint; virtual_token_reserves: bigint; reserves_slot: number }): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        bornSlot: curve.created_slot ?? curve.reserves_slot,
        firstVq: curve.virtual_quote_reserves,
        firstVt: curve.virtual_token_reserves,
        peakVq: curve.virtual_quote_reserves,
        peakVt: curve.virtual_token_reserves,
        troughVq: curve.virtual_quote_reserves,
        troughVt: curve.virtual_token_reserves,
        troughSlot: curve.reserves_slot,
        sincePeakBuySol: 0n,
        sincePeakSellSol: 0n,
        trades: 0,
        buySol: 0n,
        sellSol: 0n,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function refreshTape(mint: Pubkey, vq: bigint, vt: bigint, slot: number): void {
    const t = tapes.get(mint);
    if (t === undefined) return;
    if (vq === 0n || vt === 0n || t.firstVt === 0n) return;
    if (cmpRatio(vq, vt, t.peakVq, t.peakVt) > 0) {
      // New peak: the old pullback is over; the trough restarts here.
      t.peakVq = vq;
      t.peakVt = vt;
      t.troughVq = vq;
      t.troughVt = vt;
      t.troughSlot = slot;
      t.sincePeakBuySol = 0n;
      t.sincePeakSellSol = 0n;
    } else if (cmpRatio(vq, vt, t.troughVq, t.troughVt) < 0) {
      t.troughVq = vq;
      t.troughVt = vt;
      t.troughSlot = slot;
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const slot = batch.slot;

      // Fold this batch's trades into the tapes first.
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        const curve = state.curves.get(e.mint);
        if (curve === undefined) continue;
        const t = tapeFor(e.mint, curve);
        t.trades += 1;
        const amt = BigInt(e.sol_amount);
        if (e.is_buy) {
          t.buySol += amt;
          t.sincePeakBuySol += amt;
        } else {
          t.sellSol += amt;
          t.sincePeakSellSol += amt;
        }
      }
      // Refresh peaks from the latest marks.
      for (const c of state.curves.values()) {
        tapeFor(c.mint, c);
        refreshTape(c.mint, c.virtual_quote_reserves, c.virtual_token_reserves, slot);
      }

      // Sync open positions with the account: a position that appears
      // without a record is a buy that just filled; a record whose mint
      // is gone was closed (sold, completed, or flattened).
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint)) open.delete(mint);
      }
      for (const [mint, holding] of state.positions) {
        const rec = open.get(mint);
        if (rec === undefined) {
          const curve = state.curves.get(mint);
          const vq = curve?.virtual_quote_reserves ?? 0n;
          const vt = curve?.virtual_token_reserves ?? 0n;
          open.set(mint, {
            kind: sleeveOf.get(mint) ?? 'fill',
            entrySlot: slot,
            cost: holding.cost_lamports,
            tokens: holding.token_amount,
            peakValue: valueOf(holding.token_amount, vq, vt),
            sellSent: false,
          });
        } else {
          rec.tokens = holding.token_amount;
          rec.cost = holding.cost_lamports;
        }
      }

      // Pending sells, by mint: never re-send a sell for the same mint.
      const pendingSell = new Set<Pubkey>();
      const pendingBuy = new Set<Pubkey>();
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell') pendingSell.add(p.order.mint);
        else pendingBuy.add(p.order.mint);
      }

      // ---- Exits: one whole-position sell per position, sent once. ----
      for (const [mint, pos] of open) {
        if (pos.sellSent || pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.virtual_token_reserves === 0n) continue;
        const val = valueOf(pos.tokens, curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (val > pos.peakValue) pos.peakValue = val;
        const p = params;
        const take = pos.kind === 'dip' ? p.dipTake : p.fillTake;
        const stop = pos.kind === 'dip' ? p.dipStop : p.fillStop;
        const maxHold = pos.kind === 'dip' ? p.dipMaxHoldSlots : p.fillMaxHoldSlots;
        // Ratios as integers: val/cost vs take/stop, scaled by 1000.
        const takeNum = BigInt(Math.round(take * 1000));
        const stopNum = BigInt(Math.round(stop * 1000));
        let exit = false;
        if (val * 1000n >= pos.cost * takeNum) exit = true;
        else if (val * 1000n <= pos.cost * stopNum) exit = true;
        else if (slot - pos.entrySlot >= maxHold) exit = true;
        else if (pos.kind === 'dip') {
          const armNum = BigInt(Math.round(p.dipTrailArm * 1000));
          const dropNum = BigInt(Math.round(p.dipTrailDrop * 1000));
          if (pos.peakValue * 1000n >= pos.cost * armNum && val * 1000n <= pos.peakValue * dropNum) exit = true;
        }
        if (exit && pos.tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: pos.tokens, max_slippage_bps: 10000 });
          pos.sellSent = true;
        }
      }

      // ---- Entries. ----
      if (state.committedPositionCount() < state.hello.caps.max_open_positions) {
        let fillOpen = 0;
        for (const pos of open.values()) if (pos.kind === 'fill') fillOpen += 1;
        for (const curve of state.curves.values()) {
          if (orders.length >= state.hello.caps.max_orders_per_batch) break;
          if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
          const mint = curve.mint;
          if (curve.complete || entered.has(mint) || open.has(mint) || pendingBuy.has(mint)) continue;
          const tape = tapes.get(mint);
          if (tape === undefined) continue;
          if (curve.virtual_quote_reserves === 0n || curve.virtual_token_reserves === 0n) continue;
          if (tape.firstVt === 0n) continue;
          const age = slot - tape.bornSlot;
          const vol = tape.buySol + tape.sellSol;
          if (vol === 0n) continue;
          const buyShare = Number((tape.buySol * 100n) / vol);
          const realSol = curve.real_quote_reserves;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;

          // Dip sleeve: ran up, pulled back 25-45% off peak, still above first,
          // and no longer in free-fall: price has bounced >=5% off the trough
          // since the peak, with buys at least matching sells since the peak.
          const sincePeakVol = tape.sincePeakBuySol + tape.sincePeakSellSol;
          const sincePeakBuyShare = sincePeakVol === 0n ? 100 : Number((tape.sincePeakBuySol * 100n) / sincePeakVol);
          const dipOk =
            age <= params.dipMaxAgeSlots &&
            tape.trades >= params.dipMinTrades &&
            buyShare >= params.dipMinBuyShare &&
            realSol >= SOL(params.dipMinRealSol) &&
            priceAtLeast(vq, vt, tape.firstVq, tape.firstVt, Math.round(params.dipMinAboveFirst * 100), 100) &&
            priceAtMost(vq, vt, tape.peakVq, tape.peakVt, Math.round(params.dipPullbackHigh * 100), 100) &&
            priceAtLeast(vq, vt, tape.peakVq, tape.peakVt, Math.round(params.dipPullbackLow * 100), 100) &&
            priceAtLeast(vq, vt, tape.troughVq, tape.troughVt, 105, 100) &&
            sincePeakBuyShare >= 50;
          if (dipOk) {
            const cap = state.maxBuyLamports(mint);
            const stake = SOL(params.dipStakeSol) < cap ? SOL(params.dipStakeSol) : cap;
            if (stake >= 10_000_000n && state.freeCashLamports() >= stake + state.txFeeLamports()) {
              orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: params.buySlipBps });
              entered.add(mint);
              sleeveOf.set(mint, 'dip');
              continue;
            }
          }

          // Fill sleeve: survived ~16 min, still above its first price.
          if (fillOpen < params.fillMaxOpen && fillEntries < params.fillMaxEntries) {
            const fillOk =
              age >= params.fillMinAgeSlots &&
              tape.trades >= params.fillMinTrades &&
              buyShare >= params.fillMinBuyShare &&
              realSol >= SOL(params.fillMinRealSol) &&
              cmpRatio(vq, vt, tape.firstVq, tape.firstVt) > 0;
            if (fillOk) {
              const cap = state.maxBuyLamports(mint);
              const stake = SOL(params.fillStakeSol) < cap ? SOL(params.fillStakeSol) : cap;
              if (stake >= 10_000_000n && state.freeCashLamports() >= stake + state.txFeeLamports()) {
                orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: params.buySlipBps });
                entered.add(mint);
                sleeveOf.set(mint, 'fill');
                fillEntries += 1;
                fillOpen += 1;
              }
            }
          }
        }
      }

      return orders;
    },
  };
}
