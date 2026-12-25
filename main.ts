// Supermomentum Pyramid — a deterministic pump.fun paper-trading bot.
//
// What the dev window taught, in order:
//  1. Ordinary momentum is a trap. Buying coins up 5-15% over a minute, in
//     any size, loses to the 1.25%-per-side curve fee plus the two-slot
//     latency: the median such trade is stopped out. Dip-buying, whale
//     following and launch sniping all measured negative after fees too.
//  2. The one pocket with positive expectancy is extreme momentum: a coin
//     already up at least ~50% over 150 slots and still up 30-150% over the
//     last 45. Those are not "overbought" here; they are the coins in the
//     middle of a genuine vertical run, and the run tends to continue.
//  3. The per-batch buy cap (1% of real reserve) means a position worth
//     having can only be built by buying again and again while the run
//     lasts. So the bot pyramids: a first buy when the signal fires, then
//     another cap-sized buy every slot the signal still holds and the
//     position is not underwater. Winners therefore end up large and
//     losers stay at probe size — concentration is earned, not chosen.
//  4. Exits are asymmetric on purpose: a hard stop at -12% of cost, a
//     trailing stop 18% below the peak mark once the trade is up 10%, a
//     time stop for dead money, and no take-profit at all. Capping the
//     winners was the single most expensive mistake in testing; the whole
//     edge lives in a few trades that run several hundred percent.
//
// Each coin is entered at most once: re-entering a coin after an exit
// measured strictly worse than spending the slot on a fresh signal.
// Everything is a pure function of the event stream — no clock, no
// randomness, no network — so two runs emit byte-identical replies.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- entry signal: extreme momentum, still running ----------------------
const MIN_RESERVE = 3 * SOL; // cap >= 0.03 SOL: size worth the fees
const MAX_RESERVE = 85 * SOL; // do not chase the last stretch to completion
const MIN_TRADES = 20;
const MOM_45_MIN = 0.3; // +30% over the last 45 slots
const MOM_45_MAX = 1.5; // beyond +150% in 45 slots it is a blow-off
const MOM_150_MIN = 0.5; // and at least +50% over 150 slots: a real run

// ---- pyramiding ----------------------------------------------------------
const MAX_POSITION_FRACTION = 0.9; // of equity in one coin, mark value
const CASH_FLOOR_FRACTION = 0.02;
const MIN_BUY = 0.02 * SOL;

// ---- exits ----------------------------------------------------------------
const HARD_STOP = 0.12; // sell all at -12% of cost (mark value)
const TRAIL_STOP = 0.18; // sell all 18% below peak mark...
const TRAIL_ARM = 0.1; // ...once the trade has been up at least 10%
const TIME_STOP_SLOTS = 900; // no new peak for ~6 minutes: dead money
const DRAWDOWN_BRAKE = 0.38; // below this drawdown, no fresh entries

interface Coin {
  sampleSlots: number[];
  samplePrices: number[];
  entered: boolean; // a buy has been sent for this coin at some point
  exited: boolean; // the position has been closed; never re-enter
  pendingSell: boolean;
  lastBuySlot: number;
  peakMark: number;
  peakSlot: number;
  // own net flow into the curve, tracked from fills, so marks meet the
  // recorded reserves shifted by our own impact like the harness does
  offsetQuote: number; // net quote our buys put in minus sells took out
  offsetTokens: number; // net tokens our buys took out minus sells put back
}

const coins = new Map<string, Coin>();
let peakEquity = 0;

function coin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      sampleSlots: [],
      samplePrices: [],
      entered: false,
      exited: false,
      pendingSell: false,
      lastBuySlot: -1_000_000,
      peakMark: 0,
      peakSlot: slot,
      offsetQuote: 0,
      offsetTokens: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Price `back` slots before `slot` from sparse samples; null if unknown. */
function priceAgo(c: Coin, slot: number, back: number): number | null {
  const target = slot - back;
  let lo = 0;
  let hi = c.sampleSlots.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (c.sampleSlots[mid] <= target) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return null;
  if (target - c.sampleSlots[best] > Math.max(back, 15)) return null;
  return c.samplePrices[best];
}

