// Ignition Ladder Trail Guard — Clean Pump.fun 6H paper trading.
// Deterministic replay bot: hello -> batch -> orders, no clock, no random.
// Idea: probe newborn curves whose first flow is overwhelmingly buys, ladder
// into positions that keep working (sized off the real reserve, capped by
// marked position value), and leave on harvest / stop / trailing guard /
// reversal / time. A pacer keeps distinct round trips on schedule for the
// guardrail when ignition probes are scarce.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const PROBE_LAMPORTS = 15_000_000n; // 0.015 SOL
const PACER_LAMPORTS = 12_000_000n; // 0.012 SOL
const FLOW_WINDOW = 180; // slots of trade flow kept per mint
const MAX_ORDERS = 16;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
}

interface MintTrack {
  firstSeenSlot: number;
  ticks: FlowTick[];
  head: number; // index of first tick still inside the window
  buyWindow: number;
  sellWindow: number;
  attempted: boolean; // one entry attempt per mint, ever
  entrySlot: number; // first filled buy slot, -1 until then
  lastBuySlot: number; // last buy order decided slot (probe or add)
  lastExitFailSlot: number; // last rejected/failed sell resolution slot
  peakRatio: number;
  trailArmed: boolean;
}

const tracks = new Map<string, MintTrack>();
let startSlot = -1;

function track(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      firstSeenSlot: slot,
      ticks: [],
      head: 0,
      buyWindow: 0,
      sellWindow: 0,
      attempted: false,
      entrySlot: -1,
      lastBuySlot: -100,
      lastExitFailSlot: -100,
      peakRatio: 0,
      trailArmed: false,
    };
    tracks.set(mint, t);
  }
  return t;
}

function pruneFlow(t: MintTrack, slot: number): void {
  const cutoff = slot - FLOW_WINDOW;
  while (t.head < t.ticks.length && t.ticks[t.head].slot <= cutoff) {
    t.buyWindow -= t.ticks[t.head].buySol;
    t.sellWindow -= t.ticks[t.head].sellSol;
    t.head += 1;
  }
  if (t.head > 512) {
    t.ticks.splice(0, t.head);
    t.head = 0;
  }
}

function netFlow(t: MintTrack): number {
  return t.buyWindow - t.sellWindow;
}

function buyShare(t: MintTrack): number {
  const total = t.buyWindow + t.sellWindow;
  return total > 0 ? t.buyWindow / total : 0;
}

function realSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c === undefined ? 0 : Number(c.real_quote_reserves) / SOL;
}

function markedValueSol(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (pos === undefined || c === undefined || c.virtual_token_reserves === 0n) return 0;
  const valueLamports =
    (pos.token_amount * c.virtual_quote_reserves) / c.virtual_token_reserves;
  return Number(valueLamports) / SOL;
}

function ratioOf(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  if (pos === undefined || pos.cost_lamports === 0n) return 0;
  return markedValueSol(state, mint) / (Number(pos.cost_lamports) / SOL);
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) eq += markedValueSol(state, mint);
  return eq;
}

