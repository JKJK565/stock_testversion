/**
 * 全站唯一「強勢動能突破」策略評審引擎（v5.6.3）
 * 統一主畫面選股清單（server/screener.ts）、個股策略健檢（/api/stocks/:symbol/strategy-audit）
 * 與盤中 Telegram 推播（server/lineNotifier.ts）的進場審查標準。
 *
 * 純函式模組：不依賴網路請求或全域狀態。
 */

export type MomentumSignalStatus = 'ACTIONABLE_BUY' | 'OVERHEATED_WAIT' | 'WATCH_ONLY';

export interface MomentumCheckItem {
  name: string;
  target: string;
  actual: string;
  passed: boolean;
}

export interface MomentumEvaluationParams {
  /** 目前股價（盤中即時價或最新收盤價） */
  price: number;
  /** 當日開盤價（若缺漏或 <= 0，退回以 prevClose 估算避免誤判） */
  openPrice?: number | null;
  /** 昨日收盤價（計算盤中最高漲幅用） */
  prevClose?: number | null;
  /** 當日最高價（計算爆量出貨警戒用） */
  dayHigh?: number | null;
  /** 當日漲跌幅（%） */
  changePercent: number;
  /** 5 日均線 */
  ma5: number;
  /** 20 日均線 */
  ma20: number;
  /** 20 日均線正乖離率（%）；若未傳入則依 price & ma20 計算 */
  bias20ma?: number | null;
  /** 量比（盤中為預估量比，盤後為當日量比） */
  volRatio: number;
  /** 近 10 日投信買賣超（張） */
  trustNet10d: number;
  /** 近 5 日外資買賣超（張） */
  foreignNet5d: number;
  /** 最新月營收年增率 YoY（%）；抓不到時傳入 null / undefined 視為未通過 */
  revenueYoY: number | null | undefined;
}

export interface MomentumEvaluationResult {
  status: MomentumSignalStatus;
  /** 嚴格代表「可實際進場買進」（status === 'ACTIONABLE_BUY'） */
  isMatched: boolean;
  /** 逐項審查明細（6 項） */
  checks: MomentumCheckItem[];
  /** 綜合評語（供前端策略健檢與推播使用） */
  verdict: string;
  /** 計算出的 20MA 乖離率（%） */
  bias20ma: number;
  /** 是否觸發爆量出貨警戒（盤中最高漲 >= 4% 且自高點回落 > 3%） */
  isClimaxSellWarning: boolean;
  /** 盤中最高漲幅（%） */
  dayHighGainPct: number;
  /** 自當日最高點回落幅度（%） */
  dropFromHighPct: number;
}

