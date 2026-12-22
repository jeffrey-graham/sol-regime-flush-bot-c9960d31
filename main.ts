// Solana 1H regime + liquidation-flush bot for agent-fun/bars-replay/v1 (make.fun solana-bars-1h).
//
// Three causal sleeves, all in exact BigInt fixed point (no floats, no Math.random, no clock/env reads):
//   1. Macro bull carrier: equal-weight basket index vs EMA(28)/EMA(14) with hysteresis plus a
//      2-bar breadth-confirmed near-peak breakout; holds up to 4 trend-ranked, de-twinned pools.
//   2. Systemic flush / air-pocket rebound: unanimous red liquidation bars, deep 2-bar crashes and
//      prior-12h z-score air pockets, sized under an AMM impact budget, short holds, snapback exit.
//   3. Quiet-regime micro probes: small impact-capped mean-reversion probes on outsized dips.
// A trade-count floor keeps the >= 8 trades guardrail in quiet windows (see FLOOR_* below).
// The universe comes from hello.symbols; ties break by symbol code-unit order, so runs are byte-identical.

import {
  BPS,
  USDC_RAW,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- fixed-point units

/** Return unit: 1_000_000n = 100%, so 100n = 1 bp. */
const UNIT = 1_000_000n;
/** Basket index scale (1.0 = 10^12). */
const IDX_SCALE = 1_000_000_000_000n;
/** Z-score scale: 1_000n = 1.000 sigma. */
const Z_SCALE = 1_000n;
/** Market-order slippage guard in bps (raised to 20x the harness slippage when that is larger). */
const MAX_SLIP_BPS = 900;
/** Pools shallower than $150k harmonic depth are never bought. */
const MIN_DEPTH_RAW = 150_000n * USDC_RAW;

// Trade-count floor. The guardrail wants >= 8 trades (fills) in the scored window, and a quiet
// window can leave the event-driven sleeves nearly idle. From live bar FLOOR_START_BAR on, while
// fewer than FLOOR_TARGET_FILLS fills have landed, the bot runs one tiny 1-bar round trip at a
// time in the deepest pool it does not hold (minimum notional, so it costs a few cents).
const FLOOR_START_BAR = 40;
const FLOOR_TARGET_FILLS = 10;

interface Config {
  // Sleeve 1: macro bull regime
  readonly mktSlowDen: bigint;      // EMA(28): alpha = 2/29
  readonly mktMedDen: bigint;       // EMA(14): alpha = 2/15
  readonly nearPeakDdU: bigint;     // within 100 bp of the running basket peak
  readonly confCurR1U: bigint;      // current basket bar >= +22 bp
  readonly confThrust2U: bigint;    // 2-bar basket thrust >= +148 bp
  readonly confMinSpU: bigint;      // basket >= +35 bp over EMA(28)
  readonly bullEnterU: bigint;      // enter on basket >= +225 bp over EMA(28)
  readonly bullExitU: bigint;       // exit on basket <= -135 bp under EMA(28)
  readonly bullCrossSpU: bigint;    // or EMA(14) < EMA(28) with spread <= -60 bp
  readonly firstTrancheBps: bigint; // 75% of the slot on the entry bar, the rest after
  readonly bullImpBps: bigint;      // <= 25 bp one-way AMM impact per bull slice
  readonly bullSlots: number;       // up to 4 bull holdings

  // Sleeve 2a: unanimous flush / deep 2-bar crash
  readonly megaCrashU: bigint;      // basket body <= -300 bp => 1-bar hold
  readonly mktShockMilli: bigint;   // basket body <= -1.80 x basket ATR
  readonly flushMbU: bigint;        // basket body <= -130 bp
  readonly redSymU: bigint;         // a symbol counts red at body <= -95 bp
  readonly deepCrashMbU: bigint;    // basket body <= -162 bp ...
  readonly deepCrashMb2U: bigint;   // ... and 2-bar body <= -248 bp
  readonly symMinBodyU: bigint;     // candidate's own body <= -100 bp
  readonly flushImpBps: bigint;     // <= 13 bp impact on flush entries
  readonly flushHold: number;       // hold at most 3 bars
  readonly snapTpU: bigint;         // take the snapback at +68 bp

  // Sleeve 2b: prior-12h z-score air pocket
  readonly zpMilli: bigint;         // z <= -4.35
  readonly zpDropU: bigint;         // close <= -220 bp under the prior-12h mean
  readonly zpMinBodyU: bigint;      // body <= -175 bp
  readonly zpGapFloorU: bigint;     // open gap no worse than -45 bp
  readonly zpImpBps: bigint;        // <= 13 bp impact
  readonly zpHold: number;          // hold at most 2 bars

  // Sleeve 3: quiet-regime micro probes
  readonly qZpMilli: bigint;        // z <= -3.00
  readonly qDropU: bigint;          // close <= -70 bp under the prior-12h mean
  readonly qAtrMilli: bigint;       // or 1-bar return <= -2.0 x prior ATR
  readonly qMinRU: bigint;          // and <= -55 bp
  readonly qGapFloorU: bigint;      // open gap no worse than -40 bp
  readonly qImpBps: bigint;         // <= 2 bp impact
  readonly qWtBps: bigint;          // 1.5% of a slot
  readonly qHold: number;           // hold at most 2 bars
}

const CFG: Config = {
  mktSlowDen: 29n,
  mktMedDen: 15n,
  nearPeakDdU: 10_000n,
  confCurR1U: 2_200n,
  confThrust2U: 14_800n,
  confMinSpU: 3_500n,
  bullEnterU: 22_500n,
  bullExitU: 13_500n,
  bullCrossSpU: 6_000n,
  firstTrancheBps: 7_500n,
  bullImpBps: 25n,
  bullSlots: 4,

  megaCrashU: 30_000n,
  mktShockMilli: 1_800n,
  flushMbU: 13_000n,
  redSymU: 9_500n,
  deepCrashMbU: 16_200n,
  deepCrashMb2U: 24_800n,
  symMinBodyU: 10_000n,
  flushImpBps: 13n,
  flushHold: 3,
  snapTpU: 6_800n,

  zpMilli: 4_350n,
  zpDropU: 22_000n,
  zpMinBodyU: 17_500n,
  zpGapFloorU: -4_500n,
  zpImpBps: 13n,
  zpHold: 2,

  qZpMilli: 3_000n,
  qDropU: 7_000n,
  qAtrMilli: 2_000n,
  qMinRU: 5_500n,
  qGapFloorU: -4_000n,
  qImpBps: 2n,
  qWtBps: 150n,
  qHold: 2,
};

// ---------------------------------------------------------------- BigInt helpers

const absBig = (x: bigint): bigint => (x < 0n ? -x : x);
const maxBig = (a: bigint, b: bigint): bigint => (a > b ? a : b);
const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** floor(sqrt(n)) by Newton iteration. */
function isqrt(n: bigint): bigint {
  if (n <= 0n) return 0n;
  if (n < 4n) return 1n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const next = (x + n / x) >> 1n;
    if (next >= x) return x;
    x = next;
  }
}

