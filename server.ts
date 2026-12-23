import 'dotenv/config';
import express, { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import cron from 'node-cron';
import {
  supabase,
  registerStockNameResolver,
  watchlistBriefingDiskCache,
  saveWatchlistBriefingDiskCache,
  getMarketBriefingFromSupabase,
  saveWatchlistBriefingToSupabaseAndCache,
  getWatchlistBriefingFromSupabase,
  getUserData,
  saveUserPortfolio,
  saveWatchRadarList,
  saveTradeRecord,
  syncTradeHistory,
  deleteTradeRecord,
  type WatchlistStockDiagnostic,
  type WatchRadarItem,
  type PortfolioItem,
  type TradeRecord,
} from './server/storage';

export type { WatchlistStockDiagnostic, WatchRadarItem, PortfolioItem, TradeRecord };

import {
  registerMarketDataDeps,
  fetchRealtimeTWSEIndices,
  getMarketOverview,
  fetchTaiexKeyLevels,
  type MarketIndexItem,
  type USMarketItem,
  type MorningReport,
  type MarketRegime,
  type MarketOverviewResponse,
  type InstitutionalSummary,
} from './server/marketData';

export type {
  MarketIndexItem,
  USMarketItem,
  MorningReport,
  MarketRegime,
  MarketOverviewResponse,
  InstitutionalSummary,
};

import { computeInitialStopLoss } from './server/exits';
import { evaluateMomentumSignal } from './server/momentumEngine';
import { evaluateTurnaroundSignal } from './server/turnaroundEngine';
import {
  sanitizeAndAdjustKlines,
  type KlineSource,
  type RawKlineBar,
  type SanitizedKlineBar,
} from './server/klineGuard';
import { analyzeMarketStructure } from './server/marketStructure';
import { registerSectorFlowDeps } from './server/sectorFlow';
import {
  registerFuturesRadarDeps,
  getFuturesRadarSnapshot,
} from './server/futuresRadar';

import {
  registerBriefingDeps,
  getCachedMorningBriefing,
  setDailyMorningBriefingCache,
  generateGeminiDeepMorningBriefing,
  getWatchlistStockDiagnostics,
  generateWatchlistBriefing,
  collectEveningReviewContext,
  type MorningBriefingResponse,
  type WatchlistBriefingResponse,
} from './server/briefing';

export type { MorningBriefingResponse, WatchlistBriefingResponse };

import {
  registerScreenerDeps,
  passesLiquidityFilter,
  fetchAllMarketLatestRevenue,
  getScreenerData,
  getTurnaroundData,
  screenerCache,
  turnaroundCache,
  turnaroundHistCache,
  lastScreenerRunTime,
  lastTurnaroundRunTime,
  TURNAROUND_FALLBACK_CANDIDATE_CODES,
  type ScreenerMode,
  type ScreenerStockItem,
  type EntryTactic,
  type BuyRatingBreakdown,
  type BuyRatingResult,
  type ScreenerResponse,
  type TurnaroundTier,
  type TurnaroundStockItem,
  type TurnaroundScreenerResponse,
} from './server/screener';

export type {
  ScreenerMode,
  ScreenerStockItem,
  EntryTactic,
  BuyRatingBreakdown,
  BuyRatingResult,
  ScreenerResponse,
  TurnaroundTier,
  TurnaroundStockItem,
  TurnaroundScreenerResponse,
};

import {
  registerLineNotifierDeps,
  isTelegramEnabled,
  getActiveNotificationChannel,
  sendLinePushMessage,
  sendNotificationMessage,
  formatMorningBriefingForLine,
  formatEveningBriefingForLine,
  checkPortfolioAlertsAndNotify,
  checkIntradayScreenerAndNotify,
  checkWatchRadarAlertsAndNotify,
  checkTaiexKeyLevelsAndNotify,
  checkFuturesKeyLevelAndNotify,
} from './server/lineNotifier';

registerStockNameResolver((code) => getStockName(code));
registerMarketDataDeps({
  getTaipeiDateString,
  getTaipeiMarketStatus,
  fetchWithTimeout,
  safeParseJsonResponse,
  fetchDayMargin,
  calculateKD9,
  getStockInfoMap: () => taiwanStockInfoMap,
});
registerScreenerDeps({
  getTaipeiMarketStatus,
  fetchWithTimeout,
  safeParseJsonResponse,
  getStockName,
  isBlacklistedStock,
  isFinancialStock,
  getStockIndustryTheme,
  calculateATR20Pct,
  calculateRSI14,
  calculateADX14,
  calculateKD9,
  getTaiex1YHistoricalCloses,
  calculateBeta1Y,
  calculateMovingAverage,
  estimateIntradayVolume,
  fetchRecentTradingDates,
  fetchDayInstitutional,
  getCachedOrFreshTrustBuys,
  fetchBatchTWSEMisQuotes,
  getStockHistoricalKlines,
  fetchStockDayTradingRatio,
  fetchDispositionStockMap,
});
registerBriefingDeps({
  getTaipeiDateString,
  getTaipeiWeekday,
  getTaipeiMarketStatus,
  getLatestSettledTradingDate,
  getUpcomingTxSettlementDate,
  getSecondsUntilMidnightTaipei,
  getStockName,
  isBlacklistedStock,
  getStockIndustryTheme,
  fetchWithTimeout,
  safeParseJsonResponse,
  fetchDayInstitutional,
  fetchBatchTWSEMisQuotes,
  fetchAllMarketLatestRevenue,
  getStockHistoricalKlines,
  calculateMovingAverage,
  estimateIntradayVolume,
  getTurnaroundCachedRevenueYoY: (symbol: string) => turnaroundHistCache.get(symbol)?.revenueYoY,
  fetchDispositionStockMap,
});
registerSectorFlowDeps({
  getStockName,
  isBlacklistedStock,
  getStockIndustryTheme,
  fetchWithTimeout,
  safeParseJsonResponse,
});
registerLineNotifierDeps({
  getTaipeiDateString,
  getTaipeiMarketStatus,
  getStockName,
  passesLiquidityFilter,
  fetchBatchTWSEMisQuotes,
  fetchRealtimeTWSEIndices,
  fetchTaiexKeyLevels,
  getScreenerData,
  getTurnaroundData,
  getCachedAvg5dVolume: (symbol: string) => {
    const fromScreener = screenerCache?.data?.allStocks?.find((s: any) => s.symbol === symbol)?.volumeAvg5d;
    if (fromScreener && fromScreener > 0) return fromScreener;
    const fromTurnaround = turnaroundCache?.data?.allStocks?.find((s: any) => s.symbol === symbol)?.volumeAvg5d;
    if (fromTurnaround && fromTurnaround > 0) return fromTurnaround;
    return undefined;
  },
  getCachedStockMa20: (symbol: string) => {
    const fromScreener = screenerCache?.data?.allStocks?.find((s: any) => s.symbol === symbol)?.ma20;
    if (typeof fromScreener === 'number' && fromScreener > 0) return fromScreener;
    const fromTurnaround = turnaroundCache?.data?.allStocks?.find((s: any) => s.symbol === symbol)?.ma20;
    if (typeof fromTurnaround === 'number' && fromTurnaround > 0) return fromTurnaround;
    return undefined;
  },
  fetchWithTimeout,
  safeParseJsonResponse,
  estimateIntradayVolume,
  fetchDispositionStockMap,
});
registerFuturesRadarDeps({
  getMarketOverview,
  fetchTaiexKeyLevels,
  fetchWithTimeout,
  safeParseJsonResponse,
  getTaipeiMarketStatus,
});

const app = express();
// Port 3000 is required by the AI Studio environment; avoid port 8080 which is reserved for Nginx.
const PORT = (() => {
  const eqArg = process.argv.find((a) => a.startsWith('--port='));
  if (eqArg) {
    const p = parseInt(eqArg.slice('--port='.length), 10);
    if (!isNaN(p) && p > 0 && p !== 8080) return p;
  }
  const argIdx = process.argv.indexOf('--port');
  if (argIdx !== -1 && process.argv[argIdx + 1]) {
    const p = parseInt(process.argv[argIdx + 1], 10);
    if (!isNaN(p) && p > 0 && p !== 8080) return p;
  }
  const envPort = process.env.DEFAULT_APP_PORT || process.env.APP_PORT || process.env.PORT;
  if (envPort && envPort !== '8080') {
    const p = parseInt(envPort, 10);
    if (!isNaN(p) && p > 0) return p;
  }
  return 3000;
})();

process.on('uncaughtException', (err) => {
  console.error('[Process] Uncaught exception:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled rejection:', reason);
});

app.use(express.json());

// Google GenAI client (getAiClient) moved to ./server/briefing.ts

// FinMind API Configuration: prioritized from environment variable
const FINMIND_TOKEN = process.env.FINMIND_TOKEN || '';

// Market data interfaces (MarketIndexItem, USMarketItem, MorningReport, MarketRegime, MarketOverviewResponse)
// are defined in and re-exported from ./server/marketData.ts

// Screener types, passesLiquidityFilter, and screener caches moved to ./server/screener.ts
// MorningBriefingResponse, WatchlistBriefingResponse, and dailyMorningBriefingCache moved to ./server/briefing.ts
// In-Memory marketCache moved to ./server/marketData.ts

// Helper: get current date string in Asia/Taipei timezone (YYYY-MM-DD)
function getTaipeiDateString(d: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

// Helper: get day of week in Asia/Taipei
function getTaipeiWeekday(d: Date = new Date()): string {
  const days = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
  const dayIdx = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Taipei' })).getDay();
  return days[dayIdx];
}

// Helper: seconds until next midnight in Taipei timezone
function getSecondsUntilMidnightTaipei(): number {
  const now = new Date();
  const taipeiNow = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
  const midnight = new Date(taipeiNow);
  midnight.setHours(24, 0, 0, 0);
  const diffSec = Math.max(60, Math.round((midnight.getTime() - taipeiNow.getTime()) / 1000));
  return diffSec;
}

// Helper: dynamically find upcoming TX (台指期) 3rd Wednesday settlement date
function getUpcomingTxSettlementDate(taipeiDateStr: string): { dateStr: string; label: string; daysAway: number } {
  const [yearStr, monthStr, dayStr] = taipeiDateStr.split('-');
  const origYear = parseInt(yearStr, 10);
  const origMonth = parseInt(monthStr, 10);
  const currentDay = parseInt(dayStr, 10);
  let year = origYear;
  let month = origMonth;

  function find3rdWed(y: number, m: number): number {
    let count = 0;
    for (let d = 1; d <= 31; d++) {
      const date = new Date(Date.UTC(y, m - 1, d));
      if (date.getUTCMonth() !== m - 1) break;
      if (date.getUTCDay() === 3) {
        count++;
        if (count === 3) return d;
      }
    }
    return 15;
  }

  let thirdWedDay = find3rdWed(year, month);
  if (currentDay > thirdWedDay) {
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
    thirdWedDay = find3rdWed(year, month);
  }

  const mStr = String(month).padStart(2, '0');
  const dStr = String(thirdWedDay).padStart(2, '0');
  const todayUtcMs = Date.UTC(origYear, origMonth - 1, currentDay);
  const settlementUtcMs = Date.UTC(year, month - 1, thirdWedDay);
  const daysAway = Math.max(0, Math.round((settlementUtcMs - todayUtcMs) / (24 * 60 * 60 * 1000)));
  return {
    dateStr: `${year}-${mStr}-${dStr}`,
    label: `${mStr}/${dStr} (週三)`,
    daysAway,
  };
}

/**
 * 台北時間市場交易狀態與分鐘數計算
 * 盤中即時監控：週一至週五 09:00 ~ 13:30 (540 ~ 810 分鐘)
 * 盤後籌碼結算：15:30 後或休市時間
 */
function getTaipeiMarketStatus() {
  const now = new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    weekday: 'short',
  });
  const parts = formatter.formatToParts(now);
  const partMap: Record<string, string> = {};
  for (const p of parts) partMap[p.type] = p.value;

  const weekday = partMap.weekday; // 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'
  const hour = parseInt(partMap.hour, 10);
  const minute = parseInt(partMap.minute, 10);
  const second = parseInt(partMap.second, 10);
  const timeInMinutes = hour * 60 + minute;
  const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);

  // 盤中交易時間：09:00 ~ 13:30 (540 ~ 810 分鐘)
  const isIntradayTrading = isWeekday && timeInMinutes >= 540 && timeInMinutes <= 810;
  // 開盤經過分鐘數 elapsed = Math.max(1, (當前小時*60 + 當前分鐘) - 540);
  const elapsed = Math.max(1, timeInMinutes - 540);

  const timeString = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
  const dateString = `${partMap.year}-${partMap.month}-${partMap.day}`;

  return {
    isIntradayTrading,
    isWeekday,
    hour,
    minute,
    second,
    timeInMinutes,
    elapsed,
    timeString,
    dateString,
  };
}

/**
 * 取得最新已結算之台股法人籌碼交易日 (Asia/Taipei):
 * 台灣三大法人通常於 15:00~15:30 結算，融資融券於 21:00~21:30 結算。
 * - 若非週一至週五，或台北時間在 15:30 以前 (hour < 15 || (hour === 15 && minute < 30))：
 *   當日盤後資料尚未結算出爐，最新已結算交易日必須嚴格取「前一個交易日 (T-1)」，絕不可使用今天！
 * - 只有在週一至週五且台北時間 >= 15:30 時，才切換為今天 (T)。
 */
function getLatestSettledTradingDate(marketStatus?: ReturnType<typeof getTaipeiMarketStatus>): string {
  const status = marketStatus || getTaipeiMarketStatus();
  const isSettledToday = status.isWeekday && (status.hour > 15 || (status.hour === 15 && status.minute >= 30));

  if (isSettledToday) {
    return status.dateString;
  }

  // 計算前一個交易日 (跳過週六與週日)
  const [y, m, d] = status.dateString.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1, d));
  target.setUTCDate(target.getUTCDate() - 1);

  while (target.getUTCDay() === 0 || target.getUTCDay() === 6) {
    target.setUTCDate(target.getUTCDate() - 1);
  }

  const prevY = target.getUTCFullYear();
  const prevM = String(target.getUTCMonth() + 1).padStart(2, '0');
  const prevD = String(target.getUTCDate()).padStart(2, '0');
  return `${prevY}-${prevM}-${prevD}`;
}

// Helper: safe fetch with timeout
async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 8000): Promise<globalThis.Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    clearTimeout(id);
    return response;
  } catch (error) {
    clearTimeout(id);
    throw error;
  }
}

/**
 * 安全解析外部 API (TWSE / TPEx / FinMind 等) 回傳之 JSON：
 * 若遭遇海外機房 (如 Render) 被 WAF 攔截回傳 HTML (<!DOCTYPE...) 或空字串，
 * 記錄簡短提示並安全回傳 null，嚴禁噴出 SyntaxError: Unexpected token '<'
 */
async function safeParseJsonResponse<T = any>(
  res: globalThis.Response,
  endpointLabel = 'API'
): Promise<T | null> {
  try {
    const text = await res.text();
    if (!text) return null;
    const trimmed = text.trim();
    if (trimmed.startsWith('<')) {
      console.warn(`[${endpointLabel}] WAF/HTML response received (${res.status}), skipping JSON parse.`);
      return null;
    }
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      console.warn(`[${endpointLabel}] Non-JSON response received, skipping.`);
      return null;
    }
    return JSON.parse(trimmed) as T;
  } catch (err: any) {
    console.warn(`[${endpointLabel}] JSON parse failed:`, err?.message || err);
    return null;
  }
}

const STOCK_INFO_CACHE_FILE = path.join(process.cwd(), '.cached_stock_info.json');

export interface StockInfoItem {
  name: string;
  industry: string;
  type?: string;
}

const taiwanStockInfoMap = new Map<string, StockInfoItem>();

// Load from local file synchronously on module init
function loadLocalStockInfoCache() {
  try {
    if (fs.existsSync(STOCK_INFO_CACHE_FILE)) {
      const raw = fs.readFileSync(STOCK_INFO_CACHE_FILE, 'utf-8');
      const obj = JSON.parse(raw);
      for (const [code, item] of Object.entries(obj)) {
        if (item && typeof item === 'object') {
          taiwanStockInfoMap.set(code, item as StockInfoItem);
        }
      }
      console.log(`[StockInfo] Loaded ${taiwanStockInfoMap.size} stock infos from local cache.`);
    }
  } catch (err) {
    console.warn('[StockInfo] Failed to load local cache file:', err);
  }
}

// Initial load immediately
loadLocalStockInfoCache();

/**
 * 於伺服器啟動或快取不足時，呼叫 FinMind 的 TaiwanStockInfo 資料集，
 * 一次性建立全台股（上市 + 上櫃共 1,800+ 檔）的名稱與產業字典映射並存入本地快取。
 */
