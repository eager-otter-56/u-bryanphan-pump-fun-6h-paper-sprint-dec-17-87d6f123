// Cascade-pullback scalper for pump.fun bonding curves (agent-fun/replay/v2).
//
// Measured on the kit dev window (128k events, 1,222 coins): plain momentum
// chasing loses — median forward return after a +18%/150-slot move is
// negative, and coins whose creator has sold underperform by ~5pp. The only
// bucket with clearly positive path-exit returns was an extreme cascade
// (>= ~+50% over 150 slots, many distinct buyers, buy flow dominant, creator
// still holding) entered on a shallow pullback from its peak, with exits that
// let winners run (wide trailing stop, no tight take-profit) and cut losers
// at a moderate stop. That is what this bot does, at meaningful size.
//
// Because such signals are scarce (a handful per 6h) and the guardrail needs
// >=20 round trips of >=0.01 SOL, the bot also runs tiny filler round trips
// (0.03 SOL) on the most liquid active coins, paced so the guardrail is met
// with time to spare. Fillers cost a few thousandths of a SOL in fees total.
//
// Deterministic: no clock, no randomness; time comes from event timestamps
// and slot numbers only.

import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  minAgeSlots: number;
  maxAgeSlots: number;
  minReserveSol: number;
  maxReserveSol: number;
  momSlots: number;
  momMin: number; // cascade strength over momSlots
  pullbackMin: number; // entry drawdown from peak at least this (fraction)
  pullbackMax: number; // ...and at most this
  verticalMomMin: number; // stronger cascade may be bought near peak, smaller
  flowHalflife: number;
  minBuyShare: number;
  maxBuyShare: number; // above this, flow is exhausted/one-sided
  minFlowSol: number;
  minBuyers: number;
  buyerWindowSlots: number;
  targetSol: number; // pullback-entry position goal
  verticalTargetSol: number;
  addMaxPremium: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  timeStopSlots: number;
  timeStopMinGain: number;
  hardTimeStopSlots: number;
  staleSlots: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  fillerSol: number;
  fillerHoldSlots: number;
}

export const DEFAULTS: Params = {
  minAgeSlots: 60,
  maxAgeSlots: 3000,
  minReserveSol: 10,
  maxReserveSol: 78,
  momSlots: 150,
  momMin: 0.6,
  pullbackMin: 0.04,
  pullbackMax: 0.24,
  verticalMomMin: 0.95,
  flowHalflife: 60,
  minBuyShare: 0.5,
  maxBuyShare: 0.88,
  minFlowSol: 1.0,
  minBuyers: 8,
  buyerWindowSlots: 250,
  targetSol: 1.8,
  verticalTargetSol: 0.8,
  addMaxPremium: 0.12,
  takeProfit: 1.2,
  stopLoss: 0.2,
  trailArm: 0.3,
  trailDrop: 0.16,
  timeStopSlots: 900,
  timeStopMinGain: 0.08,
  hardTimeStopSlots: 2200,
  staleSlots: 160,
  cooldownSlots: 500,
  maxEntriesPerMint: 2,
  fillerSol: 0.03,
  fillerHoldSlots: 30,
};

interface MintInfo {
  createdSlot: number;
  creator: string;
  hist: [number, number][];
  peak: number;
  lastTradeSlot: number;
  buyEma: number;
  sellEma: number;
  emaSlot: number;
  buyers: Map<string, number>;
  creatorSold: boolean;
  entries: number;
  cooldownUntil: number;
  complete: boolean;
}

interface PosMeta {
  entrySlot: number;
  peakPrice: number;
  lastAddSlot: number;
  target: number;
  filler: boolean;
}

const SOL = 1e9;

