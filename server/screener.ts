import 'dotenv/config';
import path from 'path';
import fs from 'fs';
import {
  marketCache,
  fetchYahooTaiwanIndex,
  fetchRealtimeTWSEIndices,
  fetchFugleSectorIndices,
  getMarketRegime,
  type MarketRegime,
} from './marketData';
import { computeInitialStopLoss } from './exits';
import {
  sanitizeAndAdjustKlines,
  type KlineSource,
  type RawKlineBar,
  type SanitizedKlineBar,
} from './klineGuard';
import {
  analyzeMarketStructure,
  type MarketStructureResult,
  type StructureKlineBar,
} from './marketStructure';
import {
  evaluateMomentumSignal,
  type MomentumSignalStatus,
} from './momentumEngine';

// FinMind API Configuration: prioritized from environment variable
const FINMIND_TOKEN = process.env.FINMIND_TOKEN || '';

// =========================================================================
// Dependency Injection from server.ts (hoisted functions only to avoid TDZ)
// =========================================================================

export interface ScreenerDeps {
  getTaipeiMarketStatus: () => {
    isIntradayTrading: boolean;
    dateString: string;
    timeString: string;
    elapsed: number;
    [key: string]: any;
  };
  fetchWithTimeout: (url: string, options?: RequestInit, timeoutMs?: number) => Promise<globalThis.Response>;
  safeParseJsonResponse: <T = any>(res: globalThis.Response, endpointLabel?: string) => Promise<T | null>;
  getStockName: (code: string, fallback?: string) => string;
  isBlacklistedStock: (code: string, rawName?: string) => boolean;
  isFinancialStock: (code: string, name?: string) => boolean;
  getStockIndustryTheme: (code: string, rawName?: string) => { industryTheme: string; isPriorityWhiteList: boolean };
  calculateATR20Pct: (
    closes: number[],
    highs: number[] | undefined,
    lows: number[] | undefined,
    currentPrice: number
  ) => { atr20: number; atrPct: number };
  calculateRSI14: (histCloses: number[], curPrice?: number) => number;
  calculateADX14: (
    histHighs: number[] | undefined,
    histLows: number[] | undefined,
    histCloses: number[],
    curPrice?: number
  ) => { adx14: number; plusDI: number; minusDI: number };
  calculateKD9: (
    histHighs: number[] | undefined,
    histLows: number[] | undefined,
    histCloses: number[],
    curPrice?: number
  ) => { k: number; d: number; prevK: number; prevD: number; isKdGoldenCrossLow: boolean };
  getTaiex1YHistoricalCloses: () => Promise<number[]>;
  calculateBeta1Y: (stockCloses: number[], taiexCloses: number[]) => number;
  calculateMovingAverage: (
    history: number[],
    period: number,
    curPrice: number,
    isIntraday: boolean,
    lastDataDate?: string,
    todayDate?: string
  ) => number;
  estimateIntradayVolume: (curVolumeLots: number, elapsedMinutes: number) => number;
  fetchRecentTradingDates: () => Promise<string[]>;
  fetchDayInstitutional: (
    dateStr: string
  ) => Promise<
    Map<
      string,
      {
        foreignNetLots: number | null;
        trustNetLots: number;
        dealerNetLots: number | null;
        market: '上市' | '上櫃';
      }
    >
  >;
  getCachedOrFreshTrustBuys: (forceRefresh?: boolean) => Promise<
    Array<{
      code: string;
      name: string;
      day1TrustLots: number;
      day2TrustLots: number;
      totalTrustLots: number;
      trustNet5d: number;
      trustNet10d: number;
      foreignNet5d: number;
      instNet5d: number;
      consecutiveForeignDays: number;
      market: '上市' | '上櫃';
      foreignNetLots: number | null;
      dealerNetLots: number | null;
      consecutiveTrustDays: number;
    }>
  >;
  fetchBatchTWSEMisQuotes: (
    codes: string[]
  ) => Promise<
    Map<string, { price: number; open?: number; high?: number; low?: number; prevClose: number; volumeLots: number; time: string; name: string }>
  >;
  getStockHistoricalKlines: (
    code: string,
    todayTaipeiDate: string
  ) => Promise<{
    dates?: string[];
    opens?: number[];
    closes: number[];
    highs?: number[];
    lows?: number[];
    volumes: number[];
    lastDataDate?: string;
    source?: KlineSource;
    hasCorporateActionAdjusted?: boolean;
  } | null>;
  fetchStockDayTradingRatio: (
    symbol: string,
    settledVolumeLots: number,
    volumeByDate?: Map<string, number>
  ) => Promise<{ dayTradingRatio: number | null; dayTradingLots: number; date: string }>;
  fetchDispositionStockMap: () => Promise<Map<string, { symbol: string; period: string; reason: string }>>;
}

let screenerDeps: ScreenerDeps | null = null;

export function registerScreenerDeps(deps: ScreenerDeps) {
  screenerDeps = deps;
}

function getDeps(): ScreenerDeps {
  if (!screenerDeps) {
    throw new Error('[Screener] Dependencies not registered. Call registerScreenerDeps() first.');
  }
  return screenerDeps;
}

// =========================================================================
// Liquidity Filter & Screener Types / Caches
// =========================================================================

/**
 * v3.8.1 雙重流動性濾網（依股價分級同時驗證 5 日均量張數 + 5 日均成交金額）
 * - 股價 < 100 元：5 日均量 >= 3,000 張 且 5 日均成交金額 >= 1.5 億元
 * - 股價 >= 100 元：5 日均量 >= 1,500 張 且 5 日均成交金額 >= 2.0 億元
 */
export function passesLiquidityFilter(price: number, volumeAvg5d: number): boolean {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(volumeAvg5d) || volumeAvg5d <= 0) {
    return false;
  }
  const avgTurnover5d = price * volumeAvg5d * 1000;
  if (price < 100) {
    return volumeAvg5d >= 3000 && avgTurnover5d >= 150_000_000;
  }
  return volumeAvg5d >= 1500 && avgTurnover5d >= 200_000_000;
}

export type ScreenerMode = 'intraday' | 'after_hours';

