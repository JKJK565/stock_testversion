export interface MarketIndexItem {
  symbol: string;
  name: string;
  price: number;
  change: number;
  changePercent: number;
  prevClose: number;
  high?: number;
  low?: number;
  volume?: number; // 億元
  updateTime: string;
}

export interface USMarketItem {
  symbol: string;
  name: string;
  price: number;
  change: number;
  changePercent: number;
  prevClose: number;
  isHighRisk?: boolean;
  isExtremeMove?: boolean;
}

export interface MorningReport {
  sentiment: 'BULLISH' | 'NEUTRAL' | 'BEARISH';
  sentimentLabel: string;
  summary: string;
  suggestedPositionPct: number; // 建議持股水位 %
  tacticalAdvice: string[];
  keyFactors: {
    soxChangePct: number;
    tsmChangePct: number;
    wtxChangePct: number;
    dowChangePct: number;
    nasdaqChangePct: number;
  };
}

export interface MarketRegime {
  isBullish: boolean;
  taiexPrice: number;
  taiexMa20: number;
  taiexPrevMa20?: number;
  isMa20Falling?: boolean;
  taiexMa5?: number;
  taiexPrevMa5?: number;
  taiexChangePct?: number;
  taiexVolumeRatio5d?: number | null;
  isBearMarketBrake?: boolean;
  isMarketNotStabilized?: boolean;
  marketHoldCashMessage?: string;
  bearBrakeReason?: string;
  biasPct: number;
  suggestionText: string;
}

export type FeedSettlementStatus = 'INTRADAY' | 'SETTLING' | 'SETTLED';

export interface SectorBreadthItem {
  industry: string;
  up: number;
  down: number;
  flat: number;
  avgChangePct: number;
}

export interface MarketBreadthSummary {
  asOfDate: string;
  settlementStatus: FeedSettlementStatus;
  up: number;
  down: number;
  flat: number;
  total: number;
  untraded: number;
  upRatio: number;
  topSectors: SectorBreadthItem[];
  bottomSectors: SectorBreadthItem[];
  divergenceAlert: string | null;
  source: string;
}

export interface MarketOverviewResponse {
  taiex: MarketIndexItem | null;
  tpex: MarketIndexItem | null;
  wtx: MarketIndexItem | null;
  usIndices: {
    dow: USMarketItem | null;
    nasdaq: USMarketItem | null;
    sox: USMarketItem | null;
    tsm: USMarketItem | null;
    vix?: USMarketItem | null;
    tnx?: USMarketItem | null;
    btc?: USMarketItem | null;
  };
  morningReport: MorningReport | null;
  marketRegime?: MarketRegime;
  marketBreadth?: MarketBreadthSummary | null;
  timestamp: string;
}

