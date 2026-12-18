// =========================================================================
// 客觀量化市場結構（HH/HL 與結構破壞）與週線距上週高點距離分析引擎 (v5.5.0)
// 純函式、零網路請求、零全域狀態，直接吃已清洗日 K 陣列（零額外 API 額度）
// =========================================================================

export type MarketStructureState =
  | 'UPTREND'
  | 'REVERSAL'
  | 'CONSOLIDATION'
  | 'BREAKDOWN'
  | 'DOWNTREND';

export type WeeklyStatus = 'BROKEN_OUT' | 'NEAR_HIGH' | 'MID_RANGE' | 'FAR_BELOW';

export interface StructureKlineBar {
  date: string;
  open?: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface SwingPivotPoint {
  type: 'H' | 'L';
  date: string;
  price: number;
  index: number;
}

export interface MarketStructureResult {
  state: MarketStructureState;
  stateLabel: string;
  shortTag: string;
  structureSupport: number | null; // 最近有效波段低點 L2
  lastSwingHigh: number | null; // 最近有效波段高點 H2
  prevSwingLow: number | null; // 前一個有效波段低點 L1
  prevSwingHigh: number | null; // 前一個有效波段高點 H1
  swingHighCount: number;
  swingLowCount: number;
  latestClose: number;
  prevWeekHigh: number | null;
  prevWeekLow: number | null;
  prevWeekKey: string | null;
  distToPrevWeekHighPct: number | null;
  weeklyStatus: WeeklyStatus | null;
  weeklyLabel: string;
  weeklyShortTag: string | null;
}

const MAX_BARS = 120;
const PIVOT_LEFT = 3;
const PIVOT_RIGHT = 3;
const MIN_SWING_PCT = 4.0;
const MIN_SWING_ATR_MULT = 1.2;

function round2(v: number): number {
  return Number(v.toFixed(2));
}

/**
 * 將 YYYY-MM-DD 轉為 ISO-8601 週次鍵值（例如 "2026-W50"，週一至週日為一週）
 * 全程使用 UTC 避免時區偏移導致跨週誤判
 */
function toIsoWeekKey(dateStr: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || '').trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null;

