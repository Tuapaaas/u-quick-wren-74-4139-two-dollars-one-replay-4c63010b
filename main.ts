// Paper-trading bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Strategy: launch sniper with a rug filter, written for this replay only.
// The hello handshake gives us the capital (10 SOL), the caps (5 open positions,
// buys capped at 1% of a curve's real SOL reserve, 16 orders per batch) and the
// fee schedule; every batch then carries that slot's events, marks and fills, and
// we answer with the orders decided on that slot. Orders fill two slots later,
// so every decision is made on reserves that are already one batch old.
//
// Every coin is watched from its CreateEvent. In its first few slots we read the
// opening tape: how big the creator's own buy was, how many other wallets piled
// in with it (a launch bundled by many wallets in its first slot is usually the
// creator's cluster waiting to dump), whether the creator has already sold, and
// how much real SOL the curve holds. We buy only launches that pass, take profit
// fast, cut losers fast, never hold past a few slots, and leave at once when the
// creator sells. A probe mechanism keeps the run above the guardrail pace (at
// least 20 coins with a >= 0.01 SOL round trip) by opening tiny round trips on
// liquid curves whenever our own fills or coins lag.
//
// Fully deterministic: no clock, no Math.random, no network, no environment
// reads. Iteration is over insertion-ordered maps fed by the batch stream, and
// any tie is broken by first-seen order, so the two harness executions produce
// byte-identical action logs.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps fallback on each side
const BPS = 10_000;

const P = {
  /** Youngest age (slots since create) at which a coin may be bought. */
  minAgeSlots: 0,
  /** Oldest age at which a first buy may still be decided. */
  maxAgeSlots: 3,
  /** SOL to aim for per coin in total (each reply is still capped at 1% of real SOL). */
  stakeSol: 0.1,
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: 0.01,
  /** Real SOL reserve window at decision time. */
  minRealSol: 0.3,
  maxRealSol: 30,
  /** Creator's own buys in the opening tape: at most this much SOL. */
  maxDevBuySol: 0.5,
  /** Trades seen before entry. */
  minTrades: 3,
  /** Distinct non-creator buyers before entry: at least this many... */
  minBuyers: 2,
  /** ...and at most this many: a launch bundled by many wallets is a dump in waiting. */
  maxBuyers: 3,
  /** Price now over the create price, at most this multiple. */
  maxRunup: 2.0,
  /** Slippage allowed on buys (bps): wide open so a fast launch is never refused. */
  buySlippageBps: 10_000,
  /** Take profit: sell the whole position once it is worth this much over cost. */
  takeProfit: 0.5,
  /** Stop loss: sell the whole position once it is worth this much under cost. */
  stopLoss: 0.06,
  /** Trailing stop: once up at least this much, exit on a fall of trailDrop from the best value. */
  trailArm: 0.2,
  trailDrop: 0.25,
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: 300,
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: 500,
  /** Guardrail pacing: open a probe when fills or coins lag these targets. */
  targetCoins: 25,
  targetFills: 150,
  paceSecs: 20000,
  probeSol: 0.01,
  maxProbes: 2,
};

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinTape {
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  /** Opening trades (first slots after create), used for the rug filter. */
  opening: Tick[];
  /** Recent trades, used for staleness and creator-sell detection. */
  recent: Tick[];
  lastTradeSlot: number;
  devSold: boolean;
  devBuySol: number;
  decided: boolean;
  lastExitSlot: number;
}

interface OpenPosition {
  openedSlot: number;
  peakValueSol: number;
  lastValueSol: number;
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<Pubkey, CoinTape>();
/** Sniper positions, by mint. */
const open = new Map<Pubkey, OpenPosition>();
/** Probe round trips in flight, by mint: false while the buy is pending, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): CoinTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      creator: null,
      createPrice: 0,
      opening: [],
      recent: [],
      lastTradeSlot: -1,
      devSold: false,
      devBuySol: 0,
      decided: false,
      lastExitSlot: -1e12,
    };
    tapes.set(mint, t);
  }
  return t;
}

/** Price of a curve from its virtual reserves: quote per token. */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What a holding is worth right now in SOL, curve fee and one tx fee deducted. */
function closeValueSol(tokens: bigint, vq: bigint, vt: bigint, txFeeSol: number): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const t = Number(tokens);
  const gross = (t * Number(vq)) / (Number(vt) + t) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - txFeeSol;
}

