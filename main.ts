// Tidegate Compass — a regime-gated momentum rotation for the 72 scored
// hourly bars of the Solana bars-replay/v1 universe (FARTCOIN, JITOSOL,
// POPCAT, RAY, SOL, WETH, WIF; $10,000 paper capital, long only, 25% max
// weight per asset, orders decided on bar k fill at bar k+1's open).
//
// The idea in one line: the tide (cross-sectional regime) decides how much
// of the book is invested at all, and a compass (risk-adjusted multi-horizon
// momentum) decides where that exposure sits.
//
//   * Tide gate. Gross exposure is a continuous function of the universe
//     median log return over 12/24/48h and of breadth (share of symbols with
//     positive 12h return and fast EMA above slow EMA), scaled down when
//     median hourly volatility runs hot. A broad advance puts the book near
//     fully invested; a broad decline parks most of it in cash, which is
//     exactly how a long-only book beats an equal-weight buy-and-hold in a
//     falling window, while full exposure plus concentration is how it
//     beats it in a rising one. The 48h term stops a one-day bounce inside
//     a larger downtrend from opening the gate all the way.
//   * Compass. Each symbol is scored on volatility-normalised momentum
//     (3/6/12/24/48h log returns, heaviest at 12h), an EMA-trend term,
//     relative strength versus the universe median, a penalty for sitting
//     far below the 36h high, and a downside-volatility penalty. In a
//     washed-out regime (gate mostly shut) a confirmed oversold bounce —
//     down hard over 24h but turning up over 3h — earns a bonus, so the
//     small invested sleeve buys recovery rather than falling knives.
//     Incumbents get a hysteresis bonus so borderline names do not churn.
//   * Sizing. The top four names share the gated exposure by a softmax of
//     their scores, each capped at 25% of equity and capped lower when its
//     own volatility is high; dust weights are pruned. Rebalancing runs
//     every 12 bars: sells first (their proceeds cannot fund same-reply
//     buys), then the matching buys on the next bar against the stored
//     target. Trades smaller than ~3-4% of equity are skipped — at 10 bps
//     fee plus slippage and pool impact, churn is a slow leak.
//   * Risk exits between rebalances: a hard stop 5.5% below average cost
//     and a trailing stop 7% below the peak close once a position is up
//     3.5% or more, with a 12-bar re-entry ban after any stop. No fresh
//     buys in the last 8 scored bars; in the last 4, a negative 6h median
//     drift flattens the book instead of riding it into the close.
//   * Guardrails: a safeguard rotation at bar 54 guarantees the minimum
//     trade count is met even in a window where nothing ever triggers.
//
// With no warm-up, entry is staged instead: a small equal-weight basket
// first, the compass taking over once enough bars exist to read.
//
// Deterministic: no clock, no environment, no randomness, no network.
// History is built only from bars already received (warm-up included), so
// there is no lookahead; every decision uses closes up to the current bar.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SCORED_BARS = 72;
const REBALANCE_EVERY = 12;
const PICKS = 4;
const MAX_WEIGHT = 0.25;
const MIN_WEIGHT = 0.035;
const HARD_STOP = 0.945; // exit 5.5% below average cost
const TRAIL_ARM = 1.035; // trailing stop arms once up 3.5%
const TRAIL_STOP = 0.93; // ... and exits 7% below the peak close
const BAN_BARS = 12;
const BUY_SLIPPAGE_BPS = 600;
const SELL_SLIPPAGE_BPS = 800;
const STOP_SLIPPAGE_BPS = 1000;

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 === 1 ? s[(n - 1) / 2]! : 0.5 * (s[n / 2 - 1]! + s[n / 2]!);
}

interface Features {
  r3: number;
  r6: number;
  r12: number;
  r24: number;
  r48: number;
  vol: number;
  downside: number;
  emaTrend: number;
  drawdownFromHigh: number;
  bounce: boolean;
}