  const dt = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(dt.getTime())) return null;

  // ISO week date: Thursday determines the ISO week-numbering year
  const dayNum = dt.getUTCDay() || 7; // Mon=1 .. Sun=7
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const isoYear = dt.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((dt.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

/**
 * 嚴格交替整理（H -> L -> H -> L）：連續同類型轉折點只保留較極端者
 */
function enforceStrictAlternation(rawPivots: SwingPivotPoint[]): SwingPivotPoint[] {
  const result: SwingPivotPoint[] = [];
  for (const p of rawPivots) {
    if (result.length === 0) {
      result.push(p);
      continue;
    }
    const last = result[result.length - 1];
    if (last.type === p.type) {
      if (p.type === 'H') {
        if (p.price >= last.price) {
          result[result.length - 1] = p;
        }
      } else {
        if (p.price <= last.price) {
          result[result.length - 1] = p;
        }
      }
    } else {
      result.push(p);
    }
  }
  return result;
}

/**
 * 雜訊過濾：相鄰高低點波幅必須同時滿足 swingPct >= 4.0% 且 absDiff >= 1.2 * atr20（若 atr20 有效）
 * 採最小雜訊腿逐步修剪並重整交替，保證最終序列嚴格交替且無任何不達標細微波動
 */
function filterNoisePivots(
  alternatingPivots: SwingPivotPoint[],
  atr20?: number | null
): SwingPivotPoint[] {
  const hasValidAtr = typeof atr20 === 'number' && Number.isFinite(atr20) && atr20 > 0;
  const minAtrDist = hasValidAtr ? MIN_SWING_ATR_MULT * (atr20 as number) : 0;

  let pivots = enforceStrictAlternation(alternatingPivots);

  const passesLeg = (a: SwingPivotPoint, b: SwingPivotPoint): boolean => {
    const minP = Math.min(a.price, b.price);
    if (minP <= 0) return false;
    const diff = Math.abs(a.price - b.price);
    const swingPct = (diff / minP) * 100;
    if (swingPct < MIN_SWING_PCT) return false;
    if (hasValidAtr && diff < minAtrDist) return false;
    return true;
  };

  let guard = 0;
  while (pivots.length >= 2 && guard < 200) {
    guard++;
    let worstIdx = -1;
    let worstPct = Infinity;

    for (let i = 0; i < pivots.length - 1; i++) {
      const a = pivots[i];
      const b = pivots[i + 1];
      if (!passesLeg(a, b)) {
        const minP = Math.min(a.price, b.price);
        const pct = minP > 0 ? (Math.abs(a.price - b.price) / minP) * 100 : 0;
        if (pct < worstPct) {
          worstPct = pct;
          worstIdx = i;
        }
      }
    }

    if (worstIdx === -1) break;

    if (pivots.length === 2) {
      // 僅剩最後一段且不達波幅門檻，無有效波段
      return [];
    }

    // 修剪不達標小波段：優先移除非端點的內側次要點，再重新強制嚴格交替合併較極端者
    if (worstIdx === 0) {
      pivots.splice(1, 1);
    } else if (worstIdx + 1 === pivots.length - 1) {
      pivots.splice(worstIdx, 1);
    } else {
      // 內側細微回撤：移除兩個內點中讓相鄰同型點保留更極端者
      const leftNeighbor = pivots[worstIdx - 1];
      const pA = pivots[worstIdx];
      const pB = pivots[worstIdx + 1];
      const rightNeighbor = pivots[worstIdx + 2];

      const legLeft = Math.abs(pA.price - leftNeighbor.price);
      const legRight = Math.abs(rightNeighbor.price - pB.price);
      if (legLeft <= legRight) {
        pivots.splice(worstIdx, 1);
      } else {
        pivots.splice(worstIdx + 1, 1);
      }
    }

    pivots = enforceStrictAlternation(pivots);
  }

  return pivots;
}

function getStateMeta(state: MarketStructureState): { stateLabel: string; shortTag: string } {
  switch (state) {
    case 'UPTREND':
      return { stateLabel: '🟢 上升結構 (HH/HL)', shortTag: '🟢 HH/HL' };
    case 'REVERSAL':
      return { stateLabel: '🟡 築底轉折', shortTag: '🟡 築底轉折' };
    case 'BREAKDOWN':
      return { stateLabel: '🔴 結構破壞', shortTag: '🔴 結構破壞' };
    case 'DOWNTREND':
      return { stateLabel: '🔴 空頭結構 (LH/LL)', shortTag: '🔴 空頭結構' };
    case 'CONSOLIDATION':
    default:
      return { stateLabel: '⚪ 區間整理', shortTag: '⚪ 區間整理' };
  }
}

function getWeeklyMeta(status: WeeklyStatus | null): {
  weeklyLabel: string;
  weeklyShortTag: string | null;
} {
  switch (status) {
    case 'BROKEN_OUT':
      return { weeklyLabel: '已突破上週高點', weeklyShortTag: '🚀 破上週高' };
    case 'NEAR_HIGH':
      return { weeklyLabel: '守在上週高點附近', weeklyShortTag: '⚡ 守上週高點' };
    case 'FAR_BELOW':
      return { weeklyLabel: '離上週高點過遠', weeklyShortTag: '⬇️ 距上週高遠' };
    case 'MID_RANGE':
      return { weeklyLabel: '週線區間內', weeklyShortTag: null };
    default:
      return { weeklyLabel: '週線資料不足', weeklyShortTag: null };
  }
}

/**
 * 客觀量化市場結構（HH/HL 與結構破壞）與週線距上週高點距離分析
 */
export function analyzeMarketStructure(
  rawBars: StructureKlineBar[],
  atr20?: number | null
): MarketStructureResult {
  const validBars = (Array.isArray(rawBars) ? rawBars : [])
    .filter(
      (b) =>
        b &&
        typeof b.date === 'string' &&
        b.date.trim().length > 0 &&
        Number.isFinite(b.close) &&
        b.close > 0 &&
        Number.isFinite(b.high) &&
        b.high > 0 &&
        Number.isFinite(b.low) &&
        b.low > 0
    )
    .sort((a, b) => a.date.localeCompare(b.date));

  const bars = validBars.length > MAX_BARS ? validBars.slice(-MAX_BARS) : validBars;
  const n = bars.length;
  const latestClose = n > 0 ? round2(bars[n - 1].close) : 0;

  if (n === 0) {
    const sm = getStateMeta('CONSOLIDATION');
    const wm = getWeeklyMeta(null);
    return {
      state: 'CONSOLIDATION',
      ...sm,
      structureSupport: null,
      lastSwingHigh: null,
      prevSwingLow: null,
      prevSwingHigh: null,
      swingHighCount: 0,
      swingLowCount: 0,
      latestClose: 0,
      prevWeekHigh: null,
      prevWeekLow: null,
      prevWeekKey: null,
      distToPrevWeekHighPct: null,
      weeklyStatus: null,
      ...wm,
    };
  }

  // -----------------------------------------------------------------------
  // 1. 客觀波段轉折點偵測 (L=3, R=3)
  // -----------------------------------------------------------------------
  const rawPivots: SwingPivotPoint[] = [];
  if (n >= PIVOT_LEFT + PIVOT_RIGHT + 1) {
    for (let i = PIVOT_LEFT; i <= n - 1 - PIVOT_RIGHT; i++) {
      const curHigh = bars[i].high;
      const curLow = bars[i].low;

      let isHigh = true;
      let hasStrictlyLowerNeighbor = false;
      let isLow = true;
      let hasStrictlyHigherNeighbor = false;

      for (let j = i - PIVOT_LEFT; j <= i + PIVOT_RIGHT; j++) {
        if (j === i) continue;
        if (bars[j].high > curHigh) {
          isHigh = false;
        } else if (bars[j].high < curHigh) {
          hasStrictlyLowerNeighbor = true;
        }

        if (bars[j].low < curLow) {
          isLow = false;
        } else if (bars[j].low > curLow) {
          hasStrictlyHigherNeighbor = true;
        }
      }

      const validHigh = isHigh && hasStrictlyLowerNeighbor;
      const validLow = isLow && hasStrictlyHigherNeighbor;

      if (validHigh && validLow) {
        // 極少見的母子外包 K 棒：依前一個轉折類型決定順序
        const prevType = rawPivots.length > 0 ? rawPivots[rawPivots.length - 1].type : 'L';
        if (prevType === 'L') {
          rawPivots.push({ type: 'H', date: bars[i].date, price: curHigh, index: i });
          rawPivots.push({ type: 'L', date: bars[i].date, price: curLow, index: i });
        } else {
          rawPivots.push({ type: 'L', date: bars[i].date, price: curLow, index: i });
          rawPivots.push({ type: 'H', date: bars[i].date, price: curHigh, index: i });
        }
      } else if (validHigh) {
        rawPivots.push({ type: 'H', date: bars[i].date, price: curHigh, index: i });
      } else if (validLow) {
        rawPivots.push({ type: 'L', date: bars[i].date, price: curLow, index: i });
      }
    }
  }

  // 嚴格交替 + 雜訊過濾 (swingPct >= 4.0% 且 >= 1.2 * atr20)
  const cleanPivots = filterNoisePivots(rawPivots, atr20);
  const highs = cleanPivots.filter((p) => p.type === 'H');
  const lows = cleanPivots.filter((p) => p.type === 'L');

  const h2 = highs.length >= 1 ? highs[highs.length - 1] : null;
  const h1 = highs.length >= 2 ? highs[highs.length - 2] : null;
  const l2 = lows.length >= 1 ? lows[lows.length - 1] : null;
  const l1 = lows.length >= 2 ? lows[lows.length - 2] : null;

  // -----------------------------------------------------------------------
  // 2. 四態（+ 區間整理）市場結構判定
  // -----------------------------------------------------------------------
  let state: MarketStructureState = 'CONSOLIDATION';
  if (h1 && h2 && l1 && l2) {
    const c = bars[n - 1].close;
    if (l2.price > l1.price && c < l2.price) {
      state = 'BREAKDOWN';
    } else if (l2.price > l1.price && h2.price > h1.price && c >= l2.price) {
      state = 'UPTREND';
    } else if (l2.price > l1.price && c >= h2.price) {
      state = 'REVERSAL';
    } else if ((h2.price < h1.price && l2.price < l1.price) || (h2.price < h1.price && c < l2.price)) {
      state = 'DOWNTREND';
    } else {
      state = 'CONSOLIDATION';
    }
  }

  // -----------------------------------------------------------------------
  // 3. 週線距上週高點距離（零額度日 K 依 ISO 週次合成週 K）
  // -----------------------------------------------------------------------
  const weekBuckets = new Map<string, { high: number; low: number }>();
  for (const b of bars) {
    const wk = toIsoWeekKey(b.date);
    if (!wk) continue;
    const existing = weekBuckets.get(wk);
    if (!existing) {
      weekBuckets.set(wk, { high: b.high, low: b.low });
    } else {
      if (b.high > existing.high) existing.high = b.high;
      if (b.low < existing.low) existing.low = b.low;
    }
  }

  const sortedWeeks = Array.from(weekBuckets.keys()).sort();
  const latestWeekKey = toIsoWeekKey(bars[n - 1].date);
  let prevWeekKey: string | null = null;
  if (latestWeekKey) {
    const latestIdx = sortedWeeks.indexOf(latestWeekKey);
    if (latestIdx >= 1) {
      prevWeekKey = sortedWeeks[latestIdx - 1];
    }
  } else if (sortedWeeks.length >= 2) {
    prevWeekKey = sortedWeeks[sortedWeeks.length - 2];
  }

  let prevWeekHigh: number | null = null;
  let prevWeekLow: number | null = null;
  let distToPrevWeekHighPct: number | null = null;
  let weeklyStatus: WeeklyStatus | null = null;

  if (prevWeekKey) {
    const prevWeek = weekBuckets.get(prevWeekKey);
    if (prevWeek && prevWeek.high > 0) {
      prevWeekHigh = round2(prevWeek.high);
      prevWeekLow = round2(prevWeek.low);
      distToPrevWeekHighPct = round2(((bars[n - 1].close - prevWeek.high) / prevWeek.high) * 100);
      if (distToPrevWeekHighPct >= 0) {
        weeklyStatus = 'BROKEN_OUT';
      } else if (distToPrevWeekHighPct >= -3.5) {
        weeklyStatus = 'NEAR_HIGH';
      } else if (distToPrevWeekHighPct < -8.0) {
        weeklyStatus = 'FAR_BELOW';
      } else {
        weeklyStatus = 'MID_RANGE';
      }
    }
  }

  const stateMeta = { ...getStateMeta(state) };
  const weeklyMeta = getWeeklyMeta(weeklyStatus);

  // v5.6.3 V 轉突破創高顯示標籤防呆修正：
  // 當均線呈多頭排列（現價 >= 5MA 且 5MA > 10MA > 20MA），且處於 REVERSAL 或週線已突破並站穩前高 h2 上方 >= 5%，
  // 顯示為「🚀 突破創高（多頭延伸）」，避免強勢創高股被誤標為「築底轉折」或「區間整理」。
  const calcSimpleMa = (period: number): number => {
    if (n < period) return 0;
    let sum = 0;
    for (let i = n - period; i < n; i++) {
      sum += bars[i].close;
    }
    return sum / period;
  };
  const ma5 = calcSimpleMa(5);
  const ma10 = calcSimpleMa(10);
  const ma20 = calcSimpleMa(20);
  const isBullishMaStack =
    ma5 > 0 && ma10 > 0 && ma20 > 0 && latestClose >= ma5 && ma5 > ma10 && ma10 > ma20;
  const isStrongBreakoutAboveH2 =
    weeklyStatus === 'BROKEN_OUT' && h2 !== null && h2.price > 0 && latestClose >= h2.price * 1.05;

  if (
    state !== 'DOWNTREND' &&
    state !== 'BREAKDOWN' &&
    isBullishMaStack &&
    (state === 'REVERSAL' || isStrongBreakoutAboveH2)
  ) {
    stateMeta.stateLabel = '🚀 突破創高（多頭延伸）';
    stateMeta.shortTag = '🚀 突破創高';
  }

  return {
    state,
    ...stateMeta,
    structureSupport: l2 ? round2(l2.price) : null,
    lastSwingHigh: h2 ? round2(h2.price) : null,
    prevSwingLow: l1 ? round2(l1.price) : null,
    prevSwingHigh: h1 ? round2(h1.price) : null,
    swingHighCount: highs.length,
    swingLowCount: lows.length,
    latestClose,
    prevWeekHigh,
    prevWeekLow,
    prevWeekKey,
    distToPrevWeekHighPct,
    weeklyStatus,
    ...weeklyMeta,
  };
}