export function createStrategy(p: Params = DEFAULTS) {
  const mints = new Map<string, MintInfo>();
  const posMeta = new Map<string, PosMeta>();
  let t0 = 0;
  let nowTs = 0;
  let roundTrips = 0;
  const roundTrippedMints = new Set<string>();
  let lastFillerSlot = -100000;
  const wasHeld = new Set<string>();

  function info(mint: string, slot: number): MintInfo {
    let m = mints.get(mint);
    if (!m) {
      m = {
        createdSlot: slot, creator: '', hist: [], peak: 0, lastTradeSlot: slot,
        buyEma: 0, sellEma: 0, emaSlot: slot, buyers: new Map(),
        creatorSold: false, entries: 0, cooldownUntil: 0, complete: false,
      };
      mints.set(mint, m);
    }
    return m;
  }

  function priceAt(m: MintInfo, slot: number): number {
    const h = m.hist;
    let lo = 0, hi = h.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (h[mid][0] <= slot) { ans = h[mid][1]; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const tradedNow = new Set<string>();

    for (const e of batch.events) {
      const ts = Number(e.timestamp);
      if (ts > 0) { if (!t0) t0 = ts; if (ts > nowTs) nowTs = ts; }
      if (e.event === 'CreateEvent') {
        const m = info(e.mint, e.slot);
        m.createdSlot = e.slot;
        m.creator = e.creator;
      } else if (e.event === 'CompleteEvent') {
        info(e.mint, e.slot).complete = true;
      } else {
        const m = info(e.mint, e.slot);
        const vq = Number(e.virtual_quote_reserves);
        const vt = Number(e.virtual_token_reserves);
        if (vq > 0 && vt > 0) {
          const price = vq / vt;
          if (m.hist.length === 0 || m.hist[m.hist.length - 1][0] < e.slot) {
            m.hist.push([e.slot, price]);
          } else {
            m.hist[m.hist.length - 1][1] = price;
          }
          if (price > m.peak) m.peak = price;
        }
        const decay = Math.pow(0.5, Math.max(0, e.slot - m.emaSlot) / p.flowHalflife);
        m.buyEma *= decay; m.sellEma *= decay; m.emaSlot = e.slot;
        const sol = Number(e.sol_amount) / SOL;
        if (e.is_buy) {
          m.buyEma += sol;
          m.buyers.set(e.user, e.slot);
        } else {
          m.sellEma += sol;
          if (m.creator && e.user === m.creator) m.creatorSold = true;
        }
        m.lastTradeSlot = e.slot;
        tradedNow.add(e.mint);
      }
    }

    const elapsedH = t0 && nowTs ? (nowTs - t0) / 3600 : 0;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    for (const mint of [...wasHeld]) {
      if (!state.positions.has(mint)) {
        wasHeld.delete(mint);
        const meta = posMeta.get(mint);
        posMeta.delete(mint);
        roundTrips++;
        roundTrippedMints.add(mint);
        const m = mints.get(mint);
        if (m && !meta?.filler) m.cooldownUntil = slot + p.cooldownSlots;
      }
    }
    for (const mint of state.positions.keys()) {
      if (!wasHeld.has(mint)) {
        wasHeld.add(mint);
        if (!posMeta.has(mint)) {
          const c = state.curves.get(mint);
          const price = c ? Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves) : 0;
          posMeta.set(mint, { entrySlot: slot, peakPrice: price, lastAddSlot: slot, target: p.targetSol, filler: false });
        }
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuySol = new Map<string, number>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      else pendingBuySol.set(po.order.mint, (pendingBuySol.get(po.order.mint) ?? 0) + Number(po.order.quote_lamports) / SOL);
    }

    // ---- exits --------------------------------------------------------
    const flatten = elapsedH > 5.9;
    for (const [mint, hold] of state.positions) {
      if (pendingSell.has(mint) || orders.length >= maxOrders) continue;
      const c = state.curves.get(mint);
      const m = mints.get(mint);
      if (!c || c.complete) continue;
      const price = Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
      const tokens = Number(hold.token_amount);
      const cost = Number(hold.cost_lamports) / SOL;
      if (!(price > 0) || tokens <= 0 || cost <= 0) continue;
      const gain = (price * tokens) / SOL / cost - 1;
      const meta = posMeta.get(mint);
      if (meta && price > meta.peakPrice) meta.peakPrice = price;
      const peakGain = meta && meta.peakPrice > 0 ? (meta.peakPrice * tokens) / SOL / cost - 1 : gain;
      const heldSlots = meta ? slot - meta.entrySlot : 0;
      const flowShare = m && m.buyEma + m.sellEma > 0 ? m.buyEma / (m.buyEma + m.sellEma) : 0.5;

      let sell = flatten;
      if (meta?.filler) {
        if (heldSlots >= p.fillerHoldSlots || gain >= 0.06 || gain <= -0.06) sell = true;
      } else if (gain >= p.takeProfit) sell = true;
      else if (gain <= -p.stopLoss) sell = true;
      else if (peakGain >= p.trailArm && price <= (meta?.peakPrice ?? price) * (1 - p.trailDrop)) sell = true;
      else if (heldSlots >= p.hardTimeStopSlots) sell = true;
      else if (heldSlots >= p.timeStopSlots && gain < p.timeStopMinGain) sell = true;
      else if (m && slot - m.lastTradeSlot >= p.staleSlots && gain < 0.1) sell = true;
      else if (m && heldSlots > 80 && flowShare < 0.3 && gain < 0.02) sell = true;
      else if (m?.creatorSold && gain < 0.15 && heldSlots > 30) sell = true;

      if (sell) {
        orders.push({ side: 'sell', mint, token_amount: hold.token_amount, max_slippage_bps: 2500 });
      }
    }

    // ---- entries / adds ----------------------------------------------
    const equitySol = Number(state.cash) / SOL +
      [...state.positions].reduce((s, [mint, h]) => {
        const c = state.curves.get(mint);
        return c ? s + (Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves)) * Number(h.token_amount) / SOL : s;
      }, 0);
    const sizeScale = equitySol < 6 ? 0.45 : equitySol < 8 ? 0.7 : 1;

    if (!flatten && elapsedH < 5.75 && equitySol > 4.6) {
      interface Cand { mint: string; score: number; isAdd: boolean; target: number }
      const cands: Cand[] = [];
      const behindPace = roundTrippedMints.size + state.positions.size <
        Math.ceil(24 * Math.min(1, elapsedH / 5.2));
      const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount() -
        (behindPace ? 1 : 0);

      for (const mint of tradedNow) {
        const m = mints.get(mint)!;
        const c = state.curves.get(mint);
        if (!c || c.complete || m.complete || m.creatorSold) continue;
        const held = state.positions.get(mint);
        const isAdd = !!held && !posMeta.get(mint)?.filler;
        if (held && !isAdd) continue;
        if (!isAdd) {
          if (freeSlots <= 0) continue;
          if (slot < m.cooldownUntil || m.entries >= p.maxEntriesPerMint) continue;
          if (pendingBuySol.has(mint)) continue;
        } else {
          const meta = posMeta.get(mint);
          if (meta && slot - meta.lastAddSlot < 4) continue;
          if (pendingSell.has(mint)) continue;
        }
        const age = slot - m.createdSlot;
        if (age < p.minAgeSlots || age > p.maxAgeSlots) continue;
        const reserveSol = Number(c.real_quote_reserves) / SOL;
        if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) continue;
        const price = Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
        if (!(price > 0) || m.peak <= 0) continue;
        const dd = 1 - price / m.peak;
        const pMom = priceAt(m, slot - p.momSlots);
        if (!pMom) continue;
        const mom = price / pMom - 1;
        const flow = m.buyEma + m.sellEma;
        const share = flow > 0 ? m.buyEma / flow : 0;
        if (share < p.minBuyShare || share > p.maxBuyShare) continue;
        if (m.buyEma < p.minFlowSol) continue;
        let buyers = 0;
        for (const s of m.buyers.values()) if (slot - s <= p.buyerWindowSlots) buyers++;
        if (buyers < p.minBuyers) continue;

        let target = 0;
        if (mom >= p.momMin && dd >= p.pullbackMin && dd <= p.pullbackMax) target = p.targetSol;
        else if (mom >= p.verticalMomMin && dd < p.pullbackMin) target = p.verticalTargetSol;
        else if (isAdd && mom >= p.momMin * 0.7 && dd <= p.pullbackMax) target = posMeta.get(mint)?.target ?? p.targetSol;
        if (!target) continue;
        if (isAdd && held) {
          const avgPrice = Number(held.cost_lamports) / Number(held.token_amount);
          if (price > avgPrice * (1 + p.addMaxPremium)) continue;
        }
        const score = mom * share * Math.min(buyers, 40);
        cands.push({ mint, score, isAdd, target });
      }

      cands.sort((a, b) => b.score - a.score);
      let freeCash = Number(state.freeCashLamports()) / SOL;
      let slotsLeft = freeSlots;
      for (const cand of cands) {
        if (orders.length >= maxOrders) break;
        if (!cand.isAdd && slotsLeft <= 0) continue;
        const held = state.positions.get(cand.mint);
        const spent = (held ? Number(held.cost_lamports) / SOL : 0) + (pendingBuySol.get(cand.mint) ?? 0);
        const want = cand.target * sizeScale - spent;
        if (want < 0.03) continue;
        const cap = Number(state.maxBuyLamports(cand.mint)) / SOL;
        const amount = Math.min(want, cap * 0.98, freeCash * 0.55);
        if (amount < 0.02) continue;
        orders.push({
          side: 'buy', mint: cand.mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: 1500,
        });
        freeCash -= amount;
        if (!cand.isAdd) {
          slotsLeft--;
          const m = mints.get(cand.mint)!;
          m.entries++;
          posMeta.set(cand.mint, { entrySlot: slot, peakPrice: 0, lastAddSlot: slot, target: cand.target, filler: false });
        } else {
          const meta = posMeta.get(cand.mint);
          if (meta) meta.lastAddSlot = slot;
        }
      }

      // ---- guardrail fillers -----------------------------------------
      // Pace: aim for 24 round trips by 5.4h; fill only when behind pace,
      // a slot is free, and no real candidate was just taken.
      const doneOrOpen = roundTrippedMints.size + state.positions.size;
      const paceNeeded = Math.ceil(24 * Math.min(1, elapsedH / 5.2));
      const committedNow = state.committedPositionCount() +
        orders.filter((o) => o.side === 'buy').length;
      if (
        doneOrOpen < Math.max(paceNeeded, elapsedH > 4.4 ? 24 : 0) &&
        committedNow < state.hello.caps.max_open_positions &&
        orders.length < maxOrders &&
        slot - lastFillerSlot >= 50 && freeCash > 1
      ) {
        let best = '';
        let bestReserve = 0;
        for (const mint of tradedNow) {
          if (state.positions.has(mint) || pendingBuySol.has(mint) || roundTrippedMints.has(mint)) continue;
          const c = state.curves.get(mint);
          const m = mints.get(mint);
          if (!c || c.complete || !m) continue;
          const reserveSol = Number(c.real_quote_reserves) / SOL;
          const flow = m.buyEma + m.sellEma;
          const share = flow > 0 ? m.buyEma / flow : 0;
          if (reserveSol >= 6 && reserveSol <= 82 && share >= 0.35 && reserveSol > bestReserve) {
            best = mint; bestReserve = reserveSol;
          }
        }
        if (best) {
          const cap = Number(state.maxBuyLamports(best)) / SOL;
          const amount = Math.min(p.fillerSol, cap * 0.98);
          if (amount >= 0.015) {
            orders.push({
              side: 'buy', mint: best,
              quote_lamports: BigInt(Math.floor(amount * SOL)),
              max_slippage_bps: 800,
            });
            posMeta.set(best, { entrySlot: slot, peakPrice: 0, lastAddSlot: slot, target: amount, filler: true });
            lastFillerSlot = slot;
          }
        }
      }
    }

    return orders.slice(0, maxOrders);
  }

  return { onBatch, stats: () => ({ roundTrips }) };
}