export interface ScreenerStockItem {
  symbol: string;
  name: string;
  industry: string;
  market: '上市' | '上櫃';
  price: number;
  change: number;
  changePercent: number;
  prevClose: number;
  volume: number; // 當日成交量 (張)
  volumeAvg5d: number; // 5日均量 (張)
  volumeRatio: number; // 量能倍數 (volume / volumeAvg5d)
  ma5: number;
  ma10: number;
  ma20: number;
  bias20ma: number; // 偏離 20MA 乖離率 %
  weeklyLow: number; // 當周最低價
  isBullishMa: boolean; // 5MA > 10MA > 20MA && price >= 20MA
  isVolumeExpanding: boolean; // volume >= volumeAvg5d * 1.2
  isTrustAccumulating: boolean; // consecutiveTrustDays >= 2
  isOverheated: boolean; // bias20ma > 10%
  isMajorLocked: boolean; // foreignNet > 0 && trustNet > 0
  consecutiveTrustDays: number; // 投信連續買超天數
  foreignNetLots: number | null; // 外資今日買賣超 (張，無數據時為 null，嚴禁偽造為 0)
  trustNetLots: number; // 投信今日買賣超 (張)
  dealerNetLots: number | null; // 自營商今日買賣超 (張，無數據時為 null，嚴禁偽造為 0)
  // 波段交易策略錨定
  isMatched: boolean; // 完全符合條件
  isIntradaySignal?: boolean; // 🟢 盤中即時進場訊號
  isVerifiedByTrust?: boolean; // 🔵 盤後投信確認大買
  estVolume?: number; // 盤中預估全天成交量 (張)
  estVolumeRatio?: number; // 預估成交量比 (estVolume / volumeAvg5d)
  atr20?: number; // 20日平均真實波動度
  atrPct?: number; // 20日 ATR 波動度百分比 %
  industryTheme?: string; // 聚焦產業白名單主題
  isPriorityWhiteList?: boolean; // 符合優先聚焦產業白名單
  suggestedEntryPrice: number;
  stopLossPrice: number;
  targetPrice: number;
  riskRewardRatio: number;
  actionNote: string;
  updateTime?: string; // 即時撮合時間
  // 量化買入評分系統 (0 ~ 100分)
  buyRatingScore?: number;
  buyRatingLevel?: 'STRONG_BUY' | 'BUY' | 'ACCUMULATE' | 'HOLD_WATCH';
  buyRatingLabel?: string;
  buyRatingStars?: string;
  buyRatingBreakdown?: BuyRatingBreakdown;
  alphaToday?: number; // 相對大盤超額報酬 % (changePercent - taiexChangePercent)
  // RSI(14) + ADX(14) (+DI > -DI) + 1年 Beta 指標
  rsi14?: number;
  adx14?: number;
  plusDI?: number;
  minusDI?: number;
  beta1Y?: number;
  isGoldenBreakout?: boolean; // 黃金起漲訊號 (45<=rsi<=65, 20<=adx<=30, +DI>-DI, price>=20MA, vol>=1.5x)
  // 進場戰術類型與說明
  entryTactic?: EntryTactic;
  entryTacticLabel?: string;
  entryActionNote?: string;
  // v3.6.0 持有週期、移動停利線與進階籌碼門檻
  holdingPeriodLabel?: string;
  trailingStopLabel?: string;
  trailingStopPrice?: number;
  hardStopPct?: number;
  trustNet10d?: number;
  foreignNet5d?: number;
  instNet5d?: number;
  consecutiveForeignDays?: number;
  // v4.0.0 外資鎖碼池與族群資金熱度標記
  isForeignLocked?: boolean;
  chipSourceTag?: 'JOINT_LOCKED' | 'TRUST_ADOPTED' | 'FOREIGN_LOCKED';
  isHotSector?: boolean;
  // v4.2.0 高當沖/隔日沖籌碼防雷標記
  dayTradingRatio?: number | null;
  isHighDayTrading?: boolean;
  dayTradingWarning?: string;
  // v4.3.0 日 KD(9,3,3) 指標
  kdK?: number;
  kdD?: number;
  isKdGoldenCrossLow?: boolean;
  // v5.5.0 客觀量化市場結構與週線距上週高點距離
  marketStructure?: MarketStructureResult | null;
  // v5.6.2 最新已公告單月營收年增率 YoY%
  revenueYoY?: number;
  // v5.6.3 統一強勢動能引擎審查狀態與當日最高價
  dayHigh?: number;
  momentumStatus?: 'ACTIONABLE_BUY' | 'OVERHEATED_WAIT' | 'WATCH_ONLY';
}

export type MarketStructureState =
  | 'UPTREND'
  | 'REVERSAL'
  | 'CONSOLIDATION'
  | 'BREAKDOWN'
  | 'DOWNTREND';

export type WeeklyStatus = 'BROKEN_OUT' | 'NEAR_HIGH' | 'MID_RANGE' | 'FAR_BELOW';