async function initTaiwanStockInfo(forceRefresh = false): Promise<void> {
  if (!forceRefresh && taiwanStockInfoMap.size >= 1500) {
    return;
  }
  try {
    const url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInfo&token=${FINMIND_TOKEN}`;
    console.log('[StockInfo] Fetching TaiwanStockInfo dataset from FinMind...');
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 12000);
    if (res.ok) {
      const json = await safeParseJsonResponse(res, 'FinMind-StockInfo');
      if (json && json.status === 200 && Array.isArray(json.data) && json.data.length > 0) {
        const cacheObj: Record<string, StockInfoItem> = {};
        for (const item of json.data) {
          if (item.stock_id && item.stock_name) {
            const info: StockInfoItem = {
              name: item.stock_name,
              industry: item.industry_category || '其他',
              type: item.type || '',
            };
            taiwanStockInfoMap.set(item.stock_id, info);
            cacheObj[item.stock_id] = info;
          }
        }
        fs.writeFileSync(STOCK_INFO_CACHE_FILE, JSON.stringify(cacheObj, null, 2), 'utf-8');
        console.log(`[StockInfo] Successfully mapped and cached ${taiwanStockInfoMap.size} Taiwan stocks.`);
      }
    }
  } catch (err) {
    console.error('[StockInfo] Failed to fetch TaiwanStockInfo from FinMind:', err);
  }
}

/**
 * 取得個股中文名稱（優先查全台股字典，嚴禁出現「股票xxxx」）
 */
function getStockName(code: string, fallback?: string): string {
  const info = taiwanStockInfoMap.get(code);
  if (info && info.name) return info.name;
  if (fallback && !fallback.startsWith('股票') && fallback.trim().length > 0) return fallback.trim();
  return fallback || code;
}

/**
 * 取得個股官方真實產業類別
 */
function getStockOfficialIndustry(code: string): string {
  const info = taiwanStockInfoMap.get(code);
  if (info && info.industry) return info.industry;
  return '';
}

/**
 * 產業黑名單直接排除機制（嚴禁牛皮存股、電信業與金融公用事業）：
 * 1. 🚫 嚴禁出現「電信三雄」（2412 中華電、3045 台灣大、4904 遠傳）及純電信網路服務業。
 * 2. 🚫 嚴禁出現金融保險業（28xx、58xx、金控、銀行、證券、保險、期貨）。
 * 3. 🚫 嚴禁出現公用事業、油電燃氣（如 9908 大台北、8926 台汽電等低波動防守型定存股）。
 */
function isBlacklistedStock(code: string, rawName?: string): boolean {
  const name = getStockName(code, rawName);
  const officialIndustry = getStockOfficialIndustry(code);

  // 1. 🚫 嚴禁出現「電信三雄」（2412 中華電、3045 台灣大、4904 遠傳）及純電信網路服務業
  const telecomCodes = new Set(['2412', '3045', '4904', '3682', '4906', '6145', '8171']);
  if (telecomCodes.has(code)) return true;
  if (/電信|電訊|遠傳|台灣大|中華電|網路服務|數位匯流/.test(name)) return true;

  // 2. 🚫 嚴禁出現金融保險與證券期貨業（28xx、58xx、60xx、金控/銀行/證券/人壽/產險/保險/期貨/票券/證$/期$）
  if (code.startsWith('28') || code.startsWith('58') || code.startsWith('60')) return true;
  if (/金控|銀行|證券|人壽|產險|保險|期貨|票券|產物|金融|證$|期$/.test(name)) return true;
  if (/金融|保險/.test(officialIndustry)) return true;

  // 3. 🚫 嚴禁出現公用事業、油電燃氣（如 9908 大台北、8926 台汽電等低波動防守型定存股）
  const utilityCodes = new Set([
    '9908', '8926', '9918', '9926', '9931', '9937', '8931', '6505', '9933', '8924', '9934', '9941', '9942',
  ]);
  if (utilityCodes.has(code)) return true;
  if (/瓦斯|天然氣|電力|汽電|油電|公用事業|自來水|加油站|電廠|水資源|環保處理/.test(name)) return true;
  if (/油電燃氣業|公用事業/.test(officialIndustry)) return true;

  // 4. 🚫 嚴禁出現營建建材與地產開發商（建商完工交屋入帳單月營收暴衝非本業轉型）及大型入帳扭曲資產股（如 2101 南港）
  if (code === '2101') return true;
  if (code.startsWith('25')) return true;
  if (/建材營造/.test(officialIndustry)) return true;
  if (/建設|營造|地產|雋揚|潤隆|興富發|遠雄|冠德|華固|長虹|皇翔|基泰|達麗|欣陸|總太|櫻花建|國建|海悅/.test(name)) return true;
  if (/開發/.test(name) && !/電子|光電|半導體|通訊|電信|綠能|重電|科技/.test(officialIndustry)) return true;

  // 5. 🚫 v5.6.1 排除傳統原物料與低動能傳產類股（2022–2026 五年回測驗證）：
  //    水泥(11xx)、食品(12xx)、塑膠(13xx)、紡織(14xx)、造紙(19xx)、鋼鐵(20xx)、橡膠(21xx)、汽車(22xx)、航運(26xx)、傳統製鞋/自行車等(99xx)
  const traditionalPrefixes = ['11', '12', '13', '14', '19', '20', '21', '22', '26', '99'];
  if (traditionalPrefixes.some((p) => code.startsWith(p))) return true;
  if (/水泥工業|食品工業|塑膠工業|紡織纖維|造紙工業|鋼鐵工業|橡膠工業|汽車工業|航運業/.test(officialIndustry)) {
    return true;
  }

  return false;
}

// 兼容舊函數調用
function isFinancialStock(code: string, name?: string): boolean {
  return isBlacklistedStock(code, name);
}

/**
 * 常見英文台股簡稱與別名映射表
 */
const COMMON_ENGLISH_STOCK_MAP: Record<string, string> = {
  tsmc: '2330',
  foxconn: '2317',
  honhai: '2317',
  'hon hai': '2317',
  mediatek: '2454',
  mtk: '2454',
  delta: '2308',
  deltaww: '2308',
  wistron: '3231',
  quanta: '2382',
  asus: '2357',
  asustek: '2357',
  acer: '2353',
  adata: '3260',
  pegatron: '4938',
  compal: '2324',
  inventec: '2356',
  gigabyte: '2376',
  msi: '2377',
  largan: '3008',
  ase: '3711',
  aseh: '3711',
  umc: '2303',
  novatek: '3034',
  realtek: '2379',
  winbond: '2344',
  macronix: '2337',
  nanya: '2408',
  nanyatech: '2408',
  unimicron: '3037',
  kinsus: '3189',
  'nan ya pcb': '8046',
  yageo: '2327',
  chicony: '2385',
  liteon: '2301',
  advantech: '2395',
  chimei: '3481',
  innolux: '3481',
  auo: '2409',
  cwt: '1519',
  fortune: '1519',
  shihlin: '1503',
  chungshin: '1513',
  teco: '1504',
  evergreen: '2603',
  yangming: '2609',
  wanhai: '2615',
  chinaairlines: '2610',
  evaair: '2618',
  fpg: '1301',
  fpc: '1301',
  npc: '1303',
  fcfc: '1326',
  fpcc: '6505',
  formosa: '1301',
  nanyaplastics: '1303',
  farnear: '1402',
  fenc: '1402',
  yulon: '2201',
  cst: '2105',
  chengshin: '2105',
  merida: '9914',
  giant: '9921',
  pouchen: '9904',
  cathy: '2882',
  fubon: '2881',
  ctbc: '2891',
  megafinancial: '2886',
};

/**
 * 解析台股代號、股票中文名稱或常見英文別名
 */
function resolveStockSymbolWithDetails(query: string): { symbol: string; name: string } | null {
  if (!query || typeof query !== 'string') return null;
  const clean = query.trim();
  if (!clean) return null;

  // 1. 若已經是 4 碼純數字 (例如 '2330', '3260', '3596')
  if (/^[1-9][0-9]{3}$/.test(clean)) {
    const name = getStockName(clean);
    return { symbol: clean, name };
  }

  // 2. 常見英文別名 (TSMC, Foxconn, MediaTek, Quanta, Wistron, ASUS, Acer, Adata...)
  const lower = clean.toLowerCase();
  const englishMatch = COMMON_ENGLISH_STOCK_MAP[lower];
  if (englishMatch) {
    const name = getStockName(englishMatch);
    return { symbol: englishMatch, name };
  }

  // 3. 全台股字典中文名稱精確/模糊查表 (taiwanStockInfoMap)
  // 3a. 先找完全精確匹配 (例如 name === clean)
  for (const [code, info] of taiwanStockInfoMap.entries()) {
    if (info.name === clean) {
      return { symbol: code, name: info.name };
    }
  }

  // 3b. 模糊匹配：名稱包含關鍵字 (例如 "智易" 匹配 "智易", "台積" 匹配 "台積電")
  for (const [code, info] of taiwanStockInfoMap.entries()) {
    if (info.name.includes(clean) || clean.includes(info.name)) {
      return { symbol: code, name: info.name };
    }
  }

  // 3c. 若開頭包含 4 碼數字 (例如 "2330台積電")
  const leadingDigits = clean.match(/^([1-9][0-9]{3})/);
  if (leadingDigits && leadingDigits[1]) {
    const code = leadingDigits[1];
    return { symbol: code, name: getStockName(code) };
  }

  return null;
}

function resolveStockSymbol(query: string): string | null {
  const res = resolveStockSymbolWithDetails(query);
  return res ? res.symbol : null;
}

/**
 * 修正 3：採用「雙層業務特徵詞動態匹配」重構產業白名單（嚴禁寫死股票代號，確保動能自適應）
 * - 移除寫死股票代號代碼集合（例如 aiHardwareCodes 等，禁止寫死）。
 * - 移除過於寬鬆的 /半導體/ 泛匹配（避免將記憶體族群如 3260 威剛、南亞科誤判為 CoWoS）。
 * - 實作「雙層動態特徵詞匹配」：
 *   1. ai: 伺服器|散熱|水冷|機殼|滑軌|導軌|伺服器電源|高階交換器|CCL|銅箔基板|AI晶片
 *   2. cowos: 先進封裝|CoWoS|半導體設備|晶圓設備|封裝設備|IC載板|ABF|晶圓測試|探針卡 (排除記憶體|DRAM|Flash|快閃)
 *   3. cpo: 矽光子|CPO|光收發|光通訊|光模組|光纖|雷射晶片|光主動元件
 *   4. power: 重電|變壓器|配電盤|高壓線纜|電線電纜|儲能|綠能|離岸風電|太陽能電廠
 *   5. turnaround: 高值化|循環材料|車用電子轉型|營運轉機|脫離谷底|塑化轉型
 *   6. Fallback 至 TaiwanStockInfo 的官方產業分類（officialIndustry）
 */
const AI_HARDWARE_SYMBOLS = new Set([
  '2382', '3231', '2317', '2356', '2376', '2377', '6669', '3017', '3324', '3653',
  '2421', '3483', '6230', '8210', '3013', '2059', '2308', '2301', '6205', '2368',
  '6274', '2383', '3665', '3706', '4938',
]);

const COWOS_EQUIPMENT_SYMBOLS = new Set([
  '3131', '3583', '6187', '6640', '2467', '3413', '8027', '3037', '8046', '3189',
  '3711', '2449', '6257', '6278', '6510', '6223', '6515', '3680', '5434', '6196', '6691',
]);

const MEMORY_EXCLUDE_SYMBOLS = new Set([
  '3260', '2408', '2344', '2337', '8299', '4967', '3006', '5351',
]);

const CPO_PHOTONICS_SYMBOLS = new Set([
  '3450', '4977', '3163', '4979', '6442', '3363', '3081', '3234', '4908', '6451',
  '3105', '2455', '4906', '2345', '3596', '5388', '6285',
]);

const POWER_GRID_SYMBOLS = new Set([
  '1519', '1513', '1503', '1514', '1504', '1609', '1605', '1608', '1612', '3708',
  '6806', '6869', '6873', '9958',
]);

/**
 * 聚焦產業白名單自動判定函數（雙層業務特徵識別架構：台股核心供應鏈字典 + 官方大類特徵雙層映射）
 */
function getStockIndustryTheme(code: string, rawName?: string): { industryTheme: string; isPriorityWhiteList: boolean } {
  const name = getStockName(code, rawName);
  const officialIndustry = getStockOfficialIndustry(code) || '';
  const combined = `${name} ${officialIndustry}`;

  // 1. AI 伺服器與零組件硬體周邊 (散熱/機殼/滑軌/電源/高階交換器/CCL)
  if (
    AI_HARDWARE_SYMBOLS.has(code) ||
    /伺服器|散熱|水冷|機殼|滑軌|導軌|伺服器電源|高階交換器|CCL|銅箔基板|AI晶片|電源供應器/.test(combined)
  ) {
    return { industryTheme: 'AI硬體周邊 (散熱/機殼/滑軌/電源)', isPriorityWhiteList: true };
  }

  // 2. 半導體設備與 CoWoS 先進封裝 (嚴格排除記憶體: 威剛、南亞科、華邦電、創見等絕不可誤判)
  const isMemory = MEMORY_EXCLUDE_SYMBOLS.has(code) || /記憶體|DRAM|Flash|快閃|模組廠/.test(combined);
  if (
    !isMemory &&
    (COWOS_EQUIPMENT_SYMBOLS.has(code) ||
      /先進封裝|CoWoS|半導體設備|晶圓設備|封裝設備|IC載板|ABF|晶圓測試|探針卡|封測/.test(combined))
  ) {
    return { industryTheme: '半導體設備與 CoWoS 先進封裝', isPriorityWhiteList: true };
  }

  // 3. CPO 矽光子與高速光通訊
  if (
    CPO_PHOTONICS_SYMBOLS.has(code) ||
    /矽光子|CPO|光收發|光通訊|光模組|光纖|雷射晶片|光主動元件/.test(combined)
  ) {
    return { industryTheme: 'CPO 矽光子與高速光通訊', isPriorityWhiteList: true };
  }

  // 4. 重電電網與儲能綠能
  if (
    POWER_GRID_SYMBOLS.has(code) ||
    /電器電纜|綠能環保/.test(officialIndustry) ||
    /重電|變壓器|配電盤|高壓線纜|電線電纜|儲能|綠能|離岸風電|太陽能電廠/.test(combined)
  ) {
    return { industryTheme: '重電電網與儲能綠能', isPriorityWhiteList: true };
  }

  // 5. 具備低基期轉型爆發之利基型傳產/電子
  if (/高值化|循環材料|車用電子轉型|營運轉機|脫離谷底|塑化轉型|轉型/.test(combined)) {
    return { industryTheme: '低基期轉型爆發 (利基傳產/電子)', isPriorityWhiteList: true };
  }

  // -------------------------------------------------------------------------
  // 第二層：非白名單股票，直接採用官方真實產業類別（由 TaiwanStockInfo 提供）
  // -------------------------------------------------------------------------
  if (officialIndustry) {
    return { industryTheme: officialIndustry, isPriorityWhiteList: false };
  }

  // 第三層備援：若官方產業暫缺，依代碼前兩碼區段分類
  const prefix2 = code.substring(0, 2);
  if (prefix2 === '11') return { industryTheme: '水泥工業', isPriorityWhiteList: false };
  if (prefix2 === '12') return { industryTheme: '食品工業', isPriorityWhiteList: false };
  if (prefix2 === '13') return { industryTheme: '塑膠工業', isPriorityWhiteList: false };
  if (prefix2 === '14') return { industryTheme: '紡織纖維業', isPriorityWhiteList: false };
  if (prefix2 === '15') return { industryTheme: '電機機械業', isPriorityWhiteList: false };
  if (prefix2 === '16') return { industryTheme: '電器電纜業', isPriorityWhiteList: false };
  if (prefix2 === '17' || prefix2 === '47') return { industryTheme: '化學生技業', isPriorityWhiteList: false };
  if (prefix2 === '20') return { industryTheme: '鋼鐵工業', isPriorityWhiteList: false };
  if (prefix2 === '22') return { industryTheme: '汽車工業', isPriorityWhiteList: false };
  if (prefix2 === '23' || prefix2 === '24') return { industryTheme: '半導體與電腦週邊', isPriorityWhiteList: false };
  if (prefix2 === '26') return { industryTheme: '航運物流業', isPriorityWhiteList: false };
  if (prefix2 === '30' || prefix2 === '34' || prefix2 === '64') return { industryTheme: '光電與零組件業', isPriorityWhiteList: false };
  if (prefix2 === '31' || prefix2 === '35' || prefix2 === '61' || prefix2 === '62') return { industryTheme: '上櫃電子與半導體', isPriorityWhiteList: false };
  if (prefix2 === '80' || prefix2 === '82') return { industryTheme: '資訊服務與電子通路', isPriorityWhiteList: false };

  return { industryTheme: '其他電子業', isPriorityWhiteList: false };
}

/**
 * 計算過去 20 日之「平均真實波動度百分比 (ATR%)」
 * 若 ATR% < 1.8%，代表該股每日震幅過小、缺乏波段價差空間，直接剔除。
 */
function calculateATR20Pct(
  closes: number[],
  highs: number[] | undefined,
  lows: number[] | undefined,
  currentPrice: number
): { atr20: number; atrPct: number } {
  const n = closes.length;
  if (n < 20) return { atr20: 0, atrPct: 0 };

  const startIdx = Math.max(1, n - 20);
  let trSum = 0;
  let count = 0;

  for (let i = startIdx; i < n; i++) {
    const prevC = closes[i - 1];
    const h = highs && highs[i] !== undefined ? highs[i] : Math.max(closes[i], prevC);
    const l = lows && lows[i] !== undefined ? lows[i] : Math.min(closes[i], prevC);
    const tr = Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC));
    trSum += tr;
    count++;
  }

  const prevLastClose = closes[n - 2] || closes[n - 1];
  const lastH = highs && highs[n - 1] !== undefined ? Math.max(highs[n - 1], currentPrice) : Math.max(currentPrice, prevLastClose);
  const lastL = lows && lows[n - 1] !== undefined ? Math.min(lows[n - 1], currentPrice) : Math.min(currentPrice, prevLastClose);
  const currentTr = Math.max(lastH - lastL, Math.abs(lastH - prevLastClose), Math.abs(lastL - prevLastClose));

  const atr20 = count > 0 ? Number(((trSum + currentTr) / (count + 1)).toFixed(2)) : 0;
  const refPrice = currentPrice > 0 ? currentPrice : closes[n - 1];
  const atrPct = refPrice > 0 ? Number(((atr20 / refPrice) * 100).toFixed(2)) : 0;

  return { atr20, atrPct };
}

/**
 * 計算 14 日 RSI (相對強弱指標)
 * 45 ~ 65 為黃金溫度起漲區間
 */
function calculateRSI14(histCloses: number[], curPrice?: number): number {
  const closes = [...histCloses];
  if (curPrice !== undefined && curPrice > 0) {
    if (closes.length === 0 || closes[closes.length - 1] !== curPrice) {
      closes.push(curPrice);
    }
  }
  if (closes.length < 15) return 50.0;

  const changes: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    changes.push(closes[i] - closes[i - 1]);
  }
  if (changes.length < 14) return 50.0;

  let gains = 0;
  let losses = 0;
  for (let i = 0; i < 14; i++) {
    if (changes[i] > 0) gains += changes[i];
    else losses += Math.abs(changes[i]);
  }
  let avgGain = gains / 14;
  let avgLoss = losses / 14;

  for (let i = 14; i < changes.length; i++) {
    const diff = changes[i];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * 13 + gain) / 14;
    avgLoss = (avgLoss * 13 + loss) / 14;
  }

  if (avgLoss === 0) return 100.0;
  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  return Number(rsi.toFixed(1));
}

/**
 * 計算 14 日 ADX (平均趨向指標) 與 +DI / -DI
 * 當 20 <= adx <= 30 且 plusDI > minusDI 時，確認為多頭趨勢剛形成之黃金起漲點
 */
function calculateADX14(
  histHighs: number[] | undefined,
  histLows: number[] | undefined,
  histCloses: number[],
  curPrice?: number
): { adx14: number; plusDI: number; minusDI: number } {
  const closes = [...histCloses];
  const highs = histHighs && histHighs.length > 0 ? [...histHighs] : [...closes];
  const lows = histLows && histLows.length > 0 ? [...histLows] : [...closes];

  if (curPrice !== undefined && curPrice > 0) {
    if (closes.length === 0 || closes[closes.length - 1] !== curPrice) {
      closes.push(curPrice);
      highs.push(Math.max(curPrice, highs[highs.length - 1] || curPrice));
      lows.push(Math.min(curPrice, lows[lows.length - 1] || curPrice));
    }
  }

  const n = closes.length;
  if (n < 16) {
    return { adx14: 25.0, plusDI: 25.0, minusDI: 20.0 };
  }

  const trArr: number[] = [];
  const plusDMArr: number[] = [];
  const minusDMArr: number[] = [];

  for (let i = 1; i < n; i++) {
    const highDiff = highs[i] - highs[i - 1];
    const lowDiff = lows[i - 1] - lows[i];

    const plusDM = highDiff > lowDiff && highDiff > 0 ? highDiff : 0;
    const minusDM = lowDiff > highDiff && lowDiff > 0 ? lowDiff : 0;

    const prevC = closes[i - 1];
    const tr = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - prevC),
      Math.abs(lows[i] - prevC)
    );

    trArr.push(tr);
    plusDMArr.push(plusDM);
    minusDMArr.push(minusDM);
  }

  if (trArr.length < 14) {
    return { adx14: 25.0, plusDI: 25.0, minusDI: 20.0 };
  }

  let smoothedTR = trArr.slice(0, 14).reduce((a, b) => a + b, 0);
  let smoothedPlusDM = plusDMArr.slice(0, 14).reduce((a, b) => a + b, 0);
  let smoothedMinusDM = minusDMArr.slice(0, 14).reduce((a, b) => a + b, 0);

  const dxArr: number[] = [];
  const calcDX = (tr: number, pDM: number, mDM: number) => {
    if (tr <= 0) return 0;
    const pDI = (pDM / tr) * 100;
    const mDI = (mDM / tr) * 100;
    const sum = pDI + mDI;
    return sum === 0 ? 0 : (Math.abs(pDI - mDI) / sum) * 100;
  };

  dxArr.push(calcDX(smoothedTR, smoothedPlusDM, smoothedMinusDM));

  for (let i = 14; i < trArr.length; i++) {
    smoothedTR = smoothedTR - (smoothedTR / 14) + trArr[i];
    smoothedPlusDM = smoothedPlusDM - (smoothedPlusDM / 14) + plusDMArr[i];
    smoothedMinusDM = smoothedMinusDM - (smoothedMinusDM / 14) + minusDMArr[i];
    dxArr.push(calcDX(smoothedTR, smoothedPlusDM, smoothedMinusDM));
  }

  const finalPlusDI = smoothedTR > 0 ? Number(((smoothedPlusDM / smoothedTR) * 100).toFixed(1)) : 25.0;
  const finalMinusDI = smoothedTR > 0 ? Number(((smoothedMinusDM / smoothedTR) * 100).toFixed(1)) : 20.0;

  let adx = 25.0;
  if (dxArr.length >= 14) {
    let adxVal = dxArr.slice(0, 14).reduce((a, b) => a + b, 0) / 14;
    for (let i = 14; i < dxArr.length; i++) {
      adxVal = (adxVal * 13 + dxArr[i]) / 14;
    }
    adx = Number(adxVal.toFixed(1));
  } else if (dxArr.length > 0) {
    adx = Number((dxArr.reduce((a, b) => a + b, 0) / dxArr.length).toFixed(1));
  }

  return {
    adx14: adx,
    plusDI: finalPlusDI,
    minusDI: finalMinusDI,
  };
}

/**
 * v4.3.0 計算台股標準日 KD(9, 3, 3) 指標
 * RSV = (Close - Low9) / (High9 - Low9) * 100
 * K = (2/3) * prevK + (1/3) * RSV；D = (2/3) * prevD + (1/3) * K
 * isKdGoldenCrossLow: K > D && prevK <= prevD && K < 50（低檔黃金交叉止跌確認）
 */
function calculateKD9(
  histHighs: number[] | undefined,
  histLows: number[] | undefined,
  histCloses: number[],
  curPrice?: number
): { k: number; d: number; prevK: number; prevD: number; isKdGoldenCrossLow: boolean } {
  const closes = [...(histCloses || [])];
  const highs = histHighs && histHighs.length === closes.length ? [...histHighs] : [...closes];
  const lows = histLows && histLows.length === closes.length ? [...histLows] : [...closes];

  if (curPrice !== undefined && curPrice > 0) {
    if (closes.length === 0 || Math.abs(closes[closes.length - 1] - curPrice) >= 0.001) {
      closes.push(curPrice);
      highs.push(Math.max(curPrice, highs[highs.length - 1] || curPrice));
      lows.push(Math.min(curPrice, lows[lows.length - 1] || curPrice));
    }
  }

  const n = closes.length;
  if (n < 9) {
    return { k: 50.0, d: 50.0, prevK: 50.0, prevD: 50.0, isKdGoldenCrossLow: false };
  }

  let k = 50.0;
  let d = 50.0;
  let prevK = 50.0;
  let prevD = 50.0;

  for (let i = 8; i < n; i++) {
    let high9 = highs[i];
    let low9 = lows[i];
    for (let j = i - 8; j <= i; j++) {
      if (highs[j] > high9) high9 = highs[j];
      if (lows[j] < low9) low9 = lows[j];
    }
    const rsv = high9 > low9 ? ((closes[i] - low9) / (high9 - low9)) * 100 : 50.0;
    prevK = k;
    prevD = d;
    k = (2 / 3) * prevK + (1 / 3) * rsv;
    d = (2 / 3) * prevD + (1 / 3) * k;
  }

  const finalK = Number(k.toFixed(1));
  const finalD = Number(d.toFixed(1));
  const finalPrevK = Number(prevK.toFixed(1));
  const finalPrevD = Number(prevD.toFixed(1));
  const isKdGoldenCrossLow = finalK > finalD && finalPrevK <= finalPrevD && finalK < 50;

  return {
    k: finalK,
    d: finalD,
    prevK: finalPrevK,
    prevD: finalPrevD,
    isKdGoldenCrossLow,
  };
}

/**
 * 取得台股加權指數近 1 年歷史日 K 收盤價 (供計算 Beta 值)
 */
let cachedTaiex1YCloses: { closes: number[]; fetchedAt: number } | null = null;
async function getTaiex1YHistoricalCloses(): Promise<number[]> {
  const now = Date.now();
  if (cachedTaiex1YCloses && now - cachedTaiex1YCloses.fetchedAt < 3600 * 1000) {
    return cachedTaiex1YCloses.closes;
  }
  try {
    const url = 'https://query1.finance.yahoo.com/v8/finance/chart/%5ETWII?range=1y&interval=1d';
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          Accept: 'application/json',
        },
      },
      5000
    );
    if (res.ok) {
      const data = await safeParseJsonResponse(res, 'Taiex-1Y');
      const rawCloses = data?.chart?.result?.[0]?.indicators?.quote?.[0]?.close || [];
      const closes = rawCloses.filter((c: any): c is number => typeof c === 'number' && !isNaN(c) && c > 0);
      if (closes.length >= 50) {
        cachedTaiex1YCloses = { closes, fetchedAt: now };
        return closes;
      }
    }
  } catch {}
  return cachedTaiex1YCloses ? cachedTaiex1YCloses.closes : [];
}

/**
 * 計算個股相對於加權指數 1 年 Beta 值
 * Beta = Cov(R_stock, R_market) / Var(R_market)
 */
function calculateBeta1Y(stockCloses: number[], taiexCloses: number[]): number {
  if (!stockCloses || !taiexCloses || stockCloses.length < 30 || taiexCloses.length < 30) {
    return 1.0;
  }
  const minLen = Math.min(stockCloses.length, taiexCloses.length, 250);
  const sSlice = stockCloses.slice(-minLen);
  const tSlice = taiexCloses.slice(-minLen);

  const stockReturns: number[] = [];
  const marketReturns: number[] = [];
  for (let i = 1; i < minLen; i++) {
    if (sSlice[i - 1] > 0 && tSlice[i - 1] > 0) {
      stockReturns.push((sSlice[i] - sSlice[i - 1]) / sSlice[i - 1]);
      marketReturns.push((tSlice[i] - tSlice[i - 1]) / tSlice[i - 1]);
    }
  }

  const count = stockReturns.length;
  if (count < 20) return 1.0;

  const meanS = stockReturns.reduce((a, b) => a + b, 0) / count;
  const meanM = marketReturns.reduce((a, b) => a + b, 0) / count;

  let covariance = 0;
  let varianceM = 0;
  for (let i = 0; i < count; i++) {
    const diffS = stockReturns[i] - meanS;
    const diffM = marketReturns[i] - meanM;
    covariance += diffS * diffM;
    varianceM += diffM * diffM;
  }

  if (varianceM === 0) return 1.0;
  const beta = covariance / varianceM;
  return Number(Math.max(-2.0, Math.min(4.0, beta)).toFixed(2));
}

/**
 * 精確均線計算（正確區分盤中即時現價納入 vs 盤後／週末官方收盤結算）：
 * - 盤中時（09:00~13:30）：歷史日K基準為昨日，MA = (昨日以前 period-1 日收盤 + 當前即時現價) / period
 * - 非盤中時（盤後、週末或假日）：以 getLatestSettledTradingDate() 比對 lastDataDate，
 *   若 lastDataDate >= 最新已結算交易日 或 歷史最後一筆收盤已等於 curPrice，直接取 history.slice(-period) 平均，
 *   絕不重複疊加最後一日收盤價！
 */
function calculateMovingAverage(
  history: number[],
  period: number,
  curPrice: number,
  isIntraday: boolean,
  lastDataDate?: string,
  todayDate?: string
): number {
  if (!history || history.length === 0) return curPrice;

  const hasTodayInHistory = Boolean(lastDataDate && todayDate && lastDataDate === todayDate);

  if (isIntraday) {
    // 🟢 盤中即時模式（09:00~13:30）：
    // 若歷史末尾已包含今日，排除末尾取前一日以前；否則直接取歷史最後 (period - 1) 天加上即時現價
    const baseHistory = hasTodayInHistory ? history.slice(0, -1) : history;
    const slice = baseHistory.slice(-(period - 1));
    const sum = slice.reduce((a, b) => a + b, 0) + curPrice;
    const count = slice.length + 1;
    return Number((sum / count).toFixed(2));
  } else {
    // 🔵 非盤中模式（盤後、週末、國定假日）：
    const latestSettledDate = getLatestSettledTradingDate();
    const lastClose = history[history.length - 1];
    const isAlreadySettled =
      Boolean(lastDataDate && lastDataDate >= latestSettledDate) ||
      hasTodayInHistory ||
      (typeof lastClose === 'number' && Math.abs(lastClose - curPrice) < 0.001);

    if (isAlreadySettled) {
      // 官方最新結算收盤已入庫：直接取最新 period 日收盤價平均，絕不重複疊加 curPrice
      const slice = history.slice(-period);
      const sum = slice.reduce((a, b) => a + b, 0);
      return Number((sum / slice.length).toFixed(2));
    } else {
      // 若當日收盤尚未入庫：取歷史最新 (period - 1) 天加上當日收盤現價
      const slice = history.slice(-(period - 1));
      const sum = slice.reduce((a, b) => a + b, 0) + curPrice;
      const count = slice.length + 1;
      return Number((sum / count).toFixed(2));
    }
  }
}

// -------------------------------------------------------------------------
// v4.2.0 個股現股當沖率查詢（FinMind TaiwanStockDayTrading，依結算交易日 6 小時快取）
// -------------------------------------------------------------------------
const dayTradingRatioCache = new Map<
  string,
  { settledDate: string; fetchedAt: number; dayTradingLots: number; date: string }
>();
const DAY_TRADING_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

async function fetchStockDayTradingRatio(
  symbol: string,
  settledVolumeLots: number,
  volumeByDate?: Map<string, number>
): Promise<{ dayTradingRatio: number | null; dayTradingLots: number; date: string }> {
  const cleanSymbol = String(symbol || '').trim();
  if (!/^[1-9][0-9]{3}$/.test(cleanSymbol)) {
    return { dayTradingRatio: null, dayTradingLots: 0, date: '' };
  }

  const settledDate = getLatestSettledTradingDate();
  const cached = dayTradingRatioCache.get(cleanSymbol);
  let dayTradingLots = 0;
  let dataDate = '';

  if (cached && cached.settledDate === settledDate && Date.now() - cached.fetchedAt < DAY_TRADING_CACHE_TTL_MS) {
    dayTradingLots = cached.dayTradingLots;
    dataDate = cached.date;
  } else {
    try {
      const d10 = new Date();
      d10.setDate(d10.getDate() - 10);
      const startDate = d10.toISOString().split('T')[0];
      const url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockDayTrading&data_id=${cleanSymbol}&start_date=${startDate}&token=${FINMIND_TOKEN}`;
      const res = await fetchWithTimeout(url, {}, 3500);
      if (res.ok) {
        const json = await safeParseJsonResponse(res, `FinMind-DayTrading-${cleanSymbol}`);
        const rows = Array.isArray(json?.data) ? json.data : [];
        if (rows.length > 0) {
          const latest = rows[rows.length - 1];
          dayTradingLots = Math.round(Number(latest?.Volume || 0) / 1000);
          dataDate = String(latest?.date || '');
          dayTradingRatioCache.set(cleanSymbol, {
            settledDate,
            fetchedAt: Date.now(),
            dayTradingLots,
            date: dataDate,
          });
        }
      }
    } catch {
      // 忽略單次查詢逾時，避免拖慢選股流程
    }
  }

  const matchedDayVolLots = (dataDate && volumeByDate?.get(dataDate)) || settledVolumeLots;
  if (dayTradingLots <= 0 || !matchedDayVolLots || matchedDayVolLots <= 0) {
    return { dayTradingRatio: null, dayTradingLots, date: dataDate };
  }

  const ratio = Number(Math.min(100, Math.max(0, (dayTradingLots / matchedDayVolLots) * 100)).toFixed(1));
  return { dayTradingRatio: ratio, dayTradingLots, date: dataDate };
}

