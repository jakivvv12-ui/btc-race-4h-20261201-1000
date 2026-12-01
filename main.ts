// BTC scalp race bot: a trend core with a mean-reversion overlay.
//
// The bot reads each closed 1-minute bar, updates EMAs and a 20-bar z-score,
// and rebalances toward a target weight. In the first 240 bars (the race
// window) it trades actively enough to meet the 20-order guardrail; after
// that (the longer dev window) it follows a slower 45/180 trend regime.
// Orders decided on a bar fill at the next bar's open, so every signal here
// uses only closes already seen. All arithmetic is deterministic float64
// plus bigint account math from the SDK state.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 80;
const RACE_BARS = 240;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function makeEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const ema5 = makeEma(5);
const ema13 = makeEma(13);
const ema20 = makeEma(20);
const ema45 = makeEma(45);
const ema60 = makeEma(60);
const ema180 = makeEma(180);
const closes: number[] = [];

let regime = false;
let slowRegime = false;
let lastOrderSeq = -1000;
let filledOrders = 0;

function zScore(n: number): number {
  if (closes.length < n) return 0;
  const w = closes.slice(-n);
  const mean = w.reduce((a, x) => a + x, 0) / n;
  const variance = w.reduce((a, x) => a + (x - mean) * (x - mean), 0) / n;
  const sd = Math.sqrt(variance);
  return sd === 0 ? 0 : (closes[closes.length - 1]! - mean) / sd;
}

function retBps(n: number): number {
  if (closes.length <= n) return 0;
  return (closes[closes.length - 1]! / closes[closes.length - 1 - n]! - 1) * 10_000;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledOrders++;
    }
    const bar = batch.bars.find((b) => b.symbol === 'CBBTC') ?? batch.bars[0];
    if (bar === undefined) return [];
    const symbol = bar.symbol;
    const close = Number(bar.c);
    closes.push(close);
    stepEma(ema5, close);
    stepEma(ema13, close);
    stepEma(ema20, close);
    stepEma(ema45, close);
    stepEma(ema60, close);
    stepEma(ema180, close);
    if (state.warmingUp) return [];

    if (ema20.value !== null && ema60.value !== null) {
      if (!regime && ema20.value > ema60.value && close > ema60.value) regime = true;
      else if (regime && (ema20.value < ema60.value * (1 - 15 / 10_000) || close < ema60.value * (1 - 30 / 10_000))) regime = false;
    }
    if (ema45.value !== null && ema180.value !== null) {
      if (!slowRegime && ema45.value > ema180.value && close > ema180.value) slowRegime = true;
      else if (slowRegime && (ema45.value < ema180.value * (1 - 15 / 10_000) || close < ema180.value * (1 - 30 / 10_000))) slowRegime = false;
    }

    const z = zScore(20);
    const held = state.positions.get(symbol);
    const heldQty = held?.qty ?? 0n;
    const heldValue = state.value(symbol, heldQty);
    const equity = state.equity;
    const currentWeight = equity === 0n ? 0 : Number(heldValue) / Number(equity);

    let desired: number;
    let band: number;
    let interval: number;
    if (batch.seq < RACE_BARS) {
      if (ema60.value === null) {
        desired = ema5.value !== null && ema13.value !== null && ema5.value > ema13.value ? 0.38 : 0;
        if (z < -1.1) desired = Math.max(desired, 0.5);
        if (z > 1.2) desired = Math.min(desired, 0.15);
      } else {
        desired = regime ? 0.72 : 0;
        if (regime && z < -0.9) desired = 0.88;
        else if (regime && z > 1.0) desired = 0.42;
        else if (!regime && z < -1.5 && retBps(10) > -30) desired = 0.28;
      }
      band = 0.15;
      interval = 10;
      // Pacing: the race guardrail needs 20 filled orders in 240 bars, so if
      // fills lag a steady cadence, loosen the tactical thresholds once.
      const cadenceTarget = Math.floor((batch.seq + 1) / 11);
      if (filledOrders < cadenceTarget && batch.seq - lastOrderSeq >= interval) {
        if (currentWeight < 0.25 && z < 0.4) desired = Math.max(desired, 0.24);
        else if (currentWeight > 0.35 && z > 0.4) desired = Math.min(desired, currentWeight - 0.14);
      }
    } else {
      desired = slowRegime ? 0.95 : 0;
      if (slowRegime && z > 1.3) desired = 0.68;
      band = 0.22;
      interval = 20;
    }

    if (batch.seq - lastOrderSeq < interval) return [];
    if (Math.abs(desired - currentWeight) < band) return [];

    const target = (BigInt(Math.round(desired * 10_000)) * equity) / 10_000n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: (BuyInput | SellInput)[] = [];
    if (target > heldValue) {
      let amount = target - heldValue;
      if (amount > state.cash) amount = state.cash;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount >= minNotional) {
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (heldQty > 0n) {
      if (desired === 0) {
        orders.push({ side: 'sell', symbol, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else {
        const sellValue = heldValue - target;
        if (sellValue >= minNotional) {
          const qty = (heldQty * sellValue) / heldValue;
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    if (orders.length > 0) lastOrderSeq = batch.seq;
    return orders;
  },
});
