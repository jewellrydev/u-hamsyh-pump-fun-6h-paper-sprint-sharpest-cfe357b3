// Local replay of the dev tape against the Cinder Ledger strategy.
//
// Approximates the harness: orders decided on slot s execute at slot s+2
// against the reserves then standing, curve fees are 95+30 bps (doubled in
// 2x mode, tx fee included), every order pays base+priority tx fee, and 2%
// of transactions fail (seeded, deterministic) paying only the tx fee.
// Buys spend quote_lamports including curve fees; sells receive the curve
// output minus curve fees. Positions flatten at the end of the window.
//
// Usage:
//   node tools/sim.ts <dataset-events-dir> [--fees 1|2] [--seed n]
//   node tools/sim.ts <dataset-events-dir> --sweep
import { readdirSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { BotState } from '../vendor/makefun-bot.ts';
import type { Batch, ChainEvent, Fill, Hello, Order } from '../vendor/makefun-bot.ts';
import { CinderLedger, DEFAULT_PARAMS } from '../strategy.ts';
import type { Params } from '../strategy.ts';

const SOL = 1_000_000_000;
const CAPITAL = 10 * SOL;

interface CurveState {
  vq: number; vt: number; rq: number; rt: number; complete: boolean;
}
interface Queued { order: Order; executeSlot: number; decidedSlot: number }
interface Result {
  pnlSol: number; trips: number; distinct: number; maxDd: number;
  fills: number; failed: number; buys: number; endCashSol: number;
}

function loadEvents(dir: string): ChainEvent[] {
  const events: ChainEvent[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.ndjson.gz')) continue;
    const text = gunzipSync(readFileSync(join(dir, name))).toString('utf8');
    for (const line of text.split('\n')) {
      if (line) events.push(JSON.parse(line) as ChainEvent);
    }
  }
  events.sort((a, b) => a.slot - b.slot);
  return events;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '7',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL', mayhem: 'excluded', exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: String(CAPITAL) },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95, creator_bps_fallback: 30,
      base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200,
    },
  };
}