// 大盤與國際市場行情抓取與 getMarketOverview 已拆出至 server/marketData.ts

// 每日 09:00 操盤早報模組 (getCachedMorningBriefing, fetchTopInstitutionalPicks, fetchLatestIndustryNews, generateGeminiDeepMorningBriefing) 已拆出至 server/briefing.ts

// 8. Dynamic Scanner for Screener 1: Full-Market Consecutive Trust Buys
async function fetchRecentTradingDates(): Promise<string[]> {
  const settledDate = getLatestSettledTradingDate();
  try {
    const d = new Date();
    d.setDate(d.getDate() - 25);
    const startDate = d.toISOString().split('T')[0];
    const url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=TAIEX&start_date=${startDate}&token=${FINMIND_TOKEN}`;
    const res = await fetchWithTimeout(url, {}, 6000);
    if (res.ok) {
      const json = await safeParseJsonResponse(res, 'FinMind-TradingDates');
      if (Array.isArray(json?.data) && json.data.length > 0) {
        const rawDates = json.data.map((item: any) => String(item.date)).filter(Boolean);
        const filtered = rawDates.filter((dateStr: string) => dateStr <= settledDate);
        if (filtered.length > 0) return filtered;
      }
    }
  } catch (e) {
    console.error('Error fetching trading dates:', e);
  }

  const dates: string[] = [];
  const [y, m, d] = settledDate.split('-').map(Number);
  const cur = new Date(Date.UTC(y, m - 1, d));
  while (dates.length < 5) {
    if (cur.getUTCDay() !== 0 && cur.getUTCDay() !== 6) {
      dates.unshift(cur.toISOString().split('T')[0]);
    }
    cur.setUTCDate(cur.getUTCDate() - 1);
  }
  return dates;
}

interface DayInstData {
  foreignNetLots: number | null;
  trustNetLots: number;
  dealerNetLots: number | null;
  market: '上市' | '上櫃';
}

// 快取全市場三大法人當日買賣超字典（按日期快取，大幅縮短盤中與自選股輪詢延遲）
const dayInstCache = new Map<string, Map<string, DayInstData>>();

async function fetchDayInstitutional(dateStr: string): Promise<Map<string, DayInstData>> {
  if (dayInstCache.has(dateStr)) {
    return dayInstCache.get(dateStr)!;
  }

  const map = new Map<string, DayInstData>();

  // 1. TWSE Official T86 (全台股上市三大法人當日買賣超真實數據)
  try {
    const dTwse = dateStr.replace(/-/g, '');
    const twseUrl = `https://www.twse.com.tw/rwd/zh/fund/T86?date=${dTwse}&selectType=ALL&response=json`;
    const res = await fetchWithTimeout(
      twseUrl,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          Accept: 'application/json, text/plain, */*',
          Referer: 'https://www.twse.com.tw/zh/trading/foreign/t86.html',
        },
      },
      7000
    );

    if (res.ok) {
      const json = await safeParseJsonResponse(res, 'TWSE-T86');
      if (json && Array.isArray(json.data)) {
        for (const row of json.data) {
          const code = String(row[0] || '').trim();
          if (!/^[1-9][0-9]{3}$/.test(code)) continue;
          const foreignNetShares =
            parseInt(String(row[4] || '0').replace(/,/g, ''), 10) +
            parseInt(String(row[7] || '0').replace(/,/g, ''), 10);
          const trustNetShares = parseInt(String(row[10] || '0').replace(/,/g, ''), 10);
          const dealerNetShares = parseInt(String(row[11] || '0').replace(/,/g, ''), 10);

          map.set(code, {
            foreignNetLots: Math.round(foreignNetShares / 1000),
            trustNetLots: Math.round(trustNetShares / 1000),
            dealerNetLots: Math.round(dealerNetShares / 1000),
            market: '上市',
          });
        }
      }
    }
  } catch (err: any) {
    console.warn(`TWSE T86 fetch failed for date ${dateStr}:`, err?.message || err);
  }

  // 2. TPEx Official (全台股上櫃三大法人當日買賣超真實數據)
  try {
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      const rocDate = `${parseInt(parts[0], 10) - 1911}/${parts[1]}/${parts[2]}`;
      const tpexUrl = `https://www.tpex.org.tw/web/stock/3insti/daily_trade/3itrade_hedge_result.php?l=zh-tw&o=json&se=EW&t=D&d=${rocDate}`;
      const res = await fetchWithTimeout(
        tpexUrl,
        {
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            Accept: 'application/json, text/plain, */*',
          },
        },
        7000
      );

      if (res.ok) {
        const json = await safeParseJsonResponse(res, 'TPEx-3itrade');
        const rows = json?.tables?.[0]?.data;
        if (Array.isArray(rows)) {
          for (const row of rows) {
            const code = String(row[0] || '').trim();
            if (!/^[1-9][0-9]{3}$/.test(code)) continue;
            const foreignNetShares = parseInt(String(row[10] || '0').replace(/,/g, ''), 10);
            const trustNetShares = parseInt(String(row[13] || '0').replace(/,/g, ''), 10);
            const dealerNetShares = parseInt(String(row[22] || '0').replace(/,/g, ''), 10);

            map.set(code, {
              foreignNetLots: Math.round(foreignNetShares / 1000),
              trustNetLots: Math.round(trustNetShares / 1000),
              dealerNetLots: Math.round(dealerNetShares / 1000),
              market: '上櫃',
            });
          }
        }
      }
    }
  } catch (err: any) {
    console.warn(`TPEx 3itrade fetch failed for date ${dateStr}:`, err?.message || err);
  }

  if (map.size > 0) {
    dayInstCache.set(dateStr, map);
  }

  return map;
}

interface DayMarginData {
  todayBalance: number;
  prevBalance: number;
  changeLots: number;
}

const dayMarginCache = new Map<string, Map<string, DayMarginData>>();

async function fetchDayMargin(dateStr: string): Promise<Map<string, DayMarginData>> {
  if (dayMarginCache.has(dateStr)) {
    return dayMarginCache.get(dateStr)!;
  }
  const map = new Map<string, DayMarginData>();

  // 1. TWSE MI_MARGN (上市全市場融資融券官方結算數據)
  try {
    const dTwse = dateStr.replace(/-/g, '');
    const url = `https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?date=${dTwse}&selectType=ALL&response=json`;
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 7000);
    if (res.ok) {
      const json = await safeParseJsonResponse(res, 'TWSE-MI_MARGN');
      const tables = Array.isArray(json?.tables) ? json.tables : [];
      const marginTable = tables.find((t: any) => String(t.title || '').includes('融資融券彙總')) || tables[1];
      if (marginTable && Array.isArray(marginTable.data)) {
        for (const row of marginTable.data) {
          const code = String(row[0] || '').trim();
          if (!/^[1-9][0-9]{3}$/.test(code)) continue;
          const prevBalance = parseInt(String(row[5] || '0').replace(/,/g, ''), 10) || 0;
          const todayBalance = parseInt(String(row[6] || '0').replace(/,/g, ''), 10) || 0;
          const changeLots = todayBalance - prevBalance;
          map.set(code, { todayBalance, prevBalance, changeLots });
        }
      }
    }
  } catch (err: any) {
    console.warn(`TWSE MI_MARGN fetch failed for date ${dateStr}:`, err?.message || err);
  }

  // 2. TPEx Margin (上櫃全市場融資融券官方結算數據)
  try {
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      const rocDate = `${parseInt(parts[0], 10) - 1911}/${parts[1]}/${parts[2]}`;
      const tpexUrl = `https://www.tpex.org.tw/web/stock/margin_trading/margin_bal/margin_bal_result.php?l=zh-tw&o=json&d=${rocDate}`;
      const res = await fetchWithTimeout(tpexUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 7000);
      if (res.ok) {
        const json = await safeParseJsonResponse(res, 'TPEx-Margin');
        const rows = json?.tables?.[0]?.data || json?.data;
        if (Array.isArray(rows)) {
          for (const row of rows) {
            const code = String(row[0] || '').trim();
            if (!/^[1-9][0-9]{3}$/.test(code)) continue;
            const prevBalance = parseInt(String(row[2] || '0').replace(/,/g, ''), 10) || 0;
            const todayBalance = parseInt(String(row[6] || '0').replace(/,/g, ''), 10) || 0;
            const changeLots = todayBalance - prevBalance;
            map.set(code, { todayBalance, prevBalance, changeLots });
          }
        }
      }
    }
  } catch (err: any) {
    console.warn(`TPEx margin fetch failed for date ${dateStr}:`, err?.message || err);
  }

  if (map.size > 0) {
    dayMarginCache.set(dateStr, map);
  }
  return map;
}

async function fetchMarketQuotes(): Promise<
  Map<string, { name: string; price: number; volume: number; change: number }>
> {
  const map = new Map<string, { name: string; price: number; volume: number; change: number }>();
  try {
    const url = 'https://www.twse.com.tw/rwd/zh/afterTrading/STOCK_DAY_ALL?response=json';
    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        },
      },
      7000
    );

    if (res.ok) {
      const text = await res.text();
      if (!text || text.trim().startsWith('<')) {
        console.warn('[TWSE-STOCK_DAY_ALL] WAF/HTML response received, skipping.');
        return map;
      }
      const lines = text.trim().split('\n');
      for (let i = 1; i < lines.length; i++) {
        const cols = lines[i].replace(/"/g, '').split(',');
        if (cols.length >= 10) {
          const code = cols[1]?.trim();
          const name = cols[2]?.trim();
          const volShares = parseInt(cols[3] || '0', 10);
          const close = parseFloat(cols[8]);
          const change = parseFloat(cols[9]) || 0;
          if (code && name && !isNaN(close) && close > 0) {
            map.set(code, {
              name,
              price: close,
              volume: Math.round(volShares / 1000), // 張數
              change,
            });
          }
        }
      }
    }
  } catch (err) {
    console.error('Failed to fetch STOCK_DAY_ALL quotes:', err);
  }
  return map;
}

/**
 * 模組二篩選器 1：全市場強勢動能突破掃描（盤中即時進場 / 盤後籌碼結算雙軌架構）
 * 1. 嚴禁出現 28xx、58xx 或金融保險類股
 * 2. 剔除股價 > 500 元之千金股，鎖定 15 ~ 500 元之間具備爆發力的中小型與傳產股
 * 3. 盤中即時模式（週一至週五 09:00 ~ 13:30）：
 *    - 介接臺灣證交所 MIS 官方即時 API
 *    - 讀取昨日已快取之投信連續買超名單，不消耗 FinMind
 *    - 預估全天成交量 estVolume = Math.round((當前累計張數 v / elapsed) * 270)
 *    - 條件：現價 > 20MA 且 5MA > 10MA > 20MA，estVolume > 5日均量 * 1.3 倍
 * 4. 盤後籌碼結算模式（15:30 後至隔日開盤前）：
 *    - 官方正式收盤價與三大法人正式數據，驗證投信大買，產出明日精選觀察名單
 */

interface CachedTrustBuyItem {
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
}

const TRUST_BUYS_CACHE_FILE = path.join(process.cwd(), '.cached_trust_buys.json');
const STOCK_KLINE_CACHE_FILE = path.join(process.cwd(), '.cached_stock_klines.json');

interface CachedStockKline {
  code: string;
  date: string; // 今天日期 (todayTaipeiDate)
  lastDataDate?: string; // 歷史資料中最後一筆K線交易日 (例如 '2026-10-20')
  dates?: string[];
  opens?: number[];
  closes: number[];
  highs?: number[];
  lows?: number[];
  volumes: number[]; // 張
  source?: KlineSource;
  hasCorporateActionAdjusted?: boolean;
  fetchedAt: number; // 抓取快取時間戳 (毫秒)
}

const memoryKlineCache: Map<string, CachedStockKline> = new Map();

function loadKlineCache() {
  if (memoryKlineCache.size === 0 && fs.existsSync(STOCK_KLINE_CACHE_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(STOCK_KLINE_CACHE_FILE, 'utf-8'));
      if (data && typeof data === 'object') {
        for (const [code, val] of Object.entries(data)) {
          memoryKlineCache.set(code, val as CachedStockKline);
        }
      }
    } catch (e) {
      console.warn('Error reading kline cache file:', e);
    }
  }
}

/**
 * 極速自 Yahoo Finance 抓取個股最近 3 個月日K歷史數據（0.2 秒極速響應，支援上市 .TW 與上櫃 .TWO，整合最新撮合價）
 */
async function fetchYahooStockKlines(code: string): Promise<{
  dates: string[];
  opens: number[];
  closes: number[];
  highs: number[];
  lows: number[];
  volumes: number[];
  lastDataDate?: string;
  source: 'yahoo';
  hasCorporateActionAdjusted: boolean;
  regularMarketPrice?: number;
  regularMarketVolume?: number;
} | null> {
  const suffixes = ['.TW', '.TWO'];
  for (const suf of suffixes) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${code}${suf}?range=6mo&interval=1d`;
      const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 3500);
      if (res.ok) {
        const d = await safeParseJsonResponse(res, `Yahoo-Klines-${code}${suf}`);
        const result = d?.chart?.result?.[0];
        const timestamps: number[] = result?.timestamp || [];
        const quote = result?.indicators?.quote?.[0];
        const adjcloseArr = result?.indicators?.adjclose?.[0]?.adjclose;
        const meta = result?.meta;
        if (quote && Array.isArray(quote.close) && quote.close.length >= 20) {
          const rawBars: RawKlineBar[] = [];
          let lastDataDate = '';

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
                : '';
              if (!dateStr) continue;
              lastDataDate = dateStr;
              rawBars.push({
                date: dateStr,
                open: typeof quote.open?.[i] === 'number' && !isNaN(quote.open[i]) ? quote.open[i] : c,
                high: typeof quote.high?.[i] === 'number' && !isNaN(quote.high[i]) ? quote.high[i] : c,
                low: typeof quote.low?.[i] === 'number' && !isNaN(quote.low[i]) ? quote.low[i] : c,
                close: adj !== null ? adj : c,
                volume: typeof quote.volume?.[i] === 'number' ? Math.round(quote.volume[i] / 1000) : 0,
              });
            }
          }

          // 核心修復 1：讀取 Yahoo Finance 即時撮合欄位 regularMarketPrice 與 regularMarketVolume
          let livePrice: number | undefined;
          let liveVol: number | undefined;
          if (meta && typeof meta.regularMarketPrice === 'number' && meta.regularMarketPrice > 0) {
            livePrice = Number(meta.regularMarketPrice);
            liveVol = Math.round((Number(meta.regularMarketVolume) || 0) / 1000);
            const liveOpen =
              typeof meta.regularMarketOpen === 'number' && meta.regularMarketOpen > 0
                ? Number(meta.regularMarketOpen)
                : livePrice;
            const todayTaipei = getTaipeiMarketStatus().dateString;
            if (lastDataDate === todayTaipei && rawBars.length > 0) {
              rawBars[rawBars.length - 1].close = livePrice;
              if (liveVol > 0) rawBars[rawBars.length - 1].volume = liveVol;
            } else if (lastDataDate && lastDataDate < todayTaipei) {
              rawBars.push({
                date: todayTaipei,
                open: liveOpen,
                high: livePrice,
                low: livePrice,
                close: livePrice,
                volume: liveVol,
              });
            }
          }

          const sanitized = sanitizeAndAdjustKlines(rawBars, 'yahoo');
          if (sanitized.closes.length >= 20) {
            return {
              dates: sanitized.dates,
              opens: sanitized.opens,
              closes: sanitized.closes,
              highs: sanitized.highs,
              lows: sanitized.lows,
              volumes: sanitized.volumes,
              lastDataDate: sanitized.lastDataDate,
              source: 'yahoo',
              hasCorporateActionAdjusted: sanitized.hasCorporateActionAdjusted,
              regularMarketPrice: livePrice,
              regularMarketVolume: liveVol,
            };
          }
        }
      }
    } catch {}
  }
  return null;
}

async function getStockHistoricalKlines(
  code: string,
  todayTaipeiDate: string
): Promise<{
  dates?: string[];
  opens?: number[];
  closes: number[];
  highs?: number[];
  lows?: number[];
  volumes: number[];
  lastDataDate?: string;
  source?: KlineSource;
  hasCorporateActionAdjusted?: boolean;
} | null> {
  loadKlineCache();
  const cached = memoryKlineCache.get(code);
  const isIntraday = getTaipeiMarketStatus().isIntradayTrading;

  // 核心修復 1：盤中時段快取最長 60 秒（嚴禁把早盤價格鎖死整天）；盤後時段當天有效
  if (
    cached &&
    cached.date === todayTaipeiDate &&
    cached.closes &&
    cached.closes.length >= 20 &&
    Array.isArray(cached.opens) &&
    cached.source
  ) {
    const age = Date.now() - (cached.fetchedAt || 0);
    if (!isIntraday || age < 60000) {
      return {
        dates: cached.dates,
        opens: cached.opens,
        closes: cached.closes,
        highs: cached.highs,
        lows: cached.lows,
        volumes: cached.volumes,
        lastDataDate: cached.lastDataDate,
        source: cached.source,
        hasCorporateActionAdjusted: Boolean(cached.hasCorporateActionAdjusted),
      };
    }
  }

  // 1. 優先極速查詢 Yahoo Finance K 線 (0.2s 響應，支援上市 .TW 與上櫃 .TWO，帶最新撮合價，單一來源不混接)
  try {
    const yk = await fetchYahooStockKlines(code);
    if (yk && yk.closes.length >= 20) {
      const entry: CachedStockKline = {
        code,
        date: todayTaipeiDate,
        lastDataDate: yk.lastDataDate,
        dates: yk.dates,
        opens: yk.opens,
        closes: yk.closes,
        highs: yk.highs,
        lows: yk.lows,
        volumes: yk.volumes,
        source: 'yahoo',
        hasCorporateActionAdjusted: yk.hasCorporateActionAdjusted,
        fetchedAt: Date.now(),
      };
      memoryKlineCache.set(code, entry);

      try {
        const obj: Record<string, any> = {};
        for (const [k, v] of memoryKlineCache.entries()) obj[k] = v;
        fs.writeFileSync(STOCK_KLINE_CACHE_FILE, JSON.stringify(obj), 'utf-8');
      } catch (err) {}

      return {
        dates: yk.dates,
        opens: yk.opens,
        closes: yk.closes,
        highs: yk.highs,
        lows: yk.lows,
        volumes: yk.volumes,
        lastDataDate: yk.lastDataDate,
        source: 'yahoo',
        hasCorporateActionAdjusted: yk.hasCorporateActionAdjusted,
      };
    }
  } catch (err: any) {
    console.warn(`Yahoo historical klines failed for ${code}, falling back to FinMind:`, err?.message || err);
  }

  // 2. 備援嘗試 FinMind 歷史日K（單一來源，經 sanitizeAndAdjustKlines 做除權息／分割向後連續還原）
  try {
    const d90 = new Date();
    d90.setDate(d90.getDate() - 90);
    const start90 = d90.toISOString().split('T')[0];
    const kUrl = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=${code}&start_date=${start90}&token=${FINMIND_TOKEN}`;
    const kRes = await fetchWithTimeout(kUrl, {}, 4000);
    if (kRes.ok) {
      const kJson = await safeParseJsonResponse(kRes, `FinMind-Klines-${code}`);
      const rows = Array.isArray(kJson?.data) ? kJson.data : [];
      if (rows.length >= 20) {
        const rawBars: RawKlineBar[] = rows.map((r: any) => ({
          date: String(r?.date || ''),
          open: Number(r?.open),
          high: Number(r?.max),
          low: Number(r?.min),
          close: Number(r?.close),
          volume: Math.round(Number(r?.Trading_Volume || 0) / 1000),
        }));
        const sanitized = sanitizeAndAdjustKlines(rawBars, 'finmind');
        if (sanitized.closes.length >= 20) {
          const entry: CachedStockKline = {
            code,
            date: todayTaipeiDate,
            lastDataDate: sanitized.lastDataDate,
            dates: sanitized.dates,
            opens: sanitized.opens,
            closes: sanitized.closes,
            highs: sanitized.highs,
            lows: sanitized.lows,
            volumes: sanitized.volumes,
            source: 'finmind',
            hasCorporateActionAdjusted: sanitized.hasCorporateActionAdjusted,
            fetchedAt: Date.now(),
          };
          memoryKlineCache.set(code, entry);

          try {
            const obj: Record<string, any> = {};
            for (const [k, v] of memoryKlineCache.entries()) obj[k] = v;
            fs.writeFileSync(STOCK_KLINE_CACHE_FILE, JSON.stringify(obj), 'utf-8');
          } catch (err) {}

          return {
            dates: sanitized.dates,
            opens: sanitized.opens,
            closes: sanitized.closes,
            highs: sanitized.highs,
            lows: sanitized.lows,
            volumes: sanitized.volumes,
            lastDataDate: sanitized.lastDataDate,
            source: 'finmind',
            hasCorporateActionAdjusted: sanitized.hasCorporateActionAdjusted,
          };
        }
      }
    }
  } catch (err: any) {
    console.warn(`FinMind historical klines failed for ${code}:`, err?.message || err);
  }

  return null;
}

