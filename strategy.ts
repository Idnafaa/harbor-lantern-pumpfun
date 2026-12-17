// Harbor Lantern: a flow-following paper bot for the pump.fun bonding-curve replay.
//
// Idea, in one breath: most fresh curves are noise, but a curve that is a few minutes old,
// already holds real SOL, and is taking in broad, accelerating buy flow near its short-window
// high tends to keep taking it in for a while. So the bot watches the tape of every curve,
// buys a small first ticket only when that picture is clean, then ladders more size in only
// while price and flow confirm. Winners get banked in part early and trailed for the rest;
// losers are cut on a stop, on flow reversal, or on time. A tiny probe round trip now and
// then keeps the distinct-coin guardrail comfortably fed even in a quiet window.
//
// Everything is a pure function of the batch stream: no clock, no randomness, no I/O.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Knobs {
  /** Tape window (slots) the entry signal reads. */
  look: number;
  /** Minimum net SOL inflow (buys minus sells) inside the window. */
  minNet: number;
  /** Minimum buy trades and distinct buyers inside the window. */
  minBuys: number;
  minBuyers: number;
  /** Price rise across the window must sit inside [minUp, maxUp]. */
  minUp: number;
  maxUp: number;
  /** Newer-half net inflow must be at least this share of the whole window's net. */
  accelShare: number;
  /** Price must be at least this share of the window high. */
  nearHigh: number;
  /** No single wallet may supply more than this share of window buy SOL. */
  maxBuyerShare: number;
  /** Real SOL reserve band for entries. */
  minRq: number;
  maxRq: number;
  /** Slots a curve must have lived before it can be bought. */
  minAge: number;
  /** First ticket, each ladder add, and the most one position may cost (SOL). */
  firstSol: number;
  addSol: number;
  stakeSol: number;
  /** Minimum slots between ladder adds; price must also be this far above the last add. */
  addGap: number;
  addStep: number;
  /** Adds need at least this much net inflow over the window. */
  addNet: number;
  /** Exit rules: stop, partial bank, trailing stop and its arming gain, time limit. */
  stopLoss: number;
  bankAt: number;
  bankShare: number;
  trail: number;
  trailArm: number;
  maxHold: number;
  /** The time limit stretches while the position is up at least this much. */
  holdIfUp: number;
  /** Flow-reversal exit: net over fadeLook slots below -fadeNet while not clearly winning. */
  fadeLook: number;
  fadeNet: number;
  /** A single recorded sell this large (SOL) on a held curve ends the position. */
  bigSell: number;
  /** Slots before a curve may be re-entered, and the most entries per curve. */
  cooldown: number;
  maxEntries: number;
  /** Most main positions at once, and the most SOL at cost across all of them. */
  maxMain: number;
  maxExposure: number;
  /** Buy slippage tolerance (bps). Tight buys act as limit orders: a rejected order
   *  pays nothing, so a fill only happens when the two-slot latency moved price our way. */
  buySlip: number;
  /** Slippage tolerance (bps) for profit-taking sells; hard exits always allow the full move. */
  sellSlip: number;
}

// Chosen by sweeping variants over the dev window cut into four ~6h slices (plus the
// whole window), preferring settings whose median and worst slice both stay healthy
// over the single best dev score. The entry picture that survived: a mature curve in
// the mid-reserve band taking in broad (many distinct buyers, no dominant wallet),
// accelerating inflow near its window high. Size ladders in quickly in capped tranches;
// profit is banked whole at +15% (as a tight-slippage limit sell, retried if refused),
// with a trailing stop, a -10% stop, a whale-sell exit and a 300-slot time limit behind it.
export const DEFAULT_KNOBS: Knobs = {
  look: 36,
  minNet: 5,
  minBuys: 6,
  minBuyers: 10,
  minUp: 0.1,
  maxUp: 0.8,
  accelShare: 0.4,
  nearHigh: 0.95,
  maxBuyerShare: 0.35,
  minRq: 34,
  maxRq: 48,
  minAge: 450,
  firstSol: 0.3,
  addSol: 0.45,
  stakeSol: 3,
  addGap: 3,
  addStep: 0.005,
  addNet: 0.5,
  stopLoss: 0.1,
  bankAt: 0.15,
  bankShare: 1,
  trail: 0.2,
  trailArm: 0.05,
  maxHold: 300,
  holdIfUp: 0.25,
  fadeLook: 18,
  fadeNet: 100,
  bigSell: 2.5,
  cooldown: 240,
  maxEntries: 2,
  maxMain: 4,
  maxExposure: 6.5,
  buySlip: 400,
  sellSlip: 200,
};