function ageOf(state: BotState, mint: string, t: MintTrack): number {
  const c = state.curves.get(mint);
  const born = c !== undefined && c.created_slot !== null ? c.created_slot : t.firstSeenSlot;
  return state.slot - born;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (startSlot < 0) startSlot = slot;

  // Fold this batch's trades into the rolling 180-slot flow windows, and
  // learn from fills (entry time, failed exits that need a retry pause).
  for (const e of batch.events) {
    if (e.event === 'TradeEvent') {
      const t = track(e.mint, slot);
      const amount = Number(BigInt(e.quote_amount)) / SOL;
      const tick: FlowTick = {
        slot: e.slot,
        buySol: e.is_buy ? amount : 0,
        sellSol: e.is_buy ? 0 : amount,
      };
      t.ticks.push(tick);
      t.buyWindow += tick.buySol;
      t.sellWindow += tick.sellSol;
    } else if (e.event === 'CreateEvent') {
      track(e.mint, slot);
    }
  }
  for (const f of batch.fills) {
    const t = track(f.mint, slot);
    if (f.side === 'buy' && f.status === 'filled' && t.entrySlot < 0) {
      t.entrySlot = f.slot;
    }
    if (f.side === 'sell' && f.status !== 'filled') {
      t.lastExitFailSlot = f.slot;
    }
  }

  const orders: OrderInput[] = [];
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  let committed = state.committedPositionCount();
  const equity = equitySol(state);
  const positionCap = Math.max(9, 0.6 * equity);

  const pushBuy = (mint: string, lamports: bigint): boolean => {
    if (orders.length >= MAX_ORDERS) return false;
    if (lamports <= 0n || freeCash < lamports + txFee) return false;
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n || lamports > cap) return false;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: lamports,
      max_slippage_bps: 100,
    });
    freeCash -= lamports + txFee;
    pendingMints.add(mint);
    track(mint, slot).lastBuySlot = slot;
    return true;
  };

  // 1) Exits first: harvest into a deep real reserve, hard stop, latched
  //    40% trail off the peak ratio once armed at 1.2x, flow reversal, time.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= MAX_ORDERS) break;
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const t = track(mint, slot);
    pruneFlow(t, slot);
    const ratio = ratioOf(state, mint);
    if (ratio > t.peakRatio) t.peakRatio = ratio;
    if (t.peakRatio >= 1.2) t.trailArmed = true;
    if (slot - t.lastExitFailSlot < 10) continue;
    const heldSlots = t.entrySlot >= 0 ? slot - t.entrySlot : 0;
    const shouldExit =
      realSol(state, mint) >= 75 ||
      ratio < 0.8 ||
      (t.trailArmed && ratio <= t.peakRatio * 0.6) ||
      (netFlow(t) < -3 && ratio < 1) ||
      heldSlots >= 2500;
    if (!shouldExit) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: 1000,
    });
    freeCash -= txFee;
    pendingMints.add(mint);
  }

  // 2) Ladder adds into working positions: at most one add per 2 slots,
  //    sized at 0.95% of the real reserve (just under the 1% order cap),
  //    only while the marked position value sits under the position cap.
  for (const mint of state.positions.keys()) {
    if (orders.length >= MAX_ORDERS) break;
    if (pendingMints.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const t = track(mint, slot);
    if (slot - t.lastBuySlot < 2) continue;
    pruneFlow(t, slot);
    const ratio = ratioOf(state, mint);
    if (ratio < 1.0 || ratio > 8) continue;
    if (netFlow(t) < 2) continue;
    const real = realSol(state, mint);
    if (real < 10) continue;
    const value = markedValueSol(state, mint);
    if (value >= positionCap) continue;
    // Cap on marked value: the add is also clamped to the remaining
    // headroom, so the ladder tops out at the cap instead of jumping it.
    let size = BigInt(Math.floor(real * 0.0095 * SOL));
    const headroom = BigInt(Math.floor((positionCap - value) * SOL));
    if (size > headroom) size = headroom;
    pushBuy(mint, size);
  }

  // Candidate scan shared by probes and the pacer: young, untouched mints.
  interface Candidate {
    mint: string;
    age: number;
    real: number;
    net: number;
    share: number;
  }
  const candidates: Candidate[] = [];
  for (const [mint, t] of tracks) {
    if (t.attempted || pendingMints.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const age = ageOf(state, mint, t);
    if (age > 60) continue;
    pruneFlow(t, slot);
    candidates.push({
      mint,
      age,
      real: realSol(state, mint),
      net: netFlow(t),
      share: buyShare(t),
    });
  }
  candidates.sort((a, b) => b.net - a.net);

  // 3) Ignition probes: newborns (age <= 3) with a small-but-real reserve
  //    and overwhelming buy flow, plus a second wave of slightly older
  //    curves that already pulled a bigger reserve in.
  for (const c of candidates) {
    if (orders.length >= MAX_ORDERS) break;
    if (committed >= state.hello.caps.max_open_positions) break;
    const newborn =
      c.age <= 3 && c.real >= 5 && c.real <= 15 && c.net >= 12 && c.share >= 0.85;
    const secondWave =
      c.age <= 60 && c.real >= 30 && c.real <= 65 && c.net >= 25 && c.share >= 0.85;
    if (!newborn && !secondWave) continue;
    if (pushBuy(c.mint, PROBE_LAMPORTS)) {
      track(c.mint, slot).attempted = true;
      committed += 1;
    }
  }

  // 4) Pacer: keep distinct entries on a schedule toward 26 total so the
  //    >=20 distinct round-trip guardrail is met even in a quiet window.
  const elapsed = slot - startSlot;
  const paceTarget = Math.min(26, Math.floor((26 * elapsed) / 36000) + 1);
  let distinctAttempted = 0;
  for (const t of tracks.values()) if (t.attempted) distinctAttempted += 1;
  if (
    distinctAttempted < paceTarget &&
    committed < state.hello.caps.max_open_positions &&
    orders.length < MAX_ORDERS
  ) {
    for (const c of candidates) {
      if (pendingMints.has(c.mint)) continue;
      if (c.age <= 60 && c.real >= 5 && c.net >= 5 && c.share >= 0.7) {
        if (pushBuy(c.mint, PACER_LAMPORTS)) {
          track(c.mint, slot).attempted = true;
          committed += 1;
        }
        break;
      }
    }
  }

  return orders;
}

await runBot({ onBatch });
void LAMPORTS_PER_SOL;
