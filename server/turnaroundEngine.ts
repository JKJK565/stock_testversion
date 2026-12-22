/**
 * 全站唯一「低基期價值轉型」策略評審引擎（v5.6.5）
 * 統一主畫面選股清單（server/screener.ts）與個股策略健檢（/api/stocks/:symbol/strategy-audit）
 * 的低基期價值轉型分級、逐項檢查與結論判讀，徹底消除兩邊判定落差。
 *
 * 純函式模組：不依賴網路請求或全域狀態。
 */

import { computeInitialStopLoss } from './exits';

export type TurnaroundTier = 'RIGHT_BUY' | 'LEFT_PROBE' | 'WATCH_POOL';

export interface TurnaroundCheckItem {
  name: string;
  target: string;
  actual: string;
  passed: boolean;
}

export interface TurnaroundEvaluationParams {
  curPrice: number;
  openPrice?: number;
  todayLow?: number;
  changePercent: number;
  ma5: number;
  ma20: number;
  closes: number[];
  lows: number[];
  hasTodayInHistory?: boolean;
  isLowBase: boolean;
  isProfitable: boolean;
  isRevGrowing: boolean;
  isLiquidityPass: boolean;
  isAtrPass: boolean;
  foreignNet5d: number;
  trustNet5d: number;
  atr20?: number;
  // 選用顯示細節欄位（供個股健檢與報表呈現精確數值）
  positionPct?: number;
  yearHigh?: number;
  yearLow?: number;
  revenueYoY?: number;
  eps4Q?: number | null;
}

export interface TurnaroundEvaluationResult {
  turnaroundTier: TurnaroundTier;
  turnaroundTierLabel: string;
  holdingPeriodLabel: string;
  trailingStopLabel: string;
  trailingStopPrice: number;
  positionSizingHint: string;
  /** 僅 RIGHT_BUY 或 LEFT_PROBE 為 true */
  isTurnaroundMatched: boolean;
  isSafeBottom: boolean;
  /** 距 20MA 正乖離率（%），四捨五入至小數 2 位 */
  bias20ma: number;
  /** 固定輸出 5 項逐項審查明細，供個股健檢與前端共用 */
  checks: TurnaroundCheckItem[];
  /** 單一結論文字 */
  verdict: string;
}