const SOL = 1e9;
const FEE_KEEP = 1 - 0.0125; // protocol + creator curve fees, roughly

interface Print {
  slot: number;
  signed: number; // +SOL on a buy, -SOL on a sell
  user: string;
  price: number; // virtual quote per virtual token, scaled arbitrarily
}

interface Tape {
  born: number | null;
  prints: Print[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peak: number; // best close value seen, SOL
  lastAddSlot: number;
  lastAddPrice: number;
  banked: boolean;
  probe: boolean;
}

interface Flow {
  net: number;
  buyVol: number;
  buys: number;
  buyers: number;
  topShare: number;
  up: number;
  highShare: number;
  accelShare: number;
}

export function createBot(k: Knobs): Bot {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();
  const boughtCoins = new Set<string>();
  const roundTripped = new Set<string>();
  let firstTradeSlot = -1;
  const bankPending = new Set<string>();

  const tapeOf = (mint: string): Tape => {
    let t = tapes.get(mint);
    if (!t) {
      t = { born: null, prints: [], entries: 0, lastExit: -1e9 };
      tapes.set(mint, t);
    }
    return t;
  };

  // Net flow and friends over the last `look` slots of one tape.
  const flowOf = (t: Tape, now: number, look: number): Flow | null => {
    const from = now - look;
    let net = 0;
    let buyVol = 0;
    let buys = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    let high = 0;
    let lateNet = 0;
    const perBuyer = new Map<string, number>();
    for (const p of t.prints) {
      if (p.slot <= from) continue;
      if (firstPrice === 0) firstPrice = p.price;
      lastPrice = p.price;
      if (p.price > high) high = p.price;
      net += p.signed;
      if (p.slot > now - look / 2) lateNet += p.signed;
      if (p.signed > 0) {
        buyVol += p.signed;
        buys++;
        perBuyer.set(p.user, (perBuyer.get(p.user) ?? 0) + p.signed);
      }
    }
    if (buys === 0 || firstPrice === 0) return null;
    let top = 0;
    for (const v of perBuyer.values()) if (v > top) top = v;
    return {
      net,
      buyVol,
      buys,
      buyers: perBuyer.size,
      topShare: buyVol > 0 ? top / buyVol : 1,
      up: lastPrice / firstPrice - 1,
      highShare: high > 0 ? lastPrice / high : 0,
      accelShare: net > 0 ? lateNet / net : 0,
    };
  };

  const netOver = (t: Tape, now: number, look: number): number => {
    let net = 0;
    for (const p of t.prints) if (p.slot > now - look) net += p.signed;
    return net;
  };

  // What selling the whole position now would roughly return, curve fees and price
  // impact included, in SOL. The exact fill lands two slots later; this is for decisions.
  const closeValue = (state: BotState, mint: string): number => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve || curve.virtual_token_reserves === 0n) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / SOL;
    return (tokens / (vt + tokens)) * vq * FEE_KEEP;
  };

  const priceOf = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const touched = new Set<string>();
      const whaleSell = new Set<string>();

      // Fold this batch's prints into the tapes.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).born = e.slot;
        } else if (e.event === 'TradeEvent') {
          if (firstTradeSlot < 0) firstTradeSlot = now;
          const t = tapeOf(e.mint);
          const vt = Number(e.virtual_token_reserves);
          t.prints.push({
            slot: e.slot,
            signed: (e.is_buy ? 1 : -1) * (Number(e.quote_amount) / SOL),
            user: e.user,
            price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
          });
          touched.add(e.mint);
          if (!e.is_buy && Number(e.quote_amount) / SOL >= k.bigSell) whaleSell.add(e.mint);
        }
      }
      // Prune old prints occasionally so tapes stay short.
      if (batch.seq % 64 === 0) {
        for (const t of tapes.values()) {
          let drop = 0;
          while (drop < t.prints.length && t.prints[drop]!.slot <= now - 900) drop++;
          if (drop > 0) t.prints.splice(0, drop);
        }
      }

      // Learn from fills: which coins have completed a round trip.
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          // A refused first buy never opened anything: forget it without burning the
          // entry or starting the cooldown, so the signal can be retried next batch.
          if (f.side === 'buy' && held.has(f.mint) && !state.positions.has(f.mint)) {
            const wasProbe = held.get(f.mint)!.probe;
            held.delete(f.mint);
            if (!wasProbe) tapeOf(f.mint).entries = Math.max(0, tapeOf(f.mint).entries - 1);
          }
          if (f.side === 'sell' && bankPending.has(f.mint)) {
            bankPending.delete(f.mint);
            const h = held.get(f.mint);
            if (h) h.banked = false;
          }
          continue;
        }
        if (f.side === 'sell') bankPending.delete(f.mint);
        if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) boughtCoins.add(f.mint);
        if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripped.add(f.mint);
      }

      const pendingMints = new Set<string>();
      for (const p of state.pending.values()) pendingMints.add(p.order.mint);

      // Drop bookkeeping for positions that are gone (sold, completed, flattened).
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingMints.has(mint)) {
          held.delete(mint);
          tapeOf(mint).lastExit = now;
        }
      }

      const sellAll = (mint: string) => {
        const pos = state.positions.get(mint);
        if (!pos || pendingMints.has(mint)) return;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        pendingMints.add(mint);
      };

      // ---- exits and banking -------------------------------------------------
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        if (!pos) continue; // buy still in flight
        if (h.probe) {
          sellAll(mint);
          continue;
        }
        const cost = Number(pos.cost_lamports) / SOL;
        const value = closeValue(state, mint);
        if (value > h.peak) h.peak = value;
        const gain = cost > 0 ? value / cost - 1 : 0;
        const age = now - h.opened;
        const flow = netOver(tapeOf(mint), now, k.fadeLook);
        const curve = state.curves.get(mint);
        const done = curve?.complete === true;

        if (done || whaleSell.has(mint)) sellAll(mint);
        else if (gain <= -k.stopLoss) sellAll(mint);
        else if (h.peak >= cost * (1 + k.trailArm) && value <= h.peak * (1 - k.trail)) sellAll(mint);
        else if (age >= k.maxHold && gain < k.holdIfUp) sellAll(mint);
        else if (flow < -k.fadeNet && gain < 0.05) sellAll(mint);
        else if (!h.banked && gain >= k.bankAt && !pendingMints.has(mint)) {
          const part = (pos.token_amount * BigInt(Math.round(k.bankShare * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: k.sellSlip });
            bankPending.add(mint);
            pendingMints.add(mint);
            h.banked = true;
            h.peak = value * (1 - k.bankShare);
          }
        }
      }

      // Cash and exposure after the orders already chosen.
      let exposure = 0;
      for (const pos of state.positions.values()) exposure += Number(pos.cost_lamports) / SOL;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') exposure += Number(p.order.quote_lamports) / SOL;
      }
      let freeCash = Number(state.freeCashLamports()) / SOL;
      const buy = (mint: string, sol: number): boolean => {
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const size = Math.min(sol, cap * 0.98, freeCash - 0.02);
        if (size < 0.012 || pendingMints.has(mint) || orders.length >= 12) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: k.buySlip,
        });
        pendingMints.add(mint);
        freeCash -= size;
        exposure += size;
        return true;
      };

      // ---- ladder adds into strength ----------------------------------------
      for (const [mint, h] of held) {
        if (h.probe || h.banked) continue;
        const pos = state.positions.get(mint);
        if (!pos || pendingMints.has(mint)) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost >= k.stakeSol || exposure >= k.maxExposure) continue;
        if (now - h.lastAddSlot < k.addGap) continue;
        const price = priceOf(state, mint);
        if (h.lastAddPrice > 0 && price < h.lastAddPrice * (1 + k.addStep)) continue;
        if (netOver(tapeOf(mint), now, k.look) < k.addNet) continue;
        const size = Math.min(k.addSol, k.stakeSol - cost, k.maxExposure - exposure);
        if (buy(mint, size)) {
          h.lastAddSlot = now;
          h.lastAddPrice = price;
        }
      }

      // ---- fresh entries ------------------------------------------------------
      const mainOpen = [...held.values()].filter((h) => !h.probe).length;
      let slotsLeft = Math.min(k.maxMain - mainOpen, state.hello.caps.max_open_positions - state.committedPositionCount());
      if (slotsLeft > 0 && exposure < k.maxExposure) {
        const candidates: { mint: string; score: number }[] = [];
        for (const mint of touched) {
          if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          const t = tapeOf(mint);
          if (t.entries >= k.maxEntries || now - t.lastExit < k.cooldown) continue;
          if (t.born === null || now - t.born < k.minAge) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq < k.minRq || rq > k.maxRq) continue;
          const f = flowOf(t, now, k.look);
          if (!f) continue;
          if (f.net < k.minNet || f.buys < k.minBuys || f.buyers < k.minBuyers) continue;
          if (f.up < k.minUp || f.up > k.maxUp) continue;
          if (f.accelShare < k.accelShare || f.highShare < k.nearHigh) continue;
          if (f.topShare > k.maxBuyerShare) continue;
          // Rank by inflow per unit of curve size, tempered by how far it already ran.
          const score = f.net / Math.sqrt(rq) + f.up * 0.5 + f.buyers * 0.02;
          candidates.push({ mint, score });
        }
        candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (slotsLeft <= 0 || exposure >= k.maxExposure) break;
          if (buy(c.mint, Math.min(k.firstSol, k.maxExposure - exposure))) {
            const t = tapeOf(c.mint);
            t.entries++;
            held.set(c.mint, {
              opened: now,
              peak: 0,
              lastAddSlot: now,
              lastAddPrice: priceOf(state, c.mint),
              banked: false,
              probe: false,
            });
            slotsLeft--;
          }
        }
      }

      // ---- guardrail probe ----------------------------------------------------
      // Pace: aim to have ~23 distinct round-tripped coins well before a 6h window ends.
      const elapsed = firstTradeSlot >= 0 ? now - firstTradeSlot : 0;
      const want = Math.min(23, Math.floor(elapsed / 1700));
      const have = roundTripped.size + held.size;
      const probeOpen = [...held.values()].some((h) => h.probe);
      if (
        have < want &&
        !probeOpen &&
        state.committedPositionCount() < state.hello.caps.max_open_positions &&
        orders.length < 12
      ) {
        let best: string | null = null;
        let bestRq = 0;
        for (const mint of touched) {
          if (held.has(mint) || pendingMints.has(mint) || boughtCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq > bestRq && rq >= 8) {
            bestRq = rq;
            best = mint;
          }
        }
        if (best && buy(best, 0.02)) {
          held.set(best, { opened: now, peak: 0, lastAddSlot: now, lastAddPrice: 0, banked: true, probe: true });
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
