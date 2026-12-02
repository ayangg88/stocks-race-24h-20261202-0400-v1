// Stocks 24h race bot v1 — slow trend + morning-dip mean reversion + pullback scalps.
//
// The dev day is a flat, choppy session (NVDA +0.15%, QQQ +0.51%, SPY +0.22%,
// TSLA +1.33% net) shaped like a dip-then-rally-then-giveback: a 6-hour drift
// down, a rally to +3.4% on NVDA, then a slow fade. Fast trend systems whipsaw
// on a day like that and the 30 bps round-trip cost eats them, so this bot is
// built the other way round:
//
//   - A SLOW trend leg, EMA(150) over EMA(300), one quarter of equity per
//     asset, exited by an armed trailing stop (+400 bps arm, 80 bps trail),
//     by the cross back down, or by a 200 bps hard stop. Slow enough to sit
//     out the chop and still ride the day's one real move.
//   - A mean-reversion leg that buys the morning dip: when a close sits 100
//     bps under its EMA(200) it takes a $300 lot (a second lot at 150 bps
//     under), and sells at +200 bps, at -150 bps, or after 480 bars. That
//     leg is what makes the money on a flat day.
//   - A pullback sleeve that scalps shallow dips under EMA(6) in $50 lots
//     (25 bps under, +5 bps per open lot, at most 2), taking +100 bps or
//     stopping at -80 bps, only while the medium-term spread is not deeply
//     negative. It also keeps the trade count comfortably above the race
//     window's 20-trade bar on a quiet day.
//
// Everything is deterministic: fixed parameters, float64 averages seeded on
// the first close, integer arithmetic for every price threshold, no clock,
// no randomness, no network. Quantities are tracked from fills only, and a
// lot leaves the books only when its sell fill lands.

import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type Fill, type SellInput } from './vendor/makefun-bars.ts';

const UNIVERSE = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const TOTAL_BARS = 1440;
const TAIL_GUARD_BARS = 120;
const FALLBACK_BAR = 1319;
const MAX_SLIPPAGE_BPS = 150;
const BPS = 10000n;

// Slow trend leg: a quarter of equity per asset on the level-up.
const TREND_FAST = 150;
const TREND_SLOW = 300;
const TREND_ALLOC_BPS = 2500;
const TREND_WEIGHT_CAP_BPS = 5000;
const ARM_BPS = 400;
const TRAIL_BPS = 80; // bps under the running peak once armed
const HARD_STOP_BPS = 200;
const MAX_REENTRIES = 1;

// Pullback sleeve: shallow dips under the fast average.
const DIP_SPAN = 6;
const DIP_TRIGGER_BPS = 25;
const DIP_STEP_BPS = 5;
const DIP_MAX_LOTS = 2;
const DIP_LOT_USDC = 50n * 1_000_000n;
const DIP_TAKE_BPS = 100;
const DIP_STOP_BPS = 80;
const DIP_HOLD_BARS = 120;
const GATE_FAST = 24;
const GATE_SLOW = 96;
const GATE_MIN_BPS = -200;
const DIP_WEIGHT_CAP_BPS = 4500;

// Mean-reversion leg: the morning dip against the slow average.
const MR_SPAN = 200;
const MR_TRIGGER_BPS = 100;
const MR_STEP_BPS = 50;
const MR_MAX_LOTS = 2;
const MR_LOT_USDC = 300n * 1_000_000n;
const MR_TAKE_BPS = 200;
const MR_STOP_BPS = 150;
const MR_HOLD_BARS = 480;
const MR_WEIGHT_CAP_BPS = 5000;

const FALLBACK_USDC = 50n * 1_000_000n;

// --- float64 averages, seeded on the first close ---------------------------

interface Average {
  span: number;
  alpha: number;
  value: number | null;
}

function makeAverage(span: number): Average {
  return { span, alpha: 2 / (span + 1), value: null };
}

function feedAverage(avg: Average, close: number): void {
  if (avg.value === null) {
    avg.value = close;
    return;
  }
  avg.value = avg.alpha * close + (1 - avg.alpha) * avg.value;
}

// --- price thresholds in integer raw units ----------------------------------

function aboveBy(ref: bigint, bps: number): bigint {
  return (ref * (BPS + BigInt(bps))) / BPS;
}

function belowBy(ref: bigint, bps: number): bigint {
  return (ref * (BPS - BigInt(bps))) / BPS;
}

function underFloat(ref: number, bps: number): bigint {
  return BigInt(Math.floor((ref * (10000 - bps)) / 10000));
}

// --- per-symbol books --------------------------------------------------------

interface Lot {
  id: string;
  qty: bigint | null;
  ref: bigint;
  bar: number;
  selling: boolean;
}