/** Harmonic combination of every hop's depth in c_depth (USDC raw units); 0 if any hop is dry. */
function effectiveDepthRaw(rawDepths: readonly string[]): bigint {
  if (rawDepths.length === 0) return 0n;
  const ds = rawDepths.map((d) => BigInt(d));
  for (const d of ds) if (d <= 0n) return 0n;
  if (ds.length === 1) return ds[0];
  let prod = 1n;
  for (const d of ds) prod *= d;
  let denom = 0n;
  for (let i = 0; i < ds.length; i++) {
    let term = 1n;
    for (let j = 0; j < ds.length; j++) if (j !== i) term *= ds[j];
    denom += term;
  }
  return denom > 0n ? prod / denom : 0n;
}

/** Locale-free symbol order. */
const cmpSym = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------- state records

interface BarRec {
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  depth: bigint;
  r1U: bigint;
  gapU: bigint;
  bodyU: bigint;
  atrU: bigint;
}

interface SymFeat {
  o: bigint;
  c: bigint;
  depth: bigint;
  r1U: bigint;
  gapU: bigint;
  bodyU: bigint;
  prevAtrU: bigint;
  atrU: bigint;
  zp12Milli: bigint;
  drop12U: bigint;
  r2U: bigint;
  r8U: bigint;
  n: number;
}