function features(history: number[]): Features {
  const n = history.length;
  const last = history[n - 1]!;
  const ret = (bars: number): number =>
    Math.log(last / history[Math.max(0, n - 1 - bars)]!);
  const hourly: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) hourly.push(Math.log(history[i]! / history[i - 1]!));
  const mean = hourly.reduce((a, b) => a + b, 0) / Math.max(1, hourly.length);
  const variance =
    hourly.reduce((a, r) => a + (r - mean) * (r - mean), 0) / Math.max(1, hourly.length);
  const downside = Math.sqrt(
    hourly.reduce((a, r) => a + Math.min(0, r) * Math.min(0, r), 0) / Math.max(1, hourly.length),
  );
  const ema = (span: number): number => {
    const k = 2 / (span + 1);
    let e = history[0]!;
    for (let i = 1; i < n; i++) e = history[i]! * k + e * (1 - k);
    return e;
  };
  const high36 = Math.max(...history.slice(-36));
  const r24 = ret(24);
  const r3 = ret(3);
  return {
    r3,
    r6: ret(6),
    r12: ret(12),
    r24,
    r48: ret(48),
    vol: hourly.length >= 4 ? Math.max(Math.sqrt(variance), 0.002) : 0.008,
    downside,
    emaTrend: Math.log(ema(6) / ema(18)),
    drawdownFromHigh: Math.log(last / high36),
    bounce: r24 < -0.06 && r3 > 0.004,
  };
}

const history = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const bannedUntil = new Map<string, number>();
let pendingTarget: Map<string, number> | null = null;
let filledTrades = 0;