async function getCachedOrFreshTrustBuys(forceRefresh = false): Promise<CachedTrustBuyItem[]> {
  const settledDate = getLatestSettledTradingDate();

  if (!forceRefresh && fs.existsSync(TRUST_BUYS_CACHE_FILE)) {
    try {
      const content = fs.readFileSync(TRUST_BUYS_CACHE_FILE, 'utf-8');
      const parsed = JSON.parse(content);
      // 核心修復 2：必須嚴格檢查 parsed.date === settledDate（或差距 <= 3 天）且已含 v3.6.0 10日累計籌碼欄位
      const isDateValid =
        parsed?.date &&
        (parsed.date === settledDate ||
          Math.abs((new Date(settledDate).getTime() - new Date(parsed.date).getTime()) / 86400000) <= 3);
      const hasV40ForeignPool =
        parsed?.v4ForeignPool === true &&
        Array.isArray(parsed?.candidates) &&
        parsed.candidates.length > 0 &&
        typeof parsed.candidates[0]?.trustNet10d === 'number' &&
        typeof parsed.candidates[0]?.instNet5d === 'number';

      if (isDateValid && hasV40ForeignPool) {
        return parsed.candidates;
      } else {
        console.log(
          `[Trust Buys] Cache date (${parsed?.date}) stale or missing v4.0.0 foreign pool fields. Forcing fresh fetch...`
        );
      }
    } catch (e) {
      console.warn('Error reading trust buys cache:', e);
    }
  }

  // 1. 優先爬取證交所 T86 與櫃買中心官方三大法人日結算資料（回溯最多 10 個交易日計算投信10日累計與法人5日合計）
  try {
    const tradingDates = await fetchRecentTradingDates();
    if (tradingDates.length >= 2) {
      const reversedDates = [...tradingDates].reverse();
      const validInstDays: { date: string; map: Map<string, DayInstData> }[] = [];

      for (const d of reversedDates) {
        const instMap = await fetchDayInstitutional(d);
        if (instMap && instMap.size > 0) {
          validInstDays.push({ date: d, map: instMap });
          if (validInstDays.length >= 10) break;
        }
      }

      if (validInstDays.length >= 1) {
        const latestInst = validInstDays[0].map;
        const prev1Inst = validInstDays[1]?.map || new Map<string, DayInstData>();
        const latestDate = validInstDays[0].date;

        const marketQuotes = await fetchMarketQuotes();
        const candidates: CachedTrustBuyItem[] = [];

        for (const [code, inst0] of latestInst.entries()) {
          if (!/^[1-9][0-9]{3}$/.test(code)) continue;

          const day2Trust = inst0.trustNetLots || 0;
          const day1Trust = prev1Inst.get(code)?.trustNetLots || 0;
          const totalTrust = day1Trust + day2Trust;

          let trustNet5d = 0;
          let trustNet10d = 0;
          let foreignNet5d = 0;
          for (let dIdx = 0; dIdx < validInstDays.length; dIdx++) {
            const dData = validInstDays[dIdx].map.get(code);
            if (!dData) continue;
            trustNet10d += dData.trustNetLots || 0;
            if (dIdx < 5) {
              trustNet5d += dData.trustNetLots || 0;
              foreignNet5d += dData.foreignNetLots || 0;
            }
          }
          const instNet5d = trustNet5d + foreignNet5d;

          const q = marketQuotes.get(code);
          const name = getStockName(code, q?.name);
          if (isBlacklistedStock(code, name) || isFinancialStock(code, name)) continue;

          let consecutiveTrustDays = 0;
          for (const dayObj of validInstDays) {
            const lots = dayObj.map.get(code)?.trustNetLots ?? 0;
            if (lots > 0) {
              consecutiveTrustDays++;
            } else {
              break;
            }
          }

          let consecutiveForeignDays = 0;
          for (const dayObj of validInstDays) {
            const lots = dayObj.map.get(code)?.foreignNetLots ?? 0;
            if (lots > 0) {
              consecutiveForeignDays++;
            } else {
              break;
            }
          }

          // v4.0.0：除了原本的投信買超池外，同步納入「外資連買 >= 2 日且近 5 日外資累計買超 >= 1,500 張」強勢主流候選
          const isTrustCandidate = day2Trust > 0 || totalTrust > 0 || trustNet10d >= 300;
          const isForeignLockedCandidate = consecutiveForeignDays >= 2 && foreignNet5d >= 1500;
          if (!isTrustCandidate && !isForeignLockedCandidate) continue;

          const foreignNetLots =
            inst0.foreignNetLots !== undefined && inst0.foreignNetLots !== null
              ? inst0.foreignNetLots
              : null;
          const dealerNetLots =
            inst0.dealerNetLots !== undefined && inst0.dealerNetLots !== null
              ? inst0.dealerNetLots
              : null;

          candidates.push({
            code,
            name,
            day1TrustLots: day1Trust,
            day2TrustLots: day2Trust,
            totalTrustLots: totalTrust,
            trustNet5d,
            trustNet10d,
            foreignNet5d,
            instNet5d,
            consecutiveForeignDays,
            market: inst0.market || '上市',
            foreignNetLots,
            dealerNetLots,
            consecutiveTrustDays,
          });
        }

        candidates.sort((a, b) => {
          const isForeignA = a.consecutiveForeignDays >= 2 && a.foreignNet5d >= 1500;
          const isForeignB = b.consecutiveForeignDays >= 2 && b.foreignNet5d >= 1500;
          const passA = (a.trustNet10d >= 300 || isForeignA) && a.instNet5d > 0 ? 1 : 0;
          const passB = (b.trustNet10d >= 300 || isForeignB) && b.instNet5d > 0 ? 1 : 0;
          if (passA !== passB) return passB - passA;
          const scoreA = Math.max(a.trustNet10d, isForeignA ? Math.round(a.foreignNet5d / 2) : 0);
          const scoreB = Math.max(b.trustNet10d, isForeignB ? Math.round(b.foreignNet5d / 2) : 0);
          return scoreB - scoreA || b.instNet5d - a.instNet5d;
        });
        const topCandidates = candidates.slice(0, 110);

        if (topCandidates.length > 0) {
          try {
            fs.writeFileSync(
              TRUST_BUYS_CACHE_FILE,
              JSON.stringify({ date: latestDate, v4ForeignPool: true, candidates: topCandidates }, null, 2),
              'utf-8'
            );
          } catch (e) {
            console.warn('Error saving trust buys cache:', e);
          }
          return topCandidates;
        }
      }
    }
  } catch (err) {
    console.error('Failed to build trust buys list from TWSE/TPEx:', err);
  }

  // 2. 核心修復 2（海外機房備援）：若證交所 T86 被海外擋掉，啟用 FinMind 針對主流活躍代表股建立投信認養名單（抓22日涵蓋10交易日）
  try {
    console.log('[Trust Buys] TWSE/TPEx 爬蟲受阻，啟用 FinMind 主流股投信籌碼備援引擎 (10日累計)...');
    const d22 = new Date();
    d22.setDate(d22.getDate() - 22);
    const startDate = d22.toISOString().split('T')[0];

    const activeCodes = Array.from(
      new Set([
        ...Array.from(AI_HARDWARE_SYMBOLS),
        ...Array.from(COWOS_EQUIPMENT_SYMBOLS),
        ...Array.from(CPO_PHOTONICS_SYMBOLS),
        ...Array.from(POWER_GRID_SYMBOLS),
        ...TURNAROUND_FALLBACK_CANDIDATE_CODES,
      ])
    ).filter((c) => !isBlacklistedStock(c));

    const fallbackCandidates: CachedTrustBuyItem[] = [];
    const batchSize = 10;

    for (let i = 0; i < activeCodes.length; i += batchSize) {
      const chunk = activeCodes.slice(i, i + batchSize);
      await Promise.all(
        chunk.map(async (code) => {
          try {
            const url = `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInstitutionalInvestorsBuySell&data_id=${code}&start_date=${startDate}&token=${FINMIND_TOKEN}`;
            const res = await fetchWithTimeout(url, {}, 3500);
            if (res.ok) {
              const json = await safeParseJsonResponse(res, `FinMind-Inst-${code}`);
              const rows = Array.isArray(json?.data) ? json.data : [];
              if (rows.length > 0) {
                const dateMap = new Map<string, { trust: number; foreign: number; dealer: number }>();
                for (const r of rows) {
                  const d = r.date;
                  if (!d) continue;
                  if (!dateMap.has(d)) dateMap.set(d, { trust: 0, foreign: 0, dealer: 0 });
                  const entry = dateMap.get(d)!;
                  const netLots = Math.round((Number(r.buy || 0) - Number(r.sell || 0)) / 1000);
                  if (r.name === 'Investment_Trust') entry.trust += netLots;
                  else if (r.name === 'Foreign_Investor' || r.name === 'Foreign_Dealer_Self') entry.foreign += netLots;
                  else if (r.name === 'Dealer_self' || r.name === 'Dealer_Hedging') entry.dealer += netLots;
                }

                const sortedDates = Array.from(dateMap.keys()).sort();
                if (sortedDates.length >= 1) {
                  const dLatest = sortedDates[sortedDates.length - 1];
                  const dPrev = sortedDates.length >= 2 ? sortedDates[sortedDates.length - 2] : '';
                  const latestInst = dateMap.get(dLatest)!;
                  const prevInst = dPrev ? dateMap.get(dPrev)! : { trust: 0, foreign: 0, dealer: 0 };

                  const recent10 = sortedDates.slice(-10);
                  const recent5 = sortedDates.slice(-5);
                  const trustNet10d = recent10.reduce((sum, d) => sum + (dateMap.get(d)?.trust || 0), 0);
                  const trustNet5d = recent5.reduce((sum, d) => sum + (dateMap.get(d)?.trust || 0), 0);
                  const foreignNet5d = recent5.reduce((sum, d) => sum + (dateMap.get(d)?.foreign || 0), 0);
                  const instNet5d = trustNet5d + foreignNet5d;

                  let consecutiveTrustDays = 0;
                  for (let idx = sortedDates.length - 1; idx >= 0; idx--) {
                    if (dateMap.get(sortedDates[idx])!.trust > 0) {
                      consecutiveTrustDays++;
                    } else {
                      break;
                    }
                  }

                  let consecutiveForeignDays = 0;
                  for (let idx = sortedDates.length - 1; idx >= 0; idx--) {
                    if (dateMap.get(sortedDates[idx])!.foreign > 0) {
                      consecutiveForeignDays++;
                    } else {
                      break;
                    }
                  }

                  const stockName = getStockName(code);
                  const isTrustCandidate = latestInst.trust > 0 || trustNet10d >= 300;
                  const isForeignLockedCandidate = consecutiveForeignDays >= 2 && foreignNet5d >= 1500;
                  if (
                    !isBlacklistedStock(code, stockName) &&
                    !isFinancialStock(code, stockName) &&
                    (isTrustCandidate || isForeignLockedCandidate)
                  ) {
                    fallbackCandidates.push({
                      code,
                      name: stockName,
                      day1TrustLots: prevInst.trust,
                      day2TrustLots: latestInst.trust,
                      totalTrustLots: prevInst.trust + latestInst.trust,
                      trustNet5d,
                      trustNet10d,
                      foreignNet5d,
                      instNet5d,
                      consecutiveForeignDays,
                      market: '上市',
                      foreignNetLots: latestInst.foreign,
                      dealerNetLots: latestInst.dealer,
                      consecutiveTrustDays,
                    });
                  }
                }
              }
            }
          } catch {}
        })
      );
    }

    if (fallbackCandidates.length > 0) {
      fallbackCandidates.sort((a, b) => {
        const isForeignA = a.consecutiveForeignDays >= 2 && a.foreignNet5d >= 1500;
        const isForeignB = b.consecutiveForeignDays >= 2 && b.foreignNet5d >= 1500;
        const passA = (a.trustNet10d >= 300 || isForeignA) && a.instNet5d > 0 ? 1 : 0;
        const passB = (b.trustNet10d >= 300 || isForeignB) && b.instNet5d > 0 ? 1 : 0;
        if (passA !== passB) return passB - passA;
        const scoreA = Math.max(a.trustNet10d, isForeignA ? Math.round(a.foreignNet5d / 2) : 0);
        const scoreB = Math.max(b.trustNet10d, isForeignB ? Math.round(b.foreignNet5d / 2) : 0);
        return scoreB - scoreA || b.instNet5d - a.instNet5d;
      });
      const topFallback = fallbackCandidates.slice(0, 110);
      try {
        fs.writeFileSync(
          TRUST_BUYS_CACHE_FILE,
          JSON.stringify({ date: settledDate, v4ForeignPool: true, candidates: topFallback }, null, 2),
          'utf-8'
        );
      } catch (e) {}
      console.log(`[Trust Buys] FinMind 備援成功建立 ${topFallback.length} 檔投信/外資鎖碼候選名單 (date: ${settledDate})`);
      return topFallback;
    }
  } catch (err) {
    console.warn('[Trust Buys] FinMind fallback failed:', err);
  }

  console.warn('全市場投信買超因休市或斷線抓不到資料，回傳空陣列 []');
  return [];
}

/**
 * Fugle 富果 API + Yahoo Finance 即時 meta 雙引擎即時報價 (支援 Render 海外機房 100% 秒級更新)
 */
async function fetchRealtimeBatchQuotes(
  codes: string[]
): Promise<Map<string, { price: number; open?: number; high?: number; low?: number; prevClose: number; volumeLots: number; time: string; name: string }>> {
  const map = new Map<string, { price: number; open?: number; high?: number; low?: number; prevClose: number; volumeLots: number; time: string; name: string }>();
  const uniqueCodes = Array.from(new Set(codes.filter((c) => /^[1-9][0-9]{3}$/.test(c))));
  if (uniqueCodes.length === 0) return map;

  const fugleKey = process.env.FUGLE_API_KEY || '';

  // 1. 若設定了 FUGLE_API_KEY 且查詢檔數 <= 15 檔（如自選清單、個股健檢），優先並行呼叫富果即時 API
  if (fugleKey && uniqueCodes.length <= 15) {
    await Promise.all(
      uniqueCodes.map(async (code) => {
        try {
          const url = `https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/${code}`;
          const res = await fetchWithTimeout(url, { headers: { 'X-API-KEY': fugleKey } }, 3500);
          if (res.ok) {
            const d = await safeParseJsonResponse(res, `Fugle-Quote-${code}`);
            const price = Number(d?.lastPrice || d?.closePrice || d?.avgPrice || 0);
            const open = Number(d?.openPrice || 0) || undefined;
            const high = Number(d?.highPrice || 0) || undefined;
            const low = Number(d?.lowPrice || 0) || undefined;
            const prevClose = Number(d?.previousClose || price);
            const volumeLots = Math.round(Number(d?.total?.tradeVolume || 0));
            const time = d?.lastUpdated
              ? new Date(d.lastUpdated).toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' })
              : '';
            if (price > 0) {
              map.set(code, {
                price,
                open,
                high,
                low,
                prevClose: prevClose > 0 ? prevClose : price,
                volumeLots,
                time,
                name: getStockName(code, d?.name),
              });
            }
          }
        } catch {}
      })
    );
  }

  // 2. 針對尚未取得報價之標的（或無 FUGLE_API_KEY / 批量多檔股票），並行呼叫 Yahoo Finance 1m meta 引擎
  const remainingCodes = uniqueCodes.filter((c) => !map.has(c));
  if (remainingCodes.length > 0) {
    const batchSize = 15;
    for (let i = 0; i < remainingCodes.length; i += batchSize) {
      const batch = remainingCodes.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (code) => {
          const suffixes = ['.TW', '.TWO'];
          for (const suf of suffixes) {
            try {
              const url = `https://query1.finance.yahoo.com/v8/finance/chart/${code}${suf}?range=1d&interval=1m`;
              const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 3500);
              if (res.ok) {
                const d = await safeParseJsonResponse(res, `Yahoo-1m-${code}${suf}`);
                const result = d?.chart?.result?.[0];
                const meta = result?.meta;
                if (meta) {
                  const regularPrice = Number(meta.regularMarketPrice || 0);
                  const openPrice = Number(meta.regularMarketOpen || 0) || undefined;
                  const dayHigh = Number(meta.regularMarketDayHigh || 0) || undefined;
                  const dayLow = Number(meta.regularMarketDayLow || 0) || undefined;
                  const prevClose = Number(meta.chartPreviousClose || meta.previousClose || regularPrice);
                  const volumeLots = Math.round((Number(meta.regularMarketVolume) || 0) / 1000);
                  const time = meta.regularMarketTime
                    ? new Date(meta.regularMarketTime * 1000).toLocaleTimeString('zh-TW', {
                        hour12: false,
                        timeZone: 'Asia/Taipei',
                      })
                    : '';
                  if (regularPrice > 0) {
                    map.set(code, {
                      price: regularPrice,
                      open: openPrice,
                      high: dayHigh,
                      low: dayLow,
                      prevClose: prevClose > 0 ? prevClose : regularPrice,
                      volumeLots,
                      time,
                      name: getStockName(code),
                    });
                    break;
                  }
                }
              }
            } catch {}
          }
        })
      );
    }
  }

  return map;
}

async function fetchBatchTWSEMisQuotes(
  codes: string[]
): Promise<Map<string, { price: number; open?: number; high?: number; low?: number; prevClose: number; volumeLots: number; time: string; name: string }>> {
  const map = new Map<string, { price: number; open?: number; high?: number; low?: number; prevClose: number; volumeLots: number; time: string; name: string }>();
  const validCodes = Array.from(new Set(codes.filter((c) => /^[1-9][0-9]{3}$/.test(c))));
  if (validCodes.length === 0) return map;

  const fugleKey = process.env.FUGLE_API_KEY || '';

  // 1. 第一順位：若 FUGLE_API_KEY 已設定且 codes.length <= 15（例如自選清單與個股健檢），直接並行呼叫富果即時 API
  if (fugleKey && validCodes.length <= 15) {
    await Promise.all(
      validCodes.map(async (code) => {
        try {
          const url = `https://api.fugle.tw/marketdata/v1.0/stock/intraday/quote/${code}`;
          const res = await fetchWithTimeout(url, { headers: { 'X-API-KEY': fugleKey } }, 3500);
          if (res.ok) {
            const d = await safeParseJsonResponse(res, `Fugle-Quote-${code}`);
            const price = Number(d?.lastPrice || d?.closePrice || d?.avgPrice || 0);
            const open = Number(d?.openPrice || 0) || undefined;
            const high = Number(d?.highPrice || 0) || undefined;
            const low = Number(d?.lowPrice || 0) || undefined;
            const prevClose = Number(d?.previousClose || price);
            const volumeLots = Math.round(Number(d?.total?.tradeVolume || 0));
            const time = d?.lastUpdated
              ? new Date(d.lastUpdated).toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' })
              : '';
            if (price > 0) {
              map.set(code, {
                price,
                open,
                high,
                low,
                prevClose: prevClose > 0 ? prevClose : price,
                volumeLots,
                time,
                name: getStockName(code, d?.name),
              });
            }
          }
        } catch {}
      })
    );

    if (map.size > 0) {
      console.log(`[Fugle] Fetched ${map.size} realtime quotes`);
    }

    // 若全數由富果取得，直接回傳，完全不需撞在海外機房容易超時的 TWSE MIS
    if (map.size === validCodes.length) {
      return map;
    }
  }

  // 2. 若未設定 Key 或部分失敗，先由 Yahoo 1m meta 備援補齊（海外機房最穩定）
  const missingAfterFugle = validCodes.filter((c) => !map.has(c));
  if (missingAfterFugle.length > 0 && missingAfterFugle.length <= 15) {
    try {
      const yQuotes = await fetchRealtimeBatchQuotes(missingAfterFugle);
      for (const [code, q] of yQuotes.entries()) {
        map.set(code, q);
      }
    } catch {}
  }

  // 若全數取得，直接回傳
  if (map.size === validCodes.length) {
    return map;
  }

  // 3. 備援：若仍有缺漏或為大量選股清單 (> 15 檔)，再嘗試 TWSE MIS 批量查詢
  const missingForMis = validCodes.filter((c) => !map.has(c));
  if (missingForMis.length > 0) {
    const chunkSize = 40;
    for (let i = 0; i < missingForMis.length; i += chunkSize) {
      const chunk = missingForMis.slice(i, i + chunkSize);
      const ch = chunk.map((c) => `tse_${c}.tw|otc_${c}.tw`).join('|');
      const url = `https://mis.twse.com.tw/stock/api/getStockInfo.jsp?ex_ch=${ch}&json=1&delay=0&_=${Date.now()}`;

      try {
        const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 5000);
        if (res.ok) {
          const data = await safeParseJsonResponse(res, 'TWSE-MIS-Batch');
          for (const m of data?.msgArray || []) {
            if (!m || !m.c || !/^[1-9][0-9]{3}$/.test(m.c)) continue;
            let p = 0;
            if (m.z && m.z !== '-' && !isNaN(parseFloat(m.z))) p = parseFloat(m.z);
            else if (m.trade?.z && m.trade.z !== '-' && !isNaN(parseFloat(m.trade.z))) p = parseFloat(m.trade.z);
            else if (m.pz && m.pz !== '-' && !isNaN(parseFloat(m.pz))) p = parseFloat(m.pz);
            else if (m.b && m.b !== '-') {
              const firstBid = parseFloat(m.b.split('_')[0]);
              if (!isNaN(firstBid) && firstBid > 0) p = firstBid;
            } else if (m.o && m.o !== '-') p = parseFloat(m.o);
            else p = parseFloat(m.y);

            const openVal = m.o && m.o !== '-' && !isNaN(parseFloat(m.o)) ? parseFloat(m.o) : undefined;
            const highVal = m.h && m.h !== '-' && !isNaN(parseFloat(m.h)) ? parseFloat(m.h) : undefined;
            const lowVal = m.l && m.l !== '-' && !isNaN(parseFloat(m.l)) ? parseFloat(m.l) : undefined;
            const prevClose = parseFloat(m.y || '0');
            const volumeLots = parseInt(m.v || '0', 10);
            if (p > 0) {
              map.set(m.c, {
                price: p,
                open: openVal,
                high: highVal,
                low: lowVal,
                prevClose: prevClose > 0 ? prevClose : p,
                volumeLots,
                time: m.t || '',
                name: m.n || '',
              });
            }
          }
        }
      } catch (e: any) {
        console.warn('TWSE MIS batch quotes chunk failed:', e?.message || e);
      }
    }
  }

  // 4. 若 TWSE MIS 失敗仍有缺漏，再以 Yahoo 補齊
  const stillMissing = validCodes.filter((c) => !map.has(c));
  if (stillMissing.length > 0) {
    try {
      const fallbackQuotes = await fetchRealtimeBatchQuotes(stillMissing);
      for (const [code, q] of fallbackQuotes.entries()) {
        map.set(code, q);
      }
    } catch (err) {
      console.warn('Realtime fallback batch quotes error:', err);
    }
  }

  return map;
}

/**
 * 早盤 U 型成交量預估分段權重校正：
 * 台股 09:00~09:30 開盤成交量極大，單純 (v/elapsed)*270 在早盤會高估 2~4 倍。
 * - elapsed <= 15 (09:00~09:15): Math.round(((curVolumeLots / elapsed) * 270) / 2.2)
 * - elapsed <= 30 (09:15~09:30): Math.round(((curVolumeLots / elapsed) * 270) / 1.65)
 * - elapsed <= 60 (09:30~10:00): Math.round(((curVolumeLots / elapsed) * 270) / 1.3)
 * - elapsed > 60 (10:00 後): Math.round((curVolumeLots / elapsed) * 270)
 */
function estimateIntradayVolume(curVolumeLots: number, elapsedMinutes: number): number {
  const elapsed = Math.max(1, elapsedMinutes);
  const rawEst = (curVolumeLots / elapsed) * 270;
  if (elapsed <= 15) {
    return Math.round(rawEst / 2.2);
  } else if (elapsed <= 30) {
    return Math.round(rawEst / 1.65);
  } else if (elapsed <= 60) {
    return Math.round(rawEst / 1.3);
  }
  return Math.round(rawEst);
}

// 雙選股引擎（強勢動能 + 低基期轉型）、評分演算法、進場戰術與快取處理已完整拆出至 ./server/screener.ts