export interface ScreenerStockItem {
  symbol: string;
  name: string;
  industry: string;
  market: '上市' | '上櫃';
  price: number;
  openPrice?: number;
  dayHigh?: number;
  change: number;
  changePercent: number;
  prevClose: number;
  volume: number; // 當日成交量 (張)
  volumeAvg5d: number; // 5日均量 (張)
  volumeRatio: number; // 量能倍數 (volume / volumeAvg5d)
  estVolume?: number; // 盤中預估全日成交量 (張)
  estVolumeRatio?: number; // 預估成交量 / 5日均量
  updateTime?: string; // 即時行情撮合時間
  ma5: number;
  ma10: number;
  ma20: number;
  bias20ma: number; // 偏離 20MA 乖離率 %
  weeklyLow: number; // 當周最低價
  isBullishMa: boolean; // 5MA > 10MA > 20MA && price >= 20MA
  isVolumeExpanding: boolean; // 盤中 estVolume > volumeAvg5d * 1.3 或盤後 volume > volumeAvg5d * 1.3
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
  isVerifiedByTrust?: boolean; // 🔵 盤後投信正式大買確認
  atr20?: number; // 20日平均真實波動度
  atrPct?: number; // 20日 ATR 波動度百分比 %
  industryTheme?: string; // 聚焦產業白名單主題
  isPriorityWhiteList?: boolean; // 符合優先聚焦產業白名單
  suggestedEntryPrice: number;
  stopLossPrice: number;
  targetPrice: number;
  riskRewardRatio: number;
  actionNote: string;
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
  // v5.5.0 客觀量化市場結構 (HH/HL、結構破壞) 與週線距上週高點距離
  marketStructure?: MarketStructureResult;
  // v5.6.2 最新已公告單月營收年增率 YoY%（強勢動能選股必要硬門檻：> 0%）
  revenueYoY?: number;
  // v5.6.3 統一強勢動能引擎審查狀態
  momentumStatus?: MomentumSignalStatus;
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
  openPrice?: number;
  change: number;
  changePercent: number;
  prevClose: number;
  volume?: number; // 即時累計成交張數
  updateTime?: string; // 即時撮合時間
  yearLow: number;
  yearHigh: number;
  positionPct: number;
  positionLabel: string;
  latestRevenueMonth: number;
  revenueYoY: number;
  eps4Q: number | null;
  isProfitable: boolean;
  isRevGrowing: boolean;
  isLowBase: boolean;
  isSafeBottom: boolean;
  isTurnaroundMatched: boolean;
  catalyst: string;
  stopLossPrice: number;
  targetPrice?: number;
  suggestedEntryPrice?: number;
  actionNote: string;
  atr20?: number; // 20日平均真實波動度
  atrPct?: number; // 20日 ATR 波動度百分比 % (必須 >= 1.8%)
  volumeAvg5d?: number; // 5日平均成交量 (張)
  volumeRatio?: number; // 當日量比
  estVolumeRatio?: number; // 盤中預估量比
  ma20?: number; // 20MA
  ma10?: number; // 10MA
  ma5?: number; // 5MA
  bias20ma?: number; // 20MA 乖離率 %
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
  instNet5d?: number;
  trustNet10d?: number;
  // v4.2.0 高當沖/隔日沖籌碼防雷標記
  dayTradingRatio?: number | null;
  isHighDayTrading?: boolean;
  dayTradingWarning?: string;
  // v4.3.0 日 KD(9,3,3) 指標（LEFT_PROBE 低檔金叉確認）
  kdK?: number;
  kdD?: number;
  isKdGoldenCrossLow?: boolean;
  // v5.5.0 客觀量化市場結構 (HH/HL、結構破壞) 與週線距上週高點距離
  marketStructure?: MarketStructureResult;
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

export interface BuyRatingResult {
  score: number;
  level: 'STRONG_BUY' | 'BUY' | 'ACCUMULATE' | 'HOLD_WATCH';
  label: string;
  stars: string;
  breakdown: BuyRatingBreakdown;
}

export interface ScanAllResult {
  allStocks: ScreenerStockItem[];
  matchedList: ScreenerStockItem[];
  hotSectors: HotSectorItem[];
  hotSectorsSource: 'fugle' | 'pool';
  mode: ScreenerMode;
  modeLabel: string;
  isMarketOpen: boolean;
  marketStatusText: string;
  isBearMarketBrake?: boolean;
  bearBrakeMessage?: string;
}

export interface MarketRevenueSnapshot {
  code: string;
  name: string;
  revenueYoY: number;
  cumulativeRevenueYoY?: number | null;
  revenue: number;
  revenueMonth: number;
  revenueYear: number;
}

export interface TurnaroundStockHistory {
  code: string;
  name?: string;
  date: string;
  lastDataDate?: string;
  dates?: string[];
  opens?: number[];
  closes: number[];
  highs: number[];
  lows: number[];
  volumes?: number[];
  revenueYoY: number;
  latestRevMonth: number;
  sumEps: number | null;
  sanitizedV52?: boolean;
}

// In-Memory Caches & True Singleflight In-Flight Locks (prevents cold-start duplicate scans / 512MB OOM)
export let screenerCache: { data: ScreenerResponse; cachedAt: number; expireAt: number } | null = null;
export const SCREENER_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes cache for screener
let isScreenerRunning = false;
let screenerInFlight: Promise<ScreenerResponse> | null = null;
export let lastScreenerRunTime = 0;

export let turnaroundCache: { data: TurnaroundScreenerResponse; cachedAt: number; expireAt: number } | null = null;
export const TURNAROUND_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes cache
let isTurnaroundRunning = false;
let turnaroundInFlight: Promise<TurnaroundScreenerResponse> | null = null;
export let lastTurnaroundRunTime = 0;

let allMarketRevenueCache: { data: MarketRevenueSnapshot[]; expireAt: number } | null = null;
let allMarketRevenueInFlight: Promise<MarketRevenueSnapshot[]> | null = null;
const ALL_MARKET_REVENUE_TTL_MS = 30 * 60 * 1000; // 30 minutes

let scanTrustBuysInFlight: Promise<ScanAllResult> | null = null;

/**
 * 分批並行執行器：限制同時飛行中的網路請求與 JSON 解析數量，壓低 512MB 容器記憶體峰值
 * 批次間以 setImmediate 短暫讓出 event loop（協助 GC 與維持 /api/health 秒回）
 */
async function runInBatches<T, R>(
  items: T[],
  batchSize: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const safeBatch = Math.max(1, batchSize);
  const results: R[] = [];
  for (let i = 0; i < items.length; i += safeBatch) {
    const batch = items.slice(i, i + safeBatch);
    const batchResults = await Promise.all(batch.map(worker));
    results.push(...batchResults);
    if (i + safeBatch < items.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return results;
}

export const turnaroundHistCache: Map<string, TurnaroundStockHistory> = new Map();
const TURNAROUND_HIST_CACHE_FILE = path.join(process.cwd(), '.cached_turnaround_hist.json');

// =========================================================================
// Rating & Entry Tactic Algorithms
// =========================================================================

/**
 * 取得當日加權指數漲跌幅 % (供計算相對大盤 Alpha 超額報酬)
 */
export async function getTaiexChangePercent(): Promise<number> {
  try {
    const indices = await fetchRealtimeTWSEIndices();
    if (indices.taiex && typeof indices.taiex.changePercent === 'number' && !isNaN(indices.taiex.changePercent)) {
      return indices.taiex.changePercent;
    }
    const yRes = await fetchYahooTaiwanIndex('%5ETWII', '^TWII', '加權指數');
    if (yRes && typeof yRes.changePercent === 'number' && !isNaN(yRes.changePercent)) {
      return yRes.changePercent;
    }
  } catch {}
  return 0;
}

/**
 * 客觀量化買入評分演算法 (0 ~ 100分，四大維度)
 * 嚴防破線股給高分、動能股依乖離給安全分、轉型股依營收與EPS動態給籌碼分
 */
export function calculateBuyRatingScore(params: {
  strategyType?: 'momentum' | 'turnaround';
  turnaroundTier?: TurnaroundTier;
  curPrice?: number;
  ma20?: number;
  changePercent?: number;
  volumeAvg5d?: number;
  alphaToday?: number; // 相對大盤超額報酬 % (changePercent - taiexChangePercent)
  revenueYoY?: number;
  eps4Q?: number | null;
  consecutiveTrustDays?: number;
  consecutiveForeignDays?: number;
  foreignNet5d?: number;
  isForeignLocked?: boolean;
  foreignNetLots?: number | null;
  trustNetLots?: number;
  isMajorLocked?: boolean;
  majorBrokersNetRatio?: number;
  isBullishMa?: boolean;
  priceAboveMa5?: boolean;
  isMa20FlatOrRising?: boolean;
  positionPct?: number;
  bias20ma?: number;
  atrPct?: number;
  isVolumeExpanding?: boolean;
  volumeRatio?: number;
  isGoldenBreakout?: boolean;
  isEarlyRebound?: boolean;
  isHighDayTrading?: boolean;
  isKdGoldenCrossLow?: boolean;
}): BuyRatingResult {
  const isTurnaround = params.strategyType === 'turnaround';
  const isLeftProbe = params.turnaroundTier === 'LEFT_PROBE';
  const curPrice = params.curPrice ?? 0;
  const ma20 = params.ma20 ?? 0;
  const isBroken = params.curPrice !== undefined && params.ma20 !== undefined && curPrice < ma20;

  let chipScore = 0;
  let techScore = 0;
  let safetyScore = 0;
  let momentumScore = 0;

  // -------------------------------------------------------------
  // 維度一：法人與籌碼純度 / 基本面轉機籌碼（滿分 35 分）
  // -------------------------------------------------------------
  if (isTurnaround) {
    // 規則 C（低基期轉型策略）：依 revenueYoY 與 eps4Q 計算，不再死板固定 8/35
    const yoy = params.revenueYoY ?? 0;
    if (yoy >= 30) {
      chipScore += 18;
    } else if (yoy >= 15) {
      chipScore += 14;
    } else if (yoy >= 8) {
      chipScore += 10;
    } else {
      chipScore += 5;
    }

    const eps = params.eps4Q;
    if (eps !== null && eps !== undefined) {
      if (eps > 2.0) {
        chipScore += 15;
      } else if (eps > 0.5) {
        chipScore += 12;
      } else if (eps > 0) {
        chipScore += 8;
      } else {
        chipScore += 3;
      }
    } else {
      chipScore += 5;
    }

    // 若有主力/投信法人同步加碼加分
    if ((params.trustNetLots ?? 0) > 0 || (params.foreignNetLots ?? 0) > 0) {
      chipScore += 4;
    } else {
      chipScore += 2;
    }
  } else {
    // 規則 B（動能突破策略，v4.0.0 納入外資鎖碼主流股）：
    // 1. 投信連續買超天數 或 外資連續鎖碼天數：>= 3 天給 15 分；1~2 天給 10 分
    const trustDays = params.consecutiveTrustDays ?? 0;
    const foreignDays = params.consecutiveForeignDays ?? 0;
    const isForeignLocked = Boolean(params.isForeignLocked);
    if (trustDays >= 3) {
      chipScore += 15;
    } else if (trustDays >= 1) {
      chipScore += 10;
    } else if ((params.trustNetLots ?? 0) > 0) {
      chipScore += 8;
    } else if (isForeignLocked) {
      chipScore += foreignDays >= 3 ? 14 : 11;
    }

    // 2. 外資同向買超：外資最新一日淨買超 > 0 給 10 分；若大賣超則得 0 分
    const foreignLots = params.foreignNetLots;
    if (foreignLots !== null && foreignLots !== undefined) {
      if (foreignLots > 0) {
        chipScore += 10;
      } else if (foreignLots < -500) {
        chipScore += 0;
      } else {
        chipScore += 4;
      }
    } else {
      chipScore += 5; // 中性無數據
    }

    // 3. 主力分點與鎖碼買盤
    if (params.majorBrokersNetRatio !== undefined && params.majorBrokersNetRatio >= 15) {
      chipScore += 10;
    } else if (params.isMajorLocked) {
      chipScore += 10;
    } else if ((params.trustNetLots ?? 0) > 500 && (foreignLots ?? 0) >= 0) {
      chipScore += 9;
    } else if (isForeignLocked && (params.foreignNet5d ?? 0) >= 3000) {
      chipScore += 9;
    } else if (isForeignLocked) {
      chipScore += 7;
    } else if ((params.trustNetLots ?? 0) > 0) {
      chipScore += 6;
    } else {
      chipScore += 3;
    }

    // 計算投信買超佔 5 日均量比：若非外資鎖碼且 trustNetLots < 50 且 trustRatio < 0.01（象徵性微買如 +9 張），上限不得超過 18 分
    const trustLots = params.trustNetLots ?? 0;
    const avgVol = Math.max(1, params.volumeAvg5d ?? 1000);
    const trustRatio = trustLots / avgVol;
    if (!isForeignLocked && trustLots < 50 && trustRatio < 0.01) {
      chipScore = Math.min(18, chipScore);
    }
  }
  chipScore = Math.min(35, Math.max(0, chipScore));

  // -------------------------------------------------------------
  // 維度二：均線多頭進攻結構（滿分 30 分）
  // -------------------------------------------------------------
  // 1. 5MA > 10MA > 20MA 多頭發散排列：給 15 分
  if (params.isBullishMa) {
    techScore += 15;
  } else if (params.priceAboveMa5) {
    techScore += 7;
  } else {
    techScore += 3;
  }

  // 2. 現價站穩 5MA 之上（攻擊型）：給 10 分
  if (params.priceAboveMa5) {
    techScore += 10;
  } else {
    techScore += 0;
  }

  // 3. 20MA 月線走平或翻揚：給 5 分
  if (params.isMa20FlatOrRising) {
    techScore += 5;
  } else {
    techScore += 2;
  }

  // 規則 A：若破線（curPrice < ma20），techScore 強制壓在 5 分以下（但早期反彈或左側試單給予實質築底分；v4.3.0 若出現日 KD 低檔黃金交叉額外加 4 分）
  if (params.isEarlyRebound || isLeftProbe) {
    techScore = isLeftProbe && params.isKdGoldenCrossLow ? 16 : 12;
  } else if (isBroken) {
    techScore = Math.min(5, techScore);
  } else {
    techScore = Math.min(30, Math.max(0, techScore));
  }

  // -------------------------------------------------------------
  // 維度三：位階與乖離安全防護（滿分 20 分）
  // -------------------------------------------------------------
  if (params.isEarlyRebound || isLeftProbe) {
    // 早期反彈 / 左側試單：站上5MA或止跌且有法人逆勢承接，給予實質低檔安全分
    safetyScore = isLeftProbe ? 12 : 8;
  } else if (isBroken) {
    // 規則 A：跌破月線毫無安全可言，嚴禁給分！
    safetyScore = 0;
  } else if (isTurnaround) {
    // 規則 C（低基期轉型策略）：在 curPrice >= ma20 前提下，positionPct <= 25 給 15分、<= 35 給 12分，且 bias20ma <= 5 再加 5分
    const pos = params.positionPct ?? 40;
    if (pos <= 25) {
      safetyScore += 15;
    } else if (pos <= 35) {
      safetyScore += 12;
    } else if (pos <= 50) {
      safetyScore += 6;
    } else {
      safetyScore += 2;
    }

    const bias = params.bias20ma ?? 2;
    if (bias >= 0 && bias <= 5) {
      safetyScore += 5;
    } else if (bias > 5 && bias <= 8) {
      safetyScore += 2;
    } else if (bias > 10) {
      safetyScore -= 10;
    }
    safetyScore = Math.min(20, Math.max(0, safetyScore));
  } else {
    // 規則 B（強勢動能策略）：不看一年低位階（創高股位階必高），改看站穩 20MA 前提下的正乖離率
    const bias = params.bias20ma ?? 3;
    if (bias >= 0 && bias <= 5) {
      safetyScore = 20;
    } else if (bias > 5 && bias <= 8) {
      safetyScore = 15;
    } else if (bias > 8 && bias <= 10) {
      safetyScore = 10;
    } else if (bias > 10) {
      safetyScore = 0; // 乖離過熱
    } else {
      safetyScore = 0;
    }
  }

  // v4.2.0 高當沖/隔日沖籌碼凌亂懲罰：安全分直接扣 8 分（下限 0 分）
  if (params.isHighDayTrading) {
    safetyScore = Math.max(0, safetyScore - 8);
  }

  // -------------------------------------------------------------
  // 維度四：量能與波動爆發力（滿分 15 分）
  // -------------------------------------------------------------
  // 1. ATR% 實質震幅：ATR% >= 3.0% 給 8 分；2.5% <= ATR% < 3.0% 給 5 分
  const atr = params.atrPct ?? 2.5;
  if (atr >= 3.0) {
    momentumScore += 8;
  } else if (atr >= 2.5) {
    momentumScore += 5;
  } else if (atr >= 2.2) {
    momentumScore += 4;
  } else {
    momentumScore += 2;
  }

  // 2. 出量突破（滿分 7 分）：必須滿足 (params.changePercent ?? 0) > -1.0 且 curPrice >= ma20 才給分！（早期反彈或左側試單亦給分）
  const changeP = params.changePercent ?? 0;
  const volRatio = params.volumeRatio ?? 1.0;

  if (changeP <= -1.5) {
    // 當日收黑下跌 <= -1.5% 且出量（主力爆量下殺出貨），量能項給 0 分！
    // 不加分
  } else if (changeP > -1.0 && (!isBroken || params.isEarlyRebound || isLeftProbe)) {
    if (params.isVolumeExpanding || volRatio >= 1.3) {
      momentumScore += 7;
    } else if (volRatio >= 1.1) {
      momentumScore += 4;
    } else {
      momentumScore += 1;
    }
  } else {
    // 輕微回檔或弱勢
    if (volRatio >= 1.1) {
      momentumScore += 2;
    }
  }

  // 3. 相對大盤超額報酬 (Alpha / RS) 額外強勢加分：若站穩 20MA 且表現明顯強於大盤 (alphaToday >= 1.5%)，加 3 分 (上限維持 15 分)
  if (!isBroken && params.alphaToday !== undefined && params.alphaToday >= 1.5) {
    momentumScore = Math.min(15, momentumScore + 3);
  }

  // 4. 黃金起漲訊號 (RSI 45~65 / ADX 20~30 / +DI > -DI / 站穩 20MA) 額外加分
  if (!isBroken && params.isGoldenBreakout) {
    momentumScore = Math.min(15, momentumScore + 2);
    techScore = Math.min(30, techScore + 3);
  }

  momentumScore = Math.min(15, Math.max(0, momentumScore));

  // -------------------------------------------------------------
  // 總分計算與破線強制封頂（規則 A）：真實加總，嚴禁強行灌水保送 50 分
  // -------------------------------------------------------------
  const rawTotal = chipScore + techScore + safetyScore + momentumScore;
  let totalScore = rawTotal;
  if (isBroken && !params.isEarlyRebound && !isLeftProbe) {
    // 破線無買點股總分強制壓在 45 分以下
    totalScore = Math.min(45, totalScore);
  } else if (params.turnaroundTier === 'WATCH_POOL') {
    // 觀察池尚未達成買點條件，總分封頂 49 分
    totalScore = Math.min(49, totalScore);
  }
  totalScore = Math.min(100, Math.max(0, totalScore));

  // 確保四維度分數 (chip + tech + safety + momentum) 加總永遠嚴格等於 score
  let excessPenalty = rawTotal - totalScore;
  if (excessPenalty > 0) {
    const techCut = Math.min(techScore, excessPenalty);
    techScore -= techCut;
    excessPenalty -= techCut;
  }
  if (excessPenalty > 0) {
    const safetyCut = Math.min(safetyScore, excessPenalty);
    safetyScore -= safetyCut;
    excessPenalty -= safetyCut;
  }
  if (excessPenalty > 0) {
    const momCut = Math.min(momentumScore, excessPenalty);
    momentumScore -= momCut;
    excessPenalty -= momCut;
  }
  if (excessPenalty > 0) {
    const chipCut = Math.min(chipScore, excessPenalty);
    chipScore -= chipCut;
    excessPenalty -= chipCut;
  }

  let level: 'STRONG_BUY' | 'BUY' | 'ACCUMULATE' | 'HOLD_WATCH';
  let label: string;
  let stars: string;

  if (isLeftProbe) {
    level = 'ACCUMULATE';
    label = '🟡 左側低接試單 (1/3 倉)';
    stars = '★★☆';
  } else if (params.isEarlyRebound) {
    if (totalScore >= 50) {
      level = 'ACCUMULATE';
      label = '🌱 早期反彈觀察 (Early Rebound)';
      stars = '★☆☆';
    } else {
      level = 'HOLD_WATCH';
      label = '⚪ 早期反彈分過低・淘汰觀望';
      stars = '☆';
    }
  } else if (isBroken) {
    level = 'HOLD_WATCH';
    label = '⚪ 破線觀望 (Hold / Watch)';
    stars = '☆';
  } else if (totalScore >= 90) {
    level = 'STRONG_BUY';
    label = '🏆 強烈建議買入 (Strong Buy)';
    stars = '⭐⭐⭐';
  } else if (totalScore >= 80) {
    level = 'BUY';
    label = '🟢 建議買入 (Buy)';
    stars = '⭐⭐';
  } else if (totalScore >= 70) {
    level = 'ACCUMULATE';
    label = '🟡 審慎買入 (Accumulate)';
    stars = '⭐';
  } else {
    level = 'HOLD_WATCH';
    label = '⚪ 區間觀察 (Hold / Watch)';
    stars = '☆';
  }

  return {
    score: totalScore,
    level,
    label,
    stars,
    breakdown: {
      chip: chipScore,
      chipMax: 35,
      tech: techScore,
      techMax: 30,
      safety: safetyScore,
      safetyMax: 20,
      momentum: momentumScore,
      momentumMax: 15,
    },
  };
}

/**
 * v5.5.0 依客觀市場結構 (HH/HL、結構破壞) 與週線距上週高點位置調整評分（總分維持 clamp 在 0~100）
 */
function applyMarketStructureScoreAdjustment(
  buyRating: BuyRatingResult,
  ms: MarketStructureResult,
  changePercent: number
): BuyRatingResult {
  const isBearishStructure = ms.state === 'DOWNTREND' || ms.state === 'BREAKDOWN';
  let delta = 0;

  if (ms.state === 'UPTREND' || ms.state === 'REVERSAL') {
    delta += 8;
  }

  // 當日未漲停鎖死 (< 9.5%) 時，守上週高點或突破上週高點加 +6 分；離上週高點過遠 (<-8%) 扣 -8 分
  const isLimitUpLocked = changePercent >= 9.5;
  if (!isLimitUpLocked && (ms.weeklyStatus === 'BROKEN_OUT' || ms.weeklyStatus === 'NEAR_HIGH')) {
    delta += 6;
  } else if (ms.weeklyStatus === 'FAR_BELOW') {
    delta -= 8;
  }

  if (isBearishStructure) {
    const penalized = Math.min(35, Math.max(0, buyRating.score - 25 + Math.min(0, delta)));
    return {
      ...buyRating,
      score: penalized,
      level: 'HOLD_WATCH',
      label: ms.state === 'BREAKDOWN' ? '🔴 結構破壞・嚴禁接刀' : '🔴 空頭結構・嚴禁接刀',
      stars: '☆',
    };
  }

  const adjustedScore = Math.min(100, Math.max(0, buyRating.score + delta));
  let level = buyRating.level;
  let label = buyRating.label;
  let stars = buyRating.stars;

  if (buyRating.level !== 'HOLD_WATCH' || adjustedScore >= 70) {
    if (adjustedScore >= 90) {
      level = 'STRONG_BUY';
      label = '🏆 強烈建議買入 (Strong Buy)';
      stars = '⭐⭐⭐';
    } else if (adjustedScore >= 80) {
      level = 'BUY';
      label = '🟢 建議買入 (Buy)';
      stars = '⭐⭐';
    } else if (adjustedScore >= 70) {
      level = 'ACCUMULATE';
      label = '🟡 審慎買入 (Accumulate)';
      stars = '⭐';
    }
  }

  return {
    ...buyRating,
    score: adjustedScore,
    level,
    label,
    stars,
  };
}

function buildStructureBarsWithLiveQuote(
  bars: StructureKlineBar[],
  todayDate: string,
  curClose: number,
  dayOpen?: number,
  dayHigh?: number,
  dayLow?: number
): StructureKlineBar[] {
  if (bars.length === 0) return [];
  const copy = bars.map((b) => ({ ...b }));
  if (curClose > 0 && todayDate) {
    const last = copy[copy.length - 1];
    const open = dayOpen && dayOpen > 0 ? dayOpen : curClose;
    const high = Math.max(dayHigh && dayHigh > 0 ? dayHigh : curClose, open, curClose);
    const low = Math.min(dayLow && dayLow > 0 ? dayLow : curClose, open, curClose);
    if (last.date === todayDate) {
      last.close = curClose;
      last.high = Math.max(last.high, high);
      last.low = Math.min(last.low, low);
    } else if (last.date < todayDate) {
      copy.push({ date: todayDate, open, high, low, close: curClose });
    }
  }
  return copy;
}

/**
 * 徹底重構即時進場點演算法：依據技術結構與均線扣抵計算出「真正安全的進場點與戰術類型」
 * 嚴防均線反壓誤判為低接支撐、嚴禁停損價大於或等於現價
 */
export function calculateEntryTactic(params: {
  price: number;
  ma5: number;
  ma10: number;
  ma20: number;
  weeklyLow: number;
  changePercent: number;
  bias20ma: number;
  isBullishMa: boolean;
  isVolumeExpanding: boolean;
  trustNetLots?: number;
  revenueYoY?: number;
  atr20?: number;
}): {
  entryTactic: EntryTactic;
  entryTacticLabel: string;
  suggestedEntryPrice: number;
  entryActionNote: string;
  stopLossPrice: number;
  targetPrice: number;
} {
  const { price, ma5, ma10, ma20, weeklyLow, changePercent, bias20ma, isBullishMa, isVolumeExpanding } = params;

  let entryTactic: EntryTactic;
  let entryTacticLabel: string;
  let suggestedEntryPrice = price;
  let entryActionNote = '';

  const distToMa20 = ma20 > 0 ? (ma20 - price) / ma20 : 1;
  const isEarlyReboundCandidate =
    price < ma20 &&
    price >= ma5 &&
    changePercent >= 1.5 &&
    distToMa20 <= 0.06 &&
    ((params.trustNetLots ?? 0) >= 100 || (params.revenueYoY ?? 0) >= 15.0);

  // 情況 0：早期反彈觀察 (price < 20MA 但已站上 5MA 且漲幅 >= 1.5%，法人買超>=100張或營收YoY>=15%，距 20MA <= 6%)
  if (isEarlyReboundCandidate) {
    entryTactic = 'EARLY_REBOUND';
    entryTacticLabel = '🌱 早期反彈觀察 (已站5MA・待挑戰20MA)';
    suggestedEntryPrice = Number(Math.min(price, ma5).toFixed(1));
    entryActionNote = `已站上短期 5MA ($${ma5.toFixed(1)}) 且實質強彈 +${changePercent.toFixed(1)}%，即將挑戰上方月線 20MA ($${ma20.toFixed(1)}) 反壓，屬早期築底試單觀察標的。`;
  }
  // 情況 1：破線走弱 (現價已跌破 20MA) - 絕對禁止將上方 5MA / 20MA 反壓誤判為低接支撐！
  else if (price < ma20) {
    entryTactic = 'BEARISH_BROKEN';
    entryTacticLabel = '🚫 破線走弱・觀望嚴禁接刀';
    suggestedEntryPrice = Number(price.toFixed(1));
    entryActionNote = `⚠️ 現價 ($${price.toFixed(1)}) 已跌破 20MA ($${ma20.toFixed(1)}) 空頭整理，上方均線重重反壓，嚴禁逆勢摸底接刀，等待均線打底站回再行評估。`;
  }
  // 情況 2：短線正乖離過大（bias20ma > 6%）且守在 20MA 之上
  else if (bias20ma > 6.0) {
    entryTactic = 'WAIT_PULLBACK';
    entryTacticLabel = '⚠️ 乖離過大・等待拉回';
    suggestedEntryPrice = Number(Math.min(price, ma5).toFixed(1));
    entryActionNote = `短線漲多正乖離達 +${bias20ma.toFixed(1)}%，嚴禁盲目追高，耐心等待拉回 5MA ($${ma5.toFixed(1)}) 附近再行分批進場。`;
  }
  // 情況 3：均線回測承接（現價跌破 5MA 但守在 20MA 之上，或均線整理）
  else if (changePercent <= -1.5 || ma5 <= ma10 || price < ma5) {
    entryTactic = 'PULLBACK_BUY';
    entryTacticLabel = '⏳ 均線回測承接';
    if (price >= ma5) {
      suggestedEntryPrice = Number(ma5.toFixed(1));
    } else {
      // price < ma5 且 price >= ma20：低接價為 20MA
      suggestedEntryPrice = Number(ma20.toFixed(1));
    }
    // 嚴格確保 suggestedEntryPrice 不得大於現價
    if (suggestedEntryPrice > price) {
      suggestedEntryPrice = Number(price.toFixed(1));
    }
    entryActionNote = `守穩 20MA ($${ma20.toFixed(1)}) 多頭防守線，短線回測換手中，建議於 20MA 守穩不破時逢低分批承接。`;
  }
  // 情況 4：均線多頭發散 (5>10>20) 且帶量突破（攻擊發動中）
  else if (isBullishMa && isVolumeExpanding) {
    entryTactic = 'BREAKOUT_BUY';
    entryTacticLabel = '🔥 突破發動買點';
    suggestedEntryPrice = Number(price.toFixed(1));
    entryActionNote = `均線多頭發散且帶量突破，可於現價 ($${price.toFixed(1)}) 附近順勢進場，以 20MA ($${ma20.toFixed(1)}) 為剛性防守線。`;
  }
  // 情況 5：其餘中性格局（守在 20MA 之上）
  else {
    entryTactic = 'PULLBACK_BUY';
    entryTacticLabel = '⏳ 均線回測承接';
    suggestedEntryPrice = Number(Math.min(price, Math.max(ma20, ma5)).toFixed(1));
    entryActionNote = `均線區間整理蓄勢中，建議於 20MA ($${ma20.toFixed(1)}) 附近支撐位階分批佈局。`;
  }

  // v5.6.3 全站唯一初始硬停損純函式：一律以 suggestedEntryPrice 為基準計算，嚴格確保 stopLossPrice < suggestedEntryPrice
  let stopLossPrice = computeInitialStopLoss({
    price: suggestedEntryPrice,
    ma20,
    atr20: params.atr20,
  });
  if (stopLossPrice >= suggestedEntryPrice) {
    stopLossPrice = Number(Math.max(0.1, Math.min(suggestedEntryPrice * 0.95, suggestedEntryPrice - 0.1)).toFixed(1));
  }

  let targetPrice: number;
  const minTargetFloor = Number((suggestedEntryPrice * 1.05).toFixed(1));

  if (entryTactic === 'EARLY_REBOUND') {
    targetPrice = Number(Math.max(ma20, minTargetFloor).toFixed(1));
  } else if (entryTactic === 'BEARISH_BROKEN') {
    // 反彈目標價：上方 20MA 沉重反壓，反彈即減碼解套
    targetPrice = Number(Math.max(ma20, price * 1.05, minTargetFloor).toFixed(1));
  } else {
    // 1:2 盈虧比目標價（最小風險基數為建議進場價 3%，確保目標價 >= suggestedEntryPrice * 1.05）
    const risk = Math.max(suggestedEntryPrice * 0.03, suggestedEntryPrice - stopLossPrice);
    targetPrice = Number(Math.max(suggestedEntryPrice + risk * 2.0, minTargetFloor).toFixed(1));
  }

  return {
    entryTactic,
    entryTacticLabel,
    suggestedEntryPrice,
    entryActionNote,
    stopLossPrice,
    targetPrice,
  };
}

// =========================================================================
// Screener 1: 強勢動能突破選股掃描器 (Momentum Screener)
// =========================================================================

export async function scanAllMarketTrustBuys(marketRegime?: MarketRegime): Promise<ScanAllResult> {
  if (scanTrustBuysInFlight) {
    return scanTrustBuysInFlight;
  }
  scanTrustBuysInFlight = executeScanAllMarketTrustBuys(marketRegime).finally(() => {
    scanTrustBuysInFlight = null;
  });
  return scanTrustBuysInFlight;
}

async function executeScanAllMarketTrustBuys(marketRegime?: MarketRegime): Promise<ScanAllResult> {
  const {
    getTaipeiMarketStatus,
    getCachedOrFreshTrustBuys,
    isBlacklistedStock,
    isFinancialStock,
    fetchBatchTWSEMisQuotes,
    getTaiex1YHistoricalCloses,
    getStockHistoricalKlines,
    calculateATR20Pct,
    getStockIndustryTheme,
    calculateMovingAverage,
    estimateIntradayVolume,
    calculateRSI14,
    calculateADX14,
    calculateKD9,
    calculateBeta1Y,
    fetchStockDayTradingRatio,
    fetchDispositionStockMap,
  } = getDeps();

  const marketStatus = getTaipeiMarketStatus();
  const isIntraday = marketStatus.isIntradayTrading;
  const todayTaipeiDate = marketStatus.dateString;
  const isBearBrake = Boolean(marketRegime?.isBearMarketBrake);

  // 1. 籌碼基底、官方處置股清單與全市場最新單月營收快照（並行讀取快取，處置股直接剔除不列入推薦與觀察池）
  const [candidates, dispositionMap, allMarketRevenueList] = await Promise.all([
    getCachedOrFreshTrustBuys(!isIntraday),
    fetchDispositionStockMap().catch(() => new Map<string, { symbol: string; period: string; reason: string }>()),
    fetchAllMarketLatestRevenue().catch(() => [] as MarketRevenueSnapshot[]),
  ]);

  const revenueSnapshotMap = new Map<string, MarketRevenueSnapshot>();
  for (const rev of allMarketRevenueList) {
    if (rev && rev.code) {
      revenueSnapshotMap.set(rev.code, rev);
    }
  }

  // 【核心過濾 1】：嚴格剔除黑名單、官方處置股與金融保險個股，並執行 v5.6.2「籌碼＋月營收」必要硬門檻
  const validCandidates = candidates.filter((c) => {
    if (isBlacklistedStock(c.code, c.name) || isFinancialStock(c.code, c.name)) return false;
    if (dispositionMap.has(c.code)) return false;
    // v5.6.2 籌碼必要硬門檻：近 10 日投信淨買超 > 0 或 近 5 日外資淨買超 > 0
    if (!((c.trustNet10d ?? 0) > 0 || (c.foreignNet5d ?? 0) > 0)) return false;
    // v5.6.2 月營收必要硬門檻：最新已公告單月營收年增率必須 > 0%（查無營收資料則略過不入選）
    const revSnap = revenueSnapshotMap.get(c.code);
    if (
      !revSnap ||
      typeof revSnap.revenueYoY !== 'number' ||
      !Number.isFinite(revSnap.revenueYoY) ||
      revSnap.revenueYoY <= 0
    ) {
      return false;
    }
    const isForeignLocked = (c.consecutiveForeignDays ?? 0) >= 2 && (c.foreignNet5d ?? 0) >= 1500;
    // 嚴格確保符合「投信買超/10日>=300張」或「外資連買>=2日且5日>=1,500張」
    if (c.day2TrustLots <= 0 && c.trustNet10d < 300 && !isForeignLocked) return false;
    // 三大法人合計買賣超不得小於 -500 張（防止單邊小買、其他法人倒貨巨量之假拉抬股）
    const totalInstSum = c.day2TrustLots + (c.foreignNetLots || 0) + (c.dealerNetLots || 0);
    if (totalInstSum <= -500) return false;
    return true;
  });

  // 2. 價格與成交量來源：介接臺灣證交所 MIS 官方即時 API（取得即時成交價 z、昨收 y、開盤 o、累計成交張數 v）
  const codes = validCandidates.map((c) => c.code);
  const realQuotes = await fetchBatchTWSEMisQuotes(codes);
  const taiexChangePercent = await getTaiexChangePercent();
  const taiex1YCloses = await getTaiex1YHistoricalCloses();

  const results: ScreenerStockItem[] = [];

  for (const c of validCandidates) {
    try {
      const misQuote = realQuotes.get(c.code);
      const rawKlines = await getStockHistoricalKlines(c.code, todayTaipeiDate);
      if (!rawKlines || rawKlines.closes.length < 20) continue;

      // v5.2.0 計算 MA / ATR 前統一經 sanitizeAndAdjustKlines 防呆清洗
      let sanitizedBars: SanitizedKlineBar[] = [];
      const klines =
        rawKlines.dates && rawKlines.dates.length === rawKlines.closes.length
          ? (() => {
              const sanitized = sanitizeAndAdjustKlines(
                rawKlines.dates.map((date, idx) => ({
                  date,
                  open: rawKlines.opens?.[idx],
                  high: rawKlines.highs?.[idx],
                  low: rawKlines.lows?.[idx],
                  close: rawKlines.closes[idx],
                  volume: rawKlines.volumes[idx],
                })),
                rawKlines.source || 'other'
              );
              sanitizedBars = sanitized.bars;
              return {
                opens: sanitized.opens,
                closes: sanitized.closes,
                highs: sanitized.highs,
                lows: sanitized.lows,
                volumes: sanitized.volumes,
                lastDataDate: sanitized.lastDataDate || rawKlines.lastDataDate,
              };
            })()
          : rawKlines;
      if (klines.closes.length < 20) continue;

      const histCloses = klines.closes;
      const histVolumes = klines.volumes;

      const curClose = misQuote?.price || histCloses[histCloses.length - 1];
      const prevClose = misQuote?.prevClose || histCloses[histCloses.length - 2] || curClose;
      const hasToday = Boolean(klines.lastDataDate && todayTaipeiDate && klines.lastDataDate === todayTaipeiDate);
      const openPrice =
        misQuote?.open && misQuote.open > 0
          ? misQuote.open
          : hasToday && klines.opens && klines.opens.length > 0
          ? klines.opens[klines.opens.length - 1]
          : prevClose;
      const dayOpen =
        misQuote?.open && misQuote.open > 0
          ? misQuote.open
          : (hasToday || !isIntraday) && klines.opens && klines.opens.length > 0
          ? klines.opens[klines.opens.length - 1]
          : 0;
      const dayHigh =
        misQuote?.high && misQuote.high > 0
          ? Math.max(misQuote.high, curClose)
          : (hasToday || !isIntraday) && klines.highs && klines.highs.length > 0
          ? Math.max(klines.highs[klines.highs.length - 1], curClose)
          : 0;

      // 【核心過濾 2】：剔除股價 > 500 元之千金股，鎖定 15 ~ 500 元之間具備爆發力的中小型與傳產股
      if (curClose < 15 || curClose > 500) continue;

      // 【核心過濾 3：v3.8.1 雙重流動性門檻】：依股價分級同時驗證張數與成交金額
      const volumeAvg5d =
        Math.round(histVolumes.slice(-5).reduce((a, b) => a + b, 0) / 5) || 0;
      if (!passesLiquidityFilter(curClose, volumeAvg5d)) continue;

      // 【核心過濾 4：客觀量化波動度濾網】：計算過去 20 日之「平均真實波動度百分比 (ATR%)」
      const { atr20, atrPct } = calculateATR20Pct(histCloses, klines.highs, klines.lows, curClose);
      if (atrPct < 2.5) continue;

      // v5.5.0 客觀量化市場結構 (HH/HL、結構破壞) 與週線距上週高點距離（重用已清洗日 K，零額外 API 額度）
      const structureBars = buildStructureBarsWithLiveQuote(
        sanitizedBars,
        todayTaipeiDate,
        curClose,
        dayOpen > 0 ? dayOpen : openPrice,
        dayHigh > 0 ? dayHigh : curClose,
        misQuote?.low && misQuote.low > 0 ? misQuote.low : curClose
      );
      const marketStructure = analyzeMarketStructure(structureBars, atr20);
      const isBearishStructureBlocked =
        marketStructure.state === 'DOWNTREND' || marketStructure.state === 'BREAKDOWN';
      // 空頭接刀硬性攔截：結構破壞或空頭結構直接排除出多頭突破／強勢進場推薦清單
      if (isBearishStructureBlocked) {
        continue;
      }

      // 產業主題與白名單判定
      const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(c.code, c.name);

      const change = Number((curClose - prevClose).toFixed(2));
      const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;

      // 【核心過濾 5：v4.9.2 長上影線避雷過濾】：兩段式攔截出貨避雷針形態（含衝漲停倒貨尾盤硬拉小紅之假強勢股）
      if (dayOpen > 0 && dayHigh > 0 && curClose > 0) {
        const upperShadow = dayHigh - Math.max(dayOpen, curClose);
        const body = Math.abs(curClose - dayOpen);
        const isLongUpperShadowBearish =
          upperShadow / curClose >= 0.035 &&
          upperShadow > Math.max(body, curClose * 0.005) * 2 &&
          (curClose < dayOpen || changePercent < 0);
        const isExtremeLightningRod =
          upperShadow / curClose >= 0.045 &&
          upperShadow > Math.max(body, curClose * 0.005) * 2;
        if (isLongUpperShadowBearish || isExtremeLightningRod) {
          continue;
        }
      }

      const alphaToday = Number((changePercent - taiexChangePercent).toFixed(2));
      const curVolumeLots =
        misQuote?.volumeLots !== undefined ? misQuote.volumeLots : histVolumes[histVolumes.length - 1];

      // 計算最新均線
      const ma5 = calculateMovingAverage(histCloses, 5, curClose, isIntraday, klines.lastDataDate, todayTaipeiDate);
      const ma10 = calculateMovingAverage(histCloses, 10, curClose, isIntraday, klines.lastDataDate, todayTaipeiDate);
      const ma20 = calculateMovingAverage(histCloses, 20, curClose, isIntraday, klines.lastDataDate, todayTaipeiDate);

      // 前一日 20MA
      const prevHistory = hasToday ? histCloses.slice(0, -1) : histCloses;
      const prevMa20 = calculateMovingAverage(prevHistory, 20, prevHistory[prevHistory.length - 1] || curClose, false);
      const isMa20FlatOrRising = ma20 >= prevMa20 * 0.995;

      const weeklyLow = Math.min(...histCloses.slice(-5), curClose);
      const bias20ma = ma20 > 0 ? Number((((curClose - ma20) / ma20) * 100).toFixed(2)) : 0;

      // 位階估算（統一四捨五入至小數第 2 位避免浮點殘留）
      const yearHigh = Number(Math.max(...(klines.highs || histCloses), curClose).toFixed(2));
      const yearLow = Number(Math.min(...(klines.lows || histCloses), curClose).toFixed(2));
      const range = yearHigh - yearLow;
      const positionPct = range > 0 ? Number((((curClose - yearLow) / range) * 100).toFixed(1)) : 50;

      // v3.6.0 & v4.0.0 量價與籌碼防雷：
      // 1) volumeRatio >= 1.3 必須綁定「當日收紅 K (現價 >= 開盤價) 且漲幅 > 0%」，過濾爆量出貨長黑 K
      // 2) 籌碼門檻：投信近10日 >= 300 張 或 外資連續鎖碼 (連買 >= 2 日且近 5 日 >= 1,500 張)，且法人合計近5日為淨買超
      const isBullishMa = curClose >= ma5 && curClose > ma20 && ma5 > ma10 && ma10 > ma20;
      const isRedCandlePositive = curClose >= openPrice && changePercent > 0;
      const isForeignLocked = (c.consecutiveForeignDays ?? 0) >= 2 && (c.foreignNet5d ?? 0) >= 1500;
      const isMajorLocked =
        c.foreignNetLots !== null &&
        c.foreignNetLots !== undefined &&
        c.foreignNetLots > 0 &&
        c.day2TrustLots > 0;
      const chipSourceTag: 'JOINT_LOCKED' | 'TRUST_ADOPTED' | 'FOREIGN_LOCKED' =
        isMajorLocked || (isForeignLocked && (c.trustNet10d ?? 0) >= 300)
          ? 'JOINT_LOCKED'
          : isForeignLocked
          ? 'FOREIGN_LOCKED'
          : 'TRUST_ADOPTED';
      const isChipQualified = ((c.trustNet10d ?? 0) >= 300 || isForeignLocked) && (c.instNet5d ?? 0) > 0;
      const isAlphaResilient = alphaToday > 0;
      const isOverheated = bias20ma > 12.0;

      // v3.6.0 & v4.0.0 自動判定持有週期與出場線
      const isJointSwing =
        (c.consecutiveTrustDays >= 3 && (c.foreignNet5d ?? 0) > 0) ||
        (isForeignLocked && (c.consecutiveForeignDays ?? 0) >= 3 && (c.instNet5d ?? 0) >= 2000);
      const holdingPeriodLabel = isJointSwing ? '🌊 波段 2~4 週' : '⚡ 短線 3~5 天';
      const hardStopPct = isJointSwing ? 6 : 5;
      const trailingStopPrice = isJointSwing
        ? Number((ma10 < curClose ? Math.max(ma10, curClose * 0.94) : curClose * 0.94).toFixed(1))
        : Number((ma5 < curClose ? Math.max(ma5, curClose * 0.95) : curClose * 0.95).toFixed(1));
      const trailingStopLabel = `10MA ($${ma10.toFixed(1)})`;

      const chipSummaryText =
        chipSourceTag === 'FOREIGN_LOCKED'
          ? `外資連${c.consecutiveForeignDays}日買超/5日+${c.foreignNet5d}張`
          : `投信10日+${c.trustNet10d}張`;

      const revSnap = revenueSnapshotMap.get(c.code);
      const revenueYoY = revSnap && Number.isFinite(revSnap.revenueYoY) ? revSnap.revenueYoY : undefined;

      let estVolume = curVolumeLots;
      let estVolumeRatio = 1.0;
      if (isIntraday) {
        const elapsed = marketStatus.elapsed;
        estVolume = estimateIntradayVolume(curVolumeLots, elapsed);
        estVolumeRatio = volumeAvg5d > 0 ? Number((estVolume / volumeAvg5d).toFixed(2)) : 1.0;
      } else {
        estVolume = curVolumeLots;
        estVolumeRatio = volumeAvg5d > 0 ? Number((curVolumeLots / volumeAvg5d).toFixed(2)) : 1.0;
      }

      const volRatioVal = isIntraday ? estVolumeRatio : Number((curVolumeLots / volumeAvg5d).toFixed(2));
      const isVolumeExpanding = volRatioVal >= 1.3 && isRedCandlePositive;

      // v5.6.3 統一強勢動能策略引擎審查（與個股健檢、Telegram 推播 100% 同源）
      const momentumEval = evaluateMomentumSignal({
        price: curClose,
        openPrice,
        prevClose,
        dayHigh: dayHigh > 0 ? dayHigh : curClose,
        changePercent,
        ma5,
        ma20,
        bias20ma,
        volRatio: volRatioVal,
        trustNet10d: c.trustNet10d ?? 0,
        foreignNet5d: c.foreignNet5d ?? 0,
        revenueYoY: revenueYoY ?? null,
      });

      const isMatched = momentumEval.status === 'ACTIONABLE_BUY';
      const isIntradaySignal = isIntraday && momentumEval.status === 'ACTIONABLE_BUY';

      let actionNote = '';
      if (momentumEval.status === 'OVERHEATED_WAIT') {
        actionNote = `⚠️強勢過熱・切勿追高 (偏離20MA +${bias20ma}%)，預估/當日量比 ${volRatioVal}x，建議拉回 ${holdingPeriodLabel === '🌊 波段 2~4 週' ? `10MA (${ma10.toFixed(1)})` : `5MA (${ma5.toFixed(1)})`} 再介入`;
      } else if (momentumEval.isClimaxSellWarning) {
        actionNote = `🚨盤中爆量出貨警戒：最高漲 +${momentumEval.dayHighGainPct.toFixed(1)}% 後自高點回落 -${momentumEval.dropFromHighPct.toFixed(1)}%，已降級觀望`;
      } else if (volRatioVal >= 1.3 && !isRedCandlePositive) {
        actionNote = isIntraday
          ? `⚠️爆量黑K防雷警戒：預估量比 ${volRatioVal}x 但未收紅K或漲幅未正，已自動過濾不列為突破買點`
          : `⚠️盤後爆量黑K過濾：量比 ${volRatioVal}x 但收黑K/未漲，嚴防主力出貨，不列追價精選`;
      } else if (isMatched) {
        actionNote = isIntraday
          ? `🟢 盤中強勢突破 [${holdingPeriodLabel}]：站穩20MA紅K出量 ${volRatioVal}x、${chipSummaryText}、月營收YoY +${(revenueYoY ?? 0).toFixed(1)}%、Alpha +${alphaToday}%！防守 ${trailingStopLabel}`
          : `🔵 盤後精選 [${holdingPeriodLabel}]：紅K出量 ${volRatioVal}x、${chipSummaryText}、月營收YoY +${(revenueYoY ?? 0).toFixed(1)}%、Alpha +${alphaToday}%！防守 ${trailingStopLabel}`;
      } else if (isBullishMa && isChipQualified) {
        actionNote = `⏳均線多頭且籌碼達標 (${chipSummaryText})，靜待紅K量比 ≥1.3x 確認攻擊 [${holdingPeriodLabel}]`;
      } else {
        actionNote = `法人觀察名單（${chipSourceTag === 'FOREIGN_LOCKED' ? `外資5日 ${c.foreignNet5d >= 0 ? '+' : ''}${c.foreignNet5d}張` : `投信10日 ${c.trustNet10d >= 0 ? '+' : ''}${c.trustNet10d}張`} / 5日法人 ${c.instNet5d >= 0 ? '+' : ''}${c.instNet5d}張），持續追蹤 [ATR% ${atrPct}%]`;
      }

      // 新增量化指標：RSI(14)、ADX(14) (+DI / -DI)、1 年 Beta
      const rsi14 = calculateRSI14(histCloses, curClose);
      const { adx14, plusDI, minusDI } = calculateADX14(klines.highs, klines.lows, histCloses, curClose);
      const kd9 = calculateKD9(klines.highs, klines.lows, histCloses, curClose);
      const beta1Y = calculateBeta1Y(histCloses, taiex1YCloses);
      if (beta1Y !== undefined && beta1Y < 0.5) continue;
      const isGoldenBreakout =
        rsi14 >= 45 &&
        rsi14 <= 65 &&
        adx14 >= 20 &&
        adx14 <= 30 &&
        plusDI > minusDI &&
        curClose >= ma20 &&
        (isVolumeExpanding || (volRatioVal >= 1.5 && isRedCandlePositive));

      const entryInfo = calculateEntryTactic({
        price: curClose,
        ma5,
        ma10,
        ma20,
        weeklyLow,
        changePercent,
        bias20ma,
        isBullishMa,
        isVolumeExpanding,
        trustNetLots: c.day2TrustLots,
        revenueYoY,
        atr20,
      });

      const settledVolLots =
        hasToday && isIntraday && histVolumes.length >= 2
          ? histVolumes[histVolumes.length - 2]
          : histVolumes[histVolumes.length - 1] || curVolumeLots;
      const dtInfo = await fetchStockDayTradingRatio(c.code, settledVolLots);
      const dayTradingRatio = dtInfo.dayTradingRatio;
      const isHighDayTrading = dayTradingRatio !== null && dayTradingRatio >= 55;
      const dayTradingWarning = isHighDayTrading
        ? `⚠️ 高當沖/隔日沖籌碼凌亂（當沖率 ${dayTradingRatio!.toFixed(1)}%）`
        : undefined;

      const buyRating = calculateBuyRatingScore({
        strategyType: 'momentum',
        curPrice: curClose,
        ma20,
        changePercent,
        alphaToday,
        volumeAvg5d,
        consecutiveTrustDays: c.consecutiveTrustDays,
        consecutiveForeignDays: c.consecutiveForeignDays,
        foreignNet5d: c.foreignNet5d,
        isForeignLocked,
        foreignNetLots: c.foreignNetLots,
        trustNetLots: c.day2TrustLots,
        isMajorLocked,
        isBullishMa,
        priceAboveMa5: curClose >= ma5,
        isMa20FlatOrRising,
        positionPct,
        bias20ma,
        atrPct,
        isVolumeExpanding,
        volumeRatio: volRatioVal,
        isGoldenBreakout,
        isEarlyRebound: entryInfo.entryTactic === 'EARLY_REBOUND',
        isHighDayTrading,
        isKdGoldenCrossLow: kd9.isKdGoldenCrossLow,
      });

      // v5.5.0 市場結構 (+8) 與週線距上週高點 (+6 / -8) 加減分（維持 0~100）
      let finalBuyRating = applyMarketStructureScoreAdjustment(buyRating, marketStructure, changePercent);

      // v5.6.3 過熱封頂規則：OVERHEATED_WAIT（20MA 乖離 > 12%）評分封頂 69 分，嚴禁給出高分買進評級
      if (momentumEval.status === 'OVERHEATED_WAIT' && finalBuyRating.score > 69) {
        const cappedScore = 69;
        const b = { ...finalBuyRating.breakdown };
        let excess = Math.max(0, b.chip + b.tech + b.safety + b.momentum - cappedScore);
        if (excess > 0) {
          const cut = Math.min(b.safety, excess);
          b.safety -= cut;
          excess -= cut;
        }
        if (excess > 0) {
          const cut = Math.min(b.momentum, excess);
          b.momentum -= cut;
          excess -= cut;
        }
        if (excess > 0) {
          const cut = Math.min(b.tech, excess);
          b.tech -= cut;
          excess -= cut;
        }
        if (excess > 0) {
          const cut = Math.min(b.chip, excess);
          b.chip -= cut;
        }
        finalBuyRating = {
          ...finalBuyRating,
          score: cappedScore,
          level: 'HOLD_WATCH',
          label: '⚠️ 強勢過熱・等待拉回',
          stars: '☆',
          breakdown: b,
        };
      } else if (momentumEval.status === 'OVERHEATED_WAIT') {
        finalBuyRating = {
          ...finalBuyRating,
          level: 'HOLD_WATCH',
          label: '⚠️ 強勢過熱・等待拉回',
          stars: '☆',
        };
      }

      const riskRewardRatio = 2.0;

      const item: ScreenerStockItem = {
        symbol: c.code,
        name: c.name,
        industry: industryTheme,
        market: c.market,
        price: curClose,
        openPrice,
        dayHigh: dayHigh > 0 ? dayHigh : curClose,
        change,
        changePercent,
        prevClose,
        volume: curVolumeLots,
        volumeAvg5d,
        volumeRatio: isIntraday ? estVolumeRatio : Number((curVolumeLots / volumeAvg5d).toFixed(2)),
        estVolume,
        estVolumeRatio,
        updateTime: misQuote?.time || marketStatus.timeString,
        ma5,
        ma10,
        ma20,
        bias20ma,
        weeklyLow,
        isBullishMa,
        isVolumeExpanding,
        isTrustAccumulating: (c.consecutiveTrustDays ?? 0) >= 2,
        isOverheated,
        isMajorLocked,
        isForeignLocked,
        chipSourceTag,
        consecutiveTrustDays: c.consecutiveTrustDays ?? 0,
        foreignNetLots: c.foreignNetLots !== undefined ? c.foreignNetLots : null,
        trustNetLots: c.day2TrustLots,
        dealerNetLots: c.dealerNetLots !== undefined ? c.dealerNetLots : null,
        isMatched,
        isIntradaySignal,
        isVerifiedByTrust: !isIntraday,
        atr20,
        atrPct,
        industryTheme,
        isPriorityWhiteList,
        suggestedEntryPrice: entryInfo.suggestedEntryPrice,
        stopLossPrice: entryInfo.stopLossPrice,
        targetPrice: entryInfo.targetPrice,
        riskRewardRatio,
        actionNote,
        holdingPeriodLabel,
        trailingStopLabel,
        trailingStopPrice,
        hardStopPct,
        trustNet10d: c.trustNet10d,
        foreignNet5d: c.foreignNet5d,
        instNet5d: c.instNet5d,
        consecutiveForeignDays: c.consecutiveForeignDays,
        buyRatingScore: finalBuyRating.score,
        buyRatingLevel: finalBuyRating.level,
        buyRatingLabel: finalBuyRating.label,
        buyRatingStars: finalBuyRating.stars,
        buyRatingBreakdown: finalBuyRating.breakdown,
        entryTactic: entryInfo.entryTactic,
        entryTacticLabel: entryInfo.entryTacticLabel,
        entryActionNote: entryInfo.entryActionNote,
        alphaToday,
        rsi14,
        adx14,
        plusDI,
        minusDI,
        beta1Y,
        isGoldenBreakout,
        dayTradingRatio,
        isHighDayTrading,
        dayTradingWarning,
        kdK: kd9.k,
        kdD: kd9.d,
        isKdGoldenCrossLow: kd9.isKdGoldenCrossLow,
        marketStructure,
        revenueYoY,
        momentumStatus: momentumEval.status,
      };

      results.push(item);
    } catch (err) {
      console.error(`Error calculating indicators for ${c.code}:`, err);
    }
  }

  // 核心安全過濾：剔除跌破 20MA (BEARISH_BROKEN)、空頭/結構破壞、評分低於 50 分，並雙重確認 v5.6.2「籌碼＋月營收 > 0%」必要硬門檻（保留 EARLY_REBOUND 早期反彈觀察標的）
  const qualifiedList = results.filter(
    (s) =>
      s.marketStructure?.state !== 'DOWNTREND' &&
      s.marketStructure?.state !== 'BREAKDOWN' &&
      ((s.trustNet10d ?? 0) > 0 || (s.foreignNet5d ?? 0) > 0) &&
      typeof s.revenueYoY === 'number' &&
      Number.isFinite(s.revenueYoY) &&
      s.revenueYoY > 0 &&
      (s.entryTactic === 'EARLY_REBOUND' || (s.entryTactic !== 'BEARISH_BROKEN' && s.price >= s.ma20)) &&
      (s.buyRatingScore ?? 0) >= 50
  );

  // 排序：選股清單預設按照 buyRatingScore 由高分到低分降序排列，同分者依 isMatched 與量能排序
  qualifiedList.sort((a, b) => {
    const scoreDiff = (b.buyRatingScore ?? 0) - (a.buyRatingScore ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    if (a.isMatched && !b.isMatched) return -1;
    if (!a.isMatched && b.isMatched) return 1;
    if (a.isPriorityWhiteList && !b.isPriorityWhiteList) return -1;
    if (!a.isPriorityWhiteList && b.isPriorityWhiteList) return 1;
    return (b.estVolumeRatio || b.volumeRatio) - (a.estVolumeRatio || a.volumeRatio);
  });

  // v4.0.0：🔥 全市場資金熱度 Top 3 類股雷達
  // 1) 優先採用富果 Fugle 官方上市 11 大類股即時指數（3 分鐘快取），僅保留 changePercent > 0 的真實上漲類股前 3 名
  // 2) 若 Fugle 類股指數無法取得，退回選股池統計，嚴格強制過濾 advancingCount >= 1 && avgChangePct > 0
  const matchesSectorKeywords = (stock: ScreenerStockItem, keywords: string[], exactTheme: string): boolean => {
    const theme = (stock.industryTheme || stock.industry || '').trim();
    if (theme === exactTheme) return true;
    const text = `${stock.industryTheme || ''} ${stock.industry || ''} ${stock.name || ''}`.toLowerCase();
    return keywords.some((kw) => text.includes(kw.toLowerCase()));
  };

  let hotSectors: HotSectorItem[] = [];
  let hotSectorsSource: 'fugle' | 'pool' = 'pool';

  const fugleSectors = await fetchFugleSectorIndices().catch(() => null);
  if (fugleSectors && fugleSectors.length > 0) {
    hotSectorsSource = 'fugle';
    hotSectors = fugleSectors
      .filter((sec) => sec.changePercent > 0)
      .sort((a, b) => b.changePercent - a.changePercent)
      .slice(0, 3)
      .map((sec) => {
        const poolStocks = qualifiedList.filter((s) => matchesSectorKeywords(s, sec.matchKeywords, sec.name));
        const advancingCount = poolStocks.filter(
          (s) => s.changePercent > 0 && (s.estVolumeRatio ?? s.volumeRatio ?? 0) >= 1.2
        ).length;
        return {
          industryTheme: sec.name,
          advancingCount,
          totalCount: poolStocks.length,
          avgChangePct: sec.changePercent,
          isStrongCluster: sec.changePercent >= 1.0 || advancingCount >= 3,
          source: 'fugle' as const,
          sectorCode: sec.symbol,
          matchKeywords: sec.matchKeywords,
        };
      });

    const strongHotSectors = hotSectors.filter((h) => h.isStrongCluster);
    for (const s of qualifiedList) {
      s.isHotSector = strongHotSectors.some((h) =>
        matchesSectorKeywords(s, h.matchKeywords || [], h.industryTheme)
      );
    }
  } else {
    hotSectorsSource = 'pool';
    const sectorStatsMap = new Map<string, { advancingCount: number; totalCount: number; sumChangePct: number }>();
    for (const s of qualifiedList) {
      const theme = (s.industryTheme || s.industry || '').trim();
      if (!theme) continue;
      const prev = sectorStatsMap.get(theme) || { advancingCount: 0, totalCount: 0, sumChangePct: 0 };
      prev.totalCount += 1;
      prev.sumChangePct += s.changePercent;
      const ratio = s.estVolumeRatio ?? s.volumeRatio ?? 0;
      if (s.changePercent > 0 && ratio >= 1.2) {
        prev.advancingCount += 1;
      }
      sectorStatsMap.set(theme, prev);
    }

    hotSectors = Array.from(sectorStatsMap.entries())
      .map(([industryTheme, stat]) => ({
        industryTheme,
        advancingCount: stat.advancingCount,
        totalCount: stat.totalCount,
        avgChangePct: Number((stat.sumChangePct / Math.max(1, stat.totalCount)).toFixed(2)),
        isStrongCluster: stat.advancingCount >= 3,
        source: 'pool' as const,
      }))
      // 嚴格過濾底線：絕不把「0 檔放量漲」或「下跌族群」列為熱度
      .filter((item) => item.advancingCount >= 1 && item.avgChangePct > 0)
      .sort((a, b) => {
        if (b.advancingCount !== a.advancingCount) return b.advancingCount - a.advancingCount;
        if (b.avgChangePct !== a.avgChangePct) return b.avgChangePct - a.avgChangePct;
        return b.totalCount - a.totalCount;
      })
      .slice(0, 3);

    const strongHotSectorSet = new Set(
      hotSectors.filter((h) => h.advancingCount >= 3).map((h) => h.industryTheme)
    );
    for (const s of qualifiedList) {
      const theme = (s.industryTheme || s.industry || '').trim();
      s.isHotSector = Boolean(theme && strongHotSectorSet.has(theme));
    }
  }

  // v3.6.0 & v3.7.0 大盤空頭硬煞車與出量止跌閘門：
  // 1) 若大盤尚未出量止跌 (isMarketNotStabilized)，不硬選標的，清空推薦主清單並明確標示空手觀望
  // 2) 若大盤偏空煞車但盤中已見止跌訊號，僅保留 alphaToday > 0 且土洋合買的極少數抗跌股
  let matchedList = qualifiedList.filter((s) => s.isMatched);
  let bearBrakeMessage: string | undefined;
  if (marketRegime?.isMarketNotStabilized) {
    matchedList = [];
    bearBrakeMessage = '🛑 大盤尚未出量止跌，空手觀望（暫停推薦進場標的）';
  } else if (isBearBrake) {
    matchedList = matchedList.filter(
      (s) =>
        (s.alphaToday ?? 0) > 0 &&
        s.isMajorLocked &&
        (s.foreignNet5d ?? 0) > 0 &&
        ((s.trustNet10d ?? 0) >= 300 || Boolean(s.isForeignLocked))
    );
    bearBrakeMessage =
      matchedList.length > 0
        ? `大盤偏空煞車啟動，暫停追價（僅保留 ${matchedList.length} 檔抗跌且土洋合買標的）`
        : '大盤偏空煞車啟動，暫停追價';
  }

  const mode: ScreenerMode = isIntraday ? 'intraday' : 'after_hours';
  const modeLabel = isIntraday
    ? '🟢 盤中即時雷達監控中（臺灣證交所官方直連撮合）'
    : '🔵 盤後官方籌碼正式結算完成';
  const marketStatusText = isIntraday
    ? `盤中直連撮合 (09:00~13:30)・開盤經過 ${marketStatus.elapsed} 分鐘・依即時累計張數預估全天成交量`
    : `盤後官方結算完成 (15:30 後)・臺灣證交所官方正式收盤價與三大法人籌碼結算定調`;

  return {
    allStocks: qualifiedList,
    matchedList,
    hotSectors,
    hotSectorsSource,
    mode,
    modeLabel,
    isMarketOpen: isIntraday,
    marketStatusText,
    isBearMarketBrake: isBearBrake,
    bearBrakeMessage,
  };
}

// =========================================================================
// Screener 2: 全市場動態低基期轉型掃描器 (All-Market Dynamic Turnaround Scanner)
// v3.6.0：流動性 >= 2000 張、單月 YoY >= 8% 且累計 YoY > 0%、分級買點 (RIGHT_BUY / LEFT_PROBE / WATCH_POOL)
// =========================================================================

/**
 * 第一階段：全市場單次營收快照（含 30 分鐘快取）
 * 優先呼叫 TWSE 官方 OpenData t187ap05_L（直接含官方「去年同月增減(%)」）與 TPEx 上櫃 OpenData，
 * 若失敗才降級呼叫 FinMind TaiwanStockMonthRevenue。
 */
export async function fetchAllMarketLatestRevenue(): Promise<MarketRevenueSnapshot[]> {
  const now = Date.now();
  if (allMarketRevenueCache && now < allMarketRevenueCache.expireAt && allMarketRevenueCache.data.length > 0) {
    return allMarketRevenueCache.data;
  }
  if (allMarketRevenueInFlight) {
    return allMarketRevenueInFlight;
  }
  allMarketRevenueInFlight = executeFetchAllMarketLatestRevenue(now).finally(() => {
    allMarketRevenueInFlight = null;
  });
  return allMarketRevenueInFlight;
}

async function executeFetchAllMarketLatestRevenue(now: number): Promise<MarketRevenueSnapshot[]> {
  const { fetchWithTimeout, safeParseJsonResponse, getStockName } = getDeps();

  // 1. 證交所 (TWSE) 官方 OpenAPI 直連 (含「去年同月增減(%)」，不耗 FinMind 額度)
  try {
    const [twseRes, tpexRes] = await Promise.all([
      fetchWithTimeout('https://openapi.twse.com.tw/v1/opendata/t187ap05_L', {}, 8000),
      fetchWithTimeout('https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O', {}, 8000).catch(() => null),
    ]);

    const mergedMap = new Map<string, MarketRevenueSnapshot>();

    if (twseRes.ok) {
      const data = await safeParseJsonResponse(twseRes, 'TWSE-OpenAPI-t187ap05_L');
      if (Array.isArray(data) && data.length > 0) {
        for (const item of data) {
          const code = String(item['公司代號'] || '').trim();
          if (!/^[1-9][0-9]{3}$/.test(code)) continue;
          const name = getStockName(code, item['公司名稱']);
          const yoy = parseFloat(item['營業收入-去年同月增減(%)'] || '0');
          const rawCumYoy =
            item['累計營業收入-前期比較增減(%)'] ??
            item['累計營收-前期比較增減(%)'];
          const cumYoyParsed = rawCumYoy !== undefined && rawCumYoy !== '' ? parseFloat(String(rawCumYoy)) : NaN;
          const rev = parseFloat(item['營業收入-當月營收'] || '0');
          const dateStr = String(item['資料年月'] || '');
          const revenueMonth = dateStr.length >= 5 ? parseInt(dateStr.slice(3), 10) : 9;
          const revenueYear = dateStr.length >= 5 ? parseInt(dateStr.slice(0, 3), 10) + 1911 : new Date().getFullYear();
          mergedMap.set(code, {
            code,
            name,
            revenueYoY: isNaN(yoy) ? 0 : Number(yoy.toFixed(2)),
            cumulativeRevenueYoY: !isNaN(cumYoyParsed) ? Number(cumYoyParsed.toFixed(2)) : null,
            revenue: isNaN(rev) ? 0 : rev,
            revenueMonth,
            revenueYear,
          });
        }
      }
    }

    if (tpexRes && tpexRes.ok) {
      const tpData = await safeParseJsonResponse(tpexRes, 'TPEx-OpenAPI-t187ap05_O');
      if (Array.isArray(tpData) && tpData.length > 0) {
        for (const item of tpData) {
          const code = String(item['公司代號'] || item['SecuritiesCompanyCode'] || '').trim();
          if (!/^[1-9][0-9]{3}$/.test(code) || mergedMap.has(code)) continue;
          const name = getStockName(code, item['公司名稱'] || item['CompanyName']);
          const rawYoy =
            item['營業收入-去年同月增減(%)'] ??
            item['去年同月增減(%)'] ??
            item['OperatingRevenue-ComparisonWithTheSamePeriodLastYear(%)'];
          const yoy = parseFloat(String(rawYoy ?? '0'));
          const rawCumYoy =
            item['累計營業收入-前期比較增減(%)'] ??
            item['累計營收-前期比較增減(%)'] ??
            item['CumulativeOperatingRevenue-ComparisonWithTheSamePeriodLastYear(%)'];
          const cumYoyParsed = rawCumYoy !== undefined && rawCumYoy !== '' ? parseFloat(String(rawCumYoy)) : NaN;
          const rev = parseFloat(String(item['營業收入-當月營收'] ?? item['當月營收'] ?? '0'));
          const dateStr = String(item['資料年月'] || '');
          const revenueMonth = dateStr.length >= 5 ? parseInt(dateStr.slice(3), 10) : 9;
          const revenueYear = dateStr.length >= 5 ? parseInt(dateStr.slice(0, 3), 10) + 1911 : new Date().getFullYear();
          if (!isNaN(yoy)) {
            mergedMap.set(code, {
              code,
              name,
              revenueYoY: Number(yoy.toFixed(2)),
              cumulativeRevenueYoY: !isNaN(cumYoyParsed) ? Number(cumYoyParsed.toFixed(2)) : null,
              revenue: isNaN(rev) ? 0 : rev,
              revenueMonth,
              revenueYear,
            });
          }
        }
      }
    }

    if (mergedMap.size > 0) {
      const list = Array.from(mergedMap.values());
      console.log(`[Revenue Snapshot] 官方 OpenData 取得 ${list.length} 檔最新單月營收與官方 YoY%`);
      allMarketRevenueCache = { data: list, expireAt: now + ALL_MARKET_REVENUE_TTL_MS };
      return list;
    }
  } catch (err) {
    console.warn('[Revenue Snapshot] 官方 OpenData 取得失敗，降級使用 FinMind:', err);
  }

  // 2. 備援呼叫 FinMind TaiwanStockMonthRevenue
  try {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - 1);
    const startMonthStr = d.toISOString().split('T')[0];
    const finmindUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockMonthRevenue&start_date=${startMonthStr}&end_date=${startMonthStr}&token=${FINMIND_TOKEN}`;
    const fmRes = await fetchWithTimeout(finmindUrl, {}, 7000);
    const fmJson = await safeParseJsonResponse(fmRes, 'FinMind-MonthRevenue');
    if (fmJson && fmJson.status === 200 && Array.isArray(fmJson.data) && fmJson.data.length > 0) {
      const map = new Map<string, MarketRevenueSnapshot>();
      for (const r of fmJson.data) {
        if (!r.stock_id || !/^[1-9][0-9]{3}$/.test(r.stock_id)) continue;
        const rev = Number(r.revenue || 0);
        const yoy = Number(r.revenue_yoy || r.YoY || 0);
        map.set(r.stock_id, {
          code: r.stock_id,
          name: getStockName(r.stock_id, r.name),
          revenueYoY: yoy,
          revenue: rev,
          revenueMonth: Number(r.revenue_month || d.getMonth() + 1),
          revenueYear: Number(r.revenue_year || d.getFullYear()),
        });
      }
      if (map.size > 0) {
        const list = Array.from(map.values());
        allMarketRevenueCache = { data: list, expireAt: now + ALL_MARKET_REVENUE_TTL_MS };
        return list;
      }
    }
  } catch (e) {
    console.warn('[Turnaround Scanner] FinMind 全市場營收快照未取得:', e);
  }

  return [];
}

export function loadTurnaroundHistCache() {
  if (turnaroundHistCache.size === 0 && fs.existsSync(TURNAROUND_HIST_CACHE_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(TURNAROUND_HIST_CACHE_FILE, 'utf-8'));
      if (data && typeof data === 'object') {
        for (const [code, val] of Object.entries(data)) {
          turnaroundHistCache.set(code, val as TurnaroundStockHistory);
        }
      }
    } catch (e) {
      console.warn('Error reading turnaround hist cache file:', e);
    }
  }
}

export function saveTurnaroundHistCache() {
  try {
    const obj: Record<string, any> = {};
    for (const [k, v] of turnaroundHistCache.entries()) obj[k] = v;
    fs.writeFileSync(TURNAROUND_HIST_CACHE_FILE, JSON.stringify(obj, null, 2), 'utf-8');
  } catch (err) {
    console.warn('Error saving turnaround hist cache:', err);
  }
}

// 核心主流流動性觀察池（v5.6.1：僅保留電子／半導體／AI 伺服器／重電綠能／光電零組件主流股，移除水泥、塑化、鋼鐵、紡織、汽車、航運與傳統製鞋自行車）
export const TURNAROUND_FALLBACK_CANDIDATE_CODES = [
  // AI 伺服器與周邊
  '2317', '2382', '3231', '2356', '2308', '3037', '8046', '3017', '3324', '4938',
  '2376', '2377', '6669', '2353', '2324',
  // 重電、電線電纜、儲能綠能
  '1513', '1519', '1504', '1514', '1605', '1609', '1503',
  // 半導體與關鍵零組件、封裝、IC 設計
  '2330', '2344', '2337', '2408', '5347', '6488', '5483', '6770', '8069', '6176', '3533',
  '3711', '2449', '6274', '3035', '3443', '6442', '3131', '3583', '6187', '6805',
  '8299', '2327', '2455', '3008', '2368', '6269', '3044', '6278', '1815', '2454',
  '3034', '2379', '3596', '3529', '4966', '6531', '3661',
  // 光電面板與電子零組件
  '2409', '3481', '6116', '2355', '3014', '2363', '4919', '6239',
];

/**
 * 輔助：取得多檔候選股最近 5 個交易日之累計外資與投信淨買賣超（優先複用全市場 dayInstCache，無則單股 FinMind 補齊）
 */
export async function fetchStock5dInstMap(
  codes: string[]
): Promise<Map<string, { foreignNet5d: number; trustNet5d: number }>> {
  const { fetchRecentTradingDates, fetchDayInstitutional, fetchWithTimeout, safeParseJsonResponse } = getDeps();

  const result = new Map<string, { foreignNet5d: number; trustNet5d: number }>();
  const uniqueCodes = Array.from(new Set(codes.filter((c) => /^[1-9][0-9]{3}$/.test(c))));
  if (uniqueCodes.length === 0) return result;

  try {
    const tradingDates = await fetchRecentTradingDates();
    const recent5 = [...tradingDates].reverse().slice(0, 5);
    const dayMaps: Array<
      Map<string, { foreignNetLots: number | null; trustNetLots: number; dealerNetLots: number | null; market: '上市' | '上櫃' }>
    > = [];
    for (const d of recent5) {
      const m = await fetchDayInstitutional(d);
      if (m && m.size > 0) dayMaps.push(m);
    }
    if (dayMaps.length > 0) {
      for (const code of uniqueCodes) {
        let f5 = 0;
        let t5 = 0;
        let hit = false;
        for (const dm of dayMaps) {
          const entry = dm.get(code);
          if (entry) {
            hit = true;
            f5 += entry.foreignNetLots || 0;
            t5 += entry.trustNetLots || 0;
          }
        }
        if (hit) result.set(code, { foreignNet5d: f5, trustNet5d: t5 });
      }
    }
  } catch {}

  const missing = uniqueCodes.filter((c) => !result.has(c)).slice(0, 25);
  if (missing.length > 0) {
    const d12 = new Date();
    d12.setDate(d12.getDate() - 12);
    const start12 = d12.toISOString().split('T')[0];
    await runInBatches(missing, 6, async (code) => {
      try {
        const url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInstitutionalInvestorsBuySell&data_id=${code}&start_date=${start12}&token=${FINMIND_TOKEN}`;
        const res = await fetchWithTimeout(url, {}, 3500);
        if (res.ok) {
          const json = await safeParseJsonResponse(res, `FinMind-Inst5d-${code}`);
          const rows = Array.isArray(json?.data) ? json.data : [];
          if (rows.length > 0) {
            const dateSet = Array.from(new Set<string>(rows.map((r: any) => String(r.date || ''))))
              .filter(Boolean)
              .sort()
              .slice(-5);
            const keep = new Set(dateSet);
            let f5 = 0;
            let t5 = 0;
            for (const r of rows) {
              if (!keep.has(String(r.date || ''))) continue;
              const netLots = Math.round((Number(r.buy || 0) - Number(r.sell || 0)) / 1000);
              if (r.name === 'Investment_Trust') t5 += netLots;
              else if (r.name === 'Foreign_Investor' || r.name === 'Foreign_Dealer_Self') f5 += netLots;
            }
            result.set(code, { foreignNet5d: f5, trustNet5d: t5 });
          }
        }
      } catch {}
    });
  }