function run(events: ChainEvent[], params: Params, feeMult: number, seed: number): Result {
  const feeBps = 125 * feeMult;
  const txFee = 105_000 * feeMult;
  const rng = mulberry32(seed);
  const state = new BotState(hello());
  const bot = new CinderLedger(params);
  const curves = new Map<string, CurveState>();
  const positions = new Map<string, { tokens: number; cost: number; bought: number }>();
  let cash = CAPITAL;
  let queue: Queued[] = [];
  let fills: Fill[] = [];
  let trips = 0;
  let fillCount = 0;
  let failed = 0;
  let buyCount = 0;
  const distinct = new Set<string>();
  let peakEquity = CAPITAL;
  let maxDd = 0;

  const curveOf = (mint: string): CurveState => {
    let c = curves.get(mint);
    if (!c) { c = { vq: 0, vt: 0, rq: 0, rt: 0, complete: false }; curves.set(mint, c); }
    return c;
  };

  const sellAll = (mint: string, slot: number, clientId: string, chargeTx: boolean): void => {
    const pos = positions.get(mint);
    const c = curveOf(mint);
    if (!pos || pos.tokens <= 0 || c.vt <= 0) return;
    const gross = (c.vq * pos.tokens) / (c.vt + pos.tokens);
    const fee = (gross * feeBps) / 10_000;
    const received = gross - fee;
    c.vq -= gross; c.vt += pos.tokens; c.rq = Math.max(0, c.rq - gross); c.rt += pos.tokens;
    cash += received - (chargeTx ? txFee : 0);
    if (pos.bought >= 0.01 * SOL) distinct.add(mint);
    trips += 1;
    fills.push({
      client_id: clientId, mint, side: 'sell', status: 'filled', reason: null,
      decided_slot: slot, slot, quote_lamports: String(Math.floor(received)),
      token_amount: String(Math.floor(pos.tokens)), fee_lamports: String(Math.floor(fee)),
      tx_fee_lamports: String(chargeTx ? txFee : 0), fee_fallback: false,
    });
    positions.delete(mint);
  };

  const execute = (q: Queued): void => {
    const { order } = q;
    const c = curveOf(order.mint);
    const base: Fill = {
      client_id: order.client_id, mint: order.mint, side: order.side, status: 'rejected',
      reason: null, decided_slot: q.decidedSlot, slot: q.executeSlot,
      quote_lamports: '0', token_amount: '0', fee_lamports: '0',
      tx_fee_lamports: '0', fee_fallback: false,
    };
    if (rng() < 0.02) {
      cash -= txFee; failed += 1;
      fills.push({ ...base, status: 'failed', tx_fee_lamports: String(txFee) });
      return;
    }
    if (order.side === 'buy') {
      const quote = Number(order.quote_lamports);
      const committed = new Set(positions.keys());
      for (const p of queue) if (p.order.side === 'buy') committed.add(p.order.mint);
      if (c.complete || c.vt <= 0) { fills.push({ ...base, reason: 'token_complete' }); return; }
      if (!positions.has(order.mint) && committed.size >= 5) { fills.push({ ...base, reason: 'max_open_positions' }); return; }
      if (quote + txFee > cash) { fills.push({ ...base, reason: 'insufficient_cash' }); return; }
      const intoCurve = quote / (1 + feeBps / 10_000);
      const fee = quote - intoCurve;
      const tokens = (c.vt * intoCurve) / (c.vq + intoCurve);
      c.vq += intoCurve; c.vt -= tokens; c.rq += intoCurve; c.rt -= tokens;
      cash -= quote + txFee;
      const pos = positions.get(order.mint) ?? { tokens: 0, cost: 0, bought: 0 };
      pos.tokens += tokens; pos.cost += quote; pos.bought += quote;
      positions.set(order.mint, pos);
      buyCount += 1; fillCount += 1;
      fills.push({
        ...base, status: 'filled', quote_lamports: String(quote),
        token_amount: String(Math.floor(tokens)), fee_lamports: String(Math.floor(fee)),
        tx_fee_lamports: String(txFee),
      });
    } else {
      const pos = positions.get(order.mint);
      const want = Math.min(Number(order.token_amount), pos?.tokens ?? 0);
      if (!pos || want <= 0 || c.vt <= 0) { fills.push({ ...base, reason: 'insufficient_tokens' }); return; }
      const gross = (c.vq * want) / (c.vt + want);
      const fee = (gross * feeBps) / 10_000;
      const received = gross - fee;
      c.vq -= gross; c.vt += want; c.rq = Math.max(0, c.rq - gross); c.rt += want;
      cash += received - txFee;
      pos.tokens -= want;
      const closed = pos.tokens <= Math.max(1, want * 1e-9);
      if (closed) {
        if (pos.bought >= 0.01 * SOL) distinct.add(order.mint);
        trips += 1;
        positions.delete(order.mint);
      }
      fillCount += 1;
      fills.push({
        ...base, status: 'filled', quote_lamports: String(Math.floor(received)),
        token_amount: String(Math.floor(want)), fee_lamports: String(Math.floor(fee)),
        tx_fee_lamports: String(txFee),
      });
    }
  };

  // Group events by slot, preserving tape order inside a slot.
  let seq = 0;
  let i = 0;
  while (i < events.length) {
    const slot = events[i].slot;
    const due = queue.filter((q) => q.executeSlot <= slot);
    queue = queue.filter((q) => q.executeSlot > slot);
    for (const q of due) execute(q);

    const batchEvents: ChainEvent[] = [];
    while (i < events.length && events[i].slot === slot) {
      const e = events[i];
      batchEvents.push(e);
      const c = curveOf(e.mint);
      if (e.event === 'CreateEvent') {
        c.vq = Number(e.virtual_quote_reserves); c.vt = Number(e.virtual_token_reserves);
        c.rt = Number(e.real_token_reserves); c.rq = 0;
      } else if (e.event === 'TradeEvent') {
        c.vq = Number(e.virtual_quote_reserves); c.vt = Number(e.virtual_token_reserves);
        c.rq = Number(e.real_quote_reserves); c.rt = Number(e.real_token_reserves);
      } else {
        c.complete = true;
        if (positions.has(e.mint)) sellAll(e.mint, slot, `_complete_${seq}`, true);
      }
      i += 1;
    }

    const batch: Batch = {
      type: 'batch', seq, slot, events: batchEvents, marks: [], fills,
      account: {
        cash_lamports: String(Math.floor(cash)),
        positions: [...positions.entries()].map(([mint, p]) => ({
          mint, token_amount: String(Math.floor(p.tokens)), cost_lamports: String(Math.floor(p.cost)),
        })),
      },
    };
    fills = [];
    seq += 1;
    state.applyBatch(batch);
    const orders = state.toOrders(bot.onBatch(state, batch));
    state.recordOrders(orders);
    for (const order of orders) queue.push({ order, executeSlot: slot + 2, decidedSlot: slot });

    // Mark equity for drawdown.
    let equity = cash;
    for (const [mint, p] of positions) {
      const c = curveOf(mint);
      if (c.vt > 0) equity += ((c.vq * p.tokens) / (c.vt + p.tokens)) * (1 - feeBps / 10_000);
    }
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
    if (dd > maxDd) maxDd = dd;
  }

  for (const q of queue) execute(q);
  queue = [];
  const lastSlot = events.length ? events[events.length - 1].slot : 0;
  for (const mint of [...positions.keys()]) sellAll(mint, lastSlot, `_flatten_${mint.slice(0, 6)}`, true);

  return {
    pnlSol: (cash - CAPITAL) / SOL, trips, distinct: distinct.size, maxDd,
    fills: fillCount, failed, buys: buyCount, endCashSol: cash / SOL,
  };
}