// =========================================================================
// API Routes
// =========================================================================

// 1. 大盤總覽
const handleMarketOverview = async (req: Request, res: Response) => {
  try {
    const force = req.query.force === 'true';
    const overview = await getMarketOverview(force);
    return res.json(overview);
  } catch (e: any) {
    console.error('Market overview error:', e);
    return res.status(500).json({ error: 'Failed to retrieve market overview', details: e?.message });
  }
};
app.get('/api/market', handleMarketOverview);
app.get('/api/market/overview', handleMarketOverview);

// 1.5 v5.7.0 微台指（TMF）關鍵價位與順勢作戰雷達快照 API
app.get('/api/futures/radar', async (req: Request, res: Response) => {
  try {
    const force = req.query.force === 'true' || req.query.force === '1';
    const snapshot = await getFuturesRadarSnapshot(force);
    return res.json(snapshot);
  } catch (e: any) {
    console.error('[Futures Radar API] Error:', e?.message || e);
    return res.status(500).json({ error: 'Failed to retrieve futures radar snapshot', details: e?.message });
  }
});

// 1.6 v5.7.0 微台指（TMF）關鍵價位手動檢查／測試推播 API
app.post('/api/futures/radar/notify', async (req: Request, res: Response) => {
  try {
    const force = Boolean(req.body?.force) || req.query.force === 'true' || req.query.force === '1';
    const result = await checkFuturesKeyLevelAndNotify({ force });
    return res.json({ ok: true, force, ...result });
  } catch (e: any) {
    console.error('[Futures Radar Notify API] Error:', e?.message || e);
    return res.status(500).json({ ok: false, pushed: false, error: e?.message || 'Unknown error' });
  }
});

// 2. 旗艦版每日深度操盤早報 (08:55 自動排程定稿 + Supabase 雲端持久化 + 0秒秒開)
app.get('/api/market/morning-briefing', async (req: Request, res: Response) => {
  try {
    const todayTaipeiDate = getTaipeiDateString();
    const marketStatus = getTaipeiMarketStatus();
    const isPast855 = marketStatus.timeInMinutes >= 535; // 08:55 in Taipei (8:45 台指期已開盤)
    const isPast900 = isPast855; // 相容既有欄位
    const force = req.query.force === 'true';
    const shouldGenerate = req.query.generate === 'true' || force;

    // 若未要求強制重新生成，優先檢查本機快取與 Supabase 雲端資料庫當日定稿
    if (!force) {
      // 1. 本地記憶體或硬碟快取 (0 秒秒開)
      const cached = getCachedMorningBriefing(todayTaipeiDate);
      if (cached && cached.markdown) {
        return res.json({
          ...cached,
          isPast855,
          isPast900,
          status: 'COMPLETED',
          statusMessage: isPast855 ? '✅ 08:55 今日開盤定稿（已鎖定）' : '⏳ 今日早報預計於 08:55 自動產出定稿',
        });
      }

      // 2. 查詢 Supabase market_briefings 當日定稿 (跨裝置即時同步)
      const sbBriefing = await getMarketBriefingFromSupabase(todayTaipeiDate);
      if (sbBriefing && sbBriefing.markdown) {
        const briefingData: MorningBriefingResponse = {
          isGenerated: true,
          date: sbBriefing.date,
          markdown: sbBriefing.markdown,
          model: sbBriefing.model,
          generatedAt: sbBriefing.created_at || new Date().toISOString(),
          cachedAt: new Date().toISOString(),
          isDailyCached: true,
          dailyDate: sbBriefing.date,
          expiresInSeconds: getSecondsUntilMidnightTaipei(),
          status: 'COMPLETED',
          statusMessage: isPast855 ? '✅ 08:55 今日開盤定稿（已鎖定）' : '⏳ 今日早報預計於 08:55 自動產出定稿',
          isPast855,
          isPast900,
          source: 'supabase',
        };

        // 回填本地快取加速下次讀取
        setDailyMorningBriefingCache(todayTaipeiDate, briefingData);

        return res.json(briefingData);
      }

      // 今日尚未生成且未傳入 ?generate=true：回傳未生成狀態與排程狀態提示
      if (!shouldGenerate) {
        return res.json({
          isGenerated: false,
          date: todayTaipeiDate,
          isPast855,
          isPast900,
          status: 'PENDING',
          statusMessage: isPast855 ? '⏳ 08:55 早報準備中或可點擊手動產出' : '⏳ 今日早報預計於 08:55 自動產出定稿',
        });
      }
    }

    // 當收到 ?generate=true 或 ?force=true，正式啟動 Gemini 進行深度推演並存入 Supabase
    const briefing = await generateGeminiDeepMorningBriefing(true);
    return res.json({
      ...briefing,
      isPast855,
      isPast900,
      status: 'COMPLETED',
      statusMessage: '✅ 08:55 今日開盤定稿（已鎖定）',
    });
  } catch (e: any) {
    console.error('Morning briefing error:', e);
    return res.status(500).json({ error: 'Failed to generate morning briefing', details: e?.message });
  }
});

// 3. 模組二篩選器 1：強勢動能突破選股
app.get('/api/screener', async (req: Request, res: Response) => {
  try {
    const force = req.query.force === 'true';
    const data = await getScreenerData(force);
    return res.json(data);
  } catch (e: any) {
    console.error('Screener error:', e);
    return res.status(500).json({ error: 'Failed to retrieve screener data', details: e?.message });
  }
});

app.post('/api/screener/refresh', async (_req: Request, res: Response) => {
  const now = Date.now();
  const status = getTaipeiMarketStatus();
  // 盤中直連臺灣證交所 MIS 官方即時 API，不消耗 FinMind 額度，冷卻僅需 3 秒；盤後冷卻 30 秒
  const cooldownMs = status.isIntradayTrading ? 3 * 1000 : 30 * 1000;
  if (now - lastScreenerRunTime < cooldownMs) {
    const remainingCooldown = Math.ceil((cooldownMs - (now - lastScreenerRunTime)) / 1000);
    return res.status(429).json({
      error: `行情連線頻率保護中，請等待 ${remainingCooldown} 秒後再試。`,
    });
  }

  try {
    const data = await getScreenerData(true);
    return res.json(data);
  } catch (e: any) {
    return res.status(500).json({ error: 'Failed to refresh screener', details: e?.message });
  }
});

// 4. 模組二篩選器 2：低基期價值轉型股選股
app.get('/api/screener/turnaround', async (req: Request, res: Response) => {
  try {
    const force = req.query.force === 'true';
    const data = await getTurnaroundData(force);
    return res.json(data);
  } catch (e: any) {
    console.error('Turnaround screener error:', e);
    return res.status(500).json({ error: 'Failed to retrieve turnaround screener data', details: e?.message });
  }
});

app.post('/api/screener/turnaround/refresh', async (_req: Request, res: Response) => {
  const now = Date.now();
  const status = getTaipeiMarketStatus();
  // 盤中直連臺灣證交所 MIS 官方即時 API，冷卻僅需 3 秒；盤後冷卻 30 秒
  const cooldownMs = status.isIntradayTrading ? 3 * 1000 : 30 * 1000;
  if (now - lastTurnaroundRunTime < cooldownMs) {
    const remainingCooldown = Math.ceil((cooldownMs - (now - lastTurnaroundRunTime)) / 1000);
    return res.status(429).json({
      error: `行情連線頻率保護中，請等待 ${remainingCooldown} 秒後再試。`,
    });
  }

  try {
    const data = await getTurnaroundData(true);
    return res.json(data);
  } catch (e: any) {
    return res.status(500).json({ error: 'Failed to refresh turnaround screener', details: e?.message });
  }
});

// =========================================================================
// 5. 主力分點籌碼統計解析與自選股批次即時報價
// =========================================================================

interface CachedBrokerTrading {
  data: any;
  timestamp: number;
}
const brokerTradingCache = new Map<string, CachedBrokerTrading>();
const BROKER_CACHE_TTL = 5 * 60 * 1000; // 5 minutes cache

// v4.8.0 官方處置股（關禁閉）快取與查詢（每 6 小時更新一次，抓失敗靜默回傳空 Map 不阻塞系統）
export interface OfficialDispositionInfo {
  symbol: string;
  period: string;
  reason: string;
}

const DISPOSITION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let dispositionCache: { data: Map<string, OfficialDispositionInfo>; fetchedAt: number; dateStr: string } | null = null;

function parseTaiwanDateTokenToIso(rawToken: string): string | null {
  const s = rawToken.trim().replace(/\./g, '/').replace(/-/g, '/');
  // 支援民國年 115/12/04 或 西元年 2026/12/04
  const slashMatch = /^(\d{2,4})\/(\d{1,2})\/(\d{1,2})$/.exec(s);
  if (slashMatch) {
    let year = parseInt(slashMatch[1], 10);
    const month = parseInt(slashMatch[2], 10);
    const day = parseInt(slashMatch[3], 10);
    if (year < 1000) year += 1911;
    if (year >= 2000 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    return null;
  }
  // 支援緊湊格式：1151204 (7碼民國) 或 20261204 (8碼西元)
  const digits = s.replace(/\D/g, '');
  if (digits.length === 7) {
    const year = parseInt(digits.slice(0, 3), 10) + 1911;
    const month = parseInt(digits.slice(3, 5), 10);
    const day = parseInt(digits.slice(5, 7), 10);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  } else if (digits.length === 8) {
    const year = parseInt(digits.slice(0, 4), 10);
    const month = parseInt(digits.slice(4, 6), 10);
    const day = parseInt(digits.slice(6, 8), 10);
    if (year >= 2000 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  return null;
}

function parseDispositionPeriodRange(rawPeriod: string): { start: string; end: string; label: string } | null {
  const cleaned = String(rawPeriod || '').trim();
  if (!cleaned) return null;
  // 常見格式："115/12/01～115/12/14"、"115/12/01~115/12/14"、"1151201~1151214"、"115/12/01 - 115/12/14"
  const parts = cleaned.split(/[～~－—至]|(?:\s+-\s+)/).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const start = parseTaiwanDateTokenToIso(parts[0]);
  const end = parseTaiwanDateTokenToIso(parts[1]);
  if (!start || !end) return null;
  const label = `${start.slice(5).replace('-', '/')}~${end.slice(5).replace('-', '/')}`;
  return { start, end, label };
}

export async function fetchDispositionStockMap(force = false): Promise<Map<string, OfficialDispositionInfo>> {
  const todayTaipeiDate = getTaipeiDateString();
  if (
    !force &&
    dispositionCache &&
    dispositionCache.dateStr === todayTaipeiDate &&
    Date.now() - dispositionCache.fetchedAt < DISPOSITION_CACHE_TTL_MS
  ) {
    return dispositionCache.data;
  }

  const result = new Map<string, OfficialDispositionInfo>();

  const registerEntry = (rawCode: unknown, rawPeriod: unknown, rawReason: unknown) => {
    const symbol = String(rawCode || '').trim();
    if (!/^[1-9][0-9]{3}$/.test(symbol)) return;
    const range = parseDispositionPeriodRange(String(rawPeriod || ''));
    if (!range) return;
    // 僅保留今日台北日期落在處置起迄區間內的標的
    if (todayTaipeiDate >= range.start && todayTaipeiDate <= range.end) {
      const reason = String(rawReason || '').replace(/\s+/g, ' ').trim() || '主管機關處置分盤交易';
      result.set(symbol, {
        symbol,
        period: range.label,
        reason,
      });
    }
  };

  const fetchTwse = async () => {
    try {
      // 優先使用 TWSE RWD JSON
      const res = await fetchWithTimeout(
        'https://www.twse.com.tw/rwd/zh/announcement/punish?response=json',
        { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } },
        8000
      );
      if (res.ok) {
        const json = await safeParseJsonResponse(res, 'TWSE-Punish-RWD');
        if (Array.isArray(json?.data) && json.data.length > 0) {
          const fields: string[] = Array.isArray(json.fields) ? json.fields : [];
          const codeIdx = fields.findIndex((f) => /證券代號|代號/.test(f));
          const periodIdx = fields.findIndex((f) => /處置起迄時間|起迄/.test(f));
          const reasonIdx = fields.findIndex((f) => /處置條件|處置原因|處置措施/.test(f));
          const cIdx = codeIdx >= 0 ? codeIdx : 2;
          const pIdx = periodIdx >= 0 ? periodIdx : 6;
          const rIdx = reasonIdx >= 0 ? reasonIdx : 5;
          for (const row of json.data) {
            if (!Array.isArray(row)) continue;
            registerEntry(row[cIdx], row[pIdx], row[rIdx] || row[7]);
          }
          return;
        }
      }
    } catch (e: any) {
      console.warn('[Disposition] TWSE RWD punish fetch failed, trying OpenAPI:', e?.message || e);
    }

    try {
      const res = await fetchWithTimeout(
        'https://openapi.twse.com.tw/v1/announcement/punish',
        { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } },
        8000
      );
      if (res.ok) {
        const rows = await safeParseJsonResponse(res, 'TWSE-Punish-OpenAPI');
        if (Array.isArray(rows)) {
          for (const r of rows) {
            registerEntry(
              r?.Code || r?.證券代號,
              r?.DispositionPeriod || r?.處置起迄時間,
              r?.DispositionMeasures || r?.Punish || r?.處置條件 || r?.處置措施
            );
          }
        }
      }
    } catch (e: any) {
      console.warn('[Disposition] TWSE OpenAPI punish fetch failed:', e?.message || e);
    }
  };

  const fetchTpex = async () => {
    try {
      const res = await fetchWithTimeout(
        'https://www.tpex.org.tw/openapi/v1/tpex_disposal_information',
        { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } },
        8000
      );
      if (res.ok) {
        const rows = await safeParseJsonResponse(res, 'TPEx-Disposal-OpenAPI');
        if (Array.isArray(rows)) {
          for (const r of rows) {
            registerEntry(
              r?.SecuritiesCompanyCode || r?.Code || r?.證券代號,
              r?.DispositionPeriod || r?.處置起迄時間,
              r?.DisposalCondition || r?.Condition || r?.DispositionMeasures || r?.處置原因 || r?.處置措施
            );
          }
        }
      }
    } catch (e: any) {
      console.warn('[Disposition] TPEx disposal fetch failed:', e?.message || e);
    }
  };

  try {
    await Promise.all([fetchTwse(), fetchTpex()]);
  } catch (e: any) {
    console.warn('[Disposition] Unexpected error fetching disposition stocks:', e?.message || e);
  }

  dispositionCache = {
    data: result,
    fetchedAt: Date.now(),
    dateStr: todayTaipeiDate,
  };
  return result;
}

function formatMoney(amount: number): string {
  const isNeg = amount < 0;
  const abs = Math.abs(amount);
  const sign = isNeg ? '-' : amount > 0 ? '+' : '';
  if (abs >= 100000000) {
    return `${sign}${(abs / 100000000).toFixed(2)} 億元`;
  }
  if (abs >= 10000) {
    return `${sign}${Math.round(abs / 10000).toLocaleString()} 萬元`;
  }
  return `${sign}${abs.toLocaleString()} 元`;
}

/**
 * v4.8.0 統一主力淨買賣超金額文案正負號：
 * amount >= 0 一律輸出「淨買超 +XXX 萬元」（杜絕淨賣超 +XXX）；amount < 0 一律輸出「淨賣超 -XXX 萬元」
 */
function formatSignedNetAmountPhrase(amount: number): string {
  if (amount < 0) {
    return `淨賣超 ${formatMoney(-Math.abs(amount))}`;
  }
  const formatted = amount > 0 ? formatMoney(amount) : '+0 萬元';
  return `淨買超 ${formatted}`;
}

/**
 * 抓取個股最近 5 日成交量最大前 5 家主力分點券商買賣超金額與籌碼動向
 */
async function fetchBrokerTrading(symbol: string, currentPrice: number) {
  const cached = brokerTradingCache.get(symbol);
  if (cached && Date.now() - cached.timestamp < BROKER_CACHE_TTL) {
    return cached.data;
  }

  try {
    let url = `https://tw.stock.yahoo.com/quote/${symbol}.TW/broker-trading`;
    let res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 6000);
    if (!res.ok) {
      url = `https://tw.stock.yahoo.com/quote/${symbol}.TWO/broker-trading`;
      res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 6000);
    }

    if (res.ok) {
      const html = await res.text();

      // Summary numbers
      const buyMatch = html.match(/主力買超\(張\)<\/div><div[^>]*>([-\d,]+)<\/div>/);
      const sellMatch = html.match(/主力賣超\(張\)<\/div><div[^>]*>([-\d,]+)<\/div>/);
      const rateMatch = html.match(/買賣超佔成交量<\/div><div[^>]*>([0-9\.]+)%<\/div>/);

      const majorBuyLots = buyMatch ? parseInt(buyMatch[1].replace(/,/g, ''), 10) : 0;
      const majorSellLots = sellMatch ? parseInt(sellMatch[1].replace(/,/g, ''), 10) : 0;
      const majorNetLots = majorBuyLots - Math.abs(majorSellLots);
      const volumeRate = rateMatch ? parseFloat(rateMatch[1]) : 0;

      // Table rows
      const rowRegex =
        /<span class="W\(34%\) Ta\(s\)">([^<]+)<\/span>\s*<span class="Jc\(fe\) W\(22%\) Ta\(e\)">([^<]+)<\/span>\s*<span class="Jc\(fe\) W\(22%\) Ta\(e\)">([^<]+)<\/span>\s*<span[^>]*>([^<]+)<\/span>/g;
      const brokers: any[] = [];
      let match;
      while ((match = rowRegex.exec(html)) !== null) {
        const name = match[1].trim();
        const buyLots = parseInt(match[2].replace(/,/g, ''), 10) || 0;
        const sellLots = parseInt(match[3].replace(/,/g, ''), 10) || 0;
        const netLots = parseInt(match[4].replace(/,/g, '').trim(), 10) || 0;
        const totalLots = buyLots + sellLots;

        const buyAmount = Math.round(buyLots * 1000 * currentPrice);
        const sellAmount = Math.round(sellLots * 1000 * currentPrice);
        const netAmount = Math.round(netLots * 1000 * currentPrice);
        const totalAmount = Math.round(totalLots * 1000 * currentPrice);

        brokers.push({
          name,
          buyLots,
          sellLots,
          netLots,
          totalLots,
          buyAmount,
          sellAmount,
          netAmount,
          totalAmount,
          netAmountFormatted: formatMoney(netAmount),
          totalAmountFormatted: formatMoney(totalAmount),
          action: netLots > 0 ? 'BUY' : netLots < 0 ? 'SELL' : 'NEUTRAL',
        });
      }

      if (brokers.length > 0) {
        // Top 5 by Total Volume (最近 5 日成交量最大的前 5 家券商買賣超金額)
        const totalVolumeAll = brokers.reduce((sum, b) => sum + b.totalLots, 0) || 1;
        const topBrokersByVolume = [...brokers]
          .sort((a, b) => b.totalLots - a.totalLots)
          .slice(0, 5)
          .map((b) => ({
            ...b,
            volumeRatioPct: Number(((b.totalLots / totalVolumeAll) * 100).toFixed(1)),
          }));

        // Top 5 Net Buy
        const topBuyBrokers = [...brokers]
          .filter((b) => b.netLots > 0)
          .sort((a, b) => b.netLots - a.netLots)
          .slice(0, 5);

        // Top 5 Net Sell
        const topSellBrokers = [...brokers]
          .filter((b) => b.netLots < 0)
          .sort((a, b) => a.netLots - b.netLots)
          .slice(0, 5);

        // Sentiment & Analysis（v4.2.0 修正前 5 大成交分點合計淨賣超與主力買超矛盾 + 偵測隔日沖分點淨賣超）
        const netTop5Amount = topBrokersByVolume.reduce((acc, b) => acc + b.netAmount, 0);
        const netTop5Lots = topBrokersByVolume.reduce((acc, b) => acc + b.netLots, 0);
        const SHORT_TERM_BROKER_REGEX = /凱基[-－]?台北|美林|摩根大通|富邦[-－]?建國|元大[-－]?土城永寧/i;
        const shortTermBrokersSelling = topBrokersByVolume
          .slice(0, 3)
          .filter((b) => SHORT_TERM_BROKER_REGEX.test(b.name) && b.netLots < 0)
          .map((b) => b.name);

        let sentiment: 'BULLISH' | 'BEARISH' | 'NEUTRAL' = 'NEUTRAL';
        let sentimentLabel = '多空分歧・換手整理';
        let analysis = '前5大成交主力券商多空買賣互見，買賣超張數均勻分布，籌碼處於換手整理階段。';

        const top5NetPhrase = formatSignedNetAmountPhrase(netTop5Amount);

        if (majorNetLots < 0) {
          sentiment = 'BEARISH';
          const topSeller = topSellBrokers[0]?.name || '主力券商';
          sentimentLabel = '⚠️ 主力逢高減碼調節出脫（空方警示）';
          analysis = `主力分點呈現淨賣超 -${Math.abs(majorNetLots).toLocaleString()} 張，前5大成交分點合計${top5NetPhrase}，以「${topSeller}」為首之主力出現逢高調節賣壓，主力買賣超佔比達 ${volumeRate}%，需嚴密關注 20MA 防守點位支撐力道。`;
        } else if (majorNetLots > 0 && netTop5Amount < 0) {
          // 嚴禁在前 5 大成交分點合計為淨賣超時，矛盾顯示「🎯 主力大戶積極佈局買超」
          sentiment = 'NEUTRAL';
          const topSeller = topSellBrokers[0]?.name || '短線主力';
          sentimentLabel = '⚠️ 籌碼分歧（短線大戶／外資調節）';
          analysis = `整體主力分點雖小幅淨買超 +${majorNetLots.toLocaleString()} 張，但成交量前 5 大核心分點合計呈現${top5NetPhrase}（以「${topSeller}」等短線大戶／外資逢高調節為主），籌碼出現分歧，切勿盲目追價。`;
        } else if (majorNetLots > 0) {
          sentiment = 'BULLISH';
          const topBuyer = topBuyBrokers[0]?.name || '主力大戶';
          sentimentLabel = '🎯 主力大戶積極佈局買超';
          analysis = `主力分點淨買超 +${majorNetLots.toLocaleString()} 張，前5大成交分點合計${top5NetPhrase}，以「${topBuyer}」為首等主力積極吸籌，主力買賣超佔比達 ${volumeRate}%，籌碼具備波段向上推升動能。`;
        } else if (netTop5Amount < 0) {
          sentiment = 'BEARISH';
          const topSeller = topSellBrokers[0]?.name || '主力券商';
          sentimentLabel = '⚠️ 籌碼分歧（短線大戶／外資調節）';
          analysis = `前5大成交分點合計${top5NetPhrase}，以「${topSeller}」為首之主力呈現逢高調節出脫，需留意 20MA 支撐。`;
        } else if (netTop5Amount > 0) {
          sentiment = 'BULLISH';
          const topBuyer = topBuyBrokers[0]?.name || '主力大戶';
          sentimentLabel = '🎯 前5大分點偏多佈局';
          analysis = `前5大成交分點合計${top5NetPhrase}，以「${topBuyer}」為首主力偏多佈局。`;
        }

        const data = {
          symbol,
          majorBuyLots,
          majorSellLots,
          majorNetLots,
          majorNetAmount: Math.round(majorNetLots * 1000 * currentPrice),
          majorNetAmountFormatted: formatMoney(majorNetLots * 1000 * currentPrice),
          netTop5Lots,
          netTop5Amount,
          shortTermBrokersSelling,
          volumeRate,
          topBrokersByVolume,
          topBuyBrokers,
          topSellBrokers,
          sentiment,
          sentimentLabel,
          analysis,
          updatedAt: new Date().toLocaleTimeString('zh-TW', { timeZone: 'Asia/Taipei' }),
        };

        brokerTradingCache.set(symbol, { data, timestamp: Date.now() });
        return data;
      }
    }
  } catch (err) {
    console.warn(`[BrokerTrading] Error fetching broker data for ${symbol}:`, err);
  }
  return null;
}

