// "Late curve, strong flow" — a completion-track bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2), written for the 6h paper sprint.
//
// Idea, revised after backtesting a first momentum version on the kit's dev window (it lost in
// three of four 6h quarters: chasing early momentum buys the top of curves that mostly die).
// The 1%-of-real-reserve order cap means size is only available on curves that already hold
// real SOL, and the dev data says the only reliably positive region is late curves: a curve
// holding >= 40 SOL of real reserve with strong, non-fading net inflow over the last ~200
// slots, several distinct buyers, and a creator who has never sold is on the completion track
// (curves complete near 85 SOL). This bot buys those, pyramids in small adds while price and
// flow hold up, and exits mechanically: creator sell, a wide stop-loss, or a ~350-slot time
// stop (completion closes the position itself). Early/launch momentum, tight stops, trailing
// stops and flow-reversal exits all tested worse and are left off in the defaults.
//
// Guardrail: the run needs a >= 0.01 SOL round trip on each of >= 20 coins. The bot counts its
// own completed round trips and, if it falls behind a pace that reaches the coin target well before a
// 6h window ends, tops up with tiny probe round trips on the most liquid, calmest curves it can
// see (buy ~0.012 SOL, sell as soon as the buy lands). Probes cost roughly the round-trip fees
// and keep one of the five position slots free by capping main positions at four.
//
// Deterministic: no clock, no randomness, no I/O. Every decision is a pure function of the
// batch stream (slot numbers and block times carried by the events themselves).

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Slots since CreateEvent before a first entry is allowed (~0.4s per slot). */
  minAgeSlots: number;
  /** Real SOL reserve window for a first entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Rolling flow window (slots) the entry signal reads. */
  windowSlots: number;
  /** Net SOL inflow over the window, and the newer half must not be fading vs the older. */
  minNetSol: number;
  /** Distinct buyers and buy trades inside the window. */
  minBuyers: number;
  minBuys: number;
  /** Buys must be at least this share of window trade count. */
  minBuyShare: number;
  /** Price change over the window: enough to show momentum, not so much it is already gone. */
  minPriceUp: number;
  maxPriceUp: number;
  /** Price must sit at least this share of the window high. */
  nearHigh: number;
  /** Largest single buyer share of window buy SOL (one wallet pumping alone is a rug setup). */
  maxBuyerShare: number;
  /** Any creator sell before entry disqualifies the coin. */
  skipCreatorSold: boolean;
  /** First tranche, each add, and the per-coin total cap (SOL; the 1% reserve cap applies too). */
  firstSol: number;
  addSol: number;
  maxCoinSol: number;
  /** Adds need this many slots between buys and non-negative recent flow. */
  addGapSlots: number;
  /** Most main positions at once (one slot stays free for guardrail probes). */
  maxMain: number;
  /** Most SOL at cost across main positions at once. */
  maxExposureSol: number;
  /** Buy slippage tolerance (bps); sells go out wide so exits always land. */
  buySlipBps: number;
  /** Exits: stop-loss vs cost, trailing stop from peak value once armed, time stop. */
  stopLoss: number;
  trailArm: number;
  trail: number;
  maxHoldSlots: number;
  /** Exit when net flow over this shorter window drops below -exitFlowSol. */
  exitWindowSlots: number;
  exitFlowSol: number;
  /** Exit at once if the creator sells while held. */
  exitOnCreatorSell: boolean;
  /** Slots before the same coin may be entered again, and entries per coin cap. */
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  /** Drawdown brake: below this equity (SOL) no new main entries; below the hard floor, flatten. */
  brakeEquitySol: number;
  flattenEquitySol: number;
  /** Guardrail pacing: aim for this many round-trip coins, paced over this many seconds. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 0, // the reserve floor below is the maturity test
  minRqSol: 40,
  maxRqSol: 65,
  windowSlots: 200,
  minNetSol: 12,
  minBuyers: 8,
  minBuys: 4,
  minBuyShare: 0, // off: dip entries inside a strong-flow curve tested best
  minPriceUp: -1, // off, same reason
  maxPriceUp: 99, // off
  nearHigh: 0, // off
  maxBuyerShare: 1, // off
  skipCreatorSold: true, // the single strongest filter in backtests
  firstSol: 0.4, // usually the 1%-of-reserve cap at entry
  addSol: 0.25,
  maxCoinSol: 0.85,
  addGapSlots: 20,
  maxMain: 4,
  maxExposureSol: 4,
  buySlipBps: 1200,
  stopLoss: 0.55, // wide: tight stops tested worse, winners need room
  trailArm: 9, // trailing stop off
  trail: 0.9,
  maxHoldSlots: 350,
  exitWindowSlots: 20,
  exitFlowSol: 999, // flow-reversal exit off
  exitOnCreatorSell: true,
  cooldownSlots: 400,
  maxEntriesPerCoin: 1,
  brakeEquitySol: 8.4,
  flattenEquitySol: 7.0,
  targetCoins: 22, // guardrail is 20; two spare for failed/rejected probes
  paceSecs: 16_200, // 4.5h: reach the coin target with time to spare in a 6h window
  probeSol: 0.0105, // just over the 0.01 SOL round-trip minimum
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 + 30 bps fallback; close enough for exit valuation
const MIN_ROUND_TRIP_SOL = 0.01;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  creator: string | null;
  createdSlot: number | null;
  ticks: Tick[];
  creatorSold: boolean;
  entries: number;
  lastExitSlot: number;
  /** A buy of >= MIN_ROUND_TRIP_SOL filled and the position has not closed since. */
  roundTripOpen: boolean;
}

