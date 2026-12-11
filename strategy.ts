// Cinder Ledger — a dense-crowd momentum bot for Pump.fun bonding curves.
//
// Idea: most launches die quietly. The ones that keep moving show a *crowd*,
// not a whale: many distinct buyers, almost no sellers, and real net SOL
// arriving inside a short slot window, while the curve still has room before
// graduation. We buy that crowd once, add a single smaller tranche only after
// price and flow both confirm, and leave by whichever comes first: a hard
// stop under the scout fill, a trailing stop once the trade has run, a
// harvest as real reserves approach graduation, flow death, or stagnation.
// Small pace probes on merely-decent flow keep the 20-coin round-trip
// guardrail satisfied inside a quiet 6h window without betting the book.
//
// Everything is a pure function of the batches seen: no clock, no randomness,
// no environment. Two executions over the same tape agree byte for byte.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;      // rolling flow window
  minBuys: number;          // buy trades inside the window
  minBuyers: number;        // distinct buyers inside the window
  minNetSol: number;        // net SOL inflow inside the window
  maxSellShare: number;     // sells / (buys+sells) ceiling
  maxWhaleShare: number;    // largest single buy / gross buy SOL ceiling
  minRealSol: number;       // curve maturity band for scouts
  maxRealSol: number;
  maxWindowRunup: number;   // skip if price already ran this much in-window
  baseSizeSol: number;      // scout size before breadth bonus
  breadthBonusSol: number;  // extra size at very wide crowds
  capShare: number;         // fraction of the harness 1%-of-reserve cap used
  addTrigger: number;       // price multiple of scout fill that arms the add
  addFraction: number;      // add size as a fraction of the scout
  stopMultiple: number;     // hard stop vs scout fill price
  trailArm: number;         // peak multiple that arms the trailing stop
  trailKeep: number;        // exit when price falls to this share of peak
  harvestRealSol: number;   // sell half here (near graduation)
  fullHarvestRealSol: number;
  stagnationSlots: number;  // exit a position that never got going
  maxHoldSlots: number;
  cooldownSlots: number;    // re-entry delay after an exit
  probeSizeSol: number;     // guardrail pace probe
  paceHorizonSlots: number; // slots over which 20 round trips should accrue
  flowDeathAge: number;     // earliest age for a flow-death exit
  flowDeathNetSol: number;  // window net outflow that confirms flow death
  minWindowRunup: number;   // skip crowds whose price has not moved at all
  probeMinBuys: number;     // pace-probe flow bar
  probeMinBuyers: number;
  probeMinNetSol: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 45,
  minBuys: 47,
  minBuyers: 31,
  minNetSol: 10.5,
  maxSellShare: 0.22,
  maxWhaleShare: 0.38,
  minRealSol: 6,
  maxRealSol: 38,
  maxWindowRunup: 1.85,
  baseSizeSol: 0.09,
  breadthBonusSol: 0.11,
  capShare: 0.92,
  addTrigger: 1.45,
  addFraction: 0.4,
  stopMultiple: 0.86,
  trailArm: 1.65,
  trailKeep: 0.73,
  harvestRealSol: 62,
  fullHarvestRealSol: 74,
  stagnationSlots: 2600,
  maxHoldSlots: 10000,
  cooldownSlots: 1600,
  probeSizeSol: 0.016,
  paceHorizonSlots: 52000,
  flowDeathAge: 500,
  flowDeathNetSol: -1.5,
  minWindowRunup: 1.0,
  probeMinBuys: 16,
  probeMinBuyers: 11,
  probeMinNetSol: 2.2,
};

const SOL = 1_000_000_000;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Flow {
  ticks: Tick[];
  head: number;
}

interface Meta {
  scoutPrice: number;   // SOL per raw token unit at first fill
  firstSlot: number;
  peak: number;
  adds: number;
  probe: boolean;
  harvested: boolean;
  boughtSol: number;
  entries: number;
}

interface FlowStats {
  buys: number;
  sells: number;
  buyers: number;
  netSol: number;
  grossBuySol: number;
  whaleShare: number;
  runup: number;
}

export class CinderLedger {
  private readonly p: Params;
  private readonly flows = new Map<string, Flow>();
  private readonly meta = new Map<string, Meta>();
  private readonly cooldownUntil = new Map<string, number>();
  private readonly entriesPerMint = new Map<string, number>();
  private readonly closedMints = new Set<string>();
  private startSlot = -1;
  private orderSeq = 0;

  constructor(params: Params = DEFAULT_PARAMS) {
    this.p = params;
  }

  private id(tag: string): string {
    this.orderSeq += 1;
    return `cl${tag}${this.orderSeq}`;
  }