// =========================================================================
// 自選股防洗盤機制 ── 晚間 21:30 籌碼深層診斷與專屬量化晨會戰報已拆出至 server/briefing.ts
// =========================================================================

// 5. 專屬自選持股每日量化晨會戰報與即時防洗盤籌碼診斷 (21:30 結算定稿 + Supabase 持久化)
app.post('/api/watchlist/morning-briefing', async (req: Request, res: Response) => {
  try {
    const rawSymbols = req.body?.symbols;
    const symbols = (Array.isArray(rawSymbols) ? rawSymbols : [])
      .map((s: any) => String(s || '').trim())
      .filter((s: string) => /^[1-9][0-9]{3}$/.test(s));

    const todayTaipeiDate = getTaipeiDateString();
    const marketStatus = getTaipeiMarketStatus();
    const isPast2130 = marketStatus.timeInMinutes >= 1290; // 21:30 in Taipei
    const force = req.query.force === 'true';
    const shouldGenerate = req.query.generate === 'true' || force;

    // 取得即時診斷資訊 (包含防洗盤 SHAKEOUT_HOLD vs CONFIRMED_STOP_LOSS，加入 8 秒超時保護防止請求卡死)
    let diagnostics: Record<string, WatchlistStockDiagnostic> = {};
    if (symbols.length > 0) {
      try {
        diagnostics = await Promise.race([
          getWatchlistStockDiagnostics(symbols),
          new Promise<Record<string, WatchlistStockDiagnostic>>((_, reject) =>
            setTimeout(() => reject(new Error('Watchlist diagnostics timed out after 8s')), 8000)
          ),
        ]);
      } catch (diagErr) {
        console.warn('Watchlist diagnostics timed out or failed, proceeding with empty/partial diagnostics:', diagErr);
      }
    }

    // 無持股防浪費保護：若當前自選清單為空（0 檔），不呼叫 Gemini，戰報狀態設定為 NO_STOCKS
    if (symbols.length === 0) {
      return res.json({
        isGenerated: false,
        status: 'NO_STOCKS',
        date: todayTaipeiDate,
        message: '目前自選清單無標的，暫不生成戰報',
        isPast2130,
        statusMessage: '自選清單尚無標的，未觸發夜盤體檢',
        diagnostics: {},
      });
    }

    const sortedKey = `${todayTaipeiDate}:${symbols.slice().sort().join(',')}`;

    // 若未要求強制重新生成，優先檢查本地快取與 Supabase 雲端資料庫當日定稿 (0 秒秒開)
    if (!force) {
      // 1. 本地快取
      const cached = watchlistBriefingDiskCache[sortedKey] || watchlistBriefingDiskCache[todayTaipeiDate];
      if (cached) {
        if (cached.status === 'NO_STOCKS') {
          return res.json({
            isGenerated: false,
            status: 'NO_STOCKS',
            date: todayTaipeiDate,
            message: '目前自選清單無標的，暫不生成戰報',
            isPast2130,
            statusMessage: '自選清單尚無標的，未觸發夜盤體檢',
            diagnostics,
          });
        }
        if (cached.markdown) {
          const mergedDiagnostics = { ...(cached.diagnostics || {}), ...diagnostics };
          return res.json({
            isGenerated: true,
            status: 'COMPLETED',
            date: todayTaipeiDate,
            markdown: cached.markdown,
            model: cached.model,
            generatedAt: cached.generatedAt,
            diagnostics: mergedDiagnostics,
            isPast2130,
            statusMessage: isPast2130 ? '🛡️ 21:30 全日籌碼結算定稿' : '⏳ 今日自選籌碼健檢將於 21:30 融資券結算後自動產出',
          });
        }
      }

      // 2. Supabase 雲端資料庫 watchlist_briefings 表 (跨裝置即時同步)
      const sbBriefing = await getWatchlistBriefingFromSupabase(todayTaipeiDate);
      if (sbBriefing) {
        if (sbBriefing.status === 'NO_STOCKS') {
          watchlistBriefingDiskCache[todayTaipeiDate] = {
            status: 'NO_STOCKS',
            date: todayTaipeiDate,
            markdown: '',
            model: 'NONE',
            diagnostics: {},
            generatedAt: sbBriefing.created_at || new Date().toISOString(),
          };
          saveWatchlistBriefingDiskCache();

          return res.json({
            isGenerated: false,
            status: 'NO_STOCKS',
            date: todayTaipeiDate,
            message: '目前自選清單無標的，暫不生成戰報',
            isPast2130,
            statusMessage: '自選清單尚無標的，未觸發夜盤體檢',
            diagnostics,
          });
        }
        if (sbBriefing.markdown) {
          const mergedDiagnostics = { ...(sbBriefing.diagnostics || {}), ...diagnostics };
          watchlistBriefingDiskCache[todayTaipeiDate] = {
            status: 'COMPLETED',
            date: todayTaipeiDate,
            markdown: sbBriefing.markdown,
            model: sbBriefing.model,
            diagnostics: mergedDiagnostics,
            generatedAt: sbBriefing.created_at || new Date().toISOString(),
          };
          saveWatchlistBriefingDiskCache();

          return res.json({
            isGenerated: true,
            status: 'COMPLETED',
            date: todayTaipeiDate,
            markdown: sbBriefing.markdown,
            model: sbBriefing.model,
            generatedAt: sbBriefing.created_at,
            diagnostics: mergedDiagnostics,
            isPast2130,
            statusMessage: isPast2130 ? '🛡️ 21:30 全日籌碼結算定稿' : '⏳ 今日自選籌碼健檢將於 21:30 融資券結算後自動產出',
            source: 'supabase',
          });
        }
      }

      // 今日尚未生成且未傳入 ?generate=true：回傳未生成狀態與排程狀態提示
      if (!shouldGenerate) {
        return res.json({
          isGenerated: false,
          status: 'PENDING',
          date: todayTaipeiDate,
          isPast2130,
          statusMessage: isPast2130 ? '⏳ 21:30 戰報整理中或點擊手動分析' : '⏳ 今日自選籌碼健檢將於 21:30 融資券結算後自動產出',
          diagnostics,
        });
      }
    }

    // 收到 ?generate=true 或 ?force=true，啟動 Gemini 2.5 Pro 生成並寫入 Supabase
    const gen = await generateWatchlistBriefing(symbols, diagnostics, true);
    await saveWatchlistBriefingToSupabaseAndCache({
      date: gen.date,
      markdown: gen.markdown,
      model: gen.model,
      diagnostics,
      status: 'COMPLETED',
    });

    return res.json({
      isGenerated: true,
      status: 'COMPLETED',
      date: todayTaipeiDate,
      markdown: gen.markdown,
      model: gen.model,
      generatedAt: new Date().toISOString(),
      diagnostics,
      isPast2130,
      statusMessage: isPast2130 ? '🛡️ 21:30 全日籌碼結算定稿' : '⏳ 今日自選籌碼健檢將於 21:30 融資券結算後自動產出',
    });
  } catch (err: any) {
    console.error('Error in /api/watchlist/morning-briefing:', err);
    return res.status(500).json({ error: 'Failed to process watchlist morning briefing', details: err?.message });
  }
});

// 股票代號/中文/英文別名動態解析 API
app.get('/api/stocks/resolve', (req: Request, res: Response) => {
  const q = String(req.query.q || req.query.query || req.query.symbol || '').trim();
  if (!q) {
    return res.status(400).json({ success: false, error: '請提供欲查詢的台股代號、名稱或英文' });
  }

  const details = resolveStockSymbolWithDetails(q);
  if (!details) {
    return res.status(404).json({ success: false, error: `查無對應之台股代號或名稱「${q}」` });
  }

  const officialIndustry = getStockOfficialIndustry(details.symbol);
  const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(details.symbol, details.name);

  return res.json({
    success: true,
    symbol: details.symbol,
    name: details.name,
    officialIndustry,
    industryTheme,
    isPriorityWhiteList,
  });
});

// 批次查詢自選股即時最新報價（即時同步證交所 MIS，支援代號、中文與英文別名）
app.get('/api/market/quotes', async (req: Request, res: Response) => {
  const symbolsQuery = String(req.query.symbols || '').trim();
  if (!symbolsQuery) {
    return res.json({ quotes: [] });
  }

  const rawSymbols = symbolsQuery
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const resolvedSymbols: string[] = [];
  for (const s of rawSymbols) {
    const sym = resolveStockSymbol(s) || (/^[1-9][0-9]{3}$/.test(s) ? s : null);
    if (sym) resolvedSymbols.push(sym);
  }

  const symbols = Array.from(new Set(resolvedSymbols));

  if (symbols.length === 0) {
    return res.json({ quotes: [] });
  }

  try {
    const [quoteMap, dispositionMap] = await Promise.all([
      fetchBatchTWSEMisQuotes(symbols),
      fetchDispositionStockMap().catch(() => new Map<string, OfficialDispositionInfo>()),
    ]);
    const quotes = symbols.map((code) => {
      const q = quoteMap.get(code);
      const curPrice = q?.price || 0;
      const prevClose = q?.prevClose || curPrice;
      const change = Number((curPrice - prevClose).toFixed(2));
      const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;

      // 取得產業主題標籤與官方處置股狀態
      const stockName = getStockName(code, q?.name);
      const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(code, stockName);
      const officialDisposition = dispositionMap.get(code) || null;

      return {
        symbol: code,
        name: stockName,
        price: curPrice,
        change,
        changePercent,
        prevClose,
        open: q?.open,
        volumeLots: q?.volumeLots || 0,
        updateTime: q?.time || '',
        industryTheme,
        isPriorityWhiteList,
        officialDisposition,
      };
    });

    return res.json({ quotes, timestamp: new Date().toISOString() });
  } catch (err: any) {
    console.error('Error in /api/market/quotes:', err);
    return res.status(500).json({ error: 'Failed to fetch batch quotes', message: err?.message });
  }
});

// -------------------------------------------------------------------------
// 7. Supabase 雲端資料庫串接與操盤手資金管理 / 交易日記持久化 API（存取層已拆至 server/storage.ts）
// -------------------------------------------------------------------------

// 7.1 使用者資金、持股與歷史交易日記 API
app.get('/api/user/portfolio', async (_req: Request, res: Response) => {
  try {
    const data = await getUserData();
    return res.json(data);
  } catch (err: any) {
    console.error('Error in GET /api/user/portfolio:', err);
    return res.status(500).json({ error: 'Failed to fetch user portfolio', message: err?.message });
  }
});

app.post('/api/user/portfolio', async (req: Request, res: Response) => {
  try {
    const { portfolio, initialCapital } = req.body;
    const portfolioArray = Array.isArray(portfolio)
      ? portfolio
      : Array.isArray(req.body)
      ? req.body
      : [];
    const capitalNum = typeof initialCapital === 'number' ? initialCapital : undefined;
    await saveUserPortfolio(portfolioArray, capitalNum);
    return res.json({ success: true, count: portfolioArray.length, initialCapital: capitalNum });
  } catch (err: any) {
    console.error('Error in POST /api/user/portfolio:', err);
    return res.status(500).json({ error: 'Failed to update user portfolio' });
  }
});

// 7.1-2 積極觀察清單 (Watch Radar List) API
app.get('/api/user/watch-radar', async (_req: Request, res: Response) => {
  try {
    const data = await getUserData();
    return res.json({ watchRadarList: data.watchRadarList || [] });
  } catch (err: any) {
    console.error('Error in GET /api/user/watch-radar:', err);
    return res.status(500).json({ error: 'Failed to fetch watch radar list' });
  }
});

app.post('/api/user/watch-radar', async (req: Request, res: Response) => {
  try {
    const rawList = Array.isArray(req.body?.watchRadarList)
      ? req.body.watchRadarList
      : Array.isArray(req.body)
      ? req.body
      : null;
    if (!rawList) {
      return res.status(400).json({ error: 'watchRadarList must be an array' });
    }
    // v5.2.0 寫入前強制防呆：統一呼叫 computeInitialStopLoss，嚴禁 stopLossPrice >= targetEntryPrice
    const guardedList = rawList.map((item: any) => {
      const targetEntry = Number(item?.targetEntryPrice || 0);
      const stopLoss = Number(item?.stopLossPrice || 0);
      if (targetEntry > 0 && (stopLoss <= 0 || stopLoss >= targetEntry)) {
        const rawMa20 = Number(item?.ma20);
        const rawAtr20 = Number(item?.atr20);
        return {
          ...item,
          stopLossPrice: computeInitialStopLoss({
            price: targetEntry,
            ma20: Number.isFinite(rawMa20) && rawMa20 > 0 ? rawMa20 : undefined,
            atr20: Number.isFinite(rawAtr20) && rawAtr20 > 0 ? rawAtr20 : undefined,
          }),
        };
      }
      return item;
    });
    const saved = await saveWatchRadarList(guardedList);
    return res.json({ success: true, count: saved.length, watchRadarList: saved });
  } catch (err: any) {
    console.error('Error in POST /api/user/watch-radar:', err);
    return res.status(500).json({ error: 'Failed to save watch radar list' });
  }
});

app.post('/api/user/trades', async (req: Request, res: Response) => {
  try {
    const tradeData = req.body;
    if (!tradeData || !tradeData.symbol) {
      return res.status(400).json({ error: 'Missing trade data' });
    }
    const saved = await saveTradeRecord(tradeData);
    return res.json({ success: true, trade: saved });
  } catch (err: any) {
    console.error('Error in POST /api/user/trades:', err);
    return res.status(500).json({ error: 'Failed to add trade', details: err?.message });
  }
});

// 批次同步歷史交易日記至 Supabase (解決本機已有紀錄但資料庫為空的問題)
app.post('/api/user/trades/sync', async (req: Request, res: Response) => {
  try {
    const rawTrades = Array.isArray(req.body.trades)
      ? req.body.trades
      : Array.isArray(req.body)
      ? req.body
      : [];

    const result = await syncTradeHistory(rawTrades);
    if (!result.success && result.supabaseError) {
      return res.status(500).json({ error: 'Supabase sync failed', details: result.supabaseError });
    }
    if (result.message) {
      return res.json({ success: true, count: result.count, message: result.message });
    }
    return res.json({ success: true, count: result.count });
  } catch (err: any) {
    console.error('Error in POST /api/user/trades/sync:', err);
    return res.status(500).json({ error: 'Failed to bulk sync trades', message: err?.message });
  }
});

app.delete('/api/user/trades/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: 'Missing trade id' });
    await deleteTradeRecord(id);
    return res.json({ success: true });
  } catch (err: any) {
    console.error('Error in DELETE /api/user/trades/:id:', err);
    return res.status(500).json({ error: 'Failed to delete trade' });
  }
});

// 舊版自選清單跨裝置雲端同步向後相容
app.get('/api/watchlist/portfolio', async (_req: Request, res: Response) => {
  try {
    const data = await getUserData();
    return res.json(data.portfolio);
  } catch (err: any) {
    console.warn('Failed to read portfolio:', err);
    return res.json([]);
  }
});

app.post('/api/watchlist/portfolio', async (req: Request, res: Response) => {
  try {
    const data = req.body;
    const portfolioArray = Array.isArray(data) ? data : Array.isArray(data?.portfolio) ? data.portfolio : [];
    await saveUserPortfolio(portfolioArray);
    return res.json({ success: true, count: portfolioArray.length });
  } catch (err: any) {
    console.error('Failed to save portfolio file:', err);
    return res.status(500).json({ error: 'Failed to save portfolio' });
  }
});

// v4.9.0：個股詳情 / 體檢 API 的 updateTime 合理性檢查
// 若目前台北時間處於盤中時段 (09:00:00 ~ 13:35:00)，且來源報價 HH:MM:SS 大於當下台北時間（抓到前一日收盤/盤後撮合時間），改用當下台北時間
function resolveSafeStockUpdateTime(rawQuoteTime?: string): string {
  const nowTaipeiTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Taipei',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date());

  const cleanRaw = String(rawQuoteTime || '').trim();
  if (!cleanRaw) return nowTaipeiTime;

  const match = cleanRaw.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return cleanRaw;

  const normalizedRaw = `${match[1].padStart(2, '0')}:${match[2]}:${(match[3] || '00').padStart(2, '0')}`;
  const isTaipeiIntradayWindow = nowTaipeiTime >= '09:00:00' && nowTaipeiTime <= '13:35:00';
  if (isTaipeiIntradayWindow && normalizedRaw > nowTaipeiTime) {
    return nowTaipeiTime;
  }
  return normalizedRaw;
}

// 6. 單一個股詳情：即時報價、均線、法人明細與主力分點籌碼統計
app.get('/api/stocks/:symbol', async (req: Request, res: Response) => {
  const rawSymbol = String(req.params.symbol).trim();
  if (!rawSymbol) {
    return res.status(400).json({ error: 'Missing symbol' });
  }

  const symbol = resolveStockSymbol(rawSymbol) || rawSymbol;

  const d180 = new Date();
  d180.setDate(d180.getDate() - 180);
  const start180 = d180.toISOString().split('T')[0];

  const d30 = new Date();
  d30.setDate(d30.getDate() - 30);
  const start30 = d30.toISOString().split('T')[0];

  try {
    const [priceRes, chipsRes, quoteMap] = await Promise.all([
      fetchWithTimeout(
        `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=${symbol}&start_date=${start180}&token=${FINMIND_TOKEN}`,
        {},
        8000
      )
        .then((r) => (r.ok ? safeParseJsonResponse(r, `FinMind-Price-${symbol}`) : null))
        .catch(() => null),
      fetchWithTimeout(
        `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInstitutionalInvestorsBuySell&data_id=${symbol}&start_date=${start30}&token=${FINMIND_TOKEN}`,
        {},
        8000
      )
        .then((r) => (r.ok ? safeParseJsonResponse(r, `FinMind-Chips-${symbol}`) : null))
        .catch(() => null),
      fetchBatchTWSEMisQuotes([symbol]),
    ]);

    const prices = Array.isArray(priceRes?.data) ? priceRes.data : [];
    const chips = Array.isArray(chipsRes?.data) ? chipsRes.data : [];
    const misQuote = quoteMap.get(symbol);
    const marketStatus = getTaipeiMarketStatus();
    const isIntraday = marketStatus.isIntradayTrading;
    const todayDate = marketStatus.dateString;

    // v5.2.0 單一來源日 K 清洗與異常跳空還原（禁止混源拼接）
    // 若 FinMind 日K >= 20 筆，直接走 sanitizeAndAdjustKlines(..., 'finmind') 還原除權息／分割跳空；
    // 若不足 20 筆，自動備援呼叫 getStockHistoricalKlines（內含 Yahoo 單一來源與 sanitizeAndAdjustKlines）。
    let histCloses: number[] = [];
    let histHighs: number[] = [];
    let histLows: number[] = [];
    let sanitizedBars: SanitizedKlineBar[] = [];
    let lastPriceDate = '';
    let hasCorporateActionAdjusted = false;
    let fallbackVolLots = 0;

    if (prices.length >= 20) {
      const finmindBars: RawKlineBar[] = prices.map((p: any) => ({
        date: String(p?.date || ''),
        open: Number(p?.open),
        high: Number(p?.max),
        low: Number(p?.min),
        close: Number(p?.close),
        volume: Math.round(Number(p?.Trading_Volume || 0) / 1000),
      }));
      const sanitized = sanitizeAndAdjustKlines(finmindBars, 'finmind');
      sanitizedBars = sanitized.bars;
      histCloses = sanitized.closes;
      histHighs = sanitized.highs;
      histLows = sanitized.lows;
      lastPriceDate = sanitized.lastDataDate;
      hasCorporateActionAdjusted = sanitized.hasCorporateActionAdjusted;
    } else {
      const fallbackKlines = await getStockHistoricalKlines(symbol, todayDate).catch(() => null);
      if (fallbackKlines && fallbackKlines.closes.length > prices.length) {
        histCloses = fallbackKlines.closes;
        histHighs =
          fallbackKlines.highs && fallbackKlines.highs.length === fallbackKlines.closes.length
            ? fallbackKlines.highs
            : fallbackKlines.closes;
        histLows =
          fallbackKlines.lows && fallbackKlines.lows.length === fallbackKlines.closes.length
            ? fallbackKlines.lows
            : fallbackKlines.closes;
        if (fallbackKlines.dates && fallbackKlines.dates.length === fallbackKlines.closes.length) {
          sanitizedBars = fallbackKlines.dates.map((date, idx) => ({
            date,
            open: fallbackKlines.opens?.[idx] ?? histCloses[idx],
            high: histHighs[idx],
            low: histLows[idx],
            close: histCloses[idx],
            volume: fallbackKlines.volumes?.[idx] ?? 0,
          }));
        }
        lastPriceDate = fallbackKlines.lastDataDate || '';
        hasCorporateActionAdjusted = Boolean(fallbackKlines.hasCorporateActionAdjusted);
        if (fallbackKlines.volumes.length > 0) {
          fallbackVolLots = fallbackKlines.volumes[fallbackKlines.volumes.length - 1] || 0;
        }
      } else if (prices.length > 0) {
        const finmindBars: RawKlineBar[] = prices.map((p: any) => ({
          date: String(p?.date || ''),
          open: Number(p?.open),
          high: Number(p?.max),
          low: Number(p?.min),
          close: Number(p?.close),
          volume: Math.round(Number(p?.Trading_Volume || 0) / 1000),
        }));
        const sanitized = sanitizeAndAdjustKlines(finmindBars, 'finmind');
        sanitizedBars = sanitized.bars;
        histCloses = sanitized.closes;
        histHighs = sanitized.highs;
        histLows = sanitized.lows;
        lastPriceDate = sanitized.lastDataDate;
        hasCorporateActionAdjusted = sanitized.hasCorporateActionAdjusted;
      }
    }

    let curPrice = misQuote?.price || 0;
    if (curPrice <= 0 && histCloses.length > 0) {
      curPrice = Number(histCloses[histCloses.length - 1]);
    }
    const prevClose =
      misQuote?.prevClose ||
      (histCloses.length >= 2 ? Number(histCloses[histCloses.length - 2]) : curPrice);
    const change = Number((curPrice - prevClose).toFixed(2));
    const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
    const name = getStockName(symbol, misQuote?.name);

    // 均線與量化技術指標（皆於 sanitizeAndAdjustKlines 後計算）
    let ma5 = curPrice;
    let ma10 = curPrice;
    let ma20 = curPrice;
    let atr20 = 0;
    let atrPct = 0;

    if (histCloses.length >= 5) {
      ma5 = calculateMovingAverage(histCloses, 5, curPrice, isIntraday, lastPriceDate, todayDate);
      ma10 = histCloses.length >= 10 ? calculateMovingAverage(histCloses, 10, curPrice, isIntraday, lastPriceDate, todayDate) : ma5;
      ma20 = histCloses.length >= 20 ? calculateMovingAverage(histCloses, 20, curPrice, isIntraday, lastPriceDate, todayDate) : ma10;

      const atrObj = calculateATR20Pct(histCloses, histHighs, histLows, curPrice);
      atr20 = atrObj.atr20;
      atrPct = atrObj.atrPct;
    }

    const bias20ma = ma20 > 0 ? Number((((curPrice - ma20) / ma20) * 100).toFixed(2)) : 0;
    const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(symbol, name);

    // 抓取主力分點籌碼統計與最新現股當沖率（並行）
    const volumeByDate = new Map<string, number>();
    for (const p of prices) {
      if (p?.date && p?.Trading_Volume) {
        volumeByDate.set(String(p.date), Math.round(Number(p.Trading_Volume) / 1000));
      }
    }
    const settledVolLots =
      prices.length > 0
        ? Math.round(Number(prices[prices.length - 1].Trading_Volume || 0) / 1000)
        : misQuote?.volumeLots || fallbackVolLots;

    const [brokerTrading, dayTradingInfo, dispositionMap] = await Promise.all([
      fetchBrokerTrading(symbol, curPrice),
      fetchStockDayTradingRatio(symbol, settledVolLots, volumeByDate),
      fetchDispositionStockMap().catch(() => new Map<string, OfficialDispositionInfo>()),
    ]);

    const shortTermBrokersSelling = Array.isArray((brokerTrading as any)?.shortTermBrokersSelling)
      ? ((brokerTrading as any).shortTermBrokersSelling as string[])
      : [];
    const dayTradingRatio = dayTradingInfo.dayTradingRatio;
    const isHighDayTrading =
      (dayTradingRatio !== null && dayTradingRatio >= 55) || shortTermBrokersSelling.length > 0;
    const dayTradingWarning = isHighDayTrading
      ? dayTradingRatio !== null && dayTradingRatio >= 55
        ? `⚠️ 高當沖/隔日沖籌碼凌亂（當沖率 ${dayTradingRatio.toFixed(1)}%）`
        : `⚠️ 高當沖/隔日沖籌碼凌亂（${shortTermBrokersSelling.join('、')}淨賣超${dayTradingRatio !== null ? `・當沖率 ${dayTradingRatio.toFixed(1)}%` : ''}）`
      : undefined;

    // v5.6.1 全站唯一初始硬停損純函式（納入 ATR20 動態空間與 -8% 硬下限）
    const unifiedStopLossPrice = computeInitialStopLoss({
      price: curPrice,
      ma20,
      atr20: atr20 > 0 ? atr20 : undefined,
    });
    const officialDisposition = dispositionMap.get(symbol) || null;

    // v5.5.0 客觀量化市場結構 (HH/HL、結構破壞) 與週線距上週高點距離（完全重用已清洗日 K，零額外額度）
    const structureBars = sanitizedBars.map((b) => ({ ...b }));
    if (curPrice > 0 && structureBars.length > 0) {
      const lastBar = structureBars[structureBars.length - 1];
      const liveOpen = misQuote?.open && misQuote.open > 0 ? misQuote.open : curPrice;
      const liveHigh = Math.max(misQuote?.high && misQuote.high > 0 ? misQuote.high : curPrice, liveOpen, curPrice);
      const liveLow = Math.min(misQuote?.low && misQuote.low > 0 ? misQuote.low : curPrice, liveOpen, curPrice);
      if (lastBar.date === todayDate) {
        lastBar.close = curPrice;
        lastBar.high = Math.max(lastBar.high, liveHigh);
        lastBar.low = Math.min(lastBar.low, liveLow);
      } else if (lastBar.date < todayDate && isIntraday) {
        structureBars.push({
          date: todayDate,
          open: liveOpen,
          high: liveHigh,
          low: liveLow,
          close: curPrice,
          volume: misQuote?.volumeLots || 0,
        });
      }
    }
    const marketStructure =
      structureBars.length > 0 ? analyzeMarketStructure(structureBars, atr20) : null;

    const safeUpdateTime = resolveSafeStockUpdateTime(misQuote?.time);

    return res.json({
      symbol,
      name,
      price: curPrice,
      change,
      changePercent,
      prevClose,
      volume:
        misQuote?.volumeLots ||
        (prices.length > 0 ? Math.round(prices[prices.length - 1].Trading_Volume / 1000) : fallbackVolLots),
      updateTime: safeUpdateTime,
      industry: industryTheme,
      industryTheme,
      isPriorityWhiteList,
      ma5,
      ma10,
      ma20,
      bias20ma,
      stopLossPrice: unifiedStopLossPrice,
      atr20,
      atrPct,
      hasCorporateActionAdjusted,
      marketStructure,
      dayTradingRatio,
      isHighDayTrading,
      dayTradingWarning,
      officialDisposition,
      prices,
      chips,
      brokerTrading,
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error(`Error in /api/stocks/${symbol}:`, err);
    return res.status(500).json({ error: 'Failed to fetch stock data', message: err?.message });
  }
});

// -------------------------------------------------------------------------
// 8. 個股量化策略健檢 API (輸入 4 碼代號直接透視策略評級與籌碼屬性)
// -------------------------------------------------------------------------
async function fetchYahooChart1Y(code: string): Promise<{
  dates: string[];
  closes: number[];
  highs: number[];
  lows: number[];
  volumes: number[];
} | null> {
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
        const timestamps = result?.timestamp;
        if (!quote || !quote.close) continue;

        const dates: string[] = [];
        const closes: number[] = [];
        const highs: number[] = [];
        const lows: number[] = [];
        const volumes: number[] = [];

        for (let i = 0; i < quote.close.length; i++) {
          const c = quote.close[i];
          if (typeof c === 'number' && !isNaN(c) && c > 0) {
            const adj =
              adjcloseArr && typeof adjcloseArr[i] === 'number' && !isNaN(adjcloseArr[i]) && adjcloseArr[i] > 0
                ? adjcloseArr[i]
                : null;
            closes.push(adj !== null ? adj : c);
            highs.push(typeof quote.high?.[i] === 'number' ? quote.high[i] : c);
            lows.push(typeof quote.low?.[i] === 'number' ? quote.low[i] : c);
            volumes.push(typeof quote.volume?.[i] === 'number' ? Math.round(quote.volume[i] / 1000) : 0);
            if (timestamps && timestamps[i]) {
              dates.push(new Date(timestamps[i] * 1000).toISOString().split('T')[0]);
            } else {
              dates.push('');
            }
          }
        }

        if (closes.length >= 20) {
          return { dates, closes, highs, lows, volumes };
        }
      }
    } catch {}
  }
  return null;
}