  return result;
}

/**
 * 輔助：評估低基期價值轉型策略三大買點分級 (RIGHT_BUY / LEFT_PROBE / WATCH_POOL)
 * v3.6.3：收緊 LEFT_PROBE 即時止跌門檻，凡當日大跌 <= -3%、長黑破開盤 -2%、或未守住近5日低點且未站上 5MA，強制降級為 WATCH_POOL
 */
export function classifyTurnaroundTier(params: {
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
}): {
  turnaroundTier: TurnaroundTier;
  turnaroundTierLabel: string;
  holdingPeriodLabel: string;
  trailingStopLabel: string;
  trailingStopPrice: number;
  positionSizingHint: string;
  isTurnaroundMatched: boolean;
  isSafeBottom: boolean;
} {
  const {
    curPrice,
    openPrice,
    todayLow,
    changePercent,
    ma5,
    ma20,
    closes,
    lows,
    hasTodayInHistory,
    isLowBase,
    isProfitable,
    isRevGrowing,
    isLiquidityPass,
    isAtrPass,
    foreignNet5d,
    trustNet5d,
    atr20,
  } = params;

  // 20MA 5日斜率 >= -0.3% (走平或翻揚)
  const ma20_5dAgo =
    closes.length >= 25
      ? Number((closes.slice(-25, -5).reduce((a, b) => a + b, 0) / 20).toFixed(2))
      : ma20;
  const ma20SlopePct = ma20_5dAgo > 0 ? (ma20 - ma20_5dAgo) / ma20_5dAgo : 0;
  const isMa20FlatOrRising5d = ma20SlopePct >= -0.003;

  // 計算今日最低點與前 5 日低點（排除今日本身以檢驗是否跌破近 5 日低點）
  const effectiveTodayLow =
    todayLow !== undefined && todayLow > 0 ? Math.min(todayLow, curPrice) : curPrice;
  const priorLowsSlice = hasTodayInHistory ? lows.slice(-6, -1) : lows.slice(-5);
  const prior5dLow =
    priorLowsSlice.length > 0 ? Math.min(...priorLowsSlice) : effectiveTodayLow;
  const recent5dLow = Math.min(prior5dLow, effectiveTodayLow);

  // v3.6.3 強制降級條款（正在殺盤或長黑出貨，嚴禁標為 LEFT_PROBE）：
  // 1) 當日大跌超過 3% (changePercent <= -3.0)
  // 2) 當日開高走低長黑超過 2% (curPrice < openPrice * 0.98)
  // 3) 沒有守住「今日最低點 >= 近 5 日低點」且沒有守住「現價 >= 5MA」（至少要當日止跌不破近5日低 或 站回 5MA）
  const isCrashToday = changePercent <= -3.0;
  const isLongBlackCandle = openPrice !== undefined && openPrice > 0 && curPrice < openPrice * 0.98;
  const holdsPrior5dLow = effectiveTodayLow >= prior5dLow;
  const isAboveMa5 = curPrice >= ma5;
  const isStabilized = !isCrashToday && !isLongBlackCandle && (holdsPrior5dLow || isAboveMa5);

  const hasInstSupport = foreignNet5d > 0 || trustNet5d > 0;
  const coreFundamentalsPass = isLowBase && isProfitable && isRevGrowing && isLiquidityPass && isAtrPass;
  const bias20ma = ma20 > 0 ? Number((((curPrice - ma20) / ma20) * 100).toFixed(2)) : 0;

  if (coreFundamentalsPass && curPrice >= ma20 && isMa20FlatOrRising5d) {
    // v4.2.0 乖離過熱防呆鐵律：凡 20MA 正乖離 > 10.0%，嚴禁標示為 RIGHT_BUY，強制降級為 WATCH_POOL
    if (bias20ma > 10.0) {
      const hardStop = computeInitialStopLoss({ price: curPrice, ma20, atr20 });
      return {
        turnaroundTier: 'WATCH_POOL',
        turnaroundTierLabel: '⚠️ 正乖離過大・嚴禁追高 (觀察池)',
        holdingPeriodLabel: '⏳ 正乖離過大・待回測 5MA/10MA',
        trailingStopLabel: '正乖離過大，嚴禁追高，待回測 5MA/10MA',
        trailingStopPrice: hardStop,
        positionSizingHint: '嚴禁追高，待拉回',
        isTurnaroundMatched: false,
        isSafeBottom: true,
      };
    }

    // 第一級：🟢 右側正式買點
    const hardStop = computeInitialStopLoss({ price: curPrice, ma20, atr20 });
    return {
      turnaroundTier: 'RIGHT_BUY',
      turnaroundTierLabel: '🟢 右側正式買點',
      holdingPeriodLabel: '🌊 波段 2~4 週',
      trailingStopLabel:
        atr20 && atr20 > 0
          ? `2x ATR20 / -8% 硬停損 ($${hardStop.toFixed(1)})`
          : `20MA-3% ($${(ma20 * 0.97).toFixed(1)}) / -8% 硬停損`,
      trailingStopPrice: hardStop,
      positionSizingHint: '標準波段倉位',
      isTurnaroundMatched: true,
      isSafeBottom: true,
    };
  }

  if (coreFundamentalsPass && curPrice < ma20 && hasInstSupport && isStabilized) {
    // 第二級：🟡 左側低接試單（1/3 倉位）
    const low5d = recent5dLow > 0 ? recent5dLow : curPrice * 0.93;
    const hardStop =
      low5d > 0 && low5d < curPrice
        ? Number(Math.max(low5d, curPrice * 0.93).toFixed(1))
        : Number((curPrice * 0.93).toFixed(1));
    return {
      turnaroundTier: 'LEFT_PROBE',
      turnaroundTierLabel: '🟡 左側試單點（僅限 1/3 倉位）',
      holdingPeriodLabel: '🌱 中波段發酵 4~8 週（1/3 試單）',
      trailingStopLabel: `近5日低 ($${low5d.toFixed(1)}) / -7% 硬停損`,
      trailingStopPrice: hardStop,
      positionSizingHint: '1/3 試單倉位',
      isTurnaroundMatched: true,
      isSafeBottom: isStabilized,
    };
  }

  // 第三級：⏳ 基本面觀察池
  if (ma20 > 0 && curPrice >= ma20) {
    const hardStop = computeInitialStopLoss({ price: curPrice, ma20, atr20 });
    return {
      turnaroundTier: 'WATCH_POOL',
      turnaroundTierLabel: '⏳ 短線回檔測試中 (觀察池)',
      holdingPeriodLabel: '⏳ 短線回檔測試中',
      trailingStopLabel: `短線回檔測試 20MA ($${ma20.toFixed(1)}) 支撐，待止穩再評估`,
      trailingStopPrice: hardStop,
      positionSizingHint: '觀察月線支撐，待止穩',
      isTurnaroundMatched: false,
      isSafeBottom: isMa20FlatOrRising5d,
    };
  }

  return {
    turnaroundTier: 'WATCH_POOL',
    turnaroundTierLabel: '⏳ 基本面觀察池',
    holdingPeriodLabel: '⏳ 等待止跌訊號',
    trailingStopLabel: '等待止跌或站上 20MA 再進場',
    trailingStopPrice: Number((curPrice * 0.93).toFixed(1)),
    positionSizingHint: '暫不建倉',
    isTurnaroundMatched: false,
    isSafeBottom: false,
  };
}