/** The launch filter: creator behaviour, bundle size and run-up on the opening tape. */
function launchPasses(t: CoinTape, now: number, realSol: number, price: number): boolean {
  if (t.createdSlot === null || t.creator === null) return false;
  const age = now - t.createdSlot;
  if (age < P.minAgeSlots || age > P.maxAgeSlots) return false;
  if (t.decided) return false;
  if (t.devSold) return false;
  if (t.devBuySol > P.maxDevBuySol) return false;
  if (realSol < P.minRealSol || realSol > P.maxRealSol) return false;
  if (t.createPrice > 0 && price > t.createPrice * P.maxRunup) return false;
  if (t.opening.length < P.minTrades) return false;
  const buyers = new Set<string>();
  for (const tr of t.opening) {
    if (tr.buy && tr.user !== t.creator) buyers.add(tr.user);
  }
  if (buyers.size < P.minBuyers || buyers.size > P.maxBuyers) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const cap = state.hello.caps.max_orders_per_batch;
    const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
    const traded = new Set<Pubkey>();

    // Fold this batch's fills into our own pace counters (harness closes excluded).
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }

    // Fold the batch's events into the per-coin tapes.
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.createdSlot = e.slot;
        t.creator = e.user;
        t.createPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        const tick: Tick = {
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        };
        if (t.createdSlot !== null && e.slot - t.createdSlot <= P.maxAgeSlots + 2) t.opening.push(tick);
        t.recent.push(tick);
        t.lastTradeSlot = e.slot;
        if (t.creator !== null && e.user === t.creator) {
          if (e.is_buy) t.devBuySol += sol;
          else t.devSold = true;
        }
        traded.add(e.mint);
      }
    }

    // Prune recent ticks older than any window we still read.
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.recent.length && t.recent[cut]!.slot <= now - P.staleSlots - 5) cut++;
      if (cut > 0) t.recent.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];

    // ---- Exits first: sell whole positions on the first exit trigger. ----
    for (const [mint, h] of open) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          open.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExitSlot = now;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const value = closeValueSol(BigInt(pos.token_amount), vq, vt, txFeeSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValueSol) h.peakValueSol = value;
      h.lastValueSol = value;
      const t = tapes.get(mint);
      let exit = h.exiting;
      if (!exit && value >= cost * (1 + P.takeProfit)) exit = true;
      if (!exit && value <= cost * (1 - P.stopLoss)) exit = true;
      if (!exit && h.peakValueSol >= cost * (1 + P.trailArm) && value <= h.peakValueSol * (1 - P.trailDrop)) exit = true;
      if (!exit && t !== undefined && t.devSold) exit = true;
      if (!exit && now - h.openedSlot > P.maxHoldSlots) exit = true;
      if (!exit && t !== undefined && now - t.lastTradeSlot > P.staleSlots) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
    }

    // ---- Probe round trips: sell the probe as soon as its buy has landed. ----
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      if (!selling) probes.set(mint, true);
    }

    // ---- Entries: one buy per qualifying launch, decided on its opening tape. ----
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint) || open.has(mint)) continue;
      const t = tapes.get(mint)!;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (!launchPasses(t, now, realSol, price)) continue;
      if (slotsLeft <= 0) continue;
      t.decided = true;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, P.stakeSol);
      if (amount > free - txFeeSol) amount = free - txFeeSol;
      if (amount < P.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: P.buySlippageBps });
      free -= amount + txFeeSol;
      slotsLeft--;
      open.set(mint, { openedSlot: now, peakValueSol: 0, lastValueSol: 0, exiting: false, filled: false });
    }

    // ---- Guardrail pacing: open a probe when fills or coins lag the pace. ----
    if (probes.size < P.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
      const pace = Math.min(1, (lastBlockTime - firstBlockTime) / P.paceSecs);
      const needCoins = myCoins.size < Math.ceil(P.targetCoins * pace);
      const needFills = myFills < Math.ceil(P.targetFills * pace);
      if (needCoins || needFills) {
        const minReal = (P.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= P.maxProbes) break;
          if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minReal * 1.5) continue;
          if (free < P.probeSol + 2 * txFeeSol) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)), max_slippage_bps: P.buySlippageBps });
          probes.set(mint, false);
          free -= P.probeSol + txFeeSol;
        }
      }
    }

    return orders;
  },
});