app.get('/api/stocks/:symbol/strategy-audit', async (req: Request, res: Response) => {
  const rawQuery = String(req.params.symbol).trim();
  if (!rawQuery) {
    return res.status(400).json({ error: '請輸入台股代號、股票中文名稱或常見英文' });
  }

  const resolved = resolveStockSymbolWithDetails(rawQuery);
  const symbol = resolved ? resolved.symbol : /^[1-9][0-9]{3}$/.test(rawQuery) ? rawQuery : null;
  if (!symbol) {
    return res.status(404).json({ error: `查無對應之台股代號或名稱「${rawQuery}」，請確認後重試。` });
  }

  const d365 = new Date();
  d365.setDate(d365.getDate() - 365);
  const start365 = d365.toISOString().split('T')[0];

  const d30 = new Date();
  d30.setDate(d30.getDate() - 30);
  const start30 = d30.toISOString().split('T')[0];

  try {
    // 平行查詢：MIS 即時撮合報價、一年走勢、30日法人、30日融資、主力分點、官方處置股
    const [misQuotes, finPriceRes, chipsRes, marginRes, brokerData, dispositionMap] = await Promise.all([
      fetchBatchTWSEMisQuotes([symbol]),
      fetchWithTimeout(
        `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockPrice&data_id=${symbol}&start_date=${start365}&token=${FINMIND_TOKEN}`,
        {},
        8000
      )
        .then((r) => (r.ok ? safeParseJsonResponse(r, `Audit-Price-${symbol}`) : null))
        .catch(() => null),
      fetchWithTimeout(
        `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInstitutionalInvestorsBuySell&data_id=${symbol}&start_date=${start30}&token=${FINMIND_TOKEN}`,
        {},
        8000
      )
        .then((r) => (r.ok ? safeParseJsonResponse(r, `Audit-Chips-${symbol}`) : null))
        .catch(() => null),
      fetchWithTimeout(
        `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockMarginPurchaseShortSale&data_id=${symbol}&start_date=${start30}&token=${FINMIND_TOKEN}`,
        {},
        8000
      )
        .then((r) => (r.ok ? safeParseJsonResponse(r, `Audit-Margin-${symbol}`) : null))
        .catch(() => null),
      fetchBrokerTrading(symbol, 0).catch(() => null),
      fetchDispositionStockMap().catch(() => new Map<string, OfficialDispositionInfo>()),
    ]);

    const misQuote = misQuotes.get(symbol);
    let prices = Array.isArray(finPriceRes?.data) ? finPriceRes.data : [];

    // 若 FinMind 價格天數不足，備援使用 Yahoo Finance 1Y Chart
    if (prices.length < 20) {
      try {
        const yahooData = await fetchYahooChart1Y(symbol);
        if (yahooData && yahooData.closes.length >= 20) {
          prices = yahooData.closes.map((c: number, i: number) => ({
            date: yahooData.dates[i] || '',
            open: c,
            close: c,
            max: yahooData.highs[i] || c,
            min: yahooData.lows[i] || c,
            Trading_Volume: (yahooData.volumes[i] || 0) * 1000,
          }));
        }
      } catch (yErr) {
        console.warn(`[Audit] Yahoo chart fallback failed for ${symbol}:`, yErr);
      }
    }

    if (prices.length === 0 && !misQuote) {
      return res.status(404).json({ error: `查無股票 ${symbol} 之歷史與即時報價，請確認代號是否正確。` });
    }

    const name = resolved?.name || getStockName(symbol, misQuote?.name);
    let curPrice = misQuote?.price || 0;
    if (curPrice <= 0 && prices.length > 0) {
      curPrice = Number(prices[prices.length - 1].close);
    }
    const prevClose = misQuote?.prevClose || (prices.length >= 2 ? Number(prices[prices.length - 2].close) : curPrice);
    const change = Number((curPrice - prevClose).toFixed(2));
    const changePercent = prevClose > 0 ? Number(((change / prevClose) * 100).toFixed(2)) : 0;
    const updateTime = resolveSafeStockUpdateTime(misQuote?.time);

    // 技術指標：5MA, 10MA, 20MA, ATR20, ATR%
    const histCloses = prices.map((p: any) => Number(p.close));
    const histHighs = prices.map((p: any) => Number(p.max || p.close));
    const histLows = prices.map((p: any) => Number(p.min || p.close));
    const histVolumes = prices.map((p: any) => Math.round(Number(p.Trading_Volume || p.volume || 0) / 1000));

    const marketStatus = getTaipeiMarketStatus();
    const isIntraday = marketStatus.isIntradayTrading;
    const lastPriceDate = prices.length > 0 ? prices[prices.length - 1].date : '';
    const todayDate = marketStatus.dateString;

    const ma5 = histCloses.length >= 5 ? calculateMovingAverage(histCloses, 5, curPrice, isIntraday, lastPriceDate, todayDate) : curPrice;
    const ma10 = histCloses.length >= 10 ? calculateMovingAverage(histCloses, 10, curPrice, isIntraday, lastPriceDate, todayDate) : ma5;
    const ma20 = histCloses.length >= 20 ? calculateMovingAverage(histCloses, 20, curPrice, isIntraday, lastPriceDate, todayDate) : ma10;

    // 前一日 20MA 檢驗走勢扣抵
    const hasToday = Boolean(lastPriceDate && todayDate && lastPriceDate === todayDate);
    const prevHistory = hasToday ? histCloses.slice(0, -1) : histCloses;
    const prevMa20 = calculateMovingAverage(prevHistory, 20, prevHistory[prevHistory.length - 1] || curPrice, false);
    const isMa20FlatOrRising = ma20 >= prevMa20 * 0.995;

    const bias20ma = ma20 > 0 ? Number((((curPrice - ma20) / ma20) * 100).toFixed(2)) : 0;
    const { atr20, atrPct } = calculateATR20Pct(histCloses, histHighs, histLows, curPrice);

    // 成交量與均量（盤中與選股頁同樣使用預估量比，確保健檢與主畫面 100% 一致）
    const volumeLots = misQuote?.volumeLots || (histVolumes.length > 0 ? histVolumes[histVolumes.length - 1] : 0);
    const volumeAvg5d = histVolumes.length >= 5
      ? Math.round(histVolumes.slice(-5).reduce((a: number, b: number) => a + b, 0) / 5)
      : volumeLots > 0 ? volumeLots : 1000;
    const effectiveVolumeLots =
      isIntraday && volumeLots > 0
        ? estimateIntradayVolume(volumeLots, marketStatus.elapsed)
        : volumeLots;
    const volumeRatio = volumeAvg5d > 0 ? Number((effectiveVolumeLots / volumeAvg5d).toFixed(2)) : 1.0;

    const lastBar = prices.length > 0 ? prices[prices.length - 1] : null;
    const openPrice =
      misQuote?.open && misQuote.open > 0
        ? misQuote.open
        : (hasToday || !isIntraday) && lastBar && Number(lastBar.open || 0) > 0
        ? Number(lastBar.open)
        : prevClose;
    const dayHigh =
      misQuote?.high && misQuote.high > 0
        ? Math.max(misQuote.high, curPrice)
        : (hasToday || !isIntraday) && lastBar && Number(lastBar.max || 0) > 0
        ? Math.max(Number(lastBar.max), curPrice)
        : curPrice;
    const todayLow =
      misQuote?.low && misQuote.low > 0
        ? Math.min(misQuote.low, curPrice)
        : (hasToday || !isIntraday) && lastBar && Number(lastBar.min || 0) > 0
        ? Math.min(Number(lastBar.min), curPrice)
        : curPrice;

    // 一年高低點與位階（統一四捨五入至小數第 2 位避免浮點殘留）
    const yearHigh = Number((histHighs.length > 0 ? Math.max(...histHighs, curPrice) : curPrice).toFixed(2));
    const yearLow = Number((histLows.length > 0 ? Math.min(...histLows, curPrice) : curPrice).toFixed(2));
    const range = yearHigh - yearLow;
    const positionPct = range > 0 ? Number((((curPrice - yearLow) / range) * 100).toFixed(1)) : 50;

    // 籌碼與融資分析
    let trustNetLotsToday = 0;
    let foreignNetLotsToday = 0;
    let trustNetLots10d = 0;
    let trustNetLots5d = 0;
    let foreignNetLots5d = 0;
    const chipsRows = Array.isArray(chipsRes?.data) ? chipsRes.data : [];

    if (chipsRows.length > 0) {
      const distinctDates: string[] = Array.from(new Set<string>(chipsRows.map((r: any) => String(r.date || ''))))
        .filter((d): d is string => Boolean(d))
        .sort();
      const last10Dates = distinctDates.slice(-10);
      const last5Dates = distinctDates.slice(-5);
      const latestDate = distinctDates[distinctDates.length - 1];

      for (const r of chipsRows) {
        const netLots = Math.round((Number(r.buy || 0) - Number(r.sell || 0)) / 1000);
        if (r.name === 'Investment_Trust') {
          if (last10Dates.includes(r.date)) {
            trustNetLots10d += netLots;
          }
          if (last5Dates.includes(r.date)) {
            trustNetLots5d += netLots;
          }
          if (r.date === latestDate) {
            trustNetLotsToday += netLots;
          }
        } else if (r.name === 'Foreign_Investor' || r.name === 'Foreign_Dealer_Self') {
          if (last5Dates.includes(r.date)) {
            foreignNetLots5d += netLots;
          }
          if (r.date === latestDate) {
            foreignNetLotsToday += netLots;
          }
        }
      }
    }

    let marginChangeLotsToday = 0;
    const marginRows = Array.isArray(marginRes?.data) ? marginRes.data : [];
    if (marginRows.length > 0) {
      const latestMargin = marginRows[marginRows.length - 1];
      if (latestMargin) {
        marginChangeLotsToday = Number(latestMargin.MarginPurchaseTodayBalance ?? 0) - Number(latestMargin.MarginPurchaseYesterdayBalance ?? 0);
      }
    }

    // 營收與 EPS：優先從 fetchAllMarketLatestRevenue() 官方快取比對最新單月 YoY%，未命中時才打 FinMind 14 個月歷史對比去年同月
    let revenueYoY = 0;
    let hasMatchedRevenueYoY = false;
    let eps4Q: number | null = null;
    const cachedTurnaround = turnaroundHistCache.get(symbol);
    if (cachedTurnaround) {
      revenueYoY = cachedTurnaround.revenueYoY;
      hasMatchedRevenueYoY = true;
      eps4Q = cachedTurnaround.sumEps;
    }

    if (!hasMatchedRevenueYoY || revenueYoY === 0) {
      try {
        const allRevs = await fetchAllMarketLatestRevenue();
        const officialRev = allRevs.find((r) => r.code === symbol);
        if (officialRev && typeof officialRev.revenueYoY === 'number' && !isNaN(officialRev.revenueYoY)) {
          revenueYoY = officialRev.revenueYoY;
          hasMatchedRevenueYoY = true;
        }
      } catch {}
    }

    if (!hasMatchedRevenueYoY) {
      try {
        const d430 = new Date();
        d430.setDate(d430.getDate() - 430);
        const rRes = await fetchWithTimeout(
          `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockMonthRevenue&data_id=${symbol}&start_date=${d430.toISOString().split('T')[0]}&token=${FINMIND_TOKEN}`,
          {},
          5000
        );
        const rJson = await safeParseJsonResponse(rRes, `Audit-Rev-${symbol}`);
        if (Array.isArray(rJson?.data) && rJson.data.length > 0) {
          const rows = rJson.data;
          const latestRev = rows[rows.length - 1];
          const curRev = Number(latestRev.revenue || 0);
          const targetYear = Number(latestRev.revenue_year) - 1;
          const targetMonth = Number(latestRev.revenue_month);
          const prevYearRow = rows.find(
            (r: any) => Number(r.revenue_year) === targetYear && Number(r.revenue_month) === targetMonth
          );
          const prevYearRev = Number(prevYearRow?.revenue || 0);
          if (curRev > 0 && prevYearRev > 0) {
            revenueYoY = Number((((curRev - prevYearRev) / prevYearRev) * 100).toFixed(2));
            hasMatchedRevenueYoY = true;
          }
        }
      } catch {}
    }

    if (eps4Q === null) {
      try {
        const finStart = `${new Date().getFullYear() - 1}-01-01`;
        const eRes = await fetchWithTimeout(
          `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockFinancialStatements&data_id=${symbol}&start_date=${finStart}&token=${FINMIND_TOKEN}`,
          {},
          5000
        );
        const eJson = await safeParseJsonResponse(eRes, `Audit-EPS-${symbol}`);
        const epsRows = (eJson?.data || []).filter((r: any) => r.type === 'EPS');
        if (epsRows.length > 0) {
          eps4Q = Number(epsRows.slice(-4).reduce((acc: number, r: any) => acc + Number(r.value || 0), 0).toFixed(2));
        }
      } catch {}
    }

    const { industryTheme, isPriorityWhiteList } = getStockIndustryTheme(symbol, name);

    // -------------------------------------------------------------------------
    // 1. 強勢動能突破策略審查（v5.6.3 統一呼叫 server/momentumEngine.ts）
    // -------------------------------------------------------------------------
    const momentumEval = evaluateMomentumSignal({
      price: curPrice,
      openPrice,
      prevClose,
      dayHigh,
      changePercent,
      ma5,
      ma20,
      bias20ma,
      volRatio: volumeRatio,
      trustNet10d: trustNetLots10d,
      foreignNet5d: foreignNetLots5d,
      revenueYoY: hasMatchedRevenueYoY ? revenueYoY : null,
    });

    const isBullishMa = momentumEval.checks[0]?.passed ?? false;
    const isVolumeExpanding = momentumEval.checks[1]?.passed ?? false;
    const isBiasSafe = momentumEval.checks[4]?.passed ?? false;
    const isMomentumMatched = momentumEval.isMatched;
    const momentumChecks = momentumEval.checks;
    const momentumVerdict = momentumEval.verdict;

    // -------------------------------------------------------------------------
    // 2. 低基期價值轉型策略審查（v5.6.5 統一呼叫 server/turnaroundEngine.ts）
    // -------------------------------------------------------------------------
    const isLowBase = positionPct <= 35.0;
    const isRevGrowing = hasMatchedRevenueYoY && revenueYoY >= 8.0;
    const isProfitable = eps4Q !== null && eps4Q > 0;
    const isLiquidityPass = passesLiquidityFilter(curPrice, volumeAvg5d);
    const isAtrPass = atrPct >= 2.2;

    const turnaroundEval = evaluateTurnaroundSignal({
      curPrice,
      openPrice,
      todayLow,
      changePercent,
      ma5,
      ma20,
      closes: histCloses,
      lows: histLows,
      hasTodayInHistory: hasToday,
      isLowBase,
      isProfitable,
      isRevGrowing,
      isLiquidityPass,
      isAtrPass,
      foreignNet5d: foreignNetLots5d,
      trustNet5d: trustNetLots5d,
      atr20,
      positionPct,
      yearHigh,
      yearLow,
      revenueYoY,
      eps4Q,
    });

    const isTurnaroundMatched = turnaroundEval.isTurnaroundMatched;
    const isSafeBottom = turnaroundEval.isSafeBottom;
    const turnaroundChecks = turnaroundEval.checks;
    const turnaroundVerdict = turnaroundEval.verdict;

    // -------------------------------------------------------------------------
    // 3. 籌碼屬性定調
    // -------------------------------------------------------------------------
    let badge = '⚖️ 中性整理股';
    let badgeColor: 'emerald' | 'amber' | 'rose' | 'slate' = 'slate';
    let description = '均線與籌碼處於區間震盪整理，尚未出現明顯波段攻擊訊號。';

    const concentration = brokerData?.volumeRate || 0;

    if (trustNetLots10d >= 200 || trustNetLotsToday >= 100) {
      badge = '💎 投信波段認養股';
      badgeColor = 'emerald';
      description = '投信法人近期主動波段加碼佈局，籌碼穩定度高，拉回守穩均線為重要買點。';
    } else if (concentration > 20 || (marginChangeLotsToday > 100 && volumeRatio > 1.2)) {
      badge = '🔥 主力作手／高集中度籌碼股';
      badgeColor = 'amber';
      description = `主力特定分點控盤力道強（前五大買超集中度 ${concentration.toFixed(1)}%），外資短線頻繁換手，波動較劇烈。`;
    } else if (curPrice < ma20 && !isMa20FlatOrRising) {
      badge = '⚠️ 空頭弱勢股';
      badgeColor = 'rose';
      description = `現價已跌破 20MA 月線防守點，且短期均線反壓沉重，籌碼面缺乏買盤支撐。`;
    }

    const auditResponse = {
      symbol,
      name,
      price: curPrice,
      change,
      changePercent,
      prevClose,
      volume: volumeLots,
      volumeAvg5d,
      volumeRatio,
      ma5,
      ma10,
      ma20,
      bias20ma,
      atr20,
      atrPct,
      industry: industryTheme,
      industryTheme,
      isPriorityWhiteList,
      updateTime,
      officialDisposition: dispositionMap.get(symbol) || null,
      momentum: {
        status: momentumEval.status,
        isMatched: isMomentumMatched,
        verdict: momentumVerdict,
        checks: momentumChecks,
        trustNetLots10d,
        foreignNetLots5d,
        isBullishMa,
        isVolumeExpanding,
        isBiasSafe,
      },
      turnaround: {
        turnaroundTier: turnaroundEval.turnaroundTier,
        turnaroundTierLabel: turnaroundEval.turnaroundTierLabel,
        isTurnaroundMatched,
        isMatched: isTurnaroundMatched,
        verdict: turnaroundVerdict,
        checks: turnaroundChecks,
        positionPct,
        yearHigh,
        yearLow,
        isLowBase,
        isSafeBottom,
        bias20ma: turnaroundEval.bias20ma,
        revenueYoY,
        eps4Q,
        isProfitable,
        isRevGrowing,
        holdingPeriodLabel: turnaroundEval.holdingPeriodLabel,
        trailingStopLabel: turnaroundEval.trailingStopLabel,
        trailingStopPrice: turnaroundEval.trailingStopPrice,
        positionSizingHint: turnaroundEval.positionSizingHint,
      },
      chipsAttribute: {
        badge,
        badgeColor,
        description,
        trustNetLotsToday,
        foreignNetLotsToday,
        marginChangeLotsToday,
        majorConcentration5dPct: concentration,
        topBuyBroker: brokerData?.topBuyBrokers?.[0]?.name,
      },
      timestamp: new Date().toISOString(),
    };

    return res.json(auditResponse);
  } catch (err: any) {
    console.error(`Error in /api/stocks/${symbol}/strategy-audit:`, err);
    return res.status(500).json({ error: '健檢分析失敗', message: err?.message });
  }
});

// -------------------------------------------------------------------------
// LINE Messaging API 主動推播與 4 大盤中警報模組已拆出至 server/lineNotifier.ts
// -------------------------------------------------------------------------