export const evaluateTurnaroundTier = classifyTurnaroundTier;

/**
 * 依據 turnaroundTier 統一決定價值轉型卡片之進場戰術、買點、停損與行動建議文案，避免上下半部自相矛盾
 */
export function calculateTurnaroundEntryTactic(params: {
  turnaroundTier: TurnaroundTier;
  trailingStopPrice: number;
  trailingStopLabel: string;
  price: number;
  ma5: number;
  ma10: number;
  ma20: number;
  weeklyLow: number;
  changePercent: number;
  bias20ma: number;
  isBullishMa: boolean;
  isVolumeExpanding: boolean;
  revenueYoY?: number;
  atr20?: number;
}): {
  entryTactic: EntryTactic;
  entryTacticLabel: string;
  suggestedEntryPrice: number;
  entryActionNote: string;
  stopLossPrice: number;
  targetPrice: number;
} {
  const baseTactic = calculateEntryTactic({
    price: params.price,
    ma5: params.ma5,
    ma10: params.ma10,
    ma20: params.ma20,
    weeklyLow: params.weeklyLow,
    changePercent: params.changePercent,
    bias20ma: params.bias20ma,
    isBullishMa: params.isBullishMa,
    isVolumeExpanding: params.isVolumeExpanding,
    revenueYoY: params.revenueYoY,
    atr20: params.atr20,
  });

  if (params.turnaroundTier === 'RIGHT_BUY') {
    const safeTactic: EntryTactic =
      baseTactic.entryTactic === 'BEARISH_BROKEN' ? 'PULLBACK_BUY' : baseTactic.entryTactic;
    const safeStop = Math.min(params.trailingStopPrice, baseTactic.stopLossPrice);
    return {
      entryTactic: safeTactic,
      entryTacticLabel: '🟢 右側正式買點',
      suggestedEntryPrice: baseTactic.suggestedEntryPrice,
      entryActionNote: `現價 ($${params.price.toFixed(1)}) 站穩 20MA ($${params.ma20.toFixed(1)}) 且均線走平翻揚，可依安全買點區間分批佈局，嚴守 ${params.trailingStopLabel}。`,
      stopLossPrice: safeStop,
      targetPrice: baseTactic.targetPrice,
    };
  }

  if (params.turnaroundTier === 'LEFT_PROBE') {
    return {
      entryTactic: 'EARLY_REBOUND',
      entryTacticLabel: '🟡 左側試單點（僅限 1/3 倉位）',
      suggestedEntryPrice: Number(params.price.toFixed(1)),
      entryActionNote: '雖處 20MA 下方，但今日已止跌且有法人逆勢承接，可 1/3 倉位試單並嚴守近低停損。',
      stopLossPrice: params.trailingStopPrice,
      // v3.7.2：第一目標反壓 (20MA) 統一直接採用即時 ma20，與卡片上方 20MA 100% 一致
      targetPrice: Number(Math.max(params.ma20, params.price * 1.05).toFixed(1)),
    };
  }

  // v4.2.0 WATCH_POOL 若是因為 20MA 正乖離過熱 (>10%) 遭強制降級，顯示拉回守候戰術而非破線接刀
  if (params.turnaroundTier === 'WATCH_POOL' && params.bias20ma > 10.0) {
    return {
      entryTactic: 'WAIT_PULLBACK',
      entryTacticLabel: '⚠️ 正乖離過大・嚴禁追高',
      suggestedEntryPrice: baseTactic.suggestedEntryPrice,
      entryActionNote: `⚠️ 目前 20MA 正乖離達 +${params.bias20ma.toFixed(1)}%（>10%），正乖離過大，嚴禁追高，待回測 5MA ($${params.ma5.toFixed(1)}) / 10MA ($${params.ma10.toFixed(1)}) 再評估分批進場。`,
      stopLossPrice: baseTactic.stopLossPrice,
      targetPrice: baseTactic.targetPrice,
    };
  }

  // v4.5.0 WATCH_POOL 但現價仍站在 20MA 之上（非破線）：顯示短線回檔測試中，嚴禁誤標破線走弱
  if (params.turnaroundTier === 'WATCH_POOL' && params.ma20 > 0 && params.price >= params.ma20) {
    return {
      entryTactic: 'WAIT_PULLBACK',
      entryTacticLabel: '⏳ 短線回檔測試中',
      suggestedEntryPrice: Number(params.ma20.toFixed(1)),
      entryActionNote: `⏳ 現價 ($${params.price.toFixed(1)}) 仍守在 20MA ($${params.ma20.toFixed(1)}) 之上，屬短線回檔測試中，觀察月線下檔支撐並待止穩再評估。`,
      stopLossPrice: params.trailingStopPrice,
      targetPrice: Number(params.ma20.toFixed(1)),
    };
  }

  // WATCH_POOL：破線未止跌，統一顯示觀望嚴禁接刀
  return {
    entryTactic: 'BEARISH_BROKEN',
    entryTacticLabel: '🚫 破線走弱・觀望嚴禁接刀',
    suggestedEntryPrice: Number(params.price.toFixed(1)),
    entryActionNote: `⚠️ 現價 ($${params.price.toFixed(1)}) 尚未止跌或跌破 20MA ($${params.ma20.toFixed(1)})，嚴禁逆勢摸底接刀，等待止跌或站回均線再行評估。`,
    stopLossPrice: baseTactic.stopLossPrice,
    targetPrice: Number(params.ma20.toFixed(1)),
  };
}