interface SymbolBook {
  fast: Average;
  slow: Average;
  dip: Average;
  gateFast: Average;
  gateSlow: Average;
  mr: Average;
  prevGap: number | null;
  trendQty: bigint;
  trendRef: bigint;
  trendPeak: bigint;
  trendArmed: boolean;
  lastPeak: bigint;
  reentries: number;
  trendSelling: boolean;
  dipLots: Lot[];
  mrLots: Lot[];
}

const books = new Map<string, SymbolBook>();

function bookFor(symbol: string): SymbolBook {
  let b = books.get(symbol);
  if (b === undefined) {
    b = {
      fast: makeAverage(TREND_FAST),
      slow: makeAverage(TREND_SLOW),
      dip: makeAverage(DIP_SPAN),
      gateFast: makeAverage(GATE_FAST),
      gateSlow: makeAverage(GATE_SLOW),
      mr: makeAverage(MR_SPAN),
      prevGap: null,
      trendQty: 0n,
      trendRef: 0n,
      trendPeak: 0n,
      trendArmed: false,
      lastPeak: 0n,
      reentries: 0,
      trendSelling: false,
      dipLots: [],
      mrLots: [],
    };
    books.set(symbol, b);
  }
  return b;
}

// --- order ids and fill bookkeeping -----------------------------------------

let serial = 0;
function nextId(prefix: string): string {
  serial += 1;
  return `${prefix}${serial}`;
}

interface PendingOrder {
  kind: 'trend' | 'dip' | 'mr';
  symbol: string;
  lot: Lot | null;
}

const pending = new Map<string, PendingOrder>();
let fillsSeen = 0;

function applyFill(book: SymbolBook, fill: Fill): void {
  const order = pending.get(fill.client_id);
  if (order === undefined) return;
  pending.delete(fill.client_id);
  if (fill.status === 'filled') {
    fillsSeen += 1;
    const qty = BigInt(fill.qty);
    if (order.kind === 'trend') {
      if (fill.side === 'buy') book.trendQty += qty;
      else {
        book.trendQty -= qty;
        book.trendSelling = false;
      }
    } else {
      const lots = order.kind === 'dip' ? book.dipLots : book.mrLots;
      if (fill.side === 'buy') {
        if (order.lot !== null) order.lot.qty = qty;
      } else {
        const at = lots.indexOf(order.lot as Lot);
        if (at >= 0) lots.splice(at, 1);
      }
    }
  } else {
    // The market refused it: unmark so the signal is sent again next bar.
    if (order.kind === 'trend') book.trendSelling = false;
    else if (order.lot !== null) order.lot.selling = false;
  }
}