  private stats(mint: string, slot: number): FlowStats | null {
    const flow = this.flows.get(mint);
    if (!flow) return null;
    const cutoff = slot - this.p.windowSlots;
    while (flow.head < flow.ticks.length && flow.ticks[flow.head].slot <= cutoff) flow.head += 1;
    if (flow.head > 512) {
      flow.ticks.splice(0, flow.head);
      flow.head = 0;
    }
    let buys = 0;
    let sells = 0;
    let net = 0;
    let gross = 0;
    let whale = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    const buyers = new Set<string>();
    for (let i = flow.head; i < flow.ticks.length; i += 1) {
      const t = flow.ticks[i];
      if (firstPrice === 0) firstPrice = t.price;
      lastPrice = t.price;
      if (t.buy) {
        buys += 1;
        net += t.sol;
        gross += t.sol;
        if (t.sol > whale) whale = t.sol;
        buyers.add(t.user);
      } else {
        sells += 1;
        net -= t.sol;
      }
    }
    if (buys + sells === 0) return null;
    return {
      buys,
      sells,
      buyers: buyers.size,
      netSol: net,
      grossBuySol: gross,
      whaleShare: gross > 0 ? whale / gross : 1,
      runup: firstPrice > 0 ? lastPrice / firstPrice : 1,
    };
  }