export async function scanTurnaroundFallback(todayTaipeiDate: string, isIntraday: boolean): Promise<TurnaroundStockItem[]> {
  const {
    getTaiex1YHistoricalCloses,
    fetchWithTimeout,
    safeParseJsonResponse,
    calculateATR20Pct,
    getStockName,
    isBlacklistedStock,
    calculateRSI14,
    calculateADX14,
    calculateKD9,
    calculateBeta1Y,
    getStockIndustryTheme,
    fetchStockDayTradingRatio,
    fetchDispositionStockMap,
  } = getDeps();

  console.log('[Turnaround Scanner] 啟動海外機房備援快篩 (Yahoo 1Y K線分批限流過濾 [batch=6] + FinMind 個股真實營收/財報)...');
  const [taiexChangePercent, taiex1YCloses, dispositionMap] = await Promise.all([
    getTaiexChangePercent(),
    getTaiex1YHistoricalCloses(),
    fetchDispositionStockMap().catch(() => new Map<string, { symbol: string; period: string; reason: string }>()),
  ]);

  const fallbackCodesToScan = TURNAROUND_FALLBACK_CANDIDATE_CODES.filter((code) => !dispositionMap.has(code));
  const parsedCandidates = await runInBatches(fallbackCodesToScan, 6, async (code) => {
      const exts = ['.TW', '.TWO'];
      for (const ext of exts) {
        try {
          const url = `https://query1.finance.yahoo.com/v8/finance/chart/${code}${ext}?range=1y&interval=1d`;
          const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 3500);
          if (res.ok) {
            const d = await safeParseJsonResponse(res, `Yahoo-Chart1Y-${code}${ext}`);
            const result = d?.chart?.result?.[0];
            const quote = result?.indicators?.quote?.[0];
            const adjcloseArr = result?.indicators?.adjclose?.[0]?.adjclose;
            if (!quote || !quote.close) continue;

            const timestamps: number[] = result?.timestamp || [];
            const rawBars: RawKlineBar[] = [];

            for (let i = 0; i < quote.close.length; i++) {
              const c = quote.close[i];
              if (typeof c === 'number' && !isNaN(c) && c > 0) {
                const adj =
                  adjcloseArr && typeof adjcloseArr[i] === 'number' && !isNaN(adjcloseArr[i]) && adjcloseArr[i] > 0
                    ? adjcloseArr[i]
                    : null;
                const dateStr = timestamps[i]
                  ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(
                      new Date(timestamps[i] * 1000)
                    )
                  : `idx-${String(i).padStart(4, '0')}`;
                rawBars.push({
                  date: dateStr,
                  open: typeof quote.open?.[i] === 'number' && quote.open[i] > 0 ? quote.open[i] : c,
                  high: typeof quote.high?.[i] === 'number' ? quote.high[i] : c,
                  low: typeof quote.low?.[i] === 'number' ? quote.low[i] : c,
                  close: adj !== null ? adj : c,
                  volume: typeof quote.volume?.[i] === 'number' ? Math.round(quote.volume[i] / 1000) : 0,
                });
              }
            }

            const sanitized1Y = sanitizeAndAdjustKlines(rawBars, 'yahoo');
            const opens = sanitized1Y.opens;
            const closes = sanitized1Y.closes;
            const highs = sanitized1Y.highs;
            const lows = sanitized1Y.lows;
            const volumes = sanitized1Y.volumes;

            if (closes.length < 50) continue;

            const curPrice = Number(closes[closes.length - 1].toFixed(2));
            const openPrice = Number((opens[opens.length - 1] || curPrice).toFixed(2));
            const todayLow = Number((lows[lows.length - 1] || curPrice).toFixed(2));
            const prevClose = Number((closes[closes.length - 2] || curPrice).toFixed(2));
            const yearHigh = Number(Math.max(...highs, curPrice).toFixed(2));
            const yearLow = Number(Math.min(...lows, curPrice).toFixed(2));
            const range = yearHigh - yearLow;
            const positionPct = range > 0 ? Number((((curPrice - yearLow) / range) * 100).toFixed(1)) : 50;
            const ma5 = Number((closes.slice(-5).reduce((a, b) => a + b, 0) / 5).toFixed(2));
            const ma20 = Number((closes.slice(-20).reduce((a, b) => a + b, 0) / 20).toFixed(2));
            const prevCloses = closes.slice(0, -1);
            const prevMa20 = Number((prevCloses.slice(-20).reduce((a, b) => a + b, 0) / 20).toFixed(2));
            const volumeAvg5d = Math.round(volumes.slice(-5).reduce((a, b) => a + b, 0) / 5) || 0;
            // v3.8.1 雙重流動性門檻（張數 + 成交金額）
            if (!passesLiquidityFilter(curPrice, volumeAvg5d)) continue;

            const { atr20, atrPct } = calculateATR20Pct(closes, highs, lows, curPrice);
            const name = getStockName(code);

            if (isBlacklistedStock(code, name)) continue;
            if (curPrice < 15 || curPrice > 500) continue;

            const change = Number((curPrice - prevClose).toFixed(2));
            const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
            const isAboveMa20 = curPrice >= ma20;
            const isMa20FlatOrRising = ma20 >= prevMa20 * 0.995;
            const isSafeBottom = curPrice >= ma20 && (isMa20FlatOrRising || (curPrice >= ma5 && changePercent > 0));

            return {
              code,
              name,
              curPrice,
              openPrice,
              todayLow,
              prevClose,
              yearHigh,
              yearLow,
              positionPct,
              ma5,
              ma20,
              prevMa20,
              volumeAvg5d,
              atr20,
              atrPct,
              isAboveMa20,
              isMa20FlatOrRising,
              isSafeBottom,
              klines: { closes, highs, lows, volumes, bars: sanitized1Y.bars },
            };
          }
        } catch {}
      }
      return null;
    }
  );

  const validStocks = parsedCandidates.filter(Boolean) as Array<NonNullable<(typeof parsedCandidates)[0]>>;

  let lowBasePool = validStocks.filter((s) => s.positionPct <= 35.0);
  if (lowBasePool.length < 8) {
    lowBasePool = validStocks.filter((s) => s.positionPct <= 38.0);
  }

  lowBasePool.sort((a, b) => {
    const aPrime = a.isSafeBottom && a.atrPct >= 2.2 ? 1 : 0;
    const bPrime = b.isSafeBottom && b.atrPct >= 2.2 ? 1 : 0;
    if (aPrime !== bPrime) return bPrime - aPrime;
    return a.positionPct - b.positionPct;
  });

  const targetCandidates = lowBasePool.slice(0, 25);
  const inst5dMap = await fetchStock5dInstMap(targetCandidates.map((c) => c.code));
  const d24m = new Date();
  d24m.setMonth(d24m.getMonth() - 24);
  const start24m = d24m.toISOString().split('T')[0];

  const rawResults = await runInBatches(targetCandidates, 6, async (item) => {
      let revenueYoY = 0;
      let cumulativeRevenueYoY: number | null = null;
      let latestRevMonth = 9;
      let sumEps: number | null = null;

      try {
        const revUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockMonthRevenue&data_id=${item.code}&start_date=${start24m}&token=${FINMIND_TOKEN}`;
        const finStart = `${new Date().getFullYear() - 1}-01-01`;
        const eUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockFinancialStatements&data_id=${item.code}&start_date=${finStart}&token=${FINMIND_TOKEN}`;

        const [revRes, eRes] = await Promise.all([
          fetchWithTimeout(revUrl, {}, 3500)
            .then(async (r) => (r.ok ? safeParseJsonResponse(r, `FinMind-Rev-${item.code}`) : null))
            .catch(() => null),
          fetchWithTimeout(eUrl, {}, 3500)
            .then(async (r) => (r.ok ? safeParseJsonResponse(r, `FinMind-EPS-${item.code}`) : null))
            .catch(() => null),
        ]);

        if (revRes && Array.isArray(revRes.data) && revRes.data.length > 0) {
          const revRows = revRes.data.filter((r: any) => typeof r.revenue === 'number' || !isNaN(Number(r.revenue)));
          if (revRows.length > 0) {
            const lastRev = revRows[revRows.length - 1];
            const curRevVal = Number(lastRev.revenue || 0);
            const curYear = Number(lastRev.revenue_year || (lastRev.date ? parseInt(String(lastRev.date).slice(0, 4), 10) : new Date().getFullYear()));
            latestRevMonth = Number(lastRev.revenue_month || (lastRev.date ? parseInt(String(lastRev.date).slice(5, 7), 10) : 9));

            if (lastRev.revenue_yoy !== undefined || lastRev.YoY !== undefined) {
              revenueYoY = Number(lastRev.revenue_yoy || lastRev.YoY || 0);
            } else {
              const prevRow =
                revRows.find(
                  (r: any) =>
                    Number(r.revenue_year) === curYear - 1 && Number(r.revenue_month) === latestRevMonth
                ) || (revRows.length >= 13 ? revRows[revRows.length - 13] : null);
              if (prevRow && Number(prevRow.revenue) > 0 && curRevVal > 0) {
                const prevRevVal = Number(prevRow.revenue);
                revenueYoY = Number((((curRevVal - prevRevVal) / prevRevVal) * 100).toFixed(1));
              }
            }

            // 計算累計營收 YoY%
            const ytdCurRows = revRows.filter(
              (r: any) => Number(r.revenue_year) === curYear && Number(r.revenue_month) <= latestRevMonth
            );
            const ytdPrevRows = revRows.filter(
              (r: any) => Number(r.revenue_year) === curYear - 1 && Number(r.revenue_month) <= latestRevMonth
            );
            if (ytdCurRows.length > 0 && ytdCurRows.length === ytdPrevRows.length) {
              const ytdCurSum = ytdCurRows.reduce((acc: number, r: any) => acc + Number(r.revenue || 0), 0);
              const ytdPrevSum = ytdPrevRows.reduce((acc: number, r: any) => acc + Number(r.revenue || 0), 0);
              if (ytdPrevSum > 0) {
                cumulativeRevenueYoY = Number((((ytdCurSum - ytdPrevSum) / ytdPrevSum) * 100).toFixed(2));
              }
            }
          }
        }

        if (eRes && Array.isArray(eRes.data)) {
          const epsRows = eRes.data.filter((r: any) => r.type === 'EPS');
          if (epsRows.length > 0) {
            sumEps = epsRows.slice(-4).reduce((acc: number, r: any) => acc + Number(r.value || 0), 0);
          }
        }
      } catch (err: any) {
        console.warn(`[Turnaround Fallback] FinMind details fetch failed for ${item.code}:`, err?.message || err);
      }

      const inst5d = inst5dMap.get(item.code) || { foreignNet5d: 0, trustNet5d: 0 };
      const isLowBase = item.positionPct <= 35.0;
      const isProfitable = sumEps !== null && sumEps > 0;
      const isCumRevPositive = cumulativeRevenueYoY === null || cumulativeRevenueYoY > 0;
      const isRevGrowing = revenueYoY >= 8.0 && isCumRevPositive;
      const isLiquidityPass = passesLiquidityFilter(item.curPrice, item.volumeAvg5d);
      const isAtrPass = item.atrPct >= 2.2;

      const kCloses = item.klines.closes;
      const ma5 = kCloses.length >= 5 ? Number((kCloses.slice(-5).reduce((a, b) => a + b, 0) / 5).toFixed(2)) : item.curPrice;
      const ma10 = kCloses.length >= 10 ? Number((kCloses.slice(-10).reduce((a, b) => a + b, 0) / 10).toFixed(2)) : item.curPrice;
      const bias20ma = item.ma20 > 0 ? Number((((item.curPrice - item.ma20) / item.ma20) * 100).toFixed(1)) : 0;
      const isBullishMa = ma5 > ma10 && ma10 > item.ma20;
      const change = Number((item.curPrice - item.prevClose).toFixed(2));
      const changePercent = item.prevClose > 0 ? Number(((change / item.prevClose) * 100).toFixed(2)) : 0;
      const alphaToday = Number((changePercent - taiexChangePercent).toFixed(2));
      const weeklyLow = item.klines.lows && item.klines.lows.length >= 5 ? Math.min(...item.klines.lows.slice(-5)) : item.curPrice * 0.95;
      const priceAboveMa5 = item.curPrice >= ma5;

      const tierInfo = classifyTurnaroundTier({
        curPrice: item.curPrice,
        openPrice: item.openPrice,
        todayLow: item.todayLow,
        changePercent,
        ma5,
        ma20: item.ma20,
        closes: kCloses,
        lows: item.klines.lows,
        hasTodayInHistory: true,
        isLowBase,
        isProfitable,
        isRevGrowing,
        isLiquidityPass,
        isAtrPass,
        foreignNet5d: inst5d.foreignNet5d,
        trustNet5d: inst5d.trustNet5d,
        atr20: item.atr20,
      });

      const rsi14 = calculateRSI14(kCloses, item.curPrice);
      const { adx14, plusDI, minusDI } = calculateADX14(item.klines.highs, item.klines.lows, kCloses, item.curPrice);
      const kd9 = calculateKD9(item.klines.highs, item.klines.lows, kCloses, item.curPrice);
      const beta1Y = calculateBeta1Y(kCloses, taiex1YCloses);
      if (beta1Y !== undefined && beta1Y < 0.5) return null;
      const isGoldenBreakout =
        rsi14 >= 45 &&
        rsi14 <= 65 &&
        adx14 >= 20 &&
        adx14 <= 30 &&
        plusDI > minusDI &&
        item.curPrice >= item.ma20;

      const tactic = calculateTurnaroundEntryTactic({
        turnaroundTier: tierInfo.turnaroundTier,
        trailingStopPrice: tierInfo.trailingStopPrice,
        trailingStopLabel: tierInfo.trailingStopLabel,
        price: item.curPrice,
        ma5,
        ma10,
        ma20: item.ma20,
        weeklyLow,
        changePercent,
        bias20ma,
        isBullishMa,
        isVolumeExpanding: false,
        revenueYoY,
        atr20: item.atr20,
      });

      const latestVol = item.klines.volumes[item.klines.volumes.length - 1] || item.volumeAvg5d;
      const settledVolLots =
        isIntraday && item.klines.volumes.length >= 2
          ? item.klines.volumes[item.klines.volumes.length - 2]
          : latestVol;
      const dtInfo = await fetchStockDayTradingRatio(item.code, settledVolLots);
      const dayTradingRatio = dtInfo.dayTradingRatio;
      const isHighDayTrading = dayTradingRatio !== null && dayTradingRatio >= 55;
      const dayTradingWarning = isHighDayTrading
        ? `⚠️ 高當沖/隔日沖籌碼凌亂（當沖率 ${dayTradingRatio!.toFixed(1)}%）`
        : undefined;

      const buyRating = calculateBuyRatingScore({
        strategyType: 'turnaround',
        turnaroundTier: tierInfo.turnaroundTier,
        curPrice: item.curPrice,
        ma20: item.ma20,
        changePercent,
        alphaToday,
        volumeAvg5d: item.volumeAvg5d,
        revenueYoY,
        eps4Q: sumEps,
        foreignNetLots: inst5d.foreignNet5d,
        trustNetLots: inst5d.trustNet5d,
        positionPct: item.positionPct,
        bias20ma,
        atrPct: item.atrPct,
        isBullishMa,
        priceAboveMa5,
        isMa20FlatOrRising: item.isMa20FlatOrRising,
        isVolumeExpanding: false,
        volumeRatio: 1.0,
        isGoldenBreakout,
        isEarlyRebound: tierInfo.turnaroundTier !== 'WATCH_POOL' && tactic.entryTactic === 'EARLY_REBOUND',
        isHighDayTrading,
        isKdGoldenCrossLow: kd9.isKdGoldenCrossLow,
      });

      // v5.5.0 客觀市場結構分析與空頭接刀硬性攔截
      const marketStructure = analyzeMarketStructure(item.klines.bars || [], item.atr20);
      const isBearishStructure =
        marketStructure.state === 'DOWNTREND' || marketStructure.state === 'BREAKDOWN';
      const finalBuyRating = applyMarketStructureScoreAdjustment(buyRating, marketStructure, changePercent);
      const effectiveTier: TurnaroundTier = isBearishStructure ? 'WATCH_POOL' : tierInfo.turnaroundTier;

      const stopLossPrice = tactic.stopLossPrice;
      const targetPrice = tactic.targetPrice;
      const suggestedEntryPrice = tactic.suggestedEntryPrice;
      const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(item.code, item.name);

      const maStatus = !item.isAboveMa20
        ? `現價(${item.curPrice}元)在 20MA(${item.ma20}元)之下築底整理`
        : item.isMa20FlatOrRising
        ? `現價(${item.curPrice}元)站上 20MA(${item.ma20}元)打底成型且均線走平翻揚`
        : `現價(${item.curPrice}元)站上 20MA(${item.ma20}元)，但 20MA 仍處扣高整理中`;

      const posStatus = isLowBase
        ? `近一年處於 ${item.positionPct}% 低檔基期`
        : `近一年位階達 ${item.positionPct}%`;

      const cumStr = cumulativeRevenueYoY !== null ? `・累計營收 YoY ${cumulativeRevenueYoY >= 0 ? '+' : ''}${cumulativeRevenueYoY}%` : '';
      const dynamicCatalyst = `${industryTheme}，最新單月營收 YoY ${revenueYoY >= 0 ? '+' : ''}${revenueYoY}%${cumStr}，${posStatus}，${maStatus}。`;
      const actionNote = isBearishStructure
        ? `🔴 ${marketStructure.stateLabel}：跌破結構防守或空頭結構，嚴禁接刀買進，待重新站穩結構轉折再評估`
        : effectiveTier === 'RIGHT_BUY'
        ? `🟢 右側正式買點 [${tierInfo.holdingPeriodLabel}]：位階 ${item.positionPct}%、單月營收 +${revenueYoY}%${cumStr}、站穩 20MA 翻揚，嚴守 ${tierInfo.trailingStopLabel}`
        : effectiveTier === 'LEFT_PROBE'
        ? `🟡 左側試單點 [${tierInfo.positionSizingHint} / ${tierInfo.holdingPeriodLabel}]：雖處 20MA 下方，但今日已止跌且法人近5日逆勢承接 (外資 ${inst5d.foreignNet5d >= 0 ? '+' : ''}${inst5d.foreignNet5d} / 投信 ${inst5d.trustNet5d >= 0 ? '+' : ''}${inst5d.trustNet5d}張)，嚴守 ${tierInfo.trailingStopLabel}`
        : bias20ma > 10.0
        ? `⚠️ 基本面觀察池（正乖離 +${bias20ma.toFixed(1)}%）：正乖離過大，嚴禁追高，待回測 5MA ($${ma5.toFixed(1)}) / 10MA ($${ma10.toFixed(1)}) 再評估`
        : item.isAboveMa20
        ? `⏳ 基本面觀察池（短線回檔測試中）：位階 ${item.positionPct}%、單月營收 +${revenueYoY}%${cumStr}，現價仍守於 20MA (${item.ma20}元) 之上，觀察月線下檔支撐與止穩訊號`
        : `⏳ 基本面觀察池：位階 ${item.positionPct}%、單月營收 +${revenueYoY}%${cumStr}，尚未止跌，嚴禁接刀，等待止跌或站上 20MA 再進場`;

      const fallbackVolRatio = item.volumeAvg5d > 0 ? Number((latestVol / item.volumeAvg5d).toFixed(2)) : 1.0;

      return {
        symbol: item.code,
        name: item.name,
        industry: industryTheme,
        industryTheme,
        isPriorityWhiteList,
        market: '上市',
        price: item.curPrice,
        openPrice: item.openPrice,
        change,
        changePercent,
        prevClose: item.prevClose,
        volume: latestVol,
        volumeRatio: fallbackVolRatio,
        estVolumeRatio: fallbackVolRatio,
        yearHigh: item.yearHigh,
        yearLow: item.yearLow,
        positionPct: item.positionPct,
        positionLabel: `處於近一年 ${item.positionPct}% 低檔區`,
        latestRevenueMonth: latestRevMonth,
        revenueYoY,
        cumulativeRevenueYoY,
        eps4Q: sumEps !== null ? Number(sumEps.toFixed(2)) : null,
        isProfitable,
        isRevGrowing,
        isLowBase,
        isSafeBottom: tierInfo.isSafeBottom && !isBearishStructure,
        isTurnaroundMatched:
          !isBearishStructure &&
          (effectiveTier === 'RIGHT_BUY' || effectiveTier === 'LEFT_PROBE') &&
          finalBuyRating.score >= 50,
        turnaroundTier: effectiveTier,
        turnaroundTierLabel: isBearishStructure ? '🔴 結構破壞／空頭觀察（禁接刀）' : tierInfo.turnaroundTierLabel,
        holdingPeriodLabel: tierInfo.holdingPeriodLabel,
        trailingStopLabel: tierInfo.trailingStopLabel,
        trailingStopPrice: tierInfo.trailingStopPrice,
        positionSizingHint: tierInfo.positionSizingHint,
        trustNet5d: inst5d.trustNet5d,
        foreignNet5d: inst5d.foreignNet5d,
        instNet5d: inst5d.foreignNet5d + inst5d.trustNet5d,
        trustNet10d: inst5d.trustNet5d,
        catalyst: dynamicCatalyst,
        stopLossPrice,
        targetPrice,
        suggestedEntryPrice,
        entryTactic: isBearishStructure ? 'BEARISH_BROKEN' : tactic.entryTactic,
        entryTacticLabel: isBearishStructure ? '🔴 結構破壞／空頭（嚴禁接刀）' : tactic.entryTacticLabel,
        entryActionNote: tactic.entryActionNote,
        buyRatingScore: finalBuyRating.score,
        buyRatingLevel: finalBuyRating.level,
        buyRatingLabel: finalBuyRating.label,
        buyRatingStars: finalBuyRating.stars,
        buyRatingBreakdown: finalBuyRating.breakdown,
        actionNote,
        atr20: item.atr20,
        atrPct: item.atrPct,
        volumeAvg5d: item.volumeAvg5d,
        ma20: item.ma20,
        ma10,
        ma5,
        bias20ma,
        alphaToday,
        rsi14,
        adx14,
        plusDI,
        minusDI,
        beta1Y,
        isGoldenBreakout,
        dayTradingRatio,
        isHighDayTrading,
        dayTradingWarning,
        kdK: kd9.k,
        kdD: kd9.d,
        isKdGoldenCrossLow: kd9.isKdGoldenCrossLow,
        marketStructure,
      };
    }
  );

  const results = rawResults.filter((s): s is NonNullable<typeof s> => s !== null) as TurnaroundStockItem[];

  // v3.8.1 嚴格分級與雙重流動性底線：
  // 1. 可操作買點 (RIGHT_BUY / LEFT_PROBE)：buyRatingScore >= 50 才能進入主清單
  // 2. 基本面觀察池 (WATCH_POOL)：允許 buyRatingScore >= 40 且 籌碼分 >= 20（保留 >= 50 分但因盤中大跌降級進觀察池的標的）
  const qualifiedResults = results.filter((s) => {
    if (!passesLiquidityFilter(s.price, s.volumeAvg5d ?? 0) || !s.isLowBase || !s.isProfitable || !s.isRevGrowing) {
      return false;
    }
    const score = s.buyRatingScore ?? 0;
    const chip = s.buyRatingBreakdown?.chip ?? 0;
    if (s.turnaroundTier === 'RIGHT_BUY' || s.turnaroundTier === 'LEFT_PROBE') {
      return score >= 50;
    }
    if (s.turnaroundTier === 'WATCH_POOL') {
      return score >= 40 && chip >= 20;
    }
    return false;
  });

  qualifiedResults.sort((a, b) => {
    const tierRank = (t?: TurnaroundTier) => (t === 'RIGHT_BUY' ? 3 : t === 'LEFT_PROBE' ? 2 : 1);
    const rankDiff = tierRank(b.turnaroundTier) - tierRank(a.turnaroundTier);
    if (rankDiff !== 0) return rankDiff;
    return (b.buyRatingScore ?? 0) - (a.buyRatingScore ?? 0);
  });

  return qualifiedResults;
}