/** What selling `tokens` into reserves (vq, vt) returns, fees included. */
function sellValue(vq: number, vt: number, tokens: number): number {
  if (tokens <= 0 || vt <= 0 || vq <= 0) return 0;
  const gross = vq - (vq * vt) / (vt + tokens);
  return gross * 0.9875;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const touched = new Set<string>();

    // Track our own fills so marks can shift reserves by our impact.
    for (const f of batch.fills) {
      const c = coin(f.mint, slot);
      if (f.status !== 'filled') {
        if (f.side === 'sell') c.pendingSell = false;
        continue;
      }
      const quote = Number(f.quote_lamports);
      const fee = Number(f.fee_lamports);
      const tokens = Number(f.token_amount);
      if (f.side === 'buy') {
        c.offsetQuote += quote - fee;
        c.offsetTokens += tokens;
      } else {
        c.offsetQuote -= quote + fee;
        c.offsetTokens -= tokens;
        c.pendingSell = false;
        if (!state.positions.has(f.mint)) {
          c.exited = true;
          c.peakMark = 0;
          c.offsetQuote = 0;
          c.offsetTokens = 0;
        }
      }
    }

    // Fold this batch's trades into sparse price samples.
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const c = coin(e.mint, e.slot);
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      if (vt <= 0) continue;
      const price = vq / vt;
      const n = c.sampleSlots.length;
      if (n === 0 || e.slot - c.sampleSlots[n - 1] >= 3) {
        c.sampleSlots.push(e.slot);
        c.samplePrices.push(price);
      } else {
        c.samplePrices[n - 1] = price;
      }
      touched.add(e.mint);
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports());

    // Equity and per-position marks, reserves shifted by our own impact.
    let equity = Number(state.cash);
    const marks = new Map<string, number>();
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const c = coin(mint, slot);
      const mark = curve
        ? sellValue(
            Number(curve.virtual_quote_reserves) + c.offsetQuote,
            Number(curve.virtual_token_reserves) - c.offsetTokens,
            Number(pos.token_amount),
          )
        : 0;
      marks.set(mint, mark);
      equity += mark;
    }
    if (equity <= 0) equity = Number(state.hello.capital.lamports);
    if (equity > peakEquity) peakEquity = equity;
    // Guardrail insurance: in a deep drawdown, stop opening fresh coins
    // (adds to a running winner still go through). The ranking punishes a
    // drawdown past 50% far more than it rewards one more probe.
    const braked = peakEquity > 0 && equity < peakEquity * (1 - DRAWDOWN_BRAKE);

    // ---- exits ------------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const c = coin(mint, slot);
      if (c.pendingSell) continue;
      const mark = marks.get(mint) ?? 0;
      if (mark > c.peakMark) {
        c.peakMark = mark;
        c.peakSlot = slot;
      }
      const cost = Number(pos.cost_lamports);
      const ret = cost > 0 ? mark / cost - 1 : 0;
      const hardHit = ret <= -HARD_STOP;
      const trailHit =
        c.peakMark > 0 && mark < c.peakMark * (1 - TRAIL_STOP) && ret > TRAIL_ARM;
      const timeHit = slot - c.peakSlot > TIME_STOP_SLOTS && ret < 0.05;
      if (hardHit || trailHit || timeHit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 10_000,
        });
        c.pendingSell = true;
      }
    }

    // ---- entries and pyramid adds ------------------------------------------
    let free = Number(state.freeCashLamports());
    let committed = state.committedPositionCount();
    const candidates: { mint: string; mom45: number }[] = [];
    for (const mint of touched) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const reserve = Number(curve.real_quote_reserves);
      if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) continue;
      if (curve.trades < MIN_TRADES) continue;
      const c = coins.get(mint)!;
      if (c.pendingSell) continue;
      if (slot - c.lastBuySlot < 1) continue;
      const pos = state.positions.get(mint);
      if (c.exited) continue; // once per coin, ever
      if (braked && !c.entered) continue;
      // An entered coin with no position yet is a probe still in flight:
      // keep pyramiding on schedule instead of waiting for the fill report,
      // which can lag the two-slot latency by many batches.
      if (pos !== undefined) {
        // Pyramid only into strength: never average down.
        const mark = marks.get(mint) ?? 0;
        if (mark < Number(pos.cost_lamports)) continue;
      }
      const vt = Number(curve.virtual_token_reserves);
      if (vt <= 0) continue;
      const price = Number(curve.virtual_quote_reserves) / vt;
      const p45 = priceAgo(c, slot, 45);
      const p150 = priceAgo(c, slot, 150);
      if (p45 === null || p150 === null || p45 <= 0 || p150 <= 0) continue;
      const mom45 = price / p45 - 1;
      const mom150 = price / p150 - 1;
      if (mom45 < MOM_45_MIN || mom45 > MOM_45_MAX) continue;
      if (mom150 < MOM_150_MIN) continue;
      candidates.push({ mint, mom45 });
    }
    candidates.sort((a, b) => b.mom45 - a.mom45 || (a.mint < b.mint ? -1 : 1));

    for (const { mint } of candidates) {
      if (orders.length >= maxOrders) break;
      const c = coins.get(mint)!;
      const held = state.positions.has(mint);
      const pendingBuy = [...state.pending.values()].some(
        (p) => p.order.side === 'buy' && p.order.mint === mint,
      );
      if (!held && !pendingBuy && committed >= state.hello.caps.max_open_positions) continue;
      const cap = Number(state.maxBuyLamports(mint));
      const mark = marks.get(mint) ?? 0;
      const amount = Math.min(
        cap,
        equity * MAX_POSITION_FRACTION,
        equity * MAX_POSITION_FRACTION - mark,
        free - equity * CASH_FLOOR_FRACTION,
      );
      if (amount < MIN_BUY) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount)),
        max_slippage_bps: 10_000,
      });
      free -= amount + tx;
      c.lastBuySlot = slot;
      if (!held && !pendingBuy) committed += 1;
      if (!c.entered) {
        c.entered = true;
        c.peakMark = 0;
        c.peakSlot = slot;
      }
    }

    return orders;
  },
});