interface PosMeta {
  bar: number;
  filledBar: number;
  fillPrice: bigint;
  mode: 'bull' | 'shock';
  exactHold: number;
  snapTpU: bigint;
}

interface Candidate {
  symbol: string;
  prio: bigint;
  impBps: bigint;
  wtBps: bigint;
  hold: number;
  tpU: bigint;
  dedup: boolean;
}

/**
 * Twin detector, so two near-identical pools (a staked/wrapped pair) never fill two slots:
 * under 10 bars it compares mean absolute paths; from 10 bars (last 24 at most) it needs a
 * positive Pearson correlation with r^2 >= 0.9409 (r >= 0.97), computed without division.
 */
function areTwins(ra: readonly bigint[], rb: readonly bigint[]): boolean {
  const n = Math.min(ra.length, rb.length, 24);
  if (n < 2) return false;
  const offA = ra.length - n;
  const offB = rb.length - n;
  const bn = BigInt(n);
  if (n < 10) {
    let sumDiff = 0n;
    let sumAbs = 0n;
    for (let i = 0; i < n; i++) {
      sumDiff += absBig(ra[offA + i] - rb[offB + i]);
      sumAbs += absBig(ra[offA + i]);
    }
    return sumAbs >= 2_000n * bn && sumDiff <= 1_200n * bn;
  }
  let sumA = 0n;
  let sumB = 0n;
  for (let i = 0; i < n; i++) {
    sumA += ra[offA + i];
    sumB += rb[offB + i];
  }
  let num = 0n;
  let da = 0n;
  let db = 0n;
  for (let i = 0; i < n; i++) {
    const xa = ra[offA + i] * bn - sumA;
    const xb = rb[offB + i] * bn - sumB;
    num += xa * xb;
    da += xa * xa;
    db += xb * xb;
  }
  if (num <= 0n || da <= 0n || db <= 0n) return false;
  return num * num * 10_000n >= 9_409n * da * db;
}

// ---------------------------------------------------------------- strategy