export const scanTurnaroundStocksFallback = scanTurnaroundFallback;

export async function scanTurnaroundStocks(): Promise<TurnaroundStockItem[]> {
  const {
    getTaipeiMarketStatus,
    getTaiex1YHistoricalCloses,
    isBlacklistedStock,
    fetchBatchTWSEMisQuotes,
    fetchWithTimeout,
    safeParseJsonResponse,
    calculateATR20Pct,
    calculateMovingAverage,
    estimateIntradayVolume,
    calculateRSI14,
    calculateADX14,
    calculateKD9,
    calculateBeta1Y,
    getStockIndustryTheme,
    fetchStockDayTradingRatio,
    fetchDispositionStockMap,
  } = getDeps();

  const marketStatus = getTaipeiMarketStatus();
  const todayTaipeiDate = marketStatus.dateString;
  const [taiexChangePercent, taiex1YCloses, dispositionMap] = await Promise.all([
    getTaiexChangePercent(),
    getTaiex1YHistoricalCloses(),
    fetchDispositionStockMap().catch(() => new Map<string, { symbol: string; period: string; reason: string }>()),
  ]);
  const d365 = new Date();
  d365.setDate(d365.getDate() - 365);
  const start365 = d365.toISOString().split('T')[0];

  loadTurnaroundHistCache();

  // 第一階段：全市場單次營收快照
  const allRevenues = await fetchAllMarketLatestRevenue();
  if (allRevenues.length === 0) {
    console.warn('[Turnaround Scanner] 全市場營收快照為空，啟用海外機房備援快篩...');
    return await scanTurnaroundFallback(todayTaipeiDate, marketStatus.isIntradayTrading);
  }

  // 第二階段：單月 YoY >= 8% 且 累計營收 YoY > 0%（避免單月暴衝曇花一現），同時排除黑名單與官方處置股
  const filteredCandidates = allRevenues.filter((item) => {
    if (item.revenueYoY < 8.0) return false;
    if (item.cumulativeRevenueYoY !== null && item.cumulativeRevenueYoY !== undefined && item.cumulativeRevenueYoY <= 0) {
      return false;
    }
    if (isBlacklistedStock(item.code, item.name)) return false;
    if (dispositionMap.has(item.code)) return false;
    return true;
  });

  filteredCandidates.sort((a, b) => b.revenueYoY - a.revenueYoY);

  const topCandidateCodes = filteredCandidates.slice(0, 100).map((c) => c.code);
  const realQuotes = await fetchBatchTWSEMisQuotes(topCandidateCodes);

  const qualifiedCandidates: Array<
    MarketRevenueSnapshot & { price: number; open?: number; low?: number; prevClose: number; volumeLots: number; time: string }
  > = [];

  for (const item of filteredCandidates) {
    const quote = realQuotes.get(item.code);
    if (!quote || quote.price < 15 || quote.price > 500) continue;
    qualifiedCandidates.push({
      ...item,
      price: quote.price,
      open: quote.open,
      low: quote.low,
      prevClose: quote.prevClose,
      volumeLots: quote.volumeLots,
      time: quote.time,
    });
    if (qualifiedCandidates.length >= 35) break;
  }

  if (qualifiedCandidates.length === 0) {
    console.warn('[Turnaround Scanner] 無法透過即時報價取得有效候選標的，啟用海外機房備援快篩...');
    return await scanTurnaroundFallback(todayTaipeiDate, marketStatus.isIntradayTrading);
  }

  // 預先抓取 35 檔候選股之近 5 日法人買賣超 (供 LEFT_PROBE 左側低接試單判定)
  const inst5dMap = await fetchStock5dInstMap(qualifiedCandidates.map((c) => c.code));

  const results: TurnaroundStockItem[] = [];

  for (const item of qualifiedCandidates) {
    try {
      let cached = turnaroundHistCache.get(item.code);
      if (!cached || cached.date !== todayTaipeiDate || cached.closes.length < 50 || !cached.sanitizedV52) {
        try {
          const pUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=${item.code}&start_date=${start365}&token=${FINMIND_TOKEN}`;
          const pRes = await fetchWithTimeout(pUrl, {}, 7000);
          const pJson = await safeParseJsonResponse(pRes, `FinMind-Price365-${item.code}`);
          const rows = Array.isArray(pJson?.data) ? pJson.data : [];

          if (rows.length >= 50) {
            const rawBars: RawKlineBar[] = rows.map((r: any) => ({
              date: String(r?.date || ''),
              open: Number(r?.open),
              high: Number(r?.max),
              low: Number(r?.min),
              close: Number(r?.close),
              volume: Math.round(Number(r?.Trading_Volume || r?.volume || 0) / 1000),
            }));
            const sanitized = sanitizeAndAdjustKlines(rawBars, 'finmind');
            if (sanitized.closes.length >= 50) {
              const lastDataDate = sanitized.lastDataDate;
              const closes = sanitized.closes;
              const highs = sanitized.highs;
              const lows = sanitized.lows;
              const volumes = sanitized.volumes;

              let sumEps: number | null = null;
              try {
                const finStart = `${new Date().getFullYear() - 1}-01-01`;
                const eUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockFinancialStatements&data_id=${item.code}&start_date=${finStart}&token=${FINMIND_TOKEN}`;
                const eRes = await fetchWithTimeout(eUrl, {}, 5000);
                const eJson = await safeParseJsonResponse(eRes, `FinMind-EPS365-${item.code}`);
                const epsRows = (eJson?.data || []).filter((r: any) => r.type === 'EPS');
                if (epsRows.length > 0) {
                  sumEps = epsRows.slice(-4).reduce((acc: number, r: any) => acc + Number(r.value || 0), 0);
                }
              } catch {}

              cached = {
                code: item.code,
                name: item.name,
                date: todayTaipeiDate,
                lastDataDate,
                dates: sanitized.dates,
                opens: sanitized.opens,
                closes,
                highs,
                lows,
                volumes,
                revenueYoY: item.revenueYoY,
                latestRevMonth: item.revenueMonth,
                sumEps,
                sanitizedV52: true,
              };
              turnaroundHistCache.set(item.code, cached);
              saveTurnaroundHistCache();
            }
          }
        } catch (err) {
          console.warn(`[Turnaround] FinMind K-line fetch error for ${item.code}:`, err);
        }

        if (!cached) {
          console.warn(`[Turnaround] 無法取得 ${item.code} ${item.name} 真實走勢數據，跳過該股`);
          continue;
        }
      }

      const curPrice = item.price > 0 ? item.price : cached.closes[cached.closes.length - 1];
      const prevClose = item.prevClose > 0 ? item.prevClose : cached.closes[cached.closes.length - 2] || curPrice;
      const curVolumeLots = item.volumeLots || 0;
      const histVolumes = cached.volumes && cached.volumes.length >= 5 ? cached.volumes : [];
      const volumeAvg5d =
        histVolumes.length >= 5
          ? Math.round(histVolumes.slice(-5).reduce((a, b) => a + b, 0) / 5)
          : curVolumeLots > 0
          ? curVolumeLots
          : 0;

      // v3.8.1 雙重流動性門檻（張數 + 成交金額）
      if (!passesLiquidityFilter(curPrice, volumeAvg5d)) {
        continue;
      }

      const { atr20, atrPct } = calculateATR20Pct(cached.closes, cached.highs, cached.lows, curPrice);
      const yearHigh = Number(Math.max(...cached.highs, curPrice).toFixed(2));
      const yearLow = Number(Math.min(...cached.lows, curPrice).toFixed(2));
      const range = yearHigh - yearLow;
      const positionPct = range > 0 ? Number((((curPrice - yearLow) / range) * 100).toFixed(1)) : 50;
      const isLowBase = positionPct <= 35.0;

      const isIntraday = marketStatus.isIntradayTrading;
      const ma20 = calculateMovingAverage(cached.closes, 20, curPrice, isIntraday, cached.lastDataDate, todayTaipeiDate);
      const hasToday = Boolean(cached.lastDataDate && todayTaipeiDate && cached.lastDataDate === todayTaipeiDate);
      const prevHistory = hasToday ? cached.closes.slice(0, -1) : cached.closes;
      const prevMa20 = calculateMovingAverage(prevHistory, 20, prevHistory[prevHistory.length - 1] || curPrice, false);
      const ma5 = calculateMovingAverage(cached.closes, 5, curPrice, isIntraday, cached.lastDataDate, todayTaipeiDate);
      const change = Number((curPrice - prevClose).toFixed(2));
      const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;

      const isAboveMa20 = curPrice >= ma20;
      const isMa20FlatOrRising = ma20 >= prevMa20 * 0.995;
      const isLiquidityPass = passesLiquidityFilter(curPrice, volumeAvg5d);
      const isAtrPass = atrPct >= 2.2;
      const isProfitable = cached.sumEps !== null && cached.sumEps !== undefined && cached.sumEps > 0;
      const isCumRevPositive =
        item.cumulativeRevenueYoY === null || item.cumulativeRevenueYoY === undefined || item.cumulativeRevenueYoY > 0;
      const isRevGrowing = cached.revenueYoY >= 8.0 && isCumRevPositive;

      const inst5d = inst5dMap.get(item.code) || { foreignNet5d: 0, trustNet5d: 0 };
      const todayLow =
        item.low !== undefined && item.low > 0
          ? Math.min(item.low, curPrice)
          : hasToday && cached.lows.length > 0
          ? Math.min(cached.lows[cached.lows.length - 1], curPrice)
          : curPrice;

      const tierInfo = classifyTurnaroundTier({
        curPrice,
        openPrice: item.open,
        todayLow,
        changePercent,
        ma5,
        ma20,
        closes: cached.closes,
        lows: cached.lows,
        hasTodayInHistory: hasToday,
        isLowBase,
        isProfitable,
        isRevGrowing,
        isLiquidityPass,
        isAtrPass,
        foreignNet5d: inst5d.foreignNet5d,
        trustNet5d: inst5d.trustNet5d,
        atr20,
      });

      const ma10 = calculateMovingAverage(cached.closes, 10, curPrice, isIntraday, cached.lastDataDate, todayTaipeiDate);
      const bias20ma = ma20 > 0 ? Number((((curPrice - ma20) / ma20) * 100).toFixed(1)) : 0;
      const isBullishMa = ma5 > ma10 && ma10 > ma20;
      const weeklyLow =
        cached.lows && cached.lows.length >= 5
          ? Math.min(...cached.lows.slice(-5), todayLow)
          : Math.min(curPrice * 0.95, todayLow);
      const priceAboveMa5 = curPrice >= ma5;
      const estVolume = isIntraday ? estimateIntradayVolume(curVolumeLots, marketStatus.elapsed) : curVolumeLots;
      const volumeRatio = volumeAvg5d > 0 ? Number((curVolumeLots / volumeAvg5d).toFixed(2)) : 1.0;
      const estVolumeRatio = volumeAvg5d > 0 ? Number((estVolume / volumeAvg5d).toFixed(2)) : 1.0;
      const isVolumeExpanding = volumeAvg5d > 0 && estVolume >= volumeAvg5d * 1.3;

      const alphaToday = Number((changePercent - taiexChangePercent).toFixed(2));
      const updateTime = item.time || marketStatus.timeString;

      const rsi14 = calculateRSI14(cached.closes, curPrice);
      const { adx14, plusDI, minusDI } = calculateADX14(cached.highs, cached.lows, cached.closes, curPrice);
      const kd9 = calculateKD9(cached.highs, cached.lows, cached.closes, curPrice);
      const beta1Y = calculateBeta1Y(cached.closes, taiex1YCloses);
      if (beta1Y !== undefined && beta1Y < 0.5) continue;
      const isGoldenBreakout =
        rsi14 >= 45 &&
        rsi14 <= 65 &&
        adx14 >= 20 &&
        adx14 <= 30 &&
        plusDI > minusDI &&
        curPrice >= ma20;

      const tactic = calculateTurnaroundEntryTactic({
        turnaroundTier: tierInfo.turnaroundTier,
        trailingStopPrice: tierInfo.trailingStopPrice,
        trailingStopLabel: tierInfo.trailingStopLabel,
        price: curPrice,
        ma5,
        ma10,
        ma20,
        weeklyLow,
        changePercent,
        bias20ma,
        isBullishMa,
        isVolumeExpanding,
        revenueYoY: cached.revenueYoY,
        atr20,
      });

      const settledVolLots =
        hasToday && isIntraday && histVolumes.length >= 2
          ? histVolumes[histVolumes.length - 2]
          : histVolumes[histVolumes.length - 1] || curVolumeLots;
      const dtInfo = await fetchStockDayTradingRatio(item.code, settledVolLots);
      const dayTradingRatio = dtInfo.dayTradingRatio;
      const isHighDayTrading = dayTradingRatio !== null && dayTradingRatio >= 55;
      const dayTradingWarning = isHighDayTrading
        ? `⚠️ 高當沖/隔日沖籌碼凌亂（當沖率 ${dayTradingRatio!.toFixed(1)}%）`
        : undefined;

      const buyRating = calculateBuyRatingScore({
        strategyType: 'turnaround',
        turnaroundTier: tierInfo.turnaroundTier,
        curPrice,
        ma20,
        changePercent,
        alphaToday,
        volumeAvg5d,
        revenueYoY: cached.revenueYoY,
        eps4Q: cached.sumEps,
        foreignNetLots: inst5d.foreignNet5d,
        trustNetLots: inst5d.trustNet5d,
        positionPct,
        bias20ma,
        atrPct,
        isBullishMa,
        priceAboveMa5,
        isMa20FlatOrRising,
        isVolumeExpanding,
        volumeRatio,
        isGoldenBreakout,
        isEarlyRebound: tierInfo.turnaroundTier !== 'WATCH_POOL' && tactic.entryTactic === 'EARLY_REBOUND',
        isHighDayTrading,
        isKdGoldenCrossLow: kd9.isKdGoldenCrossLow,
      });

      // v5.5.0 客觀市場結構分析與空頭接刀硬性攔截（直接重用已清洗日 K）
      const turnaroundBars: StructureKlineBar[] =
        cached.dates && cached.dates.length === cached.closes.length
          ? cached.dates.map((date, idx) => ({
              date,
              open: cached.opens?.[idx] ?? cached.closes[idx],
              high: cached.highs[idx] ?? cached.closes[idx],
              low: cached.lows[idx] ?? cached.closes[idx],
              close: cached.closes[idx],
              volume: cached.volumes?.[idx] ?? 0,
            }))
          : cached.closes.map((close, idx) => ({
              date: `2000-01-${String((idx % 28) + 1).padStart(2, '0')}`,
              open: close,
              high: cached.highs[idx] ?? close,
              low: cached.lows[idx] ?? close,
              close,
            }));
      const liveTurnaroundBars =
        cached.dates && cached.dates.length === cached.closes.length
          ? buildStructureBarsWithLiveQuote(
              turnaroundBars,
              todayTaipeiDate,
              curPrice,
              item.open && item.open > 0 ? item.open : prevClose,
              Math.max(curPrice, item.open && item.open > 0 ? item.open : curPrice),
              item.low && item.low > 0 ? item.low : curPrice
            )
          : turnaroundBars;
      const marketStructure = analyzeMarketStructure(liveTurnaroundBars, atr20);
      const isBearishStructure =
        marketStructure.state === 'DOWNTREND' || marketStructure.state === 'BREAKDOWN';
      const finalBuyRating = applyMarketStructureScoreAdjustment(buyRating, marketStructure, changePercent);
      const effectiveTier: TurnaroundTier = isBearishStructure ? 'WATCH_POOL' : tierInfo.turnaroundTier;

      const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(item.code, item.name);

      const maStatus = !isAboveMa20
        ? `現價(${curPrice}元)在 20MA(${ma20}元)之下築底整理`
        : isMa20FlatOrRising
        ? `現價(${curPrice}元)站上 20MA(${ma20}元)打底成型且均線走平翻揚`
        : `現價(${curPrice}元)站上 20MA(${ma20}元)，但 20MA 仍處扣高整理中`;

      const posStatus = isLowBase
        ? `近一年處於 ${positionPct}% 低檔基期`
        : `近一年位階達 ${positionPct}%`;

      const cumStr =
        item.cumulativeRevenueYoY !== null && item.cumulativeRevenueYoY !== undefined
          ? `・累計營收 YoY ${item.cumulativeRevenueYoY >= 0 ? '+' : ''}${item.cumulativeRevenueYoY}%`
          : '';
      const catalyst = `${industryTheme}，最新單月營收 YoY +${cached.revenueYoY}%${cumStr}，${posStatus}，${maStatus}。`;

      let actionNote = '';
      if (isBearishStructure) {
        actionNote = `🔴 ${marketStructure.stateLabel}：跌破結構防守或空頭結構，嚴禁接刀買進，待重新站穩結構轉折再評估 [ATR% ${atrPct}%]`;
      } else if (effectiveTier === 'RIGHT_BUY') {
        actionNote = `🟢 右側正式買點 [${tierInfo.holdingPeriodLabel}]：位階 ${positionPct}%、單月營收 +${cached.revenueYoY}%${cumStr}、站穩 20MA(${ma20}元) 翻揚，嚴守 ${tierInfo.trailingStopLabel} [ATR% ${atrPct}%]`;
      } else if (effectiveTier === 'LEFT_PROBE') {
        actionNote = `🟡 左側試單點 [${tierInfo.positionSizingHint} / ${tierInfo.holdingPeriodLabel}]：雖處 20MA 下方，但今日已止跌且法人近5日逆勢承接 (外資 ${inst5d.foreignNet5d >= 0 ? '+' : ''}${inst5d.foreignNet5d} / 投信 ${inst5d.trustNet5d >= 0 ? '+' : ''}${inst5d.trustNet5d}張)，嚴守 ${tierInfo.trailingStopLabel} [ATR% ${atrPct}%]`;
      } else if (bias20ma > 10.0) {
        actionNote = `⚠️ 基本面觀察池（20MA 正乖離 +${bias20ma.toFixed(1)}%）：正乖離過大，嚴禁追高，待回測 5MA ($${ma5.toFixed(1)}) / 10MA ($${ma10.toFixed(1)}) 再評估 [ATR% ${atrPct}%]`;
      } else if (isAboveMa20) {
        actionNote = `⏳ 基本面觀察池（短線回檔測試中）：位階 ${positionPct}%、單月營收 +${cached.revenueYoY}%${cumStr}，現價仍守於 20MA (${ma20}元) 之上，觀察月線下檔支撐與止穩訊號 [ATR% ${atrPct}%]`;
      } else {
        actionNote = `⏳ 基本面觀察池：位階 ${positionPct}%、單月營收 +${cached.revenueYoY}%${cumStr}，尚未止跌，嚴禁接刀，等待止跌或站上 20MA 再進場 [ATR% ${atrPct}%]`;
      }

      const targetPrice = tactic.targetPrice;
      const suggestedEntryPrice = tactic.suggestedEntryPrice;

      const resolvedOpenPrice =
        item.open && item.open > 0
          ? Number(item.open.toFixed(2))
          : prevClose;

      const turnaroundItem: TurnaroundStockItem = {
        symbol: item.code,
        name: item.name,
        industry: industryTheme,
        industryTheme,
        isPriorityWhiteList,
        market: '上市',
        price: curPrice,
        openPrice: resolvedOpenPrice,
        change,
        changePercent,
        prevClose,
        volume: curVolumeLots,
        volumeAvg5d,
        volumeRatio,
        estVolumeRatio,
        ma20,
        ma10,
        ma5,
        bias20ma,
        atr20,
        atrPct,
        updateTime,
        yearLow,
        yearHigh,
        positionPct,
        positionLabel: `處於近一年 ${positionPct}% 低檔區`,
        latestRevenueMonth: cached.latestRevMonth,
        revenueYoY: cached.revenueYoY,
        cumulativeRevenueYoY: item.cumulativeRevenueYoY ?? null,
        eps4Q: cached.sumEps !== null && cached.sumEps !== undefined ? Number(cached.sumEps.toFixed(2)) : null,
        isProfitable,
        isRevGrowing,
        isLowBase,
        isSafeBottom: tierInfo.isSafeBottom && !isBearishStructure,
        isTurnaroundMatched:
          !isBearishStructure &&
          (effectiveTier === 'RIGHT_BUY' || effectiveTier === 'LEFT_PROBE') &&
          finalBuyRating.score >= 50,
        turnaroundTier: effectiveTier,
        turnaroundTierLabel: isBearishStructure ? '🔴 結構破壞／空頭觀察（禁接刀）' : tierInfo.turnaroundTierLabel,
        holdingPeriodLabel: tierInfo.holdingPeriodLabel,
        trailingStopLabel: tierInfo.trailingStopLabel,
        trailingStopPrice: tierInfo.trailingStopPrice,
        positionSizingHint: tierInfo.positionSizingHint,
        trustNet5d: inst5d.trustNet5d,
        foreignNet5d: inst5d.foreignNet5d,
        instNet5d: inst5d.foreignNet5d + inst5d.trustNet5d,
        trustNet10d: inst5d.trustNet5d,
        catalyst,
        stopLossPrice: tactic.stopLossPrice,
        targetPrice,
        suggestedEntryPrice,
        entryTactic: isBearishStructure ? 'BEARISH_BROKEN' : tactic.entryTactic,
        entryTacticLabel: isBearishStructure ? '🔴 結構破壞／空頭（嚴禁接刀）' : tactic.entryTacticLabel,
        entryActionNote: tactic.entryActionNote,
        buyRatingScore: finalBuyRating.score,
        buyRatingLevel: finalBuyRating.level,
        buyRatingLabel: finalBuyRating.label,
        buyRatingStars: finalBuyRating.stars,
        buyRatingBreakdown: finalBuyRating.breakdown,
        actionNote,
        alphaToday,
        rsi14,
        adx14,
        plusDI,
        minusDI,
        beta1Y,
        isGoldenBreakout,
        dayTradingRatio,
        isHighDayTrading,
        dayTradingWarning,
        kdK: kd9.k,
        kdD: kd9.d,
        isKdGoldenCrossLow: kd9.isKdGoldenCrossLow,
        marketStructure,
      };

      results.push(turnaroundItem);
    } catch (e) {
      console.error(`Error processing dynamic turnaround stock ${item.code}:`, e);
    }
  }

  // v3.8.1 嚴格分級與雙重流動性底線：
  // 1. 可操作買點 (RIGHT_BUY / LEFT_PROBE)：buyRatingScore >= 50 才能進入主清單
  // 2. 基本面觀察池 (WATCH_POOL)：允許 buyRatingScore >= 40 且 籌碼分 >= 20（保留 >= 50 分但因盤中大跌降級進觀察池的標的）
  const qualifiedResults = results.filter((s) => {
    if (!passesLiquidityFilter(s.price, s.volumeAvg5d ?? 0) || !s.isLowBase || !s.isProfitable || !s.isRevGrowing) {
      return false;
    }
    const score = s.buyRatingScore ?? 0;
    const chip = s.buyRatingBreakdown?.chip ?? 0;
    if (s.turnaroundTier === 'RIGHT_BUY' || s.turnaroundTier === 'LEFT_PROBE') {
      return score >= 50;
    }
    if (s.turnaroundTier === 'WATCH_POOL') {
      return score >= 40 && chip >= 20;
    }
    return false;
  });

  qualifiedResults.sort((a, b) => {
    const tierRank = (t?: TurnaroundTier) => (t === 'RIGHT_BUY' ? 3 : t === 'LEFT_PROBE' ? 2 : 1);
    const rankDiff = tierRank(b.turnaroundTier) - tierRank(a.turnaroundTier);
    if (rankDiff !== 0) return rankDiff;
    return (b.buyRatingScore ?? 0) - (a.buyRatingScore ?? 0);
  });

  if (qualifiedResults.length === 0) {
    console.warn('[Turnaround Scanner] 標準掃描無任何符合標的，啟用海外機房備援快篩...');
    return await scanTurnaroundFallback(todayTaipeiDate, marketStatus.isIntradayTrading);
  }

  return qualifiedResults;
}