export function evaluateTurnaroundSignal(
  params: TurnaroundEvaluationParams
): TurnaroundEvaluationResult {
  const {
    openPrice,
    todayLow,
    closes,
    lows,
    hasTodayInHistory,
    isLowBase,
    isProfitable,
    isRevGrowing,
    isLiquidityPass,
    isAtrPass,
    atr20,
    positionPct,
    yearHigh,
    yearLow,
    revenueYoY,
    eps4Q,
  } = params;

  const curPrice = Number.isFinite(params.curPrice) ? params.curPrice : 0;
  const changePercent = Number.isFinite(params.changePercent) ? params.changePercent : 0;
  const ma5 = Number.isFinite(params.ma5) ? params.ma5 : 0;
  const ma20 = Number.isFinite(params.ma20) ? params.ma20 : 0;
  const foreignNet5d = Number.isFinite(params.foreignNet5d) ? params.foreignNet5d : 0;
  const trustNet5d = Number.isFinite(params.trustNet5d) ? params.trustNet5d : 0;

  // 1. 20MA 5日斜率 >= -0.3% (走平或翻揚)
  const ma20_5dAgo =
    closes.length >= 25
      ? Number((closes.slice(-25, -5).reduce((a, b) => a + b, 0) / 20).toFixed(2))
      : ma20;
  const ma20SlopePct = ma20_5dAgo > 0 ? (ma20 - ma20_5dAgo) / ma20_5dAgo : 0;
  const ma20SlopePctDisplay = Number((ma20SlopePct * 100).toFixed(2));
  const isMa20FlatOrRising5d = ma20SlopePct >= -0.003;

  // 2. 計算今日最低點與前 5 日低點（排除今日本身以檢驗是否跌破近 5 日低點）
  const effectiveTodayLow =
    todayLow !== undefined && todayLow > 0 ? Math.min(todayLow, curPrice) : curPrice;
  const priorLowsSlice = hasTodayInHistory ? lows.slice(-6, -1) : lows.slice(-5);
  const prior5dLow =
    priorLowsSlice.length > 0 ? Math.min(...priorLowsSlice) : effectiveTodayLow;
  const recent5dLow = Math.min(prior5dLow, effectiveTodayLow);

  // 3. LEFT_PROBE 即時止跌門檻（正在殺盤或長黑出貨，嚴禁標為 LEFT_PROBE）：
  //    a) 當日大跌超過 3% (changePercent <= -3.0)
  //    b) 當日開高走低長黑超過 2% (curPrice < openPrice * 0.98)
  //    c) 至少要守住「今日最低點 >= 近 5 日低點」或「現價 >= 5MA」
  const isCrashToday = changePercent <= -3.0;
  const isLongBlackCandle =
    openPrice !== undefined && openPrice > 0 && curPrice < openPrice * 0.98;
  const holdsPrior5dLow = effectiveTodayLow >= prior5dLow;
  const isAboveMa5 = curPrice >= ma5;
  const isStabilized = !isCrashToday && !isLongBlackCandle && (holdsPrior5dLow || isAboveMa5);

  const hasInstSupport = foreignNet5d > 0 || trustNet5d > 0;
  const coreFundamentalsPass =
    isLowBase && isProfitable && isRevGrowing && isLiquidityPass && isAtrPass;
  const bias20ma =
    ma20 > 0 ? Number((((curPrice - ma20) / ma20) * 100).toFixed(2)) : 0;
  const passBiasSafe = ma20 > 0 && bias20ma <= 10.0;

  const isRightSideBottomPass = ma20 > 0 && curPrice >= ma20 && isMa20FlatOrRising5d;
  const isLeftProbeEligible =
    ma20 > 0 && curPrice < ma20 && hasInstSupport && isStabilized;

  // 4. 分級判定（與原 classifyTurnaroundTier 規則 100% 一致）
  let turnaroundTier: TurnaroundTier;
  let turnaroundTierLabel: string;
  let holdingPeriodLabel: string;
  let trailingStopLabel: string;
  let trailingStopPrice: number;
  let positionSizingHint: string;
  let isTurnaroundMatched: boolean;
  let isSafeBottom: boolean;

  if (coreFundamentalsPass && curPrice >= ma20 && isMa20FlatOrRising5d) {
    // 乖離過熱防呆鐵律：凡 20MA 正乖離 > 10.0%，嚴禁標示為 RIGHT_BUY，強制降級為 WATCH_POOL
    if (bias20ma > 10.0) {
      const hardStop = computeInitialStopLoss({ price: curPrice, ma20, atr20 });
      turnaroundTier = 'WATCH_POOL';
      turnaroundTierLabel = '⚠️ 正乖離過大・嚴禁追高 (觀察池)';
      holdingPeriodLabel = '⏳ 正乖離過大・待回測 5MA/10MA';
      trailingStopLabel = '正乖離過大，嚴禁追高，待回測 5MA/10MA';
      trailingStopPrice = hardStop;
      positionSizingHint = '嚴禁追高，待拉回';
      isTurnaroundMatched = false;
      isSafeBottom = true;
    } else {
      // 第一級：🟢 右側正式買點
      const hardStop = computeInitialStopLoss({ price: curPrice, ma20, atr20 });
      turnaroundTier = 'RIGHT_BUY';
      turnaroundTierLabel = '🟢 右側正式買點';
      holdingPeriodLabel = '🌊 波段 2~4 週';
      trailingStopLabel = `2×ATR20 / -8% 硬停損 ($${hardStop.toFixed(1)})`;
      trailingStopPrice = hardStop;
      positionSizingHint = '標準波段倉位';
      isTurnaroundMatched = true;
      isSafeBottom = true;
    }
  } else if (coreFundamentalsPass && curPrice < ma20 && hasInstSupport && isStabilized) {
    // 第二級：🟡 左側低接試單（1/3 倉位）
    const low5d = recent5dLow > 0 ? recent5dLow : curPrice * 0.93;
    const hardStop =
      low5d > 0 && low5d < curPrice
        ? Number(Math.max(low5d, curPrice * 0.93).toFixed(1))
        : Number((curPrice * 0.93).toFixed(1));
    turnaroundTier = 'LEFT_PROBE';
    turnaroundTierLabel = '🟡 左側試單點（僅限 1/3 倉位）';
    holdingPeriodLabel = '🌱 中波段發酵 4~8 週（1/3 試單）';
    trailingStopLabel = `近5日低 ($${low5d.toFixed(1)}) / -7% 硬停損`;
    trailingStopPrice = hardStop;
    positionSizingHint = '1/3 試單倉位';
    isTurnaroundMatched = true;
    isSafeBottom = isStabilized;
  } else if (ma20 > 0 && curPrice >= ma20) {
    // 第三級 A：⏳ 短線回檔測試中 (觀察池)
    const hardStop = computeInitialStopLoss({ price: curPrice, ma20, atr20 });
    turnaroundTier = 'WATCH_POOL';
    turnaroundTierLabel = '⏳ 短線回檔測試中 (觀察池)';
    holdingPeriodLabel = '⏳ 短線回檔測試中';
    trailingStopLabel = `短線回檔測試 20MA ($${ma20.toFixed(1)}) 支撐，待止穩再評估`;
    trailingStopPrice = hardStop;
    positionSizingHint = '觀察月線支撐，待止穩';
    isTurnaroundMatched = false;
    isSafeBottom = isMa20FlatOrRising5d;
  } else {
    // 第三級 B：⏳ 基本面觀察池
    turnaroundTier = 'WATCH_POOL';
    turnaroundTierLabel = '⏳ 基本面觀察池';
    holdingPeriodLabel = '⏳ 等待止跌訊號';
    trailingStopLabel = '等待止跌或站上 20MA 再進場';
    trailingStopPrice = Number((curPrice * 0.93).toFixed(1));
    positionSizingHint = '暫不建倉';
    isTurnaroundMatched = false;
    isSafeBottom = false;
  }

  // 5. 固定 5 項逐項審查明細（供個股健檢與前端共用）
  const slopeSign = ma20SlopePctDisplay >= 0 ? '+' : '';
  const lowBaseActual =
    positionPct !== undefined && yearHigh !== undefined && yearLow !== undefined
      ? `位階 ${positionPct}% (近一年最高 $${yearHigh} / 最低 $${yearLow})`
      : positionPct !== undefined
      ? `位階 ${positionPct}%`
      : isLowBase
      ? '位階 <= 35%（低檔區間）'
      : '位階 > 35%（非低檔區間）';

  let bottomActual: string;
  let bottomPassed: boolean;
  if (isRightSideBottomPass) {
    bottomPassed = true;
    bottomActual = `現價 $${curPrice.toFixed(2)} / 20MA $${ma20.toFixed(2)}（已站上，5日斜率 ${slopeSign}${ma20SlopePctDisplay}%）`;
  } else if (isLeftProbeEligible) {
    bottomPassed = true;
    bottomActual = `左側試單資格（1/3 倉位）：現價 $${curPrice.toFixed(2)} < 20MA $${ma20.toFixed(2)}，當日止跌且近 5 日法人逆勢買超（外資 ${foreignNet5d >= 0 ? '+' : ''}${Math.round(foreignNet5d)} / 投信 ${trustNet5d >= 0 ? '+' : ''}${Math.round(trustNet5d)} 張）`;
  } else if (ma20 > 0 && curPrice >= ma20) {
    bottomPassed = false;
    bottomActual = `現價 $${curPrice.toFixed(2)} / 20MA $${ma20.toFixed(2)}（20MA 近 5 日斜率 ${slopeSign}${ma20SlopePctDisplay}%，扣高下彎）`;
  } else {
    bottomPassed = false;
    const reason = !isStabilized
      ? '尚未止跌'
      : !hasInstSupport
      ? '缺近 5 日法人逆勢買超'
      : '未達左側試單門檻';
    bottomActual =
      ma20 > 0
        ? `現價 $${curPrice.toFixed(2)} < 20MA $${ma20.toFixed(2)}（跌破月線且${reason}）`
        : '無 20MA 資料';
  }

  const revActual =
    revenueYoY !== undefined
      ? `最新單月營收 YoY ${revenueYoY >= 0 ? '+' : ''}${revenueYoY}%`
      : isRevGrowing
      ? '最新單月營收 YoY >= +8%'
      : '最新單月營收 YoY 未達 +8%';

  const epsActual =
    eps4Q !== undefined && eps4Q !== null
      ? `近四季累計 EPS ${eps4Q > 0 ? '+' : ''}${eps4Q} 元`
      : eps4Q === null
      ? '查無近四季 EPS 資料（未達獲利門檻）'
      : isProfitable
      ? '近四季累計 EPS > 0 元'
      : '近四季累計 EPS <= 0 元';

  const checks: TurnaroundCheckItem[] = [
    {
      name: '近一年價格位階',
      target: '位階 <= 35%',
      actual: lowBaseActual,
      passed: isLowBase,
    },
    {
      name: '20MA 打底安全閥',
      target: '現價 >= 20MA 且 20MA 近 5 日走平或翻揚（斜率 >= -0.3%）',
      actual: bottomActual,
      passed: bottomPassed,
    },
    {
      name: '20MA 正乖離安全閥',
      target: '偏離 20MA 正乖離 <= +10.0%',
      actual:
        ma20 > 0
          ? `${bias20ma >= 0 ? '+' : ''}${bias20ma.toFixed(2)}%${bias20ma > 10.0 ? '（正乖離過大・嚴禁追高）' : '（安全區間）'}`
          : '無 20MA 資料',
      passed: passBiasSafe,
    },
    {
      name: '最新單月營收年增率',
      target: '營收 YoY >= +8%',
      actual: revActual,
      passed: isRevGrowing,
    },
    {
      name: '近四季累計獲利能力',
      target: '近四季累計 EPS > 0 元',
      actual: epsActual,
      passed: isProfitable,
    },
  ];

  // 6. 單一結論文字
  let verdict: string;
  if (turnaroundTier === 'RIGHT_BUY') {
    verdict = '✅ 右側正式買點：位階低檔打底成型、乖離安全、營收脫離谷底且站穩月線！';
  } else if (turnaroundTier === 'LEFT_PROBE') {
    verdict =
      '🟡 左側試單點（僅限 1/3 倉位）：雖處 20MA 下方，但今日已止跌且法人近 5 日逆勢承接，嚴守近 5 日低 / -7% 停損。';
  } else if (
    turnaroundTier === 'WATCH_POOL' &&
    coreFundamentalsPass &&
    curPrice >= ma20 &&
    isMa20FlatOrRising5d &&
    bias20ma > 10.0
  ) {
    verdict = `⚠️ 乖離過熱・降級觀察池：基本面與站穩月線皆達標，但距 20MA 正乖離達 +${bias20ma.toFixed(1)}%（超過 +10.0% 上限），嚴禁追高，待回測 5MA/10MA。`;
  } else {
    const fails: string[] = [];
    if (!isLowBase) {
      fails.push(
        positionPct !== undefined
          ? `近一年位階達 ${positionPct}%（超過 35% 門檻）`
          : '近一年價格位階超過 35%'
      );
    }
    if (!bottomPassed) {
      fails.push(
        curPrice < ma20
          ? `現價跌破 20MA ($${ma20.toFixed(1)}) 且未達左側試單條件`
          : `20MA 近 5 日斜率下彎（${slopeSign}${ma20SlopePctDisplay}% < -0.3%）`
      );
    }
    if (!passBiasSafe && ma20 > 0) {
      fails.push(`距 20MA 正乖離達 +${bias20ma.toFixed(1)}%（超過 +10.0% 上限）`);
    }
    if (!isRevGrowing) {
      fails.push(
        revenueYoY !== undefined
          ? `單月營收 YoY ${revenueYoY >= 0 ? '+' : ''}${revenueYoY}%（未達 +8% 門檻）`
          : '單月營收 YoY 未達 +8% 門檻'
      );
    }
    if (!isProfitable) {
      fails.push(
        eps4Q !== undefined && eps4Q !== null
          ? `近四季累計 EPS ${eps4Q} 元（未 > 0）`
          : '近四季累計 EPS 未達 > 0 元'
      );
    }
    if (!isLiquidityPass) {
      fails.push('流動性不足（未達 5 日均量 / 成交金額門檻）');
    }
    if (!isAtrPass) {
      fails.push('20 日 ATR 波動度不足（< 2.2%）');
    }
    verdict = `❌ 未達低基期轉型標準（觀察池）：${fails.join('；')}。`;
  }

  return {
    turnaroundTier,
    turnaroundTierLabel,
    holdingPeriodLabel,
    trailingStopLabel,
    trailingStopPrice,
    positionSizingHint,
    isTurnaroundMatched,
    isSafeBottom,
    bias20ma,
    checks,
    verdict,
  };
}