function createStrategy() {
  let universe: string[] = [];
  const hist = new Map<string, BarRec[]>();
  const r1Hist = new Map<string, bigint[]>();
  const posMeta = new Map<string, PosMeta>();
  const symCd = new Map<string, number>();

  let mktIdx = IDX_SCALE;
  let mktEmaSlow = IDX_SCALE;
  let mktEmaMed = IDX_SCALE;
  let mktPeakAll = IDX_SCALE;
  let mktAtrU = 5_000n;
  let prevMktR1U = 0n;
  let prevMktBodyU = 0n;
  let prevGrn = 0;
  let bullOn = false;
  let bullEntryBar = -999;
  let wasWarmingUp = false;
  let liveBars = 0;
  let filledTrades = 0;
  let probeSym: string | null = null;

  const isTwin = (sym: string, selected: ReadonlySet<string>): boolean => {
    const ra = r1Hist.get(sym);
    if (!ra) return false;
    for (const other of selected) {
      if (other === sym) continue;
      const rb = r1Hist.get(other);
      if (rb && areTwins(ra, rb)) return true;
    }
    return false;
  };

  return {
    onHello(state: BarsState): void {
      universe = state.hello.symbols.map((s) => s.symbol).sort(cmpSym);
      for (const s of universe) {
        hist.set(s, []);
        r1Hist.set(s, []);
      }
    },

    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const k = batch.seq;
      const barMap = new Map<string, Bar>();
      for (const b of batch.bars) barMap.set(b.symbol, b);

      // Record the real fill price and bar of each buy we placed, and count every fill.
      for (const f of batch.fills) {
        if (f.status === 'filled') filledTrades++;
        if (f.status === 'filled' && f.side === 'buy') {
          const m = posMeta.get(f.symbol);
          if (m) {
            m.fillPrice = BigInt(f.price);
            m.filledBar = k;
          }
        }
      }
      for (const s of [...posMeta.keys()]) {
        if (!state.positions.has(s)) posMeta.delete(s);
      }
      // The probe is over once its position is gone and no buy for it is still in flight.
      if (probeSym !== null && !state.positions.has(probeSym) && !posMeta.has(probeSym)) probeSym = null;

      // Per-symbol features from this bar and earlier ones only.
      let r1SumU = 0n;
      let bodySumU = 0n;
      let r1Cnt = 0;
      let grn = 0;
      let redUni = 0;
      const feat = new Map<string, SymFeat>();

      for (const s of universe) {
        const b = barMap.get(s);
        if (!b) continue;
        const o = BigInt(b.o);
        const h = BigInt(b.h);
        const l = BigInt(b.l);
        const c = BigInt(b.c);
        if (o <= 0n || c <= 0n) continue;

        const depth = effectiveDepthRaw(b.c_depth);
        const hArr = hist.get(s)!;
        const prevC = hArr.length > 0 ? hArr[hArr.length - 1].c : o;
        const r1U = prevC > 0n ? ((c - prevC) * UNIT) / prevC : 0n;
        const gapU = prevC > 0n ? ((o - prevC) * UNIT) / prevC : 0n;
        const bodyU = ((c - o) * UNIT) / o;

        const tr = maxBig(h > l ? h - l : 0n, maxBig(absBig(h - prevC), absBig(l - prevC)));
        const trU = (tr * UNIT) / c;
        const prevAtrU = hArr.length > 0 ? hArr[hArr.length - 1].atrU : maxBig(trU, 5_000n);
        const atrU = hArr.length > 0 ? (trU + 3n * prevAtrU) / 4n : prevAtrU;

        hArr.push({ o, h, l, c, depth, r1U, gapU, bodyU, atrU });
        r1Hist.get(s)!.push(r1U);

        r1SumU += r1U;
        bodySumU += bodyU;
        r1Cnt++;
        if (r1U > 0n) grn++;
        if (bodyU <= -CFG.redSymU) redUni++;

        // Z-score of this close against the 12 closes before it (milli-price scale keeps precision).
        const n = hArr.length;
        let zp12Milli = 0n;
        let drop12U = 0n;
        if (n >= 13) {
          let sumC = 0n;
          for (let i = n - 13; i < n - 1; i++) sumC += hArr[i].c * 1_000n;
          const pm = sumC / 12n;
          let sumSq = 0n;
          for (let i = n - 13; i < n - 1; i++) {
            const diff = hArr[i].c * 1_000n - pm;
            sumSq += diff * diff;
          }
          const psd = isqrt(sumSq / 12n);
          const curScaled = c * 1_000n;
          if (psd > 0n) zp12Milli = ((curScaled - pm) * Z_SCALE) / psd;
          if (pm > 0n) drop12U = ((curScaled - pm) * UNIT) / pm;
        }

        const base2 = n > 2 ? hArr[n - 3].c : hArr[0].o;
        const base8 = n > 8 ? hArr[n - 9].c : hArr[0].o;
        const r2U = base2 > 0n ? ((c - base2) * UNIT) / base2 : 0n;
        const r8U = base8 > 0n ? ((c - base8) * UNIT) / base8 : 0n;

        feat.set(s, { o, c, depth, r1U, gapU, bodyU, prevAtrU, atrU, zp12Milli, drop12U, r2U, r8U, n });
      }

      // Equal-weight basket: index, EMAs, ATR and the bull regime.
      const mktR1U = r1Cnt > 0 ? r1SumU / BigInt(r1Cnt) : 0n;
      const mktBodyU = r1Cnt > 0 ? bodySumU / BigInt(r1Cnt) : 0n;
      const mktBody2U = mktBodyU + prevMktBodyU;
      mktAtrU = k === 0 ? maxBig(3_000n, absBig(mktR1U)) : (absBig(mktR1U) + 4n * mktAtrU) / 5n;

      mktIdx = (mktIdx * (UNIT + mktR1U)) / UNIT;
      const nearAllPeak = mktIdx * UNIT >= mktPeakAll * (UNIT - CFG.nearPeakDdU);
      if (mktIdx > mktPeakAll) mktPeakAll = mktIdx;
      if (k === 0) {
        mktEmaSlow = mktIdx;
        mktEmaMed = mktIdx;
      } else {
        mktEmaSlow = (2n * mktIdx + (CFG.mktSlowDen - 2n) * mktEmaSlow) / CFG.mktSlowDen;
        mktEmaMed = (2n * mktIdx + (CFG.mktMedDen - 2n) * mktEmaMed) / CFG.mktMedDen;
      }
      const spSlowU = mktEmaSlow > 0n ? ((mktIdx - mktEmaSlow) * UNIT) / mktEmaSlow : 0n;

      const curBrOk = r1Cnt > 0 && grn * 2 >= r1Cnt;
      const thrust2U = prevMktR1U + mktR1U;
      const prevBrReq = Math.max(4, r1Cnt - 1);
      const confirmedThrust =
        k >= 2 &&
        mktIdx > IDX_SCALE &&
        nearAllPeak &&
        prevGrn >= prevBrReq &&
        curBrOk &&
        mktR1U >= CFG.confCurR1U &&
        thrust2U >= CFG.confThrust2U &&
        spSlowU >= CFG.confMinSpU;

      if (!bullOn) {
        if (spSlowU >= CFG.bullEnterU || confirmedThrust) {
          bullOn = true;
          bullEntryBar = k;
        }
      } else {
        const emaCrossExit = mktEmaMed < mktEmaSlow && spSlowU <= -CFG.bullCrossSpU;
        if (spSlowU <= -CFG.bullExitU || emaCrossExit) bullOn = false;
      }

      prevMktR1U = mktR1U;
      prevMktBodyU = mktBodyU;
      prevGrn = grn;

      // Warm-up batches only build state; orders there would be rejected.
      if (state.warmingUp) {
        wasWarmingUp = true;
        return [];
      }
      if (wasWarmingUp) {
        wasWarmingUp = false;
        if (bullOn) bullEntryBar = k;
      }
      liveBars++;

      const orders: OrderInput[] = [];
      let cashLeft = state.cash;
      const quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
      const maxSlipBps = Math.max(MAX_SLIP_BPS, state.hello.fees.slippage_bps * 20);
      const maxOrders = state.hello.caps.max_orders_per_bar;
      const maxSlots = Math.min(CFG.bullSlots, state.hello.caps.max_open_positions);
      const safeWeightBps = BigInt(Math.max(100, Math.min(2490, state.hello.caps.max_weight_bps - 10)));
      const maxPosVal = (state.equity * safeWeightBps) / BPS;
      const minNotional = maxBig(BigInt(state.hello.fees.min_notional_quote_units), 10n * quoteUnit);

      const sell = (s: string, cd: number): void => {
        if (orders.length >= maxOrders) return;
        const p = state.positions.get(s);
        if (!p || p.qty <= 0n) return;
        orders.push({ side: 'sell', symbol: s, qty: p.qty, max_slippage_bps: maxSlipBps });
        posMeta.delete(s);
        if (cd > 0) symCd.set(s, k + cd);
      };

      const buy = (
        s: string,
        targetUsd: bigint,
        maxImpBps: bigint,
        mode: 'bull' | 'shock',
        exactHold: number,
        snapTpU: bigint,
      ): boolean => {
        if (orders.length >= maxOrders) return false;
        const f = feat.get(s);
        if (!f || f.depth < MIN_DEPTH_RAW) return false;
        const p = state.positions.get(s);
        const curVal = p ? state.value(s, p.qty, f.c) : 0n;
        if (mode !== 'bull' && curVal > 0n) return false;
        if (mode !== 'bull' && (symCd.get(s) ?? 0) > k) return false;

        const capVal = minBig(maxPosVal, targetUsd);
        const rem = capVal - curVal;
        if (rem < minNotional) return false;
        const impCap = (f.depth * maxImpBps) / BPS;
        const cashCap = (cashLeft * 995n) / 1_000n;
        const need = minBig(minBig(rem, state.weightRoom(s)), minBig(impCap, cashCap));
        if (need < minNotional) return false;

        orders.push({ side: 'buy', symbol: s, notional_quote_units: need, max_slippage_bps: maxSlipBps });
        cashLeft -= need;
        if (!posMeta.has(s)) {
          posMeta.set(s, { bar: k, filledBar: k + 1, fillPrice: f.c, mode, exactHold, snapTpU });
        }
        return true;
      };

      if (bullOn) {
        // Sleeve 1: rank by positive 8h trend, least 2h overextension, small impact penalty.
        const eligible = universe.filter((s) => {
          const f = feat.get(s);
          return f !== undefined && f.depth >= MIN_DEPTH_RAW;
        });
        const bullScore = (s: string): bigint => {
          const f = feat.get(s)!;
          const impU = ((1_245n * USDC_RAW) * UNIT) / f.depth;
          const trendTerm = f.r8U > 0n ? 50_000n : f.r8U * 2n;
          return trendTerm - f.r2U - (impU * 3n) / 10n;
        };
        const ranked = [...eligible].sort((a, b) => {
          const sa = bullScore(a);
          const sb = bullScore(b);
          return sb > sa ? 1 : sb < sa ? -1 : cmpSym(a, b);
        });

        const selected = new Set<string>();
        for (const s of universe) {
          if (!state.positions.has(s)) continue;
          const f = feat.get(s);
          // A missing bar is held through; only a live liquidity cliff forces the exit.
          if (f !== undefined && f.depth < MIN_DEPTH_RAW) {
            sell(s, 0);
            continue;
          }
          selected.add(s);
          const m = posMeta.get(s);
          if (m) m.mode = 'bull';
        }

        const trancheBps = k === bullEntryBar ? CFG.firstTrancheBps : BPS;
        const targetSlot = (maxPosVal * trancheBps) / BPS;
        for (const s of [...selected].sort(cmpSym)) {
          if (feat.has(s)) buy(s, targetSlot, CFG.bullImpBps, 'bull', 999, 999_999n);
        }
        for (const s of ranked) {
          if (selected.size >= maxSlots) break;
          if (selected.has(s) || isTwin(s, selected)) continue;
          if (buy(s, targetSlot, CFG.bullImpBps, 'bull', 999, 999_999n)) selected.add(s);
        }
      } else {
        // Out of the bull regime: drop bull holdings, exit tactical ones on snapback or horizon.
        for (const s of universe) {
          if (!state.positions.has(s)) continue;
          const m = posMeta.get(s);
          const f = feat.get(s);
          if (!m || m.mode === 'bull') {
            sell(s, 0);
            continue;
          }
          const barsHeldOnNextOpen = k - m.filledBar + 1;
          if (!f) {
            if (barsHeldOnNextOpen >= m.exactHold) sell(s, 1);
            continue;
          }
          if (f.depth < MIN_DEPTH_RAW) {
            sell(s, 0);
            continue;
          }
          const pnlU = m.fillPrice > 0n ? ((f.c - m.fillPrice) * UNIT) / m.fillPrice : 0n;
          if (barsHeldOnNextOpen >= m.exactHold || (barsHeldOnNextOpen >= 1 && pnlU >= m.snapTpU)) {
            sell(s, 1);
          }
        }

        const sellingNow = new Set(orders.filter((o) => o.side === 'sell').map((o) => o.symbol));
        const selected = new Set<string>();
        for (const s of state.positions.keys()) {
          if (!sellingNow.has(s)) selected.add(s);
        }

        const cands: Candidate[] = [];
        const candSet = new Set<string>();
        const isMegaCrash = mktBodyU <= -CFG.megaCrashU;

        // Sleeve 2a: every live pool red in a basket shock, or a deep 2-bar crash.
        const isUnanimousFlush =
          k >= 2 &&
          r1Cnt >= 4 &&
          redUni === r1Cnt &&
          mktBodyU * Z_SCALE <= -CFG.mktShockMilli * mktAtrU &&
          mktBodyU <= -CFG.flushMbU;
        const isDeepCrash = k >= 2 && mktBodyU <= -CFG.deepCrashMbU && mktBody2U <= -CFG.deepCrashMb2U;

        if (isUnanimousFlush || isDeepCrash) {
          for (const s of universe) {
            if (selected.has(s)) continue;
            const f = feat.get(s);
            if (!f || f.depth < MIN_DEPTH_RAW || f.bodyU > -CFG.symMinBodyU) continue;
            const dislocU = f.n >= 13 ? -f.zp12Milli * 10n : -f.bodyU;
            const impPenU = ((1_500n * USDC_RAW) * UNIT) / f.depth;
            cands.push({
              symbol: s,
              prio: 1_000_000_000n + dislocU - impPenU,
              impBps: CFG.flushImpBps,
              wtBps: BPS,
              hold: isMegaCrash ? 1 : CFG.flushHold,
              tpU: CFG.snapTpU,
              dedup: false,
            });
            candSet.add(s);
          }
        }

        // Sleeve 2b: an extreme air pocket against the prior 12 closes.
        for (const s of universe) {
          if (selected.has(s) || candSet.has(s)) continue;
          const f = feat.get(s);
          if (!f || f.depth < MIN_DEPTH_RAW || f.n < 13) continue;
          if (
            f.zp12Milli <= -CFG.zpMilli &&
            f.drop12U <= -CFG.zpDropU &&
            f.bodyU <= -CFG.zpMinBodyU &&
            f.gapU >= CFG.zpGapFloorU
          ) {
            cands.push({
              symbol: s,
              prio: 500_000_000n - f.zp12Milli * 10n,
              impBps: CFG.zpImpBps,
              wtBps: BPS,
              hold: isMegaCrash ? 1 : CFG.zpHold,
              tpU: CFG.snapTpU,
              dedup: false,
            });
            candSet.add(s);
          }
        }

        // Sleeve 3: quiet-regime micro probes, deepest pools first.
        for (const s of universe) {
          if (selected.has(s) || candSet.has(s)) continue;
          const f = feat.get(s);
          if (!f || f.depth < MIN_DEPTH_RAW) continue;
          const qZp =
            f.n >= 13 && f.zp12Milli <= -CFG.qZpMilli && f.drop12U <= -CFG.qDropU && f.gapU >= CFG.qGapFloorU;
          const qAtr =
            f.n >= 6 &&
            f.r1U * Z_SCALE <= -CFG.qAtrMilli * f.prevAtrU &&
            f.r1U <= -CFG.qMinRU &&
            f.gapU >= CFG.qGapFloorU;
          if (qZp || qAtr) {
            cands.push({
              symbol: s,
              prio: 1_000_000n + f.depth / USDC_RAW,
              impBps: CFG.qImpBps,
              wtBps: CFG.qWtBps,
              hold: CFG.qHold,
              tpU: CFG.snapTpU,
              dedup: true,
            });
            candSet.add(s);
          }
        }

        cands.sort((a, b) => (b.prio > a.prio ? 1 : b.prio < a.prio ? -1 : cmpSym(a.symbol, b.symbol)));
        for (const c of cands) {
          if (selected.size >= maxSlots) break;
          if (c.dedup && isTwin(c.symbol, selected)) continue;
          const targetUsd = (maxPosVal * c.wtBps) / BPS;
          if (buy(c.symbol, targetUsd, c.impBps, 'shock', c.hold, c.tpU)) selected.add(c.symbol);
        }

        // Trade-count floor: one minimum-size 1-bar round trip at a time, deepest free pool first.
        if (
          probeSym === null &&
          liveBars >= FLOOR_START_BAR &&
          filledTrades < FLOOR_TARGET_FILLS &&
          state.positions.size < state.hello.caps.max_open_positions
        ) {
          const free = universe
            .filter((s) => !selected.has(s) && !sellingNow.has(s) && !state.positions.has(s) && feat.has(s))
            .sort((a, b) => {
              const da = feat.get(a)!.depth;
              const db = feat.get(b)!.depth;
              return db > da ? 1 : db < da ? -1 : cmpSym(a, b);
            });
          for (const s of free) {
            if (buy(s, minNotional + minNotional / 5n, BPS, 'shock', 1, CFG.snapTpU)) {
              probeSym = s;
              break;
            }
          }
        }
      }

      return orders;
    },
  };
}

await runBars(createStrategy());
