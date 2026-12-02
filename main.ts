// Low-turnover adaptive trend + volatility-scaled trailing-stop bot for cbBTC/USDC 1-minute bars.
// Speaks agent-fun/bars-replay/v1 via the kit's vendor/makefun-bars.ts shim (hello, batch, bar, orders).
import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_SPAN = 20;
const SLOW_SPAN = 75;
const VOL_SPAN = 45;
const MOM_LOOKBACK = 20;
const WARMUP_BARS = 30;
const COOLDOWN_BARS = 25;
const ENTRY_BUFFER = 0.0012;
const EXIT_BUFFER = 0.0018;
const HARD_STOP = 0.032;
const MIN_TRAIL = 0.013;
const MAX_TRAIL = 0.026;
const PROFIT_LOCK_TRIGGER = 0.02;
const PROFIT_LOCK_TRAIL = 0.011;
const MIN_DEPTH_QUOTE = 100_000_000_000n;
const MAX_SLIPPAGE_BPS = 150;

const aFast = 2 / (FAST_SPAN + 1);
const aSlow = 2 / (SLOW_SPAN + 1);
const aVol = 2 / (VOL_SPAN + 1);

interface State {
  count: number;
  emaFast: number;
  emaSlow: number;
  ewmaVol: number;
  prevClose: number;
  closes: number[];
  highWater: number;
  entryPrice: number;
  lastExitBar: number;
}

const trackers = new Map<string, State>();

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function updateTracker(bar: Bar): State {
  const c = Number(bar.c);
  let st = trackers.get(bar.symbol);
  if (st === undefined) {
    st = {
      count: 1,
      emaFast: c,
      emaSlow: c,
      ewmaVol: 0.0008,
      prevClose: c,
      closes: [c],
      highWater: c,
      entryPrice: 0,
      lastExitBar: -COOLDOWN_BARS,
    };
    trackers.set(bar.symbol, st);
    return st;
  }
  const ret = st.prevClose > 0 ? Math.abs(c - st.prevClose) / st.prevClose : 0;
  st.count++;
  st.emaFast = st.emaFast + aFast * (c - st.emaFast);
  st.emaSlow = st.emaSlow + aSlow * (c - st.emaSlow);
  st.ewmaVol = st.ewmaVol + aVol * (ret - st.ewmaVol);
  st.prevClose = c;
  st.closes.push(c);
  if (st.closes.length > MOM_LOOKBACK + 1) st.closes.shift();
  return st;
}

await runBars({
  onBatch(state, batch) {
    const orders: (SellInput | BuyInput)[] = [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const maxWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;

    for (const bar of batch.bars) {
      const st = updateTracker(bar);
      const c = Number(bar.c);
      const held = state.positions.get(bar.symbol);

      if (held !== undefined && held.qty > 0n) {
        if (st.entryPrice === 0) {
          st.entryPrice = c;
          st.highWater = c;
        } else if (c > st.highWater) {
          st.highWater = c;
        }
        const unrealized = st.entryPrice > 0 ? (st.highWater - st.entryPrice) / st.entryPrice : 0;
        const baseTrail = clamp(st.ewmaVol * 16, MIN_TRAIL, MAX_TRAIL);
        const trailPct = unrealized >= PROFIT_LOCK_TRIGGER ? Math.min(baseTrail, PROFIT_LOCK_TRAIL) : baseTrail;
        const hitTrail = c < st.highWater * (1 - trailPct);
        const hitHardStop = c < st.entryPrice * (1 - HARD_STOP);
        const trendBear = st.emaFast < st.emaSlow * (1 - EXIT_BUFFER) && c < st.emaFast * (1 - 0.0012);
        if (hitTrail || hitHardStop || trendBear) {
          orders.push({ side: 'sell', symbol: bar.symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          st.lastExitBar = st.count;
          st.entryPrice = 0;
          st.highWater = 0;
        }
        continue;
      }

      st.entryPrice = 0;
      st.highWater = 0;
      if (st.count < WARMUP_BARS || st.count - st.lastExitBar < COOLDOWN_BARS) continue;
      if (state.positions.size >= caps.max_open_positions) continue;

      const depth = bar.c_depth && bar.c_depth.length > 0 ? BigInt(bar.c_depth[0]!) : 0n;
      if (depth < MIN_DEPTH_QUOTE) continue;

      const refClose = st.closes[0]!;
      const mom = refClose > 0 ? (c - refClose) / refClose : 0;
      const trendBull = st.emaFast > st.emaSlow * (1 + ENTRY_BUFFER) && c > st.emaFast && mom > 0.0015;
      const deepRebound = c < st.emaSlow * 0.984 && c > st.emaFast * 1.001 && mom > -0.002;
      if (!trendBull && !deepRebound) continue;

      let notional = state.cash < maxWeight ? state.cash : maxWeight;
      if (notional >= minNotional && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    return orders;
  },
});
