// Local replay simulator approximating the pumpfun-replay harness on the kit's
// dev dataset: 2-slot latency, 1.25% curve fee per side, tx fee per order,
// 2% failed txs, 1%-of-real-reserve buy cap, 5 open positions, complete/flatten
// closes. Fills execute against reserves after the fill slot's chain events.
// Usage: node tools/sim.ts [paramOverridesJson]
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import { BotState } from '../vendor/makefun-bot.ts';
import { createStrategy, DEFAULTS, type Params } from '../strategy.ts';

const KIT = process.env.KIT ?? '';
const SOL = 1e9;
const FEE = 0.0125;
const TX = 105000; // lamports

interface Ev {
  event: string; mint: string; slot: number; timestamp: string;
  is_buy?: boolean; user?: string; creator?: string; sol_amount?: string;
  virtual_quote_reserves?: string; virtual_token_reserves?: string;
  real_quote_reserves?: string; real_token_reserves?: string;
  [k: string]: unknown;
}

function loadEvents(): Ev[] {
  const cache = '/tmp/pumpfun-ev-cache.json';
  if (fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const raw = execSync(`zcat ${KIT}/dataset/events/part-*.ndjson.gz`, { maxBuffer: 1 << 30 }).toString();
  const evs: Ev[] = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    const e = JSON.parse(line) as Ev;
    // keep only fields the strategy/harness need
    evs.push({
      event: e.event, mint: e.mint, slot: e.slot, timestamp: e.timestamp,
      is_buy: e.is_buy, user: e.user, creator: e.creator, sol_amount: e.sol_amount,
      virtual_quote_reserves: e.virtual_quote_reserves,
      virtual_token_reserves: e.virtual_token_reserves,
      real_quote_reserves: e.real_quote_reserves,
      real_token_reserves: e.real_token_reserves,
    });
  }
  evs.sort((a, b) => a.slot - b.slot);
  fs.writeFileSync(cache, JSON.stringify(evs));
  return evs;
}

const HELLO = {
  type: 'hello' as const, protocol: 'agent-fun/replay/v2' as const, seed: '42',
  universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P' as const, quote: 'SOL' as const, mayhem: 'excluded' as const, exclude_cashback: true as const, sample: { hash: 'sha256' as const, modulus: 16, residue: 15 } },
  capital: { lamports: '10000000000' },
  caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false as const, leverage: false as const },
  latency_slots: 2,
  fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
};

interface Curve { vq: number; vt: number; rq: number; complete: boolean }
interface Pend { id: string; mint: string; side: string; amount: number; fillSlot: number; decidedSlot: number; decPrice: number; bps: number }