function fmt(label: string, r: Result): string {
  return `${label}: pnl=${r.pnlSol >= 0 ? '+' : ''}${r.pnlSol.toFixed(4)} SOL trips=${r.trips} distinct=${r.distinct} maxDD=${(r.maxDd * 100).toFixed(2)}% fills=${r.fills} buys=${r.buys} failed=${r.failed}`;
}

const dir = process.argv[2];
if (!dir) { console.error('usage: node tools/sim.ts <events-dir> [--fees 1|2] [--seed n] [--sweep]'); process.exit(2); }
const events = loadEvents(dir);
const first = events[0].slot;
const last = events[events.length - 1].slot;
const sliceEvents = (k: number): ChainEvent[] => {
  const lo = first + ((last - first) * k) / 4;
  const hi = first + ((last - first) * (k + 1)) / 4;
  return events.filter((e) => e.slot >= lo && e.slot < hi);
};

if (process.argv.includes('--sweep')) {
  const variants: Array<[string, Partial<Params>]> = [
    ['cand-pace52', { minBuys: 46, minBuyers: 30, minNetSol: 9.5, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-pace58', { minBuys: 46, minBuyers: 30, minNetSol: 9.5, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 58000, probeSizeSol: 0.016 }],
    ['cand-pace52-noadd', { minBuys: 46, minBuyers: 30, minNetSol: 9.5, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.0001, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-pace52-add50', { minBuys: 46, minBuyers: 30, minNetSol: 9.5, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.5, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-trail155-70', { minBuys: 46, minBuyers: 30, minNetSol: 9.5, maxWindowRunup: 1.8, trailArm: 1.55, trailKeep: 0.7, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-trail17-75', { minBuys: 46, minBuyers: 30, minNetSol: 9.5, maxWindowRunup: 1.8, trailArm: 1.7, trailKeep: 0.75, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-buys43', { minBuys: 43, minBuyers: 28, minNetSol: 8.5, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-buys49', { minBuys: 49, minBuyers: 32, minNetSol: 10.5, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-net7', { minBuys: 46, minBuyers: 30, minNetSol: 7, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-net12', { minBuys: 46, minBuyers: 30, minNetSol: 12, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-window40', { windowSlots: 40, minBuys: 42, minBuyers: 27, minNetSol: 8.5, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-window52', { windowSlots: 52, minBuys: 52, minBuyers: 34, minNetSol: 11, maxWindowRunup: 1.9, trailArm: 1.6, trailKeep: 0.72, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-rsol44', { minBuys: 46, minBuyers: 30, minNetSol: 9.5, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, maxRealSol: 44, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
    ['cand-harv55', { minBuys: 46, minBuyers: 30, minNetSol: 9.5, maxWindowRunup: 1.8, trailArm: 1.6, trailKeep: 0.72, harvestRealSol: 55, fullHarvestRealSol: 68, addFraction: 0.3, addTrigger: 1.45, paceHorizonSlots: 52000, probeSizeSol: 0.016 }],
  ];
  for (const [name, patch] of variants) {
    const params = { ...DEFAULT_PARAMS, ...patch };
    const full2 = run(events, params, 2, 7);
    const slices = [0, 1, 2, 3].map((k) => run(sliceEvents(k), params, 2, 7));
    const sliceStr = slices.map((s) => `${s.pnlSol >= 0 ? '+' : ''}${s.pnlSol.toFixed(3)}/${s.distinct}`).join(' ');
    console.log(`${name.padEnd(14)} 2x ${fmt('full', full2)} | slices(pnl/distinct) ${sliceStr}`);
  }
} else {
  const feesIdx = process.argv.indexOf('--fees');
  const feeMult = feesIdx >= 0 ? Number(process.argv[feesIdx + 1]) : 1;
  const seedIdx = process.argv.indexOf('--seed');
  const seed = seedIdx >= 0 ? Number(process.argv[seedIdx + 1]) : 7;
  console.log(fmt(`full ${feeMult}x seed${seed}`, run(events, DEFAULT_PARAMS, feeMult, seed)));
  for (let k = 0; k < 4; k += 1) {
    console.log(fmt(`slice${k + 1} ${feeMult}x seed${seed}`, run(sliceEvents(k), DEFAULT_PARAMS, feeMult, seed)));
  }
}