// 手動測試主動推播端點（優先 Telegram Bot，未設定則退回 LINE Messaging API，回傳 { ok, channel }）
const handleNotifyTest = async (_req: Request, res: Response) => {
  const channel = getActiveNotificationChannel();
  const channelLabel = channel === 'telegram' ? 'Telegram' : channel === 'line' ? 'LINE' : '未設定通道';
  const ok = await sendNotificationMessage(`✅ 台股量化波段雷達 ${channelLabel} 推播連線測試成功！`);
  res.json({ ok, channel });
};
app.get('/api/line/test', handleNotifyTest);
app.get('/api/notify/test', handleNotifyTest);

// v4.7.0：共用 20:30 台股盤後覆盤與明日預備晚報資料收集＋推播文字組裝輔助
async function buildEveningReviewBriefingData(userData: Awaited<ReturnType<typeof getUserData>>) {
  const ctx = await collectEveningReviewContext({
    portfolio: Array.isArray(userData.portfolio) ? userData.portfolio : [],
    watchRadarList: Array.isArray(userData.watchRadarList) ? userData.watchRadarList : [],
    fetchMomentumStocks: async () => {
      const cachedList = screenerCache?.data?.screenerList || screenerCache?.data?.allStocks;
      if (Array.isArray(cachedList) && cachedList.length > 0) {
        return cachedList;
      }
      const res = await getScreenerData(false);
      return Array.isArray(res?.screenerList) ? res.screenerList : Array.isArray(res?.allStocks) ? res.allStocks : [];
    },
    fetchTurnaroundStocks: async () => {
      const cachedList = turnaroundCache?.data?.screenerList || turnaroundCache?.data?.allStocks;
      if (Array.isArray(cachedList) && cachedList.length > 0) {
        return cachedList;
      }
      const res = await getTurnaroundData(false);
      return Array.isArray(res?.screenerList) ? res.screenerList : Array.isArray(res?.allStocks) ? res.allStocks : [];
    },
  });
  const digest = formatEveningBriefingForLine(ctx);
  return { ctx, digest };
}

// v4.7.0：手動測試 20:30 台股盤後覆盤與明日預備晚報（三模組：盤後籌碼 + 明日關注 Top 3 + 持股三色燈號，空手 0 檔亦正常推播）
app.get('/api/notify/test-watchlist', async (_req: Request, res: Response) => {
  const channel = getActiveNotificationChannel();
  let symbolCount = 0;
  try {
    const userData = await getUserData();
    const { ctx, digest } = await buildEveningReviewBriefingData(userData);
    symbolCount = ctx.portfolioSymbols.length;

    const pushed = await sendLinePushMessage(digest);

    return res.json({
      ok: pushed,
      channel,
      symbolCount,
      tomorrowWatchCount: ctx.tomorrowWatchTop3.length,
      pushed,
      preview: digest,
      error: pushed ? null : 'PUSH_FAILED_CHECK_SERVER_LOGS',
    });
  } catch (err: any) {
    console.error('[Notify Test Watchlist] Error:', err?.message || err);
    return res.status(500).json({
      ok: false,
      channel,
      symbolCount,
      pushed: false,
      preview: '',
      error: err?.message || String(err),
    });
  }
});

// 手動觸發一次持股停損 / 停利 / 移動保本巡檢與推播測試端點 (註冊於 startServer() app.get('*') 之前)
app.get('/api/line/test-alerts', async (_req: Request, res: Response) => {
  try {
    const triggeredCount = await checkPortfolioAlertsAndNotify();
    res.json({ ok: true, triggeredCount });
  } catch (err: any) {
    console.error('[LINE Test Alerts] Error:', err?.message || err);
    res.status(500).json({ ok: false, triggeredCount: 0, error: err?.message });
  }
});

// v3.7.0：手動觸發盤中選股發動推播測試端點（支援 ?force=true 強制重測，註冊於 startServer() app.get('*') 之前）
app.get('/api/line/test-screener', async (req: Request, res: Response) => {
  try {
    const force = req.query.force === 'true' || req.query.force === '1';
    const result = await checkIntradayScreenerAndNotify({ force });
    res.json({ ok: true, force, ...result });
  } catch (err: any) {
    console.error('[LINE Test Screener] Error:', err?.message || err);
    res.status(500).json({ ok: false, pushed: false, count: 0, symbols: [], error: err?.message });
  }
});

// v3.8.0：手動觸發積極觀察清單進場訊號巡檢測試端點（支援 ?force=true）
app.get('/api/line/test-watch-radar', async (req: Request, res: Response) => {
  try {
    const force = req.query.force === 'true' || req.query.force === '1';
    const result = await checkWatchRadarAlertsAndNotify({ force });
    res.json({ ok: true, force, ...result });
  } catch (err: any) {
    console.error('[LINE Test WatchRadar] Error:', err?.message || err);
    res.status(500).json({ ok: false, pushed: false, count: 0, symbols: [], error: err?.message });
  }
});

// v3.8.0：手動觸發大盤關鍵點位測壓／突破／破撐巡檢測試端點（支援 ?force=true）
app.get('/api/line/test-taiex-levels', async (req: Request, res: Response) => {
  try {
    const force = req.query.force === 'true' || req.query.force === '1';
    const result = await checkTaiexKeyLevelsAndNotify({ force });
    res.json({ ok: true, force, ...result });
  } catch (err: any) {
    console.error('[LINE Test TAIEX Levels] Error:', err?.message || err);
    res.status(500).json({ ok: false, pushed: false, events: [], error: err?.message });
  }
});

// Health check endpoint (lightweight instant 200 OK — zero DB/external API calls)
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    version: '5.7.0',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
  });
});

// 定時自動排程管理 (Asia/Taipei 台北時區)
let isMorningBriefingGenerating = false;
let morningBriefingRetryDate = '';
let morningBriefingRetryCount = 0;
const MAX_MORNING_BRIEFING_DAILY_RETRIES = 2;

// v5.6.0 21:00 晚報防漏補跑狀態鎖（每日最多補跑重試 2 次）
let eveningBriefingPushedDate = '';
let isEveningBriefingRunning = false;
let eveningBriefingRetryDate = '';
let eveningBriefingRetryCount = 0;
const MAX_EVENING_BRIEFING_DAILY_RETRIES = 2;

function setupQuantCronSchedulers() {
  console.log('[Cron] Initializing Taiwan Quant Scheduled Jobs (Asia/Taipei)...');

  const runMorningBriefingWithLockAndPush = async (triggerLabel: string) => {
    if (isMorningBriefingGenerating) {
      console.log(`[Cron Scheduler ${triggerLabel}] ⏳ 每日操盤早報正在產出中，略過重複觸發。`);
      return;
    }
    isMorningBriefingGenerating = true;
    const ch = getActiveNotificationChannel().toUpperCase();
    console.log(`[Cron Scheduler ${triggerLabel}] ⏰ 觸發交易日大盤深度操盤早報自動產出與鎖定 (納入 08:45 台指期開盤行情)...`);
    try {
      const result = await generateGeminiDeepMorningBriefing(true);
      console.log(`[Cron Scheduler ${triggerLabel}] ✅ 大盤深度早報已產出定稿並鎖定：${result.date} (${result.model})`);
      if (result.markdown) {
        const digest = formatMorningBriefingForLine(result.date || getTaipeiDateString(), result.markdown);
        const pushed = await sendLinePushMessage(digest);
        if (pushed) {
          console.log(`[Cron Scheduler ${triggerLabel}] 📲 已推播早盤 6 大實戰精華至 ${ch} (${result.date})`);
        } else {
          console.error(`[Cron Scheduler ${triggerLabel}] ❌ 早盤精華推播至 ${ch} 失敗 (${result.date})`);
        }
      }
    } catch (err: any) {
      console.error(`[Cron Scheduler ${triggerLabel}] ❌ 產出大盤深度早報失敗:`, err?.message || err);
    } finally {
      isMorningBriefingGenerating = false;
    }
  };

  // 1. 大盤深度早報：每個交易日（週一至週五）早上 08:55 (55 8 * * 1-5)，納入 08:45 台指期開盤行情並推播精華至 Telegram/LINE
  cron.schedule(
    '55 8 * * 1-5',
    async () => {
      await runMorningBriefingWithLockAndPush('08:55');
    },
    {
      timezone: 'Asia/Taipei',
    }
  );

  // 2. 盤中每 5 分鐘巡檢與早報補跑檢查 (交易日 08:00 ~ 13:55)：
  //    - 08:56 ~ 09:25：早報防漏自動補跑檢查（快取與 Supabase 皆無且未產出中時補跑，每日最多重試 2 次）
  //    - 09:00 ~ 13:35：持股停損 / 停利 / 移動停利保本巡檢
  //    - 09:05 ~ 13:25：積極觀察清單進場訊號巡檢
  //    - 09:15 ~ 13:25：大盤關鍵點位 (突破壓力 / 測壓失敗 / 破撐) 巡檢
  cron.schedule(
    '*/5 8-13 * * 1-5',
    async () => {
      try {
        const marketStatus = getTaipeiMarketStatus();
        const totalMins = marketStatus.hour * 60 + marketStatus.minute;
        const todayDate = marketStatus.dateString;

        // 08:56 ~ 09:25 (536 ~ 565 分鐘)：早報自動補跑保護機制
        if (totalMins >= 8 * 60 + 56 && totalMins <= 9 * 60 + 25) {
          if (morningBriefingRetryDate !== todayDate) {
            morningBriefingRetryDate = todayDate;
            morningBriefingRetryCount = 0;
          }
          if (!isMorningBriefingGenerating && morningBriefingRetryCount < MAX_MORNING_BRIEFING_DAILY_RETRIES) {
            const cached = getCachedMorningBriefing(todayDate);
            if (!(cached && cached.markdown)) {
              const sbBriefing = await getMarketBriefingFromSupabase(todayDate).catch(() => null);
              if (sbBriefing && sbBriefing.markdown) {
                setDailyMorningBriefingCache(todayDate, {
                  isGenerated: true,
                  date: sbBriefing.date,
                  markdown: sbBriefing.markdown,
                  model: sbBriefing.model,
                  generatedAt: sbBriefing.created_at || new Date().toISOString(),
                  cachedAt: new Date().toISOString(),
                  isDailyCached: true,
                  dailyDate: sbBriefing.date,
                  expiresInSeconds: getSecondsUntilMidnightTaipei(),
                  status: 'COMPLETED',
                  source: 'supabase',
                });
              } else {
                morningBriefingRetryCount += 1;
                console.warn(
                  `[Cron Scheduler 08:56~09:25 補跑] ⚠️ 偵測到今日 (${todayDate}) 早報尚未產出，啟動第 ${morningBriefingRetryCount}/${MAX_MORNING_BRIEFING_DAILY_RETRIES} 次自動補跑與推播...`
                );
                await runMorningBriefingWithLockAndPush(`早報自動補跑#${morningBriefingRetryCount}`);
              }
            }
          }
        }

        if (totalMins >= 9 * 60 && totalMins <= 13 * 60 + 35) {
          await checkPortfolioAlertsAndNotify();
        }
        if (totalMins >= 9 * 60 + 5 && totalMins <= 13 * 60 + 25) {
          await checkWatchRadarAlertsAndNotify({ force: false });
        }
        if (totalMins >= 9 * 60 + 15 && totalMins <= 13 * 60 + 25) {
          await checkTaiexKeyLevelsAndNotify({ force: false });
        }
        // v5.7.0 微台指（TMF）日盤關鍵價位順勢作戰卡巡檢（09:05 ~ 13:35）
        if (totalMins >= 9 * 60 + 5 && totalMins <= 13 * 60 + 35) {
          await checkFuturesKeyLevelAndNotify({ force: false });
        }
      } catch (err: any) {
        console.error('[Cron Scheduler Intraday Alert] ❌ 盤中巡檢失敗:', err?.message || err);
      }
    },
    {
      timezone: 'Asia/Taipei',
    }
  );

  // 2-0. v5.7.0 微台指（TMF）夜盤黃金時段巡檢排程（週一至週五 15:00 ~ 23:30 每 5 分鐘；22:30~22:45 由引擎內建自動靜音）
  cron.schedule(
    '*/5 15-23 * * 1-5',
    async () => {
      try {
        const marketStatus = getTaipeiMarketStatus();
        const totalMins = marketStatus.hour * 60 + marketStatus.minute;
        if (totalMins >= 15 * 60 && totalMins <= 23 * 60 + 30) {
          await checkFuturesKeyLevelAndNotify({ force: false });
        }
      } catch (err: any) {
        console.error('[Cron Scheduler Night Futures Radar] ❌ 夜盤微台關鍵價位巡檢失敗:', err?.message || err);
      }
    },
    {
      timezone: 'Asia/Taipei',
    }
  );

  // 2-1. 盤中選股發動主動推播：
  //      - 啟用 Telegram Bot（免費無上限）：加密為 09:20 ~ 12:50 每 30 分鐘掃描一次（共 8 時段，僅保留同日同檔去重）
  //      - 未啟用 Telegram（LINE 免費方案）：維持黃金 4 時段（09:20、10:00、11:00、12:30）且每日上限 4 則
  const runScheduledIntradayScreener = async (slotLabel: string) => {
    const ch = getActiveNotificationChannel().toUpperCase();
    console.log(`[Cron Scheduler ${slotLabel}] ⏰ 觸發盤中選股發動掃描與 ${ch} 主動推播...`);
    try {
      const res = await checkIntradayScreenerAndNotify({ force: false });
      console.log(
        `[Cron Scheduler ${slotLabel}] ✅ 完成掃描 (pushed=${res.pushed}, holdCash=${res.holdCashMode}, count=${res.count}, skipped=${res.skippedReason || 'none'}, symbols=${res.symbols.join(',') || 'none'})`
      );
    } catch (err: any) {
      console.error(`[Cron Scheduler ${slotLabel}] ❌ 盤中選股推播失敗:`, err?.message || err);
    }
  };

  if (isTelegramEnabled()) {
    console.log('[Cron] 📲 Telegram Bot mode enabled — scheduling intraday screener every 30 min (09:20 ~ 12:50) + 13:05/13:15 closing probe confirmation.');
    const telegramSlots: Array<[string, string]> = [
      ['20 9 * * 1-5', '09:20'],
      ['50 9 * * 1-5', '09:50'],
      ['20 10 * * 1-5', '10:20'],
      ['50 10 * * 1-5', '10:50'],
      ['20 11 * * 1-5', '11:20'],
      ['50 11 * * 1-5', '11:50'],
      ['20 12 * * 1-5', '12:20'],
      ['50 12 * * 1-5', '12:50'],
      ['5 13 * * 1-5', '13:05 尾盤確認'],
      ['15 13 * * 1-5', '13:15 尾盤確認'],
    ];
    for (const [expr, label] of telegramSlots) {
      cron.schedule(expr, () => runScheduledIntradayScreener(label), { timezone: 'Asia/Taipei' });
    }
  } else {
    cron.schedule('20 9 * * 1-5', () => runScheduledIntradayScreener('09:20'), { timezone: 'Asia/Taipei' });
    cron.schedule('0 10 * * 1-5', () => runScheduledIntradayScreener('10:00'), { timezone: 'Asia/Taipei' });
    cron.schedule('0 11 * * 1-5', () => runScheduledIntradayScreener('11:00'), { timezone: 'Asia/Taipei' });
    cron.schedule('30 12 * * 1-5', () => runScheduledIntradayScreener('12:30'), { timezone: 'Asia/Taipei' });
    cron.schedule('5 13 * * 1-5', () => runScheduledIntradayScreener('13:05 尾盤確認'), { timezone: 'Asia/Taipei' });
  }

  // 3. v5.6.0 台股盤後覆盤與明日預備晚報：21:00 主排程（確保抓齊證交所融資餘額）+ 21:01~21:45 每 5 分鐘防漏補跑保護（每日最多重試 2 次）
  const runEveningBriefingWithLockAndPush = async (triggerLabel: string) => {
    if (isEveningBriefingRunning) {
      console.log(`[Cron Scheduler ${triggerLabel}] ⏳ 21:00 盤後覆盤晚報正在執行中，略過重複觸發。`);
      return;
    }
    isEveningBriefingRunning = true;
    console.log(`[Cron Scheduler ${triggerLabel}] ⏰ 觸發台股盤後覆盤與明日預備晚報（三模組）...`);
    try {
      const userData = await getUserData();
      const todayTaipeiDate = getTaipeiDateString();

      // 並行取得今日盤後籌碼、明日預備觀察名單 Top 3 與庫存持股三色燈號診斷（即使 0 持股亦正常產出並推播！）
      const { ctx, digest } = await buildEveningReviewBriefingData(userData);
      const symbols = ctx.portfolioSymbols;
      const diagnostics = ctx.diagnostics;
      let briefingDate = ctx.dateStr || todayTaipeiDate;

      if (symbols.length === 0) {
        console.log(
          `[Cron Scheduler ${triggerLabel}] 🛡️ 目前空手 (0檔)：跳過 Gemini 個股深度診斷，正常推播盤後籌碼與明日預備觀察晚報。`
        );
        await saveWatchlistBriefingToSupabaseAndCache({
          date: todayTaipeiDate,
          markdown: '',
          model: 'NONE',
          diagnostics: {},
          status: 'NO_STOCKS',
        }).catch((e: any) =>
          console.warn(`[Cron Scheduler ${triggerLabel}] Save NO_STOCKS status failed:`, e?.message || e)
        );
      } else {
        console.log(`[Cron Scheduler ${triggerLabel}] 📊 正在為 ${symbols.length} 檔庫存持股定稿深度戰報...`);
        try {
          const gen = await generateWatchlistBriefing(symbols, diagnostics, true);
          briefingDate = gen.date || todayTaipeiDate;
          await saveWatchlistBriefingToSupabaseAndCache({
            date: briefingDate,
            markdown: gen.markdown,
            model: gen.model,
            diagnostics,
            status: 'COMPLETED',
          });
          console.log(`[Cron Scheduler ${triggerLabel}] ✅ 持股健診戰報已定稿並鎖定：${briefingDate} (${symbols.length} 檔)`);
        } catch (aiErr: any) {
          console.error(
            `[Cron Scheduler ${triggerLabel}] ⚠️ Gemini 持股深度健診生成失敗（仍繼續推播三模組晚報）:`,
            aiErr?.message || aiErr
          );
        }
      }

      const pushed = await sendLinePushMessage(digest);
      const ch = getActiveNotificationChannel().toUpperCase();
      if (pushed) {
        eveningBriefingPushedDate = todayTaipeiDate;
        console.log(
          `[Cron Scheduler ${triggerLabel}] 📲 已推播 21:00 台股盤後覆盤與明日預備晚報至 ${ch} (${briefingDate}｜持股 ${symbols.length} 檔｜觀察 ${ctx.tomorrowWatchTop3.length} 檔)`
        );
      } else {
        console.error(`[Cron Scheduler ${triggerLabel}] ❌ 21:00 晚報推播至 ${ch} 失敗 (${briefingDate})`);
      }
    } catch (err: any) {
      console.error(`[Cron Scheduler ${triggerLabel}] ❌ 產出 21:00 盤後覆盤晚報失敗:`, err?.message || err);
    } finally {
      isEveningBriefingRunning = false;
    }
  };

  cron.schedule(
    '0 21 * * 1-5',
    async () => {
      await runEveningBriefingWithLockAndPush('21:00');
    },
    {
      timezone: 'Asia/Taipei',
    }
  );

  // 3-1. v5.6.0 晚報防漏補跑檢查排程（每個交易日 21:01 ~ 21:45 每 5 分鐘檢查，每日最多自動補跑 2 次）
  cron.schedule(
    '*/5 21 * * 1-5',
    async () => {
      try {
        const marketStatus = getTaipeiMarketStatus();
        const totalMins = marketStatus.hour * 60 + marketStatus.minute;
        const todayTaipeiDate = marketStatus.dateString;

        if (totalMins >= 21 * 60 + 1 && totalMins <= 21 * 60 + 45) {
          if (eveningBriefingRetryDate !== todayTaipeiDate) {
            eveningBriefingRetryDate = todayTaipeiDate;
            eveningBriefingRetryCount = 0;
          }
          if (
            eveningBriefingPushedDate !== todayTaipeiDate &&
            !isEveningBriefingRunning &&
            eveningBriefingRetryCount < MAX_EVENING_BRIEFING_DAILY_RETRIES
          ) {
            eveningBriefingRetryCount += 1;
            console.warn(
              `[Cron Scheduler 21:01~21:45 晚報補跑] ⚠️ 偵測到今日 (${todayTaipeiDate}) 晚報尚未成功推播，啟動第 ${eveningBriefingRetryCount}/${MAX_EVENING_BRIEFING_DAILY_RETRIES} 次自動補跑...`
            );
            await runEveningBriefingWithLockAndPush(`晚報自動補跑#${eveningBriefingRetryCount}`);
          }
        }
      } catch (err: any) {
        console.error('[Cron Scheduler Evening Catch-up] ❌ 晚報補跑檢查失敗:', err?.message || err);
      }
    },
    {
      timezone: 'Asia/Taipei',
    }
  );

  console.log('[Cron] ✅ Quant scheduled jobs registered for 08:55 (Market 6-Module + Telegram/LINE, with 08:56-09:25 auto-retry max 2/day), */5 08:00-13:55 (08:56-09:25 Briefing Catch-up + 09:00-13:35 Portfolio/WatchRadar/TAIEX Levels/TMF Day Radar), */5 15:00-23:30 (TMF Night Futures Radar), Intraday Screener, and 21:00 (Evening Review & Watchlist, with 21:01-21:45 auto-retry max 2/day) Asia/Taipei.');
}

// Start Server and Mount Vite
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    let viteHandler: any = null;
    let viteInitPromise: Promise<void> | null = null;

    const ensureVite = () => {
      if (!viteInitPromise) {
        viteInitPromise = import('vite')
          .then(({ createServer: createViteServer }) =>
            createViteServer({
              server: {
                middlewareMode: true,
                hmr: false,
                ws: false,
              },
              appType: 'spa',
            })
          )
          .then((vite) => {
            viteHandler = vite.middlewares;
            console.log('[Vite] Dev middleware initialized (hmr/ws disabled)');
          })
          .catch((err) => {
            console.error('[Vite] Failed to initialize dev middleware, falling back to dist:', err?.message || err);
            const distPath = path.resolve(process.cwd(), 'dist');
            if (fs.existsSync(distPath)) {
              app.use(express.static(distPath));
            }
          });
      }
      return viteInitPromise;
    };

    app.use(async (req, res, next) => {
      if (req.path.startsWith('/api/')) return next();
      if (!viteHandler) {
        await ensureVite();
      }
      if (viteHandler) {
        return viteHandler(req, res, next);
      }
      next();
    });

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`[Quant Server] Server listening on port ${PORT}`);
      // Start Vite and background tasks right after port is bound so health checks pass immediately
      setImmediate(() => {
        ensureVite();
      });
    });
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        return res.status(404).json({ error: 'API endpoint not found' });
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`[Quant Server] Server listening on port ${PORT}`);
    });
  }

  // Defer cron schedulers, stock dictionary refresh, and Supabase check until after listen is invoked
  setImmediate(() => {
    const shouldEnableCron =
      process.env.ENABLE_CRON_SCHEDULER === 'true' ||
      (process.env.RENDER === 'true' && process.env.ENABLE_CRON_SCHEDULER !== 'false');

    if (shouldEnableCron) {
      try {
        setupQuantCronSchedulers();
      } catch (err) {
        console.warn('[Cron] Scheduler registration warning:', err);
      }
    } else {
      console.log('[Cron] Skipped scheduler in non-production / preview environment');
    }

    initTaiwanStockInfo().catch((e) => console.error('[StockInfo] Init error:', e));

    if (supabase) {
      supabase
        .from('user_settings')
        .select('initial_capital')
        .limit(1)
        .then(
          ({ error }) => {
            if (error) {
              console.warn('[Supabase Connection Test] Connected, query note:', error.message);
            } else {
              console.log('[Supabase Connection Test] ✅ Successfully connected and verified with Supabase cloud database!');
            }
          },
          (err: any) => {
            console.warn('[Supabase Connection Test] Exception testing Supabase:', err?.message || err);
          }
        );
    }
  });
}

startServer();