  private priceOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  private realSolOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    return c ? Number(c.real_quote_reserves) / SOL : 0;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.startSlot < 0) this.startSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Fold fills into position metadata first: entry price, round trips, exits.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const quote = Number(fill.quote_lamports) / SOL;
      const tokens = Number(fill.token_amount);
      if (fill.side === 'buy' && tokens > 0) {
        const price = quote / tokens;
        const existing = this.meta.get(fill.mint);
        if (existing) {
          existing.boughtSol += quote;
          if (price > existing.peak) existing.peak = price;
        } else {
          this.meta.set(fill.mint, {
            scoutPrice: price,
            firstSlot: slot,
            peak: price,
            adds: 0,
            probe: quote < 0.045,
            harvested: false,
            boughtSol: quote,
            entries: this.entriesPerMint.get(fill.mint) ?? 1,
          });
        }
      } else if (fill.side === 'sell') {
        const m = this.meta.get(fill.mint);
        const held = state.positions.get(fill.mint);
        if (!held || held.token_amount === 0n) {
          if (m && m.boughtSol >= 0.01) this.closedMints.add(fill.mint);
          this.meta.delete(fill.mint);
          this.cooldownUntil.set(fill.mint, slot + this.p.cooldownSlots);
        }
      }
    }

    // Record this batch's trades into rolling flow windows.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      touched.add(e.mint);
      let flow = this.flows.get(e.mint);
      if (!flow) {
        flow = { ticks: [], head: 0 };
        this.flows.set(e.mint, flow);
      }
      const vt = Number(e.virtual_token_reserves);
      flow.ticks.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.sol_amount) / SOL,
        user: e.user,
        price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
      });
    }

    const pendingMints = new Set<string>();
    for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxPositions = state.hello.caps.max_open_positions;

    // ---- exits and the one confirmed add, for everything held ----
    for (const [mint, holding] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const m = this.meta.get(mint);
      const price = this.priceOf(state, mint);
      if (!m || price <= 0) continue;
      if (price > m.peak) m.peak = price;
      const realSol = this.realSolOf(state, mint);
      const age = slot - m.firstSlot;
      const curve = state.curves.get(mint);
      const complete = curve?.complete ?? false;

      let sellFraction = 0;
      if (complete) sellFraction = 1;
      else if (price <= m.scoutPrice * this.p.stopMultiple) sellFraction = 1;
      else if (m.peak >= m.scoutPrice * this.p.trailArm && price <= m.peak * this.p.trailKeep) sellFraction = 1;
      else if (realSol >= this.p.fullHarvestRealSol) sellFraction = 1;
      else if (realSol >= this.p.harvestRealSol && !m.harvested) sellFraction = 0.5;
      else if (age >= this.p.maxHoldSlots) sellFraction = 1;
      else if (age >= this.p.stagnationSlots && price < m.scoutPrice * 1.08) sellFraction = 1;
      else if (age >= this.p.flowDeathAge && price < m.scoutPrice) {
        // Flow death: the crowd left and price is under water — do not wait
        // for the hard stop to confirm what the tape already said.
        const s = this.stats(mint, slot);
        if (s && s.netSol < this.p.flowDeathNetSol && s.sells > s.buys) sellFraction = 1;
      }

      if (sellFraction > 0) {
        const amount = sellFraction >= 1
          ? holding.token_amount
          : (holding.token_amount * BigInt(Math.round(sellFraction * 100))) / 100n;
        if (amount > 0n) {
          if (sellFraction < 1) m.harvested = true;
          orders.push({
            side: 'sell',
            mint,
            token_amount: amount,
            max_slippage_bps: 6000,
            client_id: this.id('s'),
          });
          pendingMints.add(mint);
        }
        continue;
      }

      // One add, only into proven strength: price confirmed AND crowd still
      // arriving. Never average down, never pyramid into a fading tape.
      if (
        !m.probe &&
        m.adds === 0 &&
        price >= m.scoutPrice * this.p.addTrigger &&
        realSol >= this.p.minRealSol &&
        realSol <= 52 &&
        age >= 30
      ) {
        const s = this.stats(mint, slot);
        if (s && s.buys >= 18 && s.netSol > 0.5 && s.whaleShare <= 0.45) {
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const want = Math.min(
            (this.p.baseSizeSol + this.p.breadthBonusSol * 0.5) * this.p.addFraction,
            cap * this.p.capShare,
          );
          if (want >= 0.02 && state.freeCashLamports() > BigInt(Math.floor((want + 0.05) * SOL))) {
            m.adds += 1;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(want * SOL)),
              max_slippage_bps: 5000,
              client_id: this.id('a'),
            });
            pendingMints.add(mint);
          }
        }
      }
    }

    // ---- fresh scouts from mints that traded this batch ----
    interface Candidate { mint: string; score: number; sizeSol: number; probe: boolean }
    const candidates: Candidate[] = [];
    const elapsed = slot - this.startSlot;
    const paceNeed = Math.min(20, Math.floor((elapsed / this.p.paceHorizonSlots) * 20));
    const behindPace = this.closedMints.size + state.positions.size < paceNeed;
    const committed = state.committedPositionCount();

    for (const mint of touched) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      if ((this.cooldownUntil.get(mint) ?? 0) > slot) continue;
      if ((this.entriesPerMint.get(mint) ?? 0) >= 2) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const realSol = this.realSolOf(state, mint);
      const s = this.stats(mint, slot);
      if (!s) continue;
      const sellShare = s.sells / Math.max(1, s.buys + s.sells);

      const strong =
        s.buys >= this.p.minBuys &&
        s.buyers >= this.p.minBuyers &&
        s.netSol >= this.p.minNetSol &&
        sellShare <= this.p.maxSellShare &&
        s.whaleShare <= this.p.maxWhaleShare &&
        s.runup <= this.p.maxWindowRunup &&
        s.runup >= this.p.minWindowRunup &&
        realSol >= this.p.minRealSol &&
        realSol <= this.p.maxRealSol;

      if (strong) {
        const breadth = Math.min(1, (s.buyers - this.p.minBuyers) / 26);
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(this.p.baseSizeSol + this.p.breadthBonusSol * breadth, cap * this.p.capShare);
        if (size >= 0.03) {
          candidates.push({
            mint,
            score: s.buyers * 2 + s.buys + s.netSol * 1.5 - s.whaleShare * 20,
            sizeSol: size,
            probe: false,
          });
        }
        continue;
      }

      // Pace probe: only when behind the guardrail schedule, on flow that is
      // decent if not overwhelming. Cheap insurance, tightly stopped.
      if (
        behindPace &&
        !this.closedMints.has(mint) &&
        s.buys >= this.p.probeMinBuys &&
        s.buyers >= this.p.probeMinBuyers &&
        s.netSol >= this.p.probeMinNetSol &&
        sellShare <= 0.3 &&
        s.whaleShare <= 0.5 &&
        realSol >= 3 &&
        realSol <= 42
      ) {
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(this.p.probeSizeSol, cap * this.p.capShare);
        if (size >= 0.012) {
          candidates.push({ mint, score: s.buyers + s.netSol, sizeSol: size, probe: true });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let slotsFree = maxPositions - committed;
    for (const cand of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      // Keep one seat open for a strong scout when only probing for pace.
      if (cand.probe && slotsFree <= 1 && committed + orders.length > 0) break;
      const cost = BigInt(Math.floor((cand.sizeSol + 0.02) * SOL));
      if (state.freeCashLamports() <= cost) break;
      this.entriesPerMint.set(cand.mint, (this.entriesPerMint.get(cand.mint) ?? 0) + 1);
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(cand.sizeSol * SOL)),
        max_slippage_bps: 5000,
        client_id: this.id(cand.probe ? 'p' : 'b'),
      });
      pendingMints.add(cand.mint);
      slotsFree -= 1;
    }

    return orders;
  }
}