// --- the strategy ------------------------------------------------------------

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    for (const fill of batch.fills) {
      const book = books.get(fill.symbol);
      if (book !== undefined) applyFill(book, fill);
    }
    const idx = state.seq - state.warmupBars;
    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    if (state.warmingUp || idx >= TOTAL_BARS - 1) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const equity = state.equity;
    let cashLeft = state.cash;

    for (const bar of batch.bars) {
      const symbol = bar.symbol;
      const book = bookFor(symbol);
      const close = BigInt(bar.c);
      feedAverage(book.fast, Number(bar.c));
      feedAverage(book.slow, Number(bar.c));
      feedAverage(book.dip, Number(bar.c));
      feedAverage(book.gateFast, Number(bar.c));
      feedAverage(book.gateSlow, Number(bar.c));
      feedAverage(book.mr, Number(bar.c));
      const gap = book.fast.value !== null && book.slow.value !== null
        ? book.fast.value - book.slow.value
        : null;
      const prevGap = book.prevGap;
      book.prevGap = gap;
      if (gap === null) continue;
      const held = state.positions.get(symbol);
      const heldQty = held === undefined ? 0n : held.qty;
      const heldValue = state.value(symbol, heldQty, close);
      const canBuy = idx < TOTAL_BARS - TAIL_GUARD_BARS;

      // Pullback sleeve exits: take profit, stop, or hold expiry.
      for (const lot of [...book.dipLots]) {
        if (lot.selling || lot.qty === null) continue;
        if (close >= aboveBy(lot.ref, DIP_TAKE_BPS) ||
            close <= belowBy(lot.ref, DIP_STOP_BPS) ||
            idx - lot.bar >= DIP_HOLD_BARS) {
          const id = nextId('d');
          pending.set(id, { kind: 'dip', symbol, lot });
          sells.push({ side: 'sell', symbol, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          lot.selling = true;
        }
      }
      // Mean-reversion exits: the same three reasons, wider bands.
      for (const lot of [...book.mrLots]) {
        if (lot.selling || lot.qty === null) continue;
        if (close >= aboveBy(lot.ref, MR_TAKE_BPS) ||
            close <= belowBy(lot.ref, MR_STOP_BPS) ||
            idx - lot.bar >= MR_HOLD_BARS) {
          const id = nextId('m');
          pending.set(id, { kind: 'mr', symbol, lot });
          sells.push({ side: 'sell', symbol, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          lot.selling = true;
        }
      }
      // Trend exit: the armed trail, the cross back down, or the hard stop.
      if (book.trendQty > 0n && !book.trendSelling) {
        const ref = book.trendRef;
        if (close > book.trendPeak) book.trendPeak = close;
        if (close >= aboveBy(ref, ARM_BPS)) book.trendArmed = true;
        let exitNow = false;
        if (book.trendArmed && close <= belowBy(book.trendPeak, TRAIL_BPS)) {
          exitNow = true;
          book.lastPeak = book.trendPeak;
        } else if (prevGap !== null && prevGap > 0 && gap <= 0) {
          exitNow = true;
        } else if (close <= belowBy(ref, HARD_STOP_BPS)) {
          exitNow = true;
        }
        if (exitNow) {
          const id = nextId('t');
          pending.set(id, { kind: 'trend', symbol, lot: null });
          sells.push({ side: 'sell', symbol, qty: book.trendQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          book.trendSelling = true;
          book.trendArmed = false;
          book.trendPeak = 0n;
        }
      }
      if (!canBuy) continue;
      // Trend entry: the slow level turns up, or one re-entry over the old peak.
      if (book.trendQty === 0n && !book.trendSelling) {
        const crossUp = prevGap !== null && prevGap <= 0 && gap > 0;
        const reentry = book.reentries < MAX_REENTRIES && book.lastPeak > 0n &&
          gap > 0 && close > book.lastPeak;
        if (crossUp || reentry) {
          const amount = (equity * BigInt(TREND_ALLOC_BPS)) / BPS;
          const cap = (equity * BigInt(TREND_WEIGHT_CAP_BPS)) / BPS;
          if (amount >= minNotional && cashLeft >= amount && heldValue + amount <= cap) {
            const id = nextId('t');
            pending.set(id, { kind: 'trend', symbol, lot: null });
            buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            cashLeft -= amount;
            book.trendRef = close;
            book.trendPeak = close;
            book.trendArmed = false;
            if (reentry) book.reentries += 1;
          }
        }
      }
      // Pullback sleeve entry: a shallow dip under the fast average, gated.
      const dipOpen = book.dipLots.filter((l) => !l.selling).length;
      const gateOk = book.gateFast.value !== null && book.gateSlow.value !== null &&
        ((book.gateFast.value - book.gateSlow.value) / book.gateSlow.value) * 10000 >= GATE_MIN_BPS;
      if (gateOk && dipOpen < DIP_MAX_LOTS && book.dip.value !== null) {
        const trigger = underFloat(book.dip.value, DIP_TRIGGER_BPS + DIP_STEP_BPS * dipOpen);
        const cap = (equity * BigInt(DIP_WEIGHT_CAP_BPS)) / BPS;
        if (close <= trigger && heldValue + DIP_LOT_USDC <= cap && cashLeft >= DIP_LOT_USDC) {
          const lot: Lot = { id: nextId('d'), qty: null, ref: close, bar: idx, selling: false };
          pending.set(lot.id, { kind: 'dip', symbol, lot });
          buys.push({ side: 'buy', symbol, notional_quote_units: DIP_LOT_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: lot.id });
          cashLeft -= DIP_LOT_USDC;
          book.dipLots.push(lot);
        }
      }
      // Mean-reversion entry: a real dip under the slow average.
      const mrOpen = book.mrLots.filter((l) => !l.selling).length;
      if (mrOpen < MR_MAX_LOTS && book.mr.value !== null) {
        const trigger = underFloat(book.mr.value, MR_TRIGGER_BPS + MR_STEP_BPS * mrOpen);
        const cap = (equity * BigInt(MR_WEIGHT_CAP_BPS)) / BPS;
        if (close <= trigger && heldValue + MR_LOT_USDC <= cap && cashLeft >= MR_LOT_USDC) {
          const lot: Lot = { id: nextId('m'), qty: null, ref: close, bar: idx, selling: false };
          pending.set(lot.id, { kind: 'mr', symbol, lot });
          buys.push({ side: 'buy', symbol, notional_quote_units: MR_LOT_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: lot.id });
          cashLeft -= MR_LOT_USDC;
          book.mrLots.push(lot);
        }
      }
    }

    // Last resort: if nothing ever filled, take a small stake so the bot
    // does not finish the window with zero trades.
    if (idx === FALLBACK_BAR && fillsSeen === 0) {
      const symbol = 'NVDAX';
      const book = bookFor(symbol);
      const close = state.close(symbol);
      if (close !== null && cashLeft >= FALLBACK_USDC) {
        const id = nextId('t');
        pending.set(id, { kind: 'trend', symbol, lot: null });
        buys.push({ side: 'buy', symbol, notional_quote_units: FALLBACK_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        book.trendRef = close;
        book.trendPeak = close;
      }
    }

    const orders: (SellInput | BuyInput)[] = [...sells, ...buys];
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