interface Held {
  openedSlot: number;
  investedSol: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakValueSol: number;
  lastValueSol: number;
  filled: boolean;
  exiting: boolean;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const roundTripCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(p.windowSlots, p.exitWindowSlots) + 10;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { creator: null, createdSlot: null, ticks: [], creatorSold: false, entries: 0, lastExitSlot: -1e12, roundTripOpen: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net recorded SOL flow over the last `w` slots. */
  const netFlow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i]!;
      if (t.slot <= now - w) break;
      net += t.buy ? t.sol : -t.sol;
    }
    return net;
  };

  /** The entry signal: a proven crowd, still arriving, price not yet exhausted. */
  const entryOk = (c: Coin, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (c.createdSlot === null || now - c.createdSlot < p.minAgeSlots) return false;
    if (p.skipCreatorSold && c.creatorSold) return false;
    const from = now - p.windowSlots;
    const mid = now - p.windowSlots / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let sells = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byBuyer = new Map<string, number>();
    for (const t of c.ticks) {
      if (t.slot <= from) {
        startPrice = t.price;
        continue;
      }
      if (startPrice < 0) startPrice = t.price;
      const signed = t.buy ? t.sol : -t.sol;
      if (t.slot <= mid) netOld += signed;
      else netNew += signed;
      if (t.buy) {
        buySol += t.sol;
        buys++;
        byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
        sells++;
      }
      if (t.price > high) high = t.price;
      last = t.price;
    }
    if (buys < p.minBuys || byBuyer.size < p.minBuyers) return false;
    if (buys / Math.max(1, buys + sells) < p.minBuyShare) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (netNew <= 0 || netNew < 0.6 * netOld) return false; // flow must not be fading
    if (startPrice <= 0 || high <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byBuyer.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const creatorSoldNow = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
        const c = coinOf(f.mint);
        if (f.side === 'buy' && Number(f.quote_lamports) / LAMPORTS >= MIN_ROUND_TRIP_SOL) {
          c.roundTripOpen = true;
        }
        if (f.side === 'sell' && c.roundTripOpen && !state.positions.has(f.mint)) {
          roundTripCoins.add(f.mint);
          c.roundTripOpen = false;
        }
      }
      // Harness closes (curve completed / flatten) also finish a round trip.
      for (const f of batch.fills) {
        if (f.status !== 'filled' || !f.client_id.startsWith('_')) continue;
        const c = coins.get(f.mint);
        if (c?.roundTripOpen && !state.positions.has(f.mint)) {
          roundTripCoins.add(f.mint);
          c.roundTripOpen = false;
        }
      }

      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.creator = e.creator;
          c.createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          c.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          traded.add(e.mint);
          if (!e.is_buy && c.creator !== null && e.user === c.creator) {
            c.creatorSold = true;
            creatorSoldNow.add(e.mint);
          }
        }
      }
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.ticks.length && c.ticks[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) c.ticks.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingMints = new Set<Pubkey>();
      const sellPending = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingMints.add(po.order.mint);
        if (po.order.side === 'sell') sellPending.add(po.order.mint);
      }
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const orderCap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      // Value every held position at its close-out estimate; track equity for the brake.
      let equitySol = Number(state.cash) / LAMPORTS;
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        h.lastValueSol = Math.max(0, ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - txSol);
        if (h.lastValueSol > h.peakValueSol) h.peakValueSol = h.lastValueSol;
        equitySol += h.lastValueSol;
      }
      const flattenAll = equitySol < p.flattenEquitySol;

      // 1) Exits first: probes sell as soon as they land; main positions on their rules.
      for (const [mint, h] of [...held]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingMints.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExitSlot = now;
            else if (!h.probe) c.entries = Math.max(0, c.entries - 1);
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete || sellPending.has(mint)) continue;
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        let exit = h.exiting || h.probe || flattenAll;
        if (!exit && h.lastValueSol < costSol * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValueSol >= costSol * (1 + p.trailArm) && h.lastValueSol < h.peakValueSol * (1 - p.trail)) exit = true;
        if (!exit && now - h.openedSlot > p.maxHoldSlots) exit = true;
        if (!exit && netFlow(coinOf(mint), now, p.exitWindowSlots) < -p.exitFlowSol) exit = true;
        if (!exit && p.exitOnCreatorSell && creatorSoldNow.has(mint)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // 2) Entries and pyramid adds.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainCount = 0;
      let exposureSol = 0;
      for (const h of held.values()) {
        if (!h.probe) {
          mainCount++;
          exposureSol += h.investedSol;
        }
      }
      const brakeOn = equitySol < p.brakeEquitySol || flattenAll;

      if (!brakeOn) {
        for (const mint of traded) {
          if (orders.length >= orderCap) break;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
          const c = coins.get(mint)!;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
          const h = held.get(mint);
          let want: number;
          if (h === undefined) {
            if (slotsLeft <= 1 || mainCount >= p.maxMain) continue; // keep a probe slot
            if (c.entries >= p.maxEntriesPerCoin || now - c.lastExitSlot < p.cooldownSlots) continue;
            if (!entryOk(c, now, rqSol)) continue;
            want = p.firstSol;
          } else {
            if (h.probe || h.exiting || !h.filled) continue;
            if (h.investedSol >= p.maxCoinSol - 0.01) continue;
            if (now - h.lastBuySlot < p.addGapSlots) continue;
            if (price < h.lastBuyPrice) continue; // only add into strength
            if (netFlow(c, now, p.exitWindowSlots) < 0) continue;
            if (rqSol > p.maxRqSol + 20) continue;
            want = Math.min(p.addSol, p.maxCoinSol - h.investedSol);
          }
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amount = Math.min(capSol, want, p.maxExposureSol - exposureSol, freeSol - txSol);
          if (amount < MIN_ROUND_TRIP_SOL) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.buySlipBps,
          });
          freeSol -= amount + txSol;
          exposureSol += amount;
          if (h === undefined) {
            held.set(mint, {
              openedSlot: now,
              investedSol: amount,
              lastBuySlot: now,
              lastBuyPrice: price,
              peakValueSol: 0,
              lastValueSol: 0,
              filled: false,
              exiting: false,
              probe: false,
            });
            c.entries++;
            slotsLeft--;
            mainCount++;
          } else {
            h.investedSol += amount;
            h.lastBuySlot = now;
            h.lastBuyPrice = price;
          }
        }
      }

      // 3) Guardrail probes: if completed round trips lag the pace, buy a tiny slice of the
      // most liquid calm curve that is not already counted, and sell it next chance.
      const elapsed = firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0;
      const pace = Math.min(1, elapsed / p.paceSecs);
      const dueCoins = Math.ceil(p.targetCoins * pace);
      const inFlightCoins = new Set<Pubkey>(roundTripCoins);
      for (const [mint, h] of held) if (h.probe || coinOf(mint).roundTripOpen) inFlightCoins.add(mint);
      if (!flattenAll && inFlightCoins.size < dueCoins && slotsLeft > 0 && orders.length < orderCap) {
        let best: Pubkey | null = null;
        let bestScore = -1;
        for (const mint of traded) {
          if (inFlightCoins.has(mint) || held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (rqSol < 3 || rqSol > 84) continue; // cap must clear the probe; avoid completing curves
          const c = coins.get(mint)!;
          if (c.ticks.length < 5) continue;
          const first = c.ticks[0]!.price;
          const last = c.ticks[c.ticks.length - 1]!.price;
          const drift = first > 0 ? Math.abs(last / first - 1) : 1;
          if (drift > 0.35) continue; // calm only: the probe should cost fees, not price moves
          const score = rqSol / (1 + drift * 10);
          if (score > bestScore) {
            bestScore = score;
            best = mint;
          }
        }
        if (best !== null && freeSol >= p.probeSol + 2 * txSol) {
          const capSol = Number(state.maxBuyLamports(best)) / LAMPORTS;
          const amount = Math.min(p.probeSol, capSol);
          if (amount >= MIN_ROUND_TRIP_SOL) {
            orders.push({
              side: 'buy',
              mint: best,
              quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
              max_slippage_bps: 3000,
            });
            held.set(best, {
              openedSlot: now,
              investedSol: amount,
              lastBuySlot: now,
              lastBuyPrice: 0,
              peakValueSol: 0,
              lastValueSol: 0,
              filled: false,
              exiting: false,
              probe: true,
            });
          }
        }
      }

      return orders;
    },
  };
}