export interface MarketStructureResult {
  state: MarketStructureState;
  stateLabel: string;
  shortTag: string;
  structureSupport: number | null;
  lastSwingHigh: number | null;
  prevSwingLow: number | null;
  prevSwingHigh: number | null;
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

export interface HotSectorItem {
  industryTheme: string;
  advancingCount: number;
  totalCount: number;
  avgChangePct: number;
  isStrongCluster: boolean;
  source?: 'fugle' | 'pool';
  sectorCode?: string;
  matchKeywords?: string[];
}

export type EntryTactic = 'PULLBACK_BUY' | 'BREAKOUT_BUY' | 'WAIT_PULLBACK' | 'BEARISH_BROKEN' | 'EARLY_REBOUND';

export interface BuyRatingBreakdown {
  chip: number;
  chipMax: number; // 35
  tech: number;
  techMax: number; // 30
  safety: number;
  safetyMax: number; // 20
  momentum: number;
  momentumMax: number; // 15
}

export type ScreenerMode = 'intraday' | 'after_hours';

export interface ScreenerResponse {
  cachedAt: string;
  cacheExpiresInSeconds: number;
  totalScanned: number;
  totalMatched: number;
  screenerList: ScreenerStockItem[];
  allStocks: ScreenerStockItem[];
  hotSectors?: HotSectorItem[];
  hotSectorsSource?: 'fugle' | 'pool';
  mode: ScreenerMode;
  modeLabel: string;
  isMarketOpen: boolean;
  marketStatusText: string;
  marketRegime?: MarketRegime;
  isBearMarketBrake?: boolean;
  bearBrakeMessage?: string;
  lastUpdated?: string;
}

export type TurnaroundTier = 'RIGHT_BUY' | 'LEFT_PROBE' | 'WATCH_POOL';

export interface TurnaroundStockItem {
  symbol: string;
  name: string;
  industry: string;
  market: '上市' | '上櫃';
  price: number;
  change: number;
  changePercent: number;
  prevClose: number;
  volume?: number; // 即時累計成交張數
  updateTime?: string; // 即時撮合時間
  yearLow: number;
  yearHigh: number;
  positionPct: number; // 位階百分比 (例如 18.0)
  positionLabel: string; // 例如: "處於近一年 18% 低檔區"
  latestRevenueMonth: number;
  revenueYoY: number; // 最新月營收年增率 %
  eps4Q: number | null; // 近四季累計 EPS
  isProfitable: boolean; // eps4Q > 0
  isRevGrowing: boolean; // revenueYoY >= 5%
  isLowBase: boolean; // positionPct <= 35%
  isSafeBottom: boolean; // 近 20 天未破新低，均線打底
  isTurnaroundMatched: boolean; // 同時符合四大條件
  catalyst: string; // 轉型爆發題材說明
  stopLossPrice: number; // 建議防守價 (跌破年最低點出場)
  targetPrice?: number; // 潛在獲利目標價
  suggestedEntryPrice?: number; // 建議低接/進場價
  actionNote: string;
  atr20?: number; // 20日平均真實波動度
  atrPct?: number; // 20日 ATR 波動度百分比 % (必須 >= 1.8%)
  volumeAvg5d?: number; // 5日平均成交量 (必須 > 1,000張)
  ma20?: number; // 20MA
  ma5?: number; // 5MA
  industryTheme?: string; // 聚焦產業白名單主題
  isPriorityWhiteList?: boolean; // 符合優先聚焦產業白名單
  // 量化買入評分系統 (0 ~ 100分)
  buyRatingScore?: number;
  buyRatingLevel?: 'STRONG_BUY' | 'BUY' | 'ACCUMULATE' | 'HOLD_WATCH';
  buyRatingLabel?: string;
  buyRatingStars?: string;
  buyRatingBreakdown?: BuyRatingBreakdown;
  alphaToday?: number; // 相對大盤超額報酬 % (changePercent - taiexChangePercent)
  // RSI(14) + ADX(14) (+DI > -DI) + 1年 Beta 指標
  rsi14?: number;
  adx14?: number;
  plusDI?: number;
  minusDI?: number;
  beta1Y?: number;
  isGoldenBreakout?: boolean;
  // 進場戰術類型與說明
  entryTactic?: EntryTactic;
  entryTacticLabel?: string;
  entryActionNote?: string;
  // v3.6.0 低基期分級買點、持有週期、停損線與累計營收
  turnaroundTier?: TurnaroundTier;
  turnaroundTierLabel?: string;
  holdingPeriodLabel?: string;
  trailingStopLabel?: string;
  trailingStopPrice?: number;
  positionSizingHint?: string;
  cumulativeRevenueYoY?: number | null;
  trustNet5d?: number;
  foreignNet5d?: number;
  // v4.2.0 高當沖/隔日沖籌碼防雷標記
  dayTradingRatio?: number | null;
  isHighDayTrading?: boolean;
  dayTradingWarning?: string;
  // v4.3.0 日 KD(9,3,3) 指標
  kdK?: number;
  kdD?: number;
  isKdGoldenCrossLow?: boolean;
  // v5.5.0 客觀量化市場結構與週線距上週高點距離
  marketStructure?: MarketStructureResult | null;
}

export interface TurnaroundScreenerResponse {
  cachedAt: string;
  cacheExpiresInSeconds: number;
  totalScanned: number;
  totalMatched: number;
  screenerList: TurnaroundStockItem[];
  allStocks: TurnaroundStockItem[];
  lastUpdated?: string;
  isRealtime?: boolean;
  mode?: ScreenerMode;
  modeLabel?: string;
  isMarketOpen?: boolean;
  marketStatusText?: string;
  marketRegime?: MarketRegime;
}

export interface MorningBriefingResponse {
  isGenerated?: boolean;
  date?: string;
  markdown?: string;
  generatedAt?: string;
  model?: string;
  cachedAt?: string;
  expiresInSeconds?: number;
  dailyDate?: string;
  isDailyCached?: boolean;
  status?: 'COMPLETED' | 'PENDING';
  statusMessage?: string;
  isPast830?: boolean;
  isPast900?: boolean;
  source?: string;
}

export interface OfficialDispositionInfo {
  symbol: string;
  period: string;
  reason: string;
}

export interface PortfolioStockItem {
  id: string;
  symbol: string;
  name: string;
  entryPrice: number;
  sharesLots: number; // 張數 (1張 = 1000股)
  stopLossPrice: number;
  targetPrice: number;
  entryDate: string;
  notes?: string;
  strategyType?: 'momentum' | 'turnaround';
  // Dynamic computed fields based on current market price
  currentPrice?: number;
  highestPriceSinceEntry?: number;
  change?: number;
  changePercent?: number;
  updateTime?: string;
  unrealizedPL?: number; // 毛損益金額 (TWD)
  returnPct?: number; // 毛報酬率 %
  feeDiscount?: number; // 手續費折數 (例如 60 代表 6 折，預設 60；100 代表無折扣原價)
  feeCostTotal?: number; // 預估總交易成本 (買進手續費 + 賣出手續費 + 0.3% 證交稅)
  netPL?: number; // 實拿淨損益 = 毛損益 - feeCostTotal
  netReturnPct?: number; // 淨報酬率 %
  isStopLossTriggered?: boolean;
  isTargetTriggered?: boolean;
  // Health Evaluation Details
  ma5?: number;
  ma10?: number;
  ma20?: number;
  trustNetBuyDays?: number;
  trustNetBuyLots?: number;
  decisionRating?: 'BUY' | 'HOLD' | 'TRIM' | 'SELL' | 'SHAKEOUT_HOLD' | 'CONFIRMED_STOP_LOSS';
  healthAlerts?: WatchlistAlertDetail[];
  diagnosticNote?: string;
  volumeLots?: number;
  volumeAvg5d?: number;
  foreignNetLots?: number;
  marginChangeLots?: number;
  dispositionLight?: 'GREEN_HOLD' | 'YELLOW_TRIM' | 'RED_EXIT';
  dispositionLabel?: string;
  dispositionReason?: string;
  holdingTradingDays?: number;
  revenueYoY?: number | null;
  negativeNewsHits?: string[];
  officialDisposition?: OfficialDispositionInfo | null;
  marketStructure?: MarketStructureResult | null;
}

export interface WatchRadarItem {
  symbol: string;
  name: string;
  strategyType: 'momentum' | 'turnaround';
  targetEntryPrice: number;
  stopLossPrice: number;
  addedAt: string;
  note?: string;
  targetPrice?: number;
  volumeAvg5d?: number;
  marketStructure?: MarketStructureResult | null;
}

export interface WatchlistAlertDetail {
  type: 'STOP_LOSS' | 'RATING_BEARISH' | 'MA_BEARISH' | 'TRUST_SELLING' | 'SHAKEOUT_HOLD' | 'CONFIRMED_STOP_LOSS';
  title: string;
  description: string;
  severity: 'danger' | 'warning' | 'info' | 'success' | 'shakeout';
}

export interface WatchlistStockDiagnostic {
  symbol: string;
  name: string;
  price: number;
  change: number;
  changePercent: number;
  ma5: number;
  ma10: number;
  ma20: number;
  volumeLots: number;
  volumeAvg5d: number;
  volumeRatio: number;
  trustNetLots: number;
  foreignNetLots: number;
  marginChangeLots: number;
  isBrokenMa20: boolean;
  dropBelowMa20Pct: number;
  decisionRating: 'BUY' | 'HOLD' | 'TRIM' | 'SELL' | 'SHAKEOUT_HOLD' | 'CONFIRMED_STOP_LOSS';
  diagnosticTitle: string;
  diagnosticNote: string;
  severity: 'danger' | 'warning' | 'info' | 'success';
  // v3.6.0 每日 21:30 續抱/減碼/出場燈號診斷
  holdingTradingDays?: number;
  unrealizedPnlPct?: number;
  foreignNet5d?: number;
  trustNet5d?: number;
  revenueYoY?: number | null;
  negativeNewsHits?: string[];
  dispositionLight?: 'GREEN_HOLD' | 'YELLOW_TRIM' | 'RED_EXIT';
  dispositionLabel?: string;
  dispositionReason?: string;
}

export interface WatchlistBriefingResponse {
  isGenerated: boolean;
  date: string;
  markdown?: string;
  model?: string;
  generatedAt?: string;
  cachedAt?: string;
  diagnostics?: Record<string, WatchlistStockDiagnostic>;
  status?: 'COMPLETED' | 'NO_STOCKS' | 'PENDING';
  statusMessage?: string;
  isPast2130?: boolean;
  message?: string;
  source?: string;
}

export interface BrokerTradeItem {
  name: string;
  buyLots: number;
  sellLots: number;
  netLots: number;
  totalLots: number;
  buyAmount: number;
  sellAmount: number;
  netAmount: number; // 買賣超金額 (正為買超，負為賣超)
  totalAmount: number;
  netAmountFormatted: string; // e.g. "+19.41 億元" or "-47.24 億元"
  totalAmountFormatted: string;
  action: 'BUY' | 'SELL' | 'NEUTRAL';
  volumeRatioPct?: number; // 佔個股成交量比重 %
}

export interface BrokerTradingSummary {
  symbol: string;
  majorBuyLots: number;
  majorSellLots: number;
  majorNetLots: number;
  majorNetAmount: number;
  majorNetAmountFormatted: string;
  volumeRate: number; // 買賣超佔成交量 %
  topBrokersByVolume: BrokerTradeItem[]; // 最近 5 日成交量最大的前 5 家券商買賣超金額
  topBuyBrokers: BrokerTradeItem[];
  topSellBrokers: BrokerTradeItem[];
  sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  sentimentLabel: string;
  analysis: string;
  updatedAt: string;
  netTop5Lots?: number;
  netTop5Amount?: number;
  shortTermBrokersSelling?: string[];
}

export interface StockDetailResponse {
  symbol: string;
  name: string;
  price: number;
  change: number;
  changePercent: number;
  prevClose: number;
  volume: number;
  updateTime: string;
  industry?: string;
  industryTheme?: string;
  isPriorityWhiteList?: boolean;
  ma5?: number;
  ma10?: number;
  ma20?: number;
  bias20ma?: number;
  stopLossPrice?: number;
  atr20?: number;
  atrPct?: number;
  hasCorporateActionAdjusted?: boolean;
  marketStructure?: MarketStructureResult | null;
  prices?: any[];
  chips?: any[];
  brokerTrading?: BrokerTradingSummary | null;
  dayTradingRatio?: number | null;
  isHighDayTrading?: boolean;
  dayTradingWarning?: string;
  officialDisposition?: OfficialDispositionInfo | null;
}

export interface NotificationItem {
  id: string;
  stockSymbol: string;
  stockName: string;
  type: 'danger' | 'warning' | 'info' | 'success' | 'shakeout';
  title: string;
  message: string;
  alertType: 'STOP_LOSS' | 'RATING_BEARISH' | 'MA_BEARISH' | 'TRUST_SELLING' | 'SHAKEOUT_HOLD' | 'CONFIRMED_STOP_LOSS' | 'GENERAL';
  timestamp: string;
  isRead: boolean;
}

export interface KlineData {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  ma5?: number;
  ma10?: number;
  ma20?: number;
  ma60?: number;
  bbUpper?: number;
  bbMiddle?: number;
  bbLower?: number;
}

export interface FibonacciLevel {
  level: number;
  price: number;
  label: string;
}

export interface SupplyDemandZone {
  type: 'supply' | 'demand';
  high: number;
  low: number;
  label: string;
}

export interface DecisionSignal {
  type: 'BUY' | 'SELL' | 'HOLD';
  title: string;
  description: string;
}

export interface DecisionVerdict {
  action: 'BUY' | 'SELL' | 'HOLD';
  score: number;
  reasons: string[];
}

export interface EntryTimingEvaluation {
  score: number;
  suitability: EntryTimingSuitability;
  reasons: string[];
}

export type EntryTimingSuitability = 'EXCELLENT' | 'GOOD' | 'NEUTRAL' | 'POOR' | 'AVOID';

export interface DailyChips {
  date: string;
  foreignNetLots: number;
  trustNetLots: number;
  dealerNetLots: number;
}

// ---------------------------------------------------------------------------
// 操盤手資金管理與歷史平倉交易日記 (Trade Diary)
// ---------------------------------------------------------------------------
export interface TradeRecordItem {
  id: string;
  symbol: string;
  name: string;
  strategyType?: string; // 'momentum' | 'turnaround' | 'custom'
  entryPrice: number;
  exitPrice: number;
  sharesLots: number; // 張數 (1張 = 1000股)
  entryDate: string; // YYYY-MM-DD
  exitDate: string; // YYYY-MM-DD
  exitType: 'TAKE_PROFIT' | 'STOP_LOSS' | 'MANUAL';
  realizedPL: number; // 已實現損益 (TWD)
  returnPct: number; // 報酬率 %
  holdingDays: number;
  feeDiscount?: number; // 券商手續費折數 % (例如 60 代表 6 折)
  feeCostTotal?: number; // 交易稅費總額 (買賣手續費低消20 + 0.3%證交稅)
  netPL?: number; // 實拿淨已實現損益 (扣除稅費)
  netReturnPct?: number; // 實拿淨報酬率 %
  notes?: string;
}

export interface UserSettings {
  initialCapital: number;
}

export interface UserPortfolioResponse {
  initialCapital: number;
  portfolio: PortfolioStockItem[];
  tradeHistory: TradeRecordItem[];
  syncStatus?: {
    connected: boolean;
    provider: 'supabase' | 'local_store';
    message: string;
  };
}

// ---------------------------------------------------------------------------
// 個股量化策略健檢 (Stock Strategy Audit)
// ---------------------------------------------------------------------------
export interface StrategyCheckItem {
  name: string;
  target: string;
  actual: string;
  passed: boolean;
  note?: string;
}

export interface StrategyAuditResponse {
  symbol: string;
  name: string;
  price: number;
  change: number;
  changePercent: number;
  prevClose: number;
  volume: number; // 當日即時張數
  volumeAvg5d: number; // 5日均量
  volumeRatio: number; // 量能倍數
  ma5: number;
  ma10: number;
  ma20: number;
  bias20ma: number; // 20MA乖離率 %
  atr20: number;
  atrPct: number;
  industry: string;
  industryTheme: string;
  isPriorityWhiteList: boolean;
  updateTime: string;
  // 1. 強勢動能突破策略
  momentum: {
    status?: 'ACTIONABLE_BUY' | 'OVERHEATED_WAIT' | 'WATCH_ONLY';
    isMatched: boolean;
    verdict: string;
    checks: StrategyCheckItem[];
    trustNetLots10d: number;
    foreignNetLots5d?: number;
    isBullishMa: boolean;
    isVolumeExpanding: boolean;
    isBiasSafe: boolean;
  };
  // 2. 低基期價值轉型策略
  turnaround: {
    turnaroundTier?: TurnaroundTier;
    turnaroundTierLabel?: string;
    isTurnaroundMatched?: boolean;
    isMatched: boolean;
    verdict: string;
    checks: StrategyCheckItem[];
    positionPct: number;
    yearHigh: number;
    yearLow: number;
    isLowBase: boolean;
    isSafeBottom: boolean;
    bias20ma?: number;
    revenueYoY: number;
    eps4Q: number | null;
    isProfitable: boolean;
    isRevGrowing: boolean;
    holdingPeriodLabel?: string;
    trailingStopLabel?: string;
    trailingStopPrice?: number;
    positionSizingHint?: string;
  };
  // 3. 籌碼屬性定調
  chipsAttribute: {
    badge: string; // e.g. "💎 投信波段認養股"
    badgeColor: 'emerald' | 'amber' | 'rose' | 'slate';
    description: string;
    trustNetLotsToday: number;
    foreignNetLotsToday: number;
    marginChangeLotsToday: number;
    majorConcentration5dPct?: number;
    topBuyBroker?: string;
  };
  officialDisposition?: OfficialDispositionInfo | null;
  timestamp: string;
}

// ---------------------------------------------------------------------------
// v5.7.0 微台指（TMF）關鍵價位與順勢作戰卡雷達 (Futures Radar)
// ---------------------------------------------------------------------------
export type FuturesDailyDirection = 'LONG' | 'SHORT' | 'RANGE';
export type FuturesKeyLevelSide = 'RESISTANCE' | 'SUPPORT';
export type FuturesActionBias =
  | 'SHORT_WATCH'
  | 'LONG_WATCH'
  | 'SHORT_TRIM_WATCH'
  | 'LONG_TRIM_WATCH';

export interface Futures60mIndicators {
  available: boolean;
  ma5: number | null;
  ma20: number | null;
  ma60: number | null;
  atr14: number | null;
  volRatio: number | null;
  barCount: number;
  fetchedAt: string | null;
}

export interface FuturesBattleCard {
  levelKey: string;
  levelName: string;
  levelPrice: number;
  side: FuturesKeyLevelSide;
  diffPts: number;
  absDistancePts: number;
  dailyDirection: FuturesDailyDirection;
  actionBias: FuturesActionBias;
  actionLabel: string;
  actionDetail: string;
  entryZoneLow: number;
  entryZoneHigh: number;
  entryZoneText: string;
  stopDistancePts: number;
  stopLossPrice: number;
  riskPerLotTwd: number;
  isHighVolatilityWarning: boolean;
  volatilityNote?: string;
  target1Price: number;
  target1Pts: number;
  swingTargetPrice: number;
  swingTargetName: string;
  swingTargetNote: string;
}

export interface FuturesKeyLevelWithCard {
  key: string;
  name: string;
  category: '60M_MA' | 'DAILY_PIVOT' | 'PREV_DAY_HL';
  price: number;
  diffPts: number;
  absDistancePts: number;
  side: FuturesKeyLevelSide;
  battleCard: FuturesBattleCard;
}

export interface FuturesTradingWindowStatus {
  isActive: boolean;
  isMutedZone: boolean;
  session: 'DAY' | 'NIGHT' | 'MUTED' | 'CLOSED';
  label: string;
  muteReason?: string;
  taipeiTimeStr: string;
}

export interface FuturesRadarResponse {
  symbol: string;
  name: string;
  priceSource: string;
  price: number;
  change: number;
  changePercent: number;
  updateTime: string;
  dailyDirection: FuturesDailyDirection;
  dailyDirectionLabel: string;
  dailyDirectionNote: string;
  dailyLevels: {
    latestClose: number;
    ma20: number;
    prevMa20: number;
    pivotPoint: number;
    resistance1: number;
    support1: number;
    prevHigh: number;
    prevLow: number;
  };
  indicators60m: Futures60mIndicators;
  triggerBandPts: number;
  nearestResistances: FuturesKeyLevelWithCard[];
  nearestSupports: FuturesKeyLevelWithCard[];
  tradingWindow: FuturesTradingWindowStatus;
  updatedAt: string;
}