function runWindow(evs: Ev[], params: Params, seedInit: number) {
  let seed = seedInit;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const state = new BotState(HELLO as never);
  const strat = createStrategy(params);
  const curves = new Map<string, Curve>();
  let cash = 10 * SOL;
  const pos = new Map<string, { tokens: number; cost: number }>();
  let pending: Pend[] = [];
  let seq = 0, fills = 0, buys = 0, sells = 0, rejected = 0, failed = 0;
  let peakEquity = 10, maxDD = 0;
  const mintPnl = new Map<string, number>();
  const roundTripMints = new Set<string>();
  const buySolByMint = new Map<string, number>();

  const equity = () => {
    let eq = cash;
    for (const [mint, p] of pos) {
      const c = curves.get(mint);
      if (c && c.vt > 0) eq += (c.vq / c.vt) * p.tokens;
    }
    return eq / SOL;
  };

  // group events by slot
  const bySlot = new Map<number, Ev[]>();
  for (const e of evs) {
    const arr = bySlot.get(e.slot);
    if (arr) arr.push(e); else bySlot.set(e.slot, [e]);
  }
  const slots = [...bySlot.keys()].sort((a, b) => a - b);

  function settle(p: Pend, out: unknown[]) {
    const c = curves.get(p.mint);
    const mk = (status: string, reason: string | null, quote: number, tokens: number) => ({
      client_id: p.id, mint: p.mint, side: p.side, status, reason,
      decided_slot: p.decidedSlot, slot: p.fillSlot,
      quote_lamports: String(Math.max(0, Math.floor(quote))),
      token_amount: String(Math.max(0, Math.floor(tokens))),
      fee_lamports: '0', tx_fee_lamports: String(TX), fee_fallback: false,
    });
    if (!c || c.complete) { cash -= TX; rejected++; out.push(mk('rejected', 'token_complete', 0, 0)); return; }
    if (rand() < 0.02) { cash -= TX; failed++; out.push(mk('failed', null, 0, 0)); return; }
    const price = c.vq / c.vt;
    if (p.side === 'buy') {
      if (p.decPrice > 0 && price > p.decPrice * (1 + p.bps / 10000)) {
        cash -= TX; rejected++; out.push(mk('rejected', 'max_slippage', 0, 0)); return;
      }
      const held = pos.get(p.mint);
      if (!held && pos.size >= 5) { cash -= TX; rejected++; out.push(mk('rejected', 'max_open_positions', 0, 0)); return; }
      if (cash < p.amount + TX) { cash -= TX; rejected++; out.push(mk('rejected', 'insufficient_cash', 0, 0)); return; }
      const net = p.amount * (1 - FEE);
      const tokens = c.vt - (c.vq * c.vt) / (c.vq + net);
      c.vq += net; c.vt -= tokens; c.rq += net;
      cash -= p.amount + TX;
      const np = held ?? { tokens: 0, cost: 0 };
      np.tokens += tokens; np.cost += p.amount + TX;
      pos.set(p.mint, np);
      buys++; fills++;
      buySolByMint.set(p.mint, (buySolByMint.get(p.mint) ?? 0) + p.amount / SOL);
      mintPnl.set(p.mint, (mintPnl.get(p.mint) ?? 0) - (p.amount + TX) / SOL);
      out.push(mk('filled', null, p.amount + TX, tokens));
    } else {
      const held = pos.get(p.mint);
      if (!held || held.tokens <= 0) { cash -= TX; rejected++; out.push(mk('rejected', 'insufficient_tokens', 0, 0)); return; }
      const tokens = Math.min(p.amount, held.tokens);
      const gross = c.vq - (c.vq * c.vt) / (c.vt + tokens);
      const proceeds = gross * (1 - FEE) - TX;
      c.vq -= gross; c.vt += tokens; c.rq -= gross;
      cash += proceeds;
      held.tokens -= tokens;
      if (held.tokens < 1) {
        pos.delete(p.mint);
        if ((buySolByMint.get(p.mint) ?? 0) >= 0.01) roundTripMints.add(p.mint);
      }
      sells++; fills++;
      mintPnl.set(p.mint, (mintPnl.get(p.mint) ?? 0) + proceeds / SOL);
      out.push(mk('filled', null, proceeds, tokens));
    }
  }

  for (const slot of slots) {
    const slotEvs = bySlot.get(slot)!;
    // apply chain events to sim curves
    for (const e of slotEvs) {
      if (e.event === 'TradeEvent') {
        curves.set(e.mint, {
          vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves),
          rq: Number(e.real_quote_reserves), complete: curves.get(e.mint)?.complete ?? false,
        });
      } else if (e.event === 'CreateEvent') {
        if (!curves.has(e.mint)) curves.set(e.mint, {
          vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves), rq: 0, complete: false,
        });
      } else if (e.event === 'CompleteEvent') {
        const c = curves.get(e.mint);
        if (c) c.complete = true;
      }
    }
    // settle orders due at or before this slot
    const fillOut: unknown[] = [];
    const due = pending.filter((p) => p.fillSlot <= slot);
    pending = pending.filter((p) => p.fillSlot > slot);
    for (const p of due) settle(p, fillOut);
    // harness closes completed positions
    for (const e of slotEvs) {
      if (e.event === 'CompleteEvent' && pos.has(e.mint)) {
        const c = curves.get(e.mint)!;
        const held = pos.get(e.mint)!;
        const gross = c.vq - (c.vq * c.vt) / (c.vt + held.tokens);
        const proceeds = Math.max(0, gross * (1 - FEE) - TX);
        cash += proceeds;
        mintPnl.set(e.mint, (mintPnl.get(e.mint) ?? 0) + proceeds / SOL);
        if ((buySolByMint.get(e.mint) ?? 0) >= 0.01) roundTripMints.add(e.mint);
        pos.delete(e.mint);
        fillOut.push({
          client_id: `_complete_${seq}`, mint: e.mint, side: 'sell', status: 'filled', reason: null,
          decided_slot: slot, slot, quote_lamports: String(Math.floor(proceeds)),
          token_amount: String(Math.floor(held.tokens)), fee_lamports: '0',
          tx_fee_lamports: String(TX), fee_fallback: false,
        });
      }
    }
    const marks = [...pos.keys(), ...pending.map((p) => p.mint)]
      .filter((m, i, a) => a.indexOf(m) === i && curves.has(m))
      .map((m) => {
        const c = curves.get(m)!;
        return {
          mint: m, slot,
          virtual_token_reserves: String(Math.floor(c.vt)),
          virtual_quote_reserves: String(Math.floor(c.vq)),
          real_token_reserves: '0', real_quote_reserves: String(Math.max(0, Math.floor(c.rq))),
        };
      });
    const batch = {
      type: 'batch', seq: seq++, slot, events: slotEvs, marks, fills: fillOut,
      account: {
        cash_lamports: String(Math.floor(cash)),
        positions: [...pos].map(([mint, p]) => ({
          mint, token_amount: String(Math.floor(p.tokens)), cost_lamports: String(Math.floor(p.cost)),
        })),
      },
    };
    state.applyBatch(batch as never);
    const orders = state.toOrders(strat.onBatch(state, batch as never));
    state.recordOrders(orders);
    for (const o of orders) {
      const c = curves.get(o.mint);
      pending.push({
        id: o.client_id, mint: o.mint, side: o.side,
        amount: Number(o.side === 'buy' ? (o as { quote_lamports: string }).quote_lamports : (o as { token_amount: string }).token_amount),
        fillSlot: slot + 2, decidedSlot: slot,
        decPrice: c && c.vt > 0 ? c.vq / c.vt : 0, bps: o.max_slippage_bps,
      });
    }
    const eq = equity();
    if (eq > peakEquity) peakEquity = eq;
    const dd = 1 - eq / peakEquity;
    if (dd > maxDD) maxDD = dd;
  }
  // flatten remaining
  for (const [mint, held] of [...pos]) {
    const c = curves.get(mint);
    if (!c) continue;
    const gross = c.vq - (c.vq * c.vt) / (c.vt + held.tokens);
    const proceeds = Math.max(0, gross * (1 - FEE) - TX);
    cash += proceeds;
    mintPnl.set(mint, (mintPnl.get(mint) ?? 0) + proceeds / SOL);
    if ((buySolByMint.get(mint) ?? 0) >= 0.01) roundTripMints.add(mint);
    pos.delete(mint);
  }
  const pnl = cash / SOL - 10;
  const top3 = [...mintPnl.values()].sort((a, b) => b - a).slice(0, 3).reduce((s, x) => s + x, 0);
  return { pnl, buys, sells, rejected, failed, maxDD, roundTrips: roundTripMints.size, top3, mints: mintPnl.size };
}

const overrides = process.argv[2] ? JSON.parse(process.argv[2]) : {};
const params: Params = { ...DEFAULTS, ...overrides };
const evs = loadEvents();
const tStart = Number(evs[0].timestamp);
console.log(`events=${evs.length} start=${new Date(tStart * 1000).toISOString()}`);
let total = 0;
for (let w = 0; w < 4; w++) {
  const off = Number(process.env.OFFSET_H ?? 0) * 3600;
  const lo = tStart + off + w * 6 * 3600, hi = lo + 6 * 3600;
  const slice = evs.filter((e) => Number(e.timestamp) >= lo && Number(e.timestamp) < hi);
  const r = runWindow(slice, params, 12345 + w * 777);
  total += r.pnl;
  console.log(`window${w} ev=${slice.length} pnl=${r.pnl.toFixed(4)} SOL buys=${r.buys} sells=${r.sells} rej=${r.rejected} fail=${r.failed} rt=${r.roundTrips} mints=${r.mints} maxDD=${(r.maxDD * 100).toFixed(1)}% top3=${r.top3.toFixed(3)}`);
}
console.log(`TOTAL pnl=${total.toFixed(4)} SOL over 4x6h`);