function targetWeights(
  state: BarsState,
  held: Set<string>,
  barIndex: number,
): { weights: Map<string, number>; exposure: number; medianR6: number } {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => (history.get(s)?.length ?? 0) >= 1);
  const historyBars = Math.max(0, ...symbols.map((s) => history.get(s)?.length ?? 0));
  const feats = new Map(symbols.map((s) => [s, features(history.get(s)!)]));
  const med12 = median(symbols.map((s) => feats.get(s)!.r12));
  const med24 = median(symbols.map((s) => feats.get(s)!.r24));
  const med48 = median(symbols.map((s) => feats.get(s)!.r48));
  const medianR6 = median(symbols.map((s) => feats.get(s)!.r6));
  const breadth =
    symbols.filter((s) => feats.get(s)!.r12 > 0 && feats.get(s)!.emaTrend > 0).length /
    Math.max(1, symbols.length);
  const medianVol = median(symbols.map((s) => feats.get(s)!.vol));

  let exposure = clamp(
    0.5 + 13.0 * med12 + 7.0 * med24 + 4.0 * med48 + 0.7 * (breadth - 0.5),
    0.05,
    1.0,
  );
  exposure = clamp(exposure * clamp(0.009 / Math.max(medianVol, 0.004), 0.75, 1.1), 0.08, 1.0);
  // With no warm-up the first bars carry almost no information: stage the
  // entry (partial exposure first, full gate once 12 bars of history exist)
  // instead of committing the whole book on one close per symbol.
  if (state.warmupBars === 0) {
    const stageCap = barIndex === 0 ? 0.35 : barIndex < 12 ? 0.65 : 1.0;
    exposure = Math.min(exposure, stageCap);
  }

  const scores = new Map<string, number>();
  for (const s of symbols) {
    const f = feats.get(s)!;
    const momentum = 0.55 * f.r3 + 0.85 * f.r6 + 1.15 * f.r12 + 0.85 * f.r24 + 0.45 * f.r48;
    let score = momentum / (f.vol * Math.sqrt(12) + 0.006);
    score += (2.2 * f.emaTrend) / (f.vol + 0.004) * 0.1;
    score += (f.r12 - med12) * 6.0;
    score -= Math.max(0, -f.drawdownFromHigh - 0.1) * 2.0;
    score -= f.downside * 18.0;
    if (exposure < 0.45 && f.bounce) score += 0.55;
    if (held.has(s)) score += 0.32;
    scores.set(s, score);
  }

  const ranked = [...symbols].sort((a, b) => scores.get(b)! - scores.get(a)!);
  // Blind start (no warm-up, under 8 bars seen): hold the whole universe
  // equally rather than concentrating on noise; the compass takes over at
  // the first informed rebalance.
  const blind = state.warmupBars === 0 && historyBars < 8;
  let picks = blind
    ? [...symbols]
    : ranked
        .filter((s) => scores.get(s)! > -0.85 && (feats.get(s)!.r12 > -0.01 || feats.get(s)!.bounce))
        .slice(0, PICKS);
  if (picks.length < 2) picks = ranked.slice(0, 2);

  // Softmax allocation with per-name caps (volatility-scaled), water-filled.
  const capOf = (s: string): number =>
    Math.min(MAX_WEIGHT, MAX_WEIGHT * clamp(0.01 / feats.get(s)!.vol, 0.6, 1));
  const best = Math.max(...picks.map((s) => scores.get(s)!));
  const raw = new Map(picks.map((s) => [s, blind ? 1 : Math.exp(clamp((scores.get(s)! - best) / 0.85, -2.5, 0))]));
  const weights = new Map<string, number>(state.hello.symbols.map((s) => [s.symbol, 0]));
  let pool = [...picks];
  let remaining = exposure;
  for (let round = 0; round < 8 && pool.length > 0 && remaining > 1e-9; round++) {
    const totalRaw = pool.reduce((a, s) => a + raw.get(s)!, 0);
    const capped: string[] = [];
    for (const s of pool) {
      const alloc = (remaining * raw.get(s)!) / totalRaw;
      if (weights.get(s)! + alloc >= capOf(s)) {
        remaining -= capOf(s) - weights.get(s)!;
        weights.set(s, capOf(s));
        capped.push(s);
      }
    }
    if (capped.length === 0) {
      for (const s of pool) weights.set(s, weights.get(s)! + (remaining * raw.get(s)!) / totalRaw);
      remaining = 0;
      break;
    }
    pool = pool.filter((s) => !capped.includes(s));
  }
  // Prune dust weights and hand their share to the survivors under the cap.
  const survivors = picks.filter((s) => weights.get(s)! >= MIN_WEIGHT);
  if (survivors.length >= 2 && survivors.length < picks.length) {
    let freed = 0;
    for (const s of picks) {
      if (!survivors.includes(s)) {
        freed += weights.get(s)!;
        weights.set(s, 0);
      }
    }
    const totalRaw = survivors.reduce((a, s) => a + raw.get(s)!, 0);
    for (const s of survivors) {
      weights.set(s, Math.min(capOf(s), weights.get(s)! + (freed * raw.get(s)!) / totalRaw));
    }
  }
  return { weights, exposure, medianR6 };
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const closes = history.get(bar.symbol) ?? [];
      closes.push(Number(BigInt(bar.c)));
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];

    const barIndex = state.seq - state.warmupBars;
    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity <= 0) return [];
    const held = new Set([...state.positions.keys()].filter((s) => state.positions.get(s)!.qty > 0n));
    const valueOf = (s: string): number =>
      Number(state.value(s, state.positions.get(s)?.qty ?? 0n)) / 1e6;
    const closeOf = (s: string): number => {
      const h = history.get(s);
      return h && h.length > 0 ? h[h.length - 1]! : 0;
    };
    // Average cost in the same scaled-price units as the closes.
    const avgCost = (s: string): number => {
      const pos = state.positions.get(s);
      const meta = state.symbols.get(s);
      if (!pos || !meta || pos.qty === 0n) return 0;
      const qty = Number(pos.qty) / 10 ** meta.qty_scale;
      const costUsdc = Number(pos.cost) / 1e6;
      return qty > 0 ? (costUsdc / qty) * 10 ** meta.price_scale : 0;
    };

    // --- risk exits first, every bar -------------------------------------
    const stopOrders: OrderInput[] = [];
    for (const s of held) {
      const close = closeOf(s);
      if (close <= 0) continue;
      peakClose.set(s, Math.max(peakClose.get(s) ?? close, close));
      const cost = avgCost(s);
      const peak = peakClose.get(s)!;
      const hardStop = cost > 0 && close < cost * HARD_STOP;
      const trailStop = cost > 0 && peak > cost * TRAIL_ARM && close < peak * TRAIL_STOP;
      if ((hardStop || trailStop) && valueOf(s) > 0.004 * equity) {
        stopOrders.push({
          side: 'sell',
          symbol: s,
          qty: state.positions.get(s)!.qty,
          max_slippage_bps: STOP_SLIPPAGE_BPS,
        });
        bannedUntil.set(s, barIndex + BAN_BARS);
        peakClose.delete(s);
      }
    }
    if (stopOrders.length > 0) {
      pendingTarget = null;
      return stopOrders;
    }

    if (barIndex === SCORED_BARS - 1) return [];

    // --- late-window flatten on a falling tape ---------------------------
    if (barIndex >= SCORED_BARS - 4 && barIndex < SCORED_BARS && held.size > 0) {
      const { medianR6 } = targetWeights(state, held, barIndex);
      if (medianR6 < -0.004) {
        return [...held].map(
          (s): OrderInput => ({
            side: 'sell',
            symbol: s,
            qty: state.positions.get(s)!.qty,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          }),
        );
      }
      return [];
    }

    const buyOrders = (target: Map<string, number>): OrderInput[] => {
      const orders: OrderInput[] = [];
      let spendable = cash * 0.995;
      for (const [s, weight] of target) {
        if (weight <= 0 || barIndex < (bannedUntil.get(s) ?? -1)) continue;
        const have = valueOf(s);
        const diff = weight * equity - have;
        if (diff <= Math.max(0.03 * equity, 80)) continue;
        const spend = Math.min(diff, MAX_WEIGHT * equity - have, spendable);
        if (spend < 80) continue;
        spendable -= spend;
        orders.push({
          side: 'buy',
          symbol: s,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
      return orders;
    };

    // --- second leg of a rebalance: buys against the stored target -------
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return barIndex < SCORED_BARS - 8 || barIndex >= SCORED_BARS ? buyOrders(target) : [];
    }

    // --- minimum-trades safeguard -----------------------------------------
    if (barIndex === 54 && filledTrades < 8) {
      const { weights } = targetWeights(state, held, barIndex);
      pendingTarget = weights;
      if (held.size > 0) {
        return [...held].map(
          (s): OrderInput => ({
            side: 'sell',
            symbol: s,
            qty: (state.positions.get(s)!.qty * 12n) / 100n,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          }),
        );
      }
      pendingTarget = null;
      return buyOrders(weights);
    }

    // --- scheduled rebalance ----------------------------------------------
    const due =
      (barIndex % REBALANCE_EVERY === 0 && (barIndex < SCORED_BARS - 8 || barIndex >= SCORED_BARS)) ||
      (state.warmupBars === 0 && barIndex === 6);
    if (!due) return [];
    const { weights } = targetWeights(state, held, barIndex);
    for (const s of weights.keys()) {
      if (barIndex < (bannedUntil.get(s) ?? -1)) weights.set(s, 0);
    }
    const sells: OrderInput[] = [];
    for (const s of held) {
      const have = valueOf(s);
      const want = (weights.get(s) ?? 0) * equity;
      const excess = have - want;
      const dustExit = want === 0 && have < 0.02 * equity;
      if (excess > Math.max(0.04 * equity, 80) || dustExit) {
        const fraction = Math.min(1, excess / have);
        const qty =
          fraction >= 0.999
            ? state.positions.get(s)!.qty
            : BigInt(Math.floor(Number(state.positions.get(s)!.qty) * fraction));
        if (qty > 0n) {
          sells.push({ side: 'sell', symbol: s, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          if (fraction >= 0.999) peakClose.delete(s);
        }
      }
    }
    if (sells.length > 0) {
      pendingTarget = weights;
      return sells;
    }
    return buyOrders(weights);
  },
});