// =========================================================================
// Screener Cache Handlers
// =========================================================================

export async function getScreenerData(force = false): Promise<ScreenerResponse> {
  const { getTaipeiMarketStatus } = getDeps();

  const now = Date.now();
  const status = getTaipeiMarketStatus();
  const cacheTTL = status.isIntradayTrading ? 15 * 1000 : SCREENER_CACHE_TTL_MS;

  if (!force && screenerCache && now < screenerCache.expireAt) {
    const remainingSec = Math.max(0, Math.round((screenerCache.expireAt - now) / 1000));
    return {
      ...screenerCache.data,
      cacheExpiresInSeconds: remainingSec,
    };
  }

  // True Singleflight Lock：無論 cache 是否為 null，只要已有掃描進行中就直接共用同一 Promise
  if (screenerInFlight) {
    return screenerInFlight;
  }

  isScreenerRunning = true;
  lastScreenerRunTime = now;

  screenerInFlight = (async () => {
    try {
      const rtIndices = await fetchRealtimeTWSEIndices().catch(() => ({ taiex: null, tpex: null, isPreOpen: false }));
      const liveTaiex = rtIndices.taiex ?? marketCache?.data?.taiex ?? null;
      const marketRegime = await getMarketRegime(liveTaiex).catch(() => undefined);
      const scanResult = await scanAllMarketTrustBuys(marketRegime);

      const responseData: ScreenerResponse = {
        cachedAt: new Date().toISOString(),
        cacheExpiresInSeconds: Math.round(cacheTTL / 1000),
        totalScanned: scanResult.allStocks.length,
        totalMatched: scanResult.matchedList.length,
        screenerList: scanResult.matchedList,
        allStocks: scanResult.allStocks,
        hotSectors: scanResult.hotSectors,
        hotSectorsSource: scanResult.hotSectorsSource,
        mode: scanResult.mode,
        modeLabel: scanResult.modeLabel,
        isMarketOpen: scanResult.isMarketOpen,
        marketStatusText: scanResult.marketStatusText,
        marketRegime,
        isBearMarketBrake: scanResult.isBearMarketBrake,
        bearBrakeMessage: scanResult.bearBrakeMessage,
        lastUpdated: new Date().toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei' }),
      };

      screenerCache = {
        data: responseData,
        cachedAt: now,
        expireAt: now + cacheTTL,
      };

      return responseData;
    } finally {
      isScreenerRunning = false;
      screenerInFlight = null;
    }
  })();

  return screenerInFlight;
}