export function evaluateMomentumSignal(params: MomentumEvaluationParams): MomentumEvaluationResult {
  const price = Number.isFinite(params.price) ? params.price : 0;
  const prevClose =
    typeof params.prevClose === 'number' && Number.isFinite(params.prevClose) && params.prevClose > 0
      ? params.prevClose
      : price > 0 && Number.isFinite(params.changePercent) && 1 + params.changePercent / 100 > 0
      ? price / (1 + params.changePercent / 100)
      : price;

  const openPrice =
    typeof params.openPrice === 'number' && Number.isFinite(params.openPrice) && params.openPrice > 0
      ? params.openPrice
      : prevClose;

  const dayHigh =
    typeof params.dayHigh === 'number' && Number.isFinite(params.dayHigh) && params.dayHigh > 0
      ? Math.max(params.dayHigh, price)
      : price;

  const changePercent = Number.isFinite(params.changePercent) ? params.changePercent : 0;
  const ma5 = Number.isFinite(params.ma5) ? params.ma5 : 0;
  const ma20 = Number.isFinite(params.ma20) ? params.ma20 : 0;
  const volRatio = Number.isFinite(params.volRatio) ? params.volRatio : 0;
  const trustNet10d = Number.isFinite(params.trustNet10d) ? params.trustNet10d : 0;
  const foreignNet5d = Number.isFinite(params.foreignNet5d) ? params.foreignNet5d : 0;
  const revenueYoY =
    typeof params.revenueYoY === 'number' && Number.isFinite(params.revenueYoY)
      ? params.revenueYoY
      : null;

  const bias20ma =
    typeof params.bias20ma === 'number' && Number.isFinite(params.bias20ma)
      ? params.bias20ma
      : ma20 > 0 && price > 0
      ? Number((((price - ma20) / ma20) * 100).toFixed(2))
      : 999;

  // 1. 均線多頭：price >= ma5 && ma5 > ma20
  const passMaTrend = price > 0 && ma5 > 0 && ma20 > 0 && price >= ma5 && ma5 > ma20;

  // 2. 紅 K 出量：price >= openPrice && changePercent > 0 && volRatio >= 1.3
  const isRedK = price > 0 && openPrice > 0 && price >= openPrice && changePercent > 0;
  const passRedKVolume = isRedK && volRatio >= 1.3;

  // 3. 法人籌碼達標：trustNet10d > 0 || foreignNet5d > 0
  const passInstitutional = trustNet10d > 0 || foreignNet5d > 0;

  // 4. 月營收成長：revenueYoY !== null && revenueYoY > 0（抓不到資料視為未通過）
  const passRevenueYoY = revenueYoY !== null && revenueYoY > 0;

  // 5. 20MA 正乖離安全：bias20ma <= 12.0
  const passBiasSafe = ma20 > 0 && bias20ma <= 12.0;

  // 6. 無爆量出貨警戒：未觸發「盤中最高漲幅 >= 4% 且自高點回落 >= 3%」
  const dayHighGainPct =
    prevClose > 0 && dayHigh > 0
      ? Number((((dayHigh - prevClose) / prevClose) * 100).toFixed(2))
      : 0;
  const dropFromHighPct =
    dayHigh > 0 && price > 0
      ? Number((((dayHigh - price) / dayHigh) * 100).toFixed(2))
      : 0;
  const isClimaxSellWarning = dayHighGainPct >= 4.0 && dropFromHighPct >= 3.0;
  const passNoClimaxSell = !isClimaxSellWarning;

  const checks: MomentumCheckItem[] = [
    {
      name: '均線多頭排列',
      target: '現價 ≥ 5MA 且 5MA > 20MA',
      actual:
        ma5 > 0 && ma20 > 0
          ? `現價 ${price.toFixed(1)} / 5MA ${ma5.toFixed(1)} / 20MA ${ma20.toFixed(1)}`
          : '均線資料不足',
      passed: passMaTrend,
    },
    {
      name: '紅 K 出量表態',
      target: '收紅 K、漲幅 > 0% 且量比 ≥ 1.3x',
      actual: `${isRedK ? '紅K' : '非紅K'} (${changePercent >= 0 ? '+' : ''}${changePercent.toFixed(2)}%)，量比 ${volRatio.toFixed(2)}x`,
      passed: passRedKVolume,
    },
    {
      name: '法人籌碼達標',
      target: '近 10 日投信 > 0 張 或 近 5 日外資 > 0 張',
      actual: `投信10日 ${trustNet10d >= 0 ? '+' : ''}${Math.round(trustNet10d).toLocaleString()} 張｜外資5日 ${foreignNet5d >= 0 ? '+' : ''}${Math.round(foreignNet5d).toLocaleString()} 張`,
      passed: passInstitutional,
    },
    {
      name: '月營收年增成長',
      target: '最新月營收 YoY > 0%',
      actual:
        revenueYoY !== null
          ? `${revenueYoY >= 0 ? '+' : ''}${revenueYoY.toFixed(1)}%`
          : '無月營收資料（未通過）',
      passed: passRevenueYoY,
    },
    {
      name: '20MA 正乖離安全',
      target: '距 20MA 乖離 ≤ +12.0%',
      actual: ma20 > 0 ? `${bias20ma >= 0 ? '+' : ''}${bias20ma.toFixed(1)}%` : '無 20MA 資料',
      passed: passBiasSafe,
    },
    {
      name: '無爆量出貨警戒',
      target: '未觸發盤中最高 ≥ +4% 且自高回落 ≥ 3%',
      actual: isClimaxSellWarning
        ? `⚠️ 盤中最高 +${dayHighGainPct.toFixed(1)}% 後自高點回落 -${dropFromHighPct.toFixed(1)}%`
        : dayHighGainPct > 0
        ? `盤中最高 +${dayHighGainPct.toFixed(1)}%，回落 ${dropFromHighPct.toFixed(1)}%（安全）`
        : '無開高出貨長上影異常',
      passed: passNoClimaxSell,
    },
  ];

  const otherFivePassed =
    passMaTrend && passRedKVolume && passInstitutional && passRevenueYoY && passNoClimaxSell;

  let status: MomentumSignalStatus;
  let verdict: string;

  if (otherFivePassed && passBiasSafe) {
    status = 'ACTIONABLE_BUY';
    verdict = '✅ 6 項強勢動能條件全數通過（可進場布局），請嚴守 2×ATR20 停損紀律。';
  } else if (otherFivePassed && !passBiasSafe) {
    status = 'OVERHEATED_WAIT';
    verdict = `⚠️ 強勢過熱・等待拉回：基本面、籌碼與紅K出量皆達標，但距 20MA 正乖離達 +${bias20ma.toFixed(1)}%（超過 +12.0% 上限），嚴禁追高，等待回測 5MA/10MA 縮量再評估。`;
  } else {
    status = 'WATCH_ONLY';
    const failedNames = checks.filter((c) => !c.passed).map((c) => c.name);
    verdict = isClimaxSellWarning
      ? `🚨 爆量開高出貨警戒（自高點回落 -${dropFromHighPct.toFixed(1)}%），暫列觀望；未過項目：${failedNames.join('、')}。`
      : `👀 尚未符合強勢動能進場門檻（未過：${failedNames.join('、')}），建議先列觀察不急追。`;
  }

  return {
    status,
    isMatched: status === 'ACTIONABLE_BUY',
    checks,
    verdict,
    bias20ma,
    isClimaxSellWarning,
    dayHighGainPct,
    dropFromHighPct,
  };
}