export async function getTurnaroundData(force = false): Promise<TurnaroundScreenerResponse> {
  const { getTaipeiMarketStatus } = getDeps();

  const now = Date.now();
  const status = getTaipeiMarketStatus();
  const cacheTTL = status.isIntradayTrading ? 15 * 1000 : TURNAROUND_CACHE_TTL_MS;

  if (!force && turnaroundCache && now < turnaroundCache.expireAt) {
    const remainingSec = Math.max(0, Math.round((turnaroundCache.expireAt - now) / 1000));
    return {
      ...turnaroundCache.data,
      cacheExpiresInSeconds: remainingSec,
    };
  }

  // True Singleflight Lock：冷啟動 turnaroundCache === null 時也絕不開啟第二條並行掃描
  if (turnaroundInFlight) {
    return turnaroundInFlight;
  }

  isTurnaroundRunning = true;
  lastTurnaroundRunTime = now;

  turnaroundInFlight = (async () => {
    try {
      const [rawStocks, rtIndices] = await Promise.all([
        scanTurnaroundStocks(),
        fetchRealtimeTWSEIndices().catch(() => ({ taiex: null, tpex: null, isPreOpen: false })),
      ]);
      const liveTaiex = rtIndices.taiex ?? marketCache?.data?.taiex ?? null;
      const marketRegime = await getMarketRegime(liveTaiex).catch(() => undefined);
      const allStocks = rawStocks.filter((s) => {
        if (!passesLiquidityFilter(s.price, s.volumeAvg5d ?? 0)) return false;
        const score = s.buyRatingScore ?? 0;
        const chip = s.buyRatingBreakdown?.chip ?? 0;
        if (s.turnaroundTier === 'RIGHT_BUY' || s.turnaroundTier === 'LEFT_PROBE') {
          return score >= 50;
        }
        if (s.turnaroundTier === 'WATCH_POOL') {
          return score >= 40 && chip >= 20;
        }
        return false;
      });
      // v3.7.0：若大盤尚未出量止跌，不硬選推薦低基期買點標的（主清單歸零，下方觀察池仍保留追蹤）
      const matchedList = marketRegime?.isMarketNotStabilized
        ? []
        : allStocks.filter(
            (s) =>
              (s.turnaroundTier === 'RIGHT_BUY' || s.turnaroundTier === 'LEFT_PROBE') &&
              (s.buyRatingScore ?? 0) >= 50
          );

      const mode: ScreenerMode = status.isIntradayTrading ? 'intraday' : 'after_hours';
      const modeLabel = status.isIntradayTrading
        ? '🟢 盤中即時雷達監控中（臺灣證交所官方直連撮合）'
        : '🔵 盤後官方籌碼正式結算完成';
      const marketStatusText = status.isIntradayTrading
        ? `盤中直連撮合 (09:00~13:30)・開盤經過 ${status.elapsed} 分鐘・臺灣證交所 MIS 即時報價`
        : `盤後官方結算完成 (15:30 後)・低基期價值轉型分級買點量化定調`;

      const responseData: TurnaroundScreenerResponse = {
        cachedAt: new Date().toISOString(),
        cacheExpiresInSeconds: Math.round(cacheTTL / 1000),
        totalScanned: allStocks.length,
        totalMatched: matchedList.length,
        screenerList: matchedList,
        allStocks,
        lastUpdated: new Date().toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei' }),
        isRealtime: status.isIntradayTrading,
        mode,
        modeLabel,
        isMarketOpen: status.isIntradayTrading,
        marketStatusText,
        marketRegime,
      };

      if (allStocks.length > 0) {
        turnaroundCache = {
          data: responseData,
          cachedAt: now,
          expireAt: now + cacheTTL,
        };
      }

      return responseData;
    } finally {
      isTurnaroundRunning = false;
      turnaroundInFlight = null;
    }
  })();

  return turnaroundInFlight;
}
